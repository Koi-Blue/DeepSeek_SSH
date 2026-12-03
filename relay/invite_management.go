package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const inviteExpiryLayout = "2006-01-02T15:04"

var inviteLocation = time.FixedZone("UTC+8", 8*60*60)

func invitationTime(value time.Time) string {
	return value.In(inviteLocation).Format("2006-01-02 15:04")
}

func newInviteSecretCipher(key []byte) (cipher.AEAD, error) {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte("stored-desktop-invite-v1"))
	block, err := aes.NewCipher(mac.Sum(nil))
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func (a *inviteWeb) sealInviteSecret(id, secret string) (string, error) {
	return base64.RawURLEncoding.EncodeToString(a.secretCipher.Seal(nil, nil, []byte(secret), []byte(id))), nil
}

func (a *inviteWeb) openInviteSecret(inv desktopInvite) (string, error) {
	sealed, err := base64.RawURLEncoding.Strict().DecodeString(inv.SealedSecret)
	if err != nil {
		return "", err
	}
	plaintext, err := a.secretCipher.Open(nil, nil, sealed, []byte(inv.ID))
	if err != nil {
		return "", err
	}
	secret := string(plaintext)
	if !validMatchProof(secret) || !sameSecret(inv.SecretDigest, getDigest(secret)) {
		return "", errors.New("stored invitation secret does not match its digest")
	}
	return secret, nil
}

func inviteDetailPath(id string) string {
	return inviteAdminPath + "/invites/" + id
}

func inviteRow(inv desktopInvite, now time.Time) inviteListRow {
	row := inviteListRow{
		ID: inv.ID, Label: inv.Label, Expires: invitationTime(inv.ExpiresAt),
		Used: inv.Redeemed, Limit: inv.Limit, CanClose: !inv.Closed,
	}
	switch {
	case inv.Closed:
		row.Status = "已关闭"
	case !now.Before(inv.ExpiresAt):
		row.Status = "已过期"
	case inv.Redeemed >= inv.Limit:
		row.Status = "已领完"
	default:
		row.Status = "可领取"
	}
	return row
}

func inviteNotice(result string) string {
	switch result {
	case "created":
		return "邀请已创建。"
	case "saved":
		return "邀请设置已保存。"
	case "restored":
		return "原链接已保存，可以再次复制分享。"
	case "rotated":
		return "新链接已生成，此前的链接已失效。"
	case "closed":
		return "邀请已关闭。"
	case "deleted":
		return "邀请已删除。"
	default:
		return ""
	}
}

func (a *inviteWeb) manageInvite(w http.ResponseWriter, req *http.Request) {
	if session, ok := a.requireAdmin(w, req); ok {
		a.showManagedInvite(w, session, req.PathValue("id"), "invite-detail", http.StatusOK, "", inviteNotice(req.URL.Query().Get("result")))
	}
}

func (a *inviteWeb) confirmInviteDeletion(w http.ResponseWriter, req *http.Request) {
	if session, ok := a.requireAdmin(w, req); ok {
		a.showManagedInvite(w, session, req.PathValue("id"), "invite-delete", http.StatusOK, "", "")
	}
}

func (a *inviteWeb) showManagedInvite(w http.ResponseWriter, session adminSession, id, page string, status int, message, notice string) {
	inv, err := a.store.desktopInviteByID(id)
	if errors.Is(err, errInvalidDesktopInvite) {
		a.showAdmin(w, session, http.StatusNotFound, "找不到该邀请。", "")
		return
	}
	if err != nil {
		log.Printf("invitation lookup failed: %v", err)
		a.showAdmin(w, session, http.StatusServiceUnavailable, "暂时无法读取这条邀请。", "")
		return
	}
	data := invitePageData{
		CSRF: session.csrf, Error: message, Notice: notice, RelayURL: a.origin,
		Invite: inviteRow(inv, time.Now()), ExpiresInput: inv.ExpiresAt.In(inviteLocation).Format(inviteExpiryLayout),
		CanEdit: !inv.Closed, CanRotate: !inv.Closed,
	}
	if page == "invite-detail" && !inv.Closed {
		data.CanRestore = inv.SealedSecret == ""
		if inv.SealedSecret != "" {
			secret, err := a.openInviteSecret(inv)
			if err != nil {
				log.Printf("stored invitation link could not be opened: %v", err)
				data.CanRestore = true
				if data.Error == "" {
					data.Error = "暂时无法显示原链接。你可以粘贴原链接恢复显示，或重新生成链接。"
				}
			} else {
				data.InviteURL = a.origin + inviteClaimPath + "/" + inv.ID + "/" + secret
			}
		}
	}
	invitePage(w, status, page, data)
}

func (a *inviteWeb) changeInvite(w http.ResponseWriter, req *http.Request) {
	session, ok := a.requireAdmin(w, req)
	if !ok {
		return
	}
	id, action := req.PathValue("id"), req.PathValue("action")
	var err error
	var result string
	page := "invite-detail"
	switch action {
	case "":
		result = "saved"
		expiry, expiryErr := time.ParseInLocation(inviteExpiryLayout, req.PostForm.Get("expiry"), inviteLocation)
		limit, limitErr := strconv.Atoi(req.PostForm.Get("limit"))
		if expiryErr != nil || limitErr != nil {
			err = errDesktopInviteSettings
		} else {
			err = a.store.updateDesktopInvite(id, req.PostForm.Get("label"), expiry, limit)
		}
	case "restore":
		result = "restored"
		err = a.restoreInviteURL(id, req.PostForm.Get("original_url"))
	case "rotate":
		result = "rotated"
		err = a.store.rotateDesktopInvite(id, a.sealInviteSecret)
	case "close":
		result = "closed"
		err = a.store.closeDesktopInvite(id)
	case "delete":
		result = "deleted"
		page = "invite-delete"
		err = a.store.deleteDesktopInvite(id)
	default:
		a.showAdmin(w, session, http.StatusNotFound, "找不到该操作。", "")
		return
	}
	if err == nil {
		next := inviteDetailPath(id)
		if action == "delete" {
			next = inviteAdminPath
		}
		inviteHeaders(w)
		http.Redirect(w, req, next+"?result="+result, http.StatusSeeOther)
		return
	}
	status, message := http.StatusServiceUnavailable, "暂时无法保存更改，请稍后重试。"
	switch {
	case errors.Is(err, errInvalidDesktopInvite) && action == "restore":
		status, message = http.StatusBadRequest, "请粘贴这条邀请的原始链接。"
	case errors.Is(err, errInvalidDesktopInvite):
		status, message = http.StatusNotFound, "找不到该邀请。"
	case errors.Is(err, errDesktopInviteSettings):
		status, message = http.StatusBadRequest, "请检查名称、到期时间和领取上限。新到期时间须在未来 30 天内，上限须为 1–50 份且至少等于已领取数。"
	case errors.Is(err, errDesktopInviteUnavailable):
		status, message = http.StatusConflict, "该邀请已关闭。"
	default:
		log.Printf("invitation management failed: %v", err)
	}
	a.showManagedInvite(w, session, id, page, status, message, "")
}

func (a *inviteWeb) restoreInviteURL(id, raw string) error {
	link, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || link.User != nil || link.Scheme+"://"+link.Host != a.origin || link.RawQuery != "" || link.Fragment != "" {
		return errInvalidDesktopInvite
	}
	secret, ok := strings.CutPrefix(link.Path, inviteClaimPath+"/"+id+"/")
	if !ok {
		secret, ok = strings.CutPrefix(link.Path, "/invite/"+id+"/")
	}
	if !ok || !validMatchProof(secret) {
		return errInvalidDesktopInvite
	}
	return a.store.restoreDesktopInviteSecret(id, secret, a.sealInviteSecret)
}
