package main

import (
	"bytes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	inviteAdminPath = "/dsh-relay/admin"
	inviteClaimPath = "/dsh-relay/invite"
	adminCookie     = "__Secure-dsh-relay-admin"
	loginCookie     = "__Secure-dsh-relay-login"
	adminTTL        = 8 * time.Hour
	loginTTL        = 10 * time.Minute
)

type adminSession struct {
	csrf    string
	expires time.Time
}

type inviteWeb struct {
	store        store
	origin       string
	key          []byte
	secretCipher cipher.AEAD
	passwordHash string
	mu           sync.Mutex
	sessions     map[string]adminSession
	badLogins    int
	loginWindow  time.Time
}

func newInviteWeb(db store) (*inviteWeb, error) {
	origin := os.Getenv("DSH_RELAY_WEB_ORIGIN")
	encodedKey := os.Getenv("DSH_RELAY_WEB_KEY")
	passwordHash := os.Getenv("DSH_RELAY_ADMIN_PASSWORD_SHA256")
	if origin == "" && encodedKey == "" && passwordHash == "" {
		return nil, nil
	}
	base, err := url.Parse(origin)
	if err != nil || base.Scheme != "https" || base.Hostname() == "" || base.User != nil ||
		base.Path != "" || base.RawQuery != "" || base.ForceQuery || base.Fragment != "" || base.String() != origin {
		return nil, errors.New("DSH_RELAY_WEB_ORIGIN must be an HTTPS origin without a trailing slash")
	}
	key, err := base64.RawURLEncoding.Strict().DecodeString(encodedKey)
	if err != nil || len(key) != 32 {
		return nil, errors.New("DSH_RELAY_WEB_KEY must contain 32 random bytes encoded as unpadded base64url")
	}
	if hash, err := hex.DecodeString(passwordHash); err != nil || len(hash) != sha256.Size {
		return nil, errors.New("DSH_RELAY_ADMIN_PASSWORD_SHA256 must be a SHA-256 hex digest")
	}
	secretCipher, err := newInviteSecretCipher(key)
	if err != nil {
		return nil, err
	}
	return &inviteWeb{
		store: db, origin: origin, key: key, secretCipher: secretCipher, passwordHash: strings.ToLower(passwordHash),
		sessions: make(map[string]adminSession),
	}, nil
}

func (a *inviteWeb) register(mux *http.ServeMux) {
	mux.HandleFunc("GET "+inviteAdminPath+"/login", a.loginPage)
	mux.HandleFunc("POST "+inviteAdminPath+"/login", a.login)
	mux.HandleFunc("GET "+inviteAdminPath, a.admin)
	mux.HandleFunc("POST "+inviteAdminPath+"/invites", a.create)
	mux.HandleFunc("GET "+inviteAdminPath+"/invites/{id}", a.manageInvite)
	mux.HandleFunc("GET "+inviteAdminPath+"/invites/{id}/delete", a.confirmInviteDeletion)
	mux.HandleFunc("POST "+inviteAdminPath+"/invites/{id}", a.changeInvite)
	mux.HandleFunc("POST "+inviteAdminPath+"/invites/{id}/{action}", a.changeInvite)
	mux.HandleFunc("POST "+inviteAdminPath+"/logout", a.logout)
	mux.HandleFunc("GET "+inviteClaimPath+"/{id}/{secret}", a.invitation)
	mux.HandleFunc("POST "+inviteClaimPath+"/{id}/{secret}", a.download)
}

func inviteHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src "+inviteStyleCSP+"; script-src "+inviteScriptCSP+"; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
}

func invitePage(w http.ResponseWriter, status int, name string, data invitePageData) {
	inviteHeaders(w)
	var body bytes.Buffer
	if err := inviteTemplates.ExecuteTemplate(&body, name, data); err != nil {
		log.Printf("invitation page rendering failed: %v", err)
		http.Error(w, "页面暂时无法显示。", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body.Bytes())
}

func webCookie(w http.ResponseWriter, name, value string, ttl time.Duration) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: value, Path: inviteAdminPath, Secure: true, HttpOnly: true,
		SameSite: http.SameSiteStrictMode, MaxAge: int(ttl.Seconds()),
	})
}

func cookieValue(req *http.Request, name string) string {
	if cookie, err := req.Cookie(name); err == nil && validMatchProof(cookie.Value) {
		return cookie.Value
	}
	return ""
}

func readWebForm(w http.ResponseWriter, req *http.Request) bool {
	req.Body = http.MaxBytesReader(w, req.Body, 4096)
	return req.ParseForm() == nil && req.PostForm != nil
}

func (a *inviteWeb) loginPage(w http.ResponseWriter, _ *http.Request) {
	a.showLogin(w, http.StatusOK, "")
}

func (a *inviteWeb) showLogin(w http.ResponseWriter, status int, message string) {
	csrf := randomSecret(32)
	webCookie(w, loginCookie, csrf, loginTTL)
	invitePage(w, status, "login", invitePageData{CSRF: csrf, Error: message})
}

func (a *inviteWeb) login(w http.ResponseWriter, req *http.Request) {
	csrf := cookieValue(req, loginCookie)
	if !readWebForm(w, req) || csrf == "" || !sameSecret(csrf, req.PostForm.Get("csrf")) {
		a.showLogin(w, http.StatusForbidden, "登录表单已失效，请重试。")
		return
	}
	password := sha256.Sum256([]byte(req.PostForm.Get("password")))
	if !sameSecret(a.passwordHash, hex.EncodeToString(password[:])) {
		a.mu.Lock()
		if time.Since(a.loginWindow) >= time.Minute {
			a.loginWindow, a.badLogins = time.Now(), 0
		}
		a.badLogins++
		limited := a.badLogins > 12
		a.mu.Unlock()
		if limited {
			a.showLogin(w, http.StatusTooManyRequests, "登录尝试过多，请稍后重试。")
			return
		}
		a.showLogin(w, http.StatusUnauthorized, "管理密码有误。")
		return
	}
	token := randomSecret(32)
	now := time.Now()
	a.mu.Lock()
	for key, session := range a.sessions {
		if !now.Before(session.expires) || key == getDigest(cookieValue(req, adminCookie)) {
			delete(a.sessions, key)
		}
	}
	if len(a.sessions) >= 32 {
		clear(a.sessions)
	}
	a.sessions[getDigest(token)] = adminSession{csrf: randomSecret(32), expires: now.Add(adminTTL)}
	a.mu.Unlock()
	webCookie(w, adminCookie, token, adminTTL)
	webCookie(w, loginCookie, "", -time.Second)
	inviteHeaders(w)
	http.Redirect(w, req, inviteAdminPath, http.StatusSeeOther)
}

func (a *inviteWeb) requireAdmin(w http.ResponseWriter, req *http.Request) (adminSession, bool) {
	key := getDigest(cookieValue(req, adminCookie))
	a.mu.Lock()
	session, exists := a.sessions[key]
	valid := exists && time.Now().Before(session.expires)
	if exists && !valid {
		delete(a.sessions, key)
	}
	a.mu.Unlock()
	if !valid {
		inviteHeaders(w)
		http.Redirect(w, req, inviteAdminPath+"/login", http.StatusSeeOther)
		return adminSession{}, false
	}
	if req.Method == http.MethodPost && (!readWebForm(w, req) || !sameSecret(session.csrf, req.PostForm.Get("csrf"))) {
		a.showAdmin(w, session, http.StatusForbidden, "表单已失效，请重试。", "")
		return adminSession{}, false
	}
	return session, true
}

func (a *inviteWeb) admin(w http.ResponseWriter, req *http.Request) {
	if session, ok := a.requireAdmin(w, req); ok {
		a.showAdmin(w, session, http.StatusOK, "", inviteNotice(req.URL.Query().Get("result")))
	}
}

func (a *inviteWeb) create(w http.ResponseWriter, req *http.Request) {
	session, ok := a.requireAdmin(w, req)
	if !ok {
		return
	}
	hours, timeErr := strconv.Atoi(req.PostForm.Get("hours"))
	limit, limitErr := strconv.Atoi(req.PostForm.Get("limit"))
	label := strings.TrimSpace(req.PostForm.Get("label"))
	if timeErr != nil || hours < 1 || hours > 720 || limitErr != nil || limit < 1 || limit > 50 {
		a.showAdmin(w, session, http.StatusBadRequest, "有效期须为 1–720 小时，可领取数量须为 1–50 份。", "")
		return
	}
	inv, _, err := a.store.createDesktopInvite(label, time.Duration(hours)*time.Hour, limit, a.sealInviteSecret)
	if errors.Is(err, errInvalidDesktopInvite) {
		a.showAdmin(w, session, http.StatusBadRequest, "请填写有效的邀请备注。", "")
		return
	}
	if errors.Is(err, errDesktopInviteLimit) {
		a.showAdmin(w, session, http.StatusConflict, "邀请数量已达到上限，请稍后重试。", "")
		return
	}
	if err != nil {
		log.Printf("invitation creation failed: %v", err)
		a.showAdmin(w, session, http.StatusServiceUnavailable, "暂时无法创建邀请，请稍后重试。", "")
		return
	}
	inviteHeaders(w)
	http.Redirect(w, req, inviteDetailPath(inv.ID)+"?result=created", http.StatusSeeOther)
}

func (a *inviteWeb) logout(w http.ResponseWriter, req *http.Request) {
	if _, ok := a.requireAdmin(w, req); !ok {
		return
	}
	a.mu.Lock()
	delete(a.sessions, getDigest(cookieValue(req, adminCookie)))
	a.mu.Unlock()
	webCookie(w, adminCookie, "", -time.Second)
	inviteHeaders(w)
	http.Redirect(w, req, inviteAdminPath+"/login", http.StatusSeeOther)
}

func (a *inviteWeb) showAdmin(w http.ResponseWriter, session adminSession, status int, message, notice string) {
	data := invitePageData{CSRF: session.csrf, Error: message, Notice: notice, RelayURL: a.origin}
	invites, err := a.store.listDesktopInvites()
	if err != nil {
		log.Printf("invitation listing failed: %v", err)
		data.Error = "暂时无法读取邀请记录。"
		invitePage(w, http.StatusServiceUnavailable, "admin", data)
		return
	}
	now := time.Now()
	for _, inv := range invites {
		data.Invitations = append(data.Invitations, inviteRow(inv, now))
	}
	invitePage(w, status, "admin", data)
}

func (a *inviteWeb) sign(purpose, id, value string) string {
	mac := hmac.New(sha256.New, a.key)
	_, _ = mac.Write([]byte(purpose + ":" + id + ":" + value))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (a *inviteWeb) invitation(w http.ResponseWriter, req *http.Request) {
	id, secret := req.PathValue("id"), req.PathValue("secret")
	inv, err := a.store.getDesktopInvite(id, secret)
	if err != nil {
		a.invitationError(w, err)
		return
	}
	claim := randomSecret(32)
	invitePage(w, http.StatusOK, "redeem", invitePageData{
		Available: true, Remaining: inv.Limit - inv.Redeemed, Expires: invitationTime(inv.ExpiresAt),
		RelayURL: a.origin, Claim: claim + "." + a.sign("claim", id, claim),
	})
}

func (a *inviteWeb) download(w http.ResponseWriter, req *http.Request) {
	if !readWebForm(w, req) {
		a.invitationError(w, errInvalidDesktopInvite)
		return
	}
	id, secret := req.PathValue("id"), req.PathValue("secret")
	claim, signature, found := strings.Cut(req.PostForm.Get("claim"), ".")
	if !found || !validMatchProof(claim) || !sameSecret(signature, a.sign("claim", id, claim)) {
		a.invitationError(w, errInvalidDesktopInvite)
		return
	}
	token, err := a.store.redeemDesktopInvite(id, secret, claim, a.sign("desktop-token", id, claim))
	if err != nil {
		a.invitationError(w, err)
		return
	}
	inviteHeaders(w)
	w.Header().Set("Content-Disposition", `attachment; filename="desktop.json"`)
	writeJSON(w, http.StatusOK, struct {
		RelayURL     string `json:"relayUrl"`
		DesktopToken string `json:"desktopToken"`
	}{a.origin, token})
}

func (a *inviteWeb) invitationError(w http.ResponseWriter, err error) {
	status, text := http.StatusGone, "该邀请已过期、已关闭或领取额度已用完。请联系邀请人。"
	switch {
	case errors.Is(err, errInvalidDesktopInvite):
		status, text = http.StatusNotFound, "该邀请链接无效。请核对链接或联系邀请人。"
	case errors.Is(err, errDesktopInviteUnavailable):
	default:
		log.Printf("invitation unavailable: %v", err)
		status, text = http.StatusServiceUnavailable, "暂时无法领取，请稍后重试。"
	}
	invitePage(w, status, "redeem", invitePageData{Error: text})
}
