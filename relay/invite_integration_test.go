package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const (
	inviteTestOrigin   = "https://relay.example"
	inviteTestPassword = "test-admin-" + "NLvK2Ct3_3dcnCU5KQ0UWd9D"
	testAdminPath      = "/dsh-relay/admin"
)

func TestInvitedDesktopConnectionsRemainIsolated(t *testing.T) {
	t.Setenv("DSH_RELAY_DISABLE_LEGACY", "1")
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	owner, _ := enrollDesktop(t, db, "existing-owner")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	before := httptest.NewServer(newRelay(db).routes())
	defer before.Close()

	existingProof := randomSecret(32)
	existingDesk := matchLoginTest(ctx, t, before.URL, owner.DesktopToken,
		matchInput{"desktop", "existing-connection", existingProof, "Existing desktop"}, http.StatusOK, "")
	existingPhone := matchLoginTest(ctx, t, before.URL, "",
		matchInput{"phone", "existing-connection", existingProof, "Existing phone"}, http.StatusOK, "")
	original, err := os.ReadFile(db.path)
	if err != nil {
		t.Fatal(err)
	}
	before.Close()

	app := inviteTestRelay(t, db)
	webServer := httptest.NewTLSServer(app.routes())
	defer webServer.Close()
	admin := inviteTestClient(t, webServer)
	firstUser := inviteTestClient(t, webServer)
	secondUser := inviteTestClient(t, webServer)
	csrf := inviteTestLogin(t, admin, webServer.URL)
	link := inviteTestCreate(t, admin, webServer.URL, csrf, "Two Windows seats", "2")

	firstClaim := testInviteField(t, inviteTestRequest(t, firstUser, webServer.URL, link, nil,
		http.StatusOK), "claim")
	secondClaim := testInviteField(t, inviteTestRequest(t, secondUser, webServer.URL, link, nil,
		http.StatusOK), "claim")
	excessClaim := testInviteField(t, inviteTestRequest(t, secondUser, webServer.URL, link, nil,
		http.StatusOK), "claim")
	firstToken := inviteTestDownload(t, firstUser, webServer.URL, link, firstClaim)
	secondToken := inviteTestDownload(t, secondUser, webServer.URL, link, secondClaim)
	if firstToken == secondToken || firstToken == owner.DesktopToken || secondToken == owner.DesktopToken {
		t.Fatal("desktop deployment tokens were reused")
	}
	if result := inviteTestDownload(t, firstUser, webServer.URL, link, firstClaim); result != firstToken {
		t.Fatal("retrying a claim produced a different token")
	}
	inviteTestRequest(t, secondUser, webServer.URL, link, url.Values{"claim": {excessClaim}}, http.StatusGone)
	inviteTestRequest(t, secondUser, webServer.URL, link, nil, http.StatusGone)

	var previous state
	if err := json.Unmarshal(original, &previous); err != nil {
		t.Fatal(err)
	}
	if err := db.access(false, func(current *state) error {
		if !reflect.DeepEqual(current.Links, previous.Links) ||
			!reflect.DeepEqual(current.Accounts, previous.Accounts) ||
			!reflect.DeepEqual(current.Codes, previous.Codes) {
			t.Error("issuing or claiming invitations changed existing pairing records")
		}
		for id, device := range previous.Devices {
			if current.Devices[id] != device {
				t.Error("issuing or claiming invitations replaced an existing device credential")
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// The existing clients keep using the existing v2 contract and credentials.
	protocol := httptest.NewServer(app.routes())
	defer protocol.Close()
	firstProof, secondProof := randomSecret(32), randomSecret(32)
	firstDesk := matchLoginTest(ctx, t, protocol.URL, firstToken,
		matchInput{"desktop", "first-connection", firstProof, "First desktop"}, http.StatusOK, "")
	matchLoginTest(ctx, t, protocol.URL, secondToken,
		matchInput{"desktop", "first-connection", firstProof, "Second desktop"}, http.StatusConflict, "desktop_already_linked")
	matchLoginTest(ctx, t, protocol.URL, secondToken,
		matchInput{"desktop", "existing-connection", existingProof, "Second desktop"}, http.StatusConflict, "desktop_already_linked")
	secondDesk := matchLoginTest(ctx, t, protocol.URL, secondToken,
		matchInput{"desktop", "second-connection", secondProof, "Second desktop"}, http.StatusOK, "")
	matchLoginTest(ctx, t, protocol.URL, "",
		matchInput{"phone", "first-connection", secondProof, "Second phone"}, http.StatusUnauthorized, "invalid_credentials")
	firstPhone := matchLoginTest(ctx, t, protocol.URL, "",
		matchInput{"phone", "first-connection", firstProof, "First phone"}, http.StatusOK, "")
	secondPhone := matchLoginTest(ctx, t, protocol.URL, "",
		matchInput{"phone", "second-connection", secondProof, "Second phone"}, http.StatusOK, "")

	type activePair struct {
		desk, phone *websocket.Conn
		requestBox  string
		responseBox string
		forwarded   wireMessage
	}
	pairs := make([]activePair, 0, 3)
	for i, credentials := range [][2]pairResult{
		{firstDesk, firstPhone},
		{secondDesk, secondPhone},
		{existingDesk, existingPhone},
	} {
		if credentials[0].DesktopID == "" || credentials[0].DesktopID != credentials[1].DesktopID {
			t.Fatal("phone and desktop did not resolve to the same internal desktop")
		}
		desk := connectMatched(ctx, t, protocol.URL, credentials[0].Token)
		defer desk.CloseNow()
		assertPhonePresence(t, ctx, desk, true, false)
		phone := connectMatched(ctx, t, protocol.URL, credentials[1].Token)
		defer phone.CloseNow()
		assertPhonePresence(t, ctx, desk, true, true)
		assertPresence(t, ctx, phone, false, false)
		ready := true
		writeWire(t, ctx, desk, wireMessage{Type: "desktop.status", Ready: &ready})
		assertPresence(t, ctx, phone, true, true)
		pairs = append(pairs, activePair{
			desk: desk, phone: phone,
			requestBox: strings.Repeat(string("ABC"[i]), 80), responseBox: strings.Repeat(string("XYZ"[i]), 80),
		})
	}
	const id = "same-request-id"
	for _, pair := range pairs {
		writeWire(t, ctx, pair.phone, wireMessage{Type: "request", ID: id, Box: pair.requestBox})
	}
	for i := range pairs {
		pair := &pairs[i]
		pair.forwarded = readWire(t, ctx, pair.desk)
		if pair.forwarded.Type != "request" || pair.forwarded.ID != id ||
			pair.forwarded.PhoneID == "" || pair.forwarded.Box != pair.requestBox {
			t.Fatal("request was forwarded outside its paired desktop")
		}
	}
	for i := range pairs {
		sender, other := pairs[i], pairs[(i+1)%len(pairs)]
		crossBox := strings.Repeat("Q", 80)
		writeWire(t, ctx, sender.desk, wireMessage{Type: "response", PhoneID: other.forwarded.PhoneID, ID: id, Box: crossBox})
		writeWire(t, ctx, sender.desk, wireMessage{Type: "event", PhoneID: other.forwarded.PhoneID, Box: crossBox})
		// The same connection handles these messages in order, so wait for a valid event
		// before reading the responses. This also verifies ordinary event forwarding.
		writeWire(t, ctx, sender.desk, wireMessage{Type: "event", PhoneID: sender.forwarded.PhoneID, Box: sender.responseBox})
		if result := readWire(t, ctx, sender.phone); result.Type != "event" || result.Box != sender.responseBox {
			t.Fatal("an event reached the wrong phone")
		}
	}
	for _, pair := range pairs {
		writeWire(t, ctx, pair.desk, wireMessage{Type: "response", PhoneID: pair.forwarded.PhoneID, ID: id, Box: pair.responseBox})
		if result := readWire(t, ctx, pair.phone); result.Type != "response" || result.ID != id || result.Box != pair.responseBox {
			t.Fatal("a response reached the wrong phone")
		}
	}
	for _, pair := range pairs {
		// Wait for the final relay store read before the test removes its temporary directory.
		_ = pair.phone.CloseNow()
		assertPhonePresence(t, ctx, pair.desk, true, false)
	}
}

func TestInviteAdminAuthenticationAndClosing(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	server := httptest.NewTLSServer(inviteTestRelay(t, db).routes())
	defer server.Close()
	client := inviteTestClient(t, server)
	anonym := inviteTestClient(t, server)
	inviteTestRequest(t, anonym, server.URL, "/admin", nil, http.StatusNotFound)
	inviteTestRequest(t, anonym, server.URL, "/invite/old-id/old-secret", nil, http.StatusNotFound)
	redirect := inviteTestRequest(t, anonym, server.URL, testAdminPath, nil, http.StatusSeeOther)
	if redirect.header.Get("Location") != testAdminPath+"/login" {
		t.Fatal("unauthenticated requests must be redirected to the relay login page")
	}
	inviteTestRequest(t, anonym, server.URL, testAdminPath+"/invites", url.Values{"limit": {"1"}}, http.StatusSeeOther,
		http.StatusFound, http.StatusForbidden, http.StatusUnauthorized)
	csrf := inviteTestLogin(t, client, server.URL)
	create := url.Values{"label": {"test"}, "limit": {"1"}, "hours": {"24"}, "csrf": {"incorrect"}}
	inviteTestRequest(t, client, server.URL, testAdminPath+"/invites", create, http.StatusForbidden)
	link := inviteTestCreate(t, client, server.URL, csrf, "Closing example", "2")
	claim := testInviteField(t, inviteTestRequest(t, anonym, server.URL, link, nil, http.StatusOK), "claim")
	detail := inviteTestDetailPath(link)
	inviteTestRequest(t, client, server.URL, detail+"/close", url.Values{"csrf": {csrf}}, http.StatusSeeOther)
	inviteTestRequest(t, anonym, server.URL, link, url.Values{"claim": {claim}}, http.StatusGone)
	inviteTestRequest(t, client, server.URL, testAdminPath+"/logout", url.Values{"csrf": {csrf}}, http.StatusSeeOther)
	inviteTestRequest(t, client, server.URL, testAdminPath, nil, http.StatusSeeOther)
}

func TestInviteAdminManagesOneInvitationAtATime(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	initial := httptest.NewTLSServer(inviteTestRelay(t, db).routes())
	defer initial.Close()
	admin := inviteTestClient(t, initial)
	csrf := inviteTestLogin(t, admin, initial.URL)
	firstLink := inviteTestCreate(t, admin, initial.URL, csrf, "First invite", "3")
	otherLink := inviteTestCreate(t, admin, initial.URL, csrf, "Second invite", "1")
	initial.Close()

	server := httptest.NewTLSServer(reopenInviteTestRelay(t, db).routes())
	defer server.Close()
	admin = inviteTestClient(t, server)
	visitor := inviteTestClient(t, server)
	firstDetail := inviteTestDetailPath(firstLink)
	otherDetail := inviteTestDetailPath(otherLink)
	inviteTestRequest(t, visitor, server.URL, firstDetail, nil, http.StatusSeeOther)
	csrf = inviteTestLogin(t, admin, server.URL)
	detailPage := inviteTestRequest(t, admin, server.URL, firstDetail, nil, http.StatusOK)
	if link := inviteTestLink(t, detailPage); link != firstLink {
		t.Fatal("opening an invitation after a restart changed its link")
	}
	copyScript := regexp.MustCompile(`(?s)<script>(.*?)</script>`).FindSubmatch(detailPage.body)
	if copyScript == nil {
		t.Fatal("the management page did not render the copy control script")
	}
	scriptHash := sha256.Sum256(copyScript[1])
	scriptPolicy := "script-src 'sha256-" + base64.StdEncoding.EncodeToString(scriptHash[:]) + "'"
	if !strings.Contains(detailPage.header.Get("Content-Security-Policy"), scriptPolicy) {
		t.Fatal("content security policy would block the copy control")
	}

	claim := testInviteField(t, inviteTestRequest(t, visitor, server.URL, firstLink, nil, http.StatusOK), "claim")
	token := inviteTestDownload(t, visitor, server.URL, firstLink, claim)
	claim = testInviteField(t, inviteTestRequest(t, visitor, server.URL, firstLink, nil, http.StatusOK), "claim")
	inviteTestDownload(t, visitor, server.URL, firstLink, claim)
	protocol := httptest.NewServer(newRelay(db).routes())
	defer protocol.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	proof := randomSecret(32)
	desktop := matchLoginTest(ctx, t, protocol.URL, token,
		matchInput{"desktop", "paired-invite", proof, "Invited desktop"}, http.StatusOK, "")
	phone := matchLoginTest(ctx, t, protocol.URL, "",
		matchInput{"phone", "paired-invite", proof, "Invited phone"}, http.StatusOK, "")

	localTime := time.FixedZone("UTC+8", 8*60*60)
	expiry := time.Now().In(localTime).Add(2 * time.Hour).Truncate(time.Minute)
	settings := url.Values{
		"csrf": {csrf}, "label": {"Edited invite"}, "expiry": {expiry.Format("2006-01-02T15:04")}, "limit": {"1"},
	}
	inviteTestRequest(t, admin, server.URL, firstDetail, settings, http.StatusBadRequest)
	settings.Set("limit", "4")
	inviteTestRequest(t, admin, server.URL, firstDetail, settings, http.StatusSeeOther)
	id := strings.TrimPrefix(firstDetail, testAdminPath+"/invites/")
	inv, err := db.desktopInviteByID(id)
	if err != nil || inv.Label != "Edited invite" || inv.Limit != 4 || inv.Redeemed != 2 || !inv.ExpiresAt.Equal(expiry) {
		t.Fatal("the invitation settings did not preserve its existing claims or requested expiry")
	}
	if link := inviteTestLink(t, inviteTestRequest(t, admin, server.URL, firstDetail, nil, http.StatusOK)); link != firstLink {
		t.Fatal("editing invite settings changed its link")
	}

	inviteTestRequest(t, admin, server.URL, firstDetail+"/close", url.Values{"csrf": {csrf}}, http.StatusSeeOther)
	confirmation := inviteTestRequest(t, admin, server.URL, firstDetail+"/delete", nil, http.StatusOK)
	if !bytes.Contains(confirmation.body, []byte("Edited invite")) ||
		!bytes.Contains(confirmation.body, []byte(`action="`+firstDetail+`/delete"`)) {
		t.Fatal("the delete confirmation did not identify the target invitation")
	}
	inviteTestRequest(t, admin, server.URL, firstDetail, nil, http.StatusOK)
	inviteTestRequest(t, admin, server.URL, firstDetail+"/delete", url.Values{"csrf": {"incorrect"}}, http.StatusForbidden)
	inviteTestRequest(t, visitor, server.URL, firstLink, nil, http.StatusGone)
	inviteTestRequest(t, admin, server.URL, firstDetail+"/delete", url.Values{"csrf": {csrf}}, http.StatusSeeOther)
	inviteTestRequest(t, admin, server.URL, firstDetail, nil, http.StatusNotFound)
	inviteTestRequest(t, visitor, server.URL, firstLink, nil, http.StatusNotFound)
	inviteTestRequest(t, visitor, server.URL, otherLink, nil, http.StatusOK)
	if link := inviteTestLink(t, inviteTestRequest(t, admin, server.URL, otherDetail, nil, http.StatusOK)); link != otherLink {
		t.Fatal("deleting the first invitation changed another invitation's link")
	}
	if _, err := db.authenticate(token); err != nil {
		t.Fatal("deleting an invitation revoked an already downloaded desktop configuration")
	}
	for _, issued := range []pairResult{desktop, phone} {
		device, err := db.authenticate(issued.Token)
		if err != nil || device.LinkID != "paired-invite" || device.DesktopID != desktop.DesktopID {
			t.Fatal("deleting an invitation revoked an existing desktop or phone pairing")
		}
	}
}

func TestInviteAdminRestoresAndReplacesAnOldLink(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	old, oldSecret, err := db.createDesktopInvite("Old invite", time.Hour, 2, nil)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(inviteTestRelay(t, db).routes())
	defer server.Close()
	admin := inviteTestClient(t, server)
	visitor := inviteTestClient(t, server)
	csrf := inviteTestLogin(t, admin, server.URL)
	oldLink := "/dsh-relay/invite/" + old.ID + "/" + oldSecret
	detail := inviteTestDetailPath(oldLink)
	unrestored := inviteTestRequest(t, admin, server.URL, detail, nil, http.StatusOK)
	if bytes.Contains(unrestored.body, []byte(oldSecret)) {
		t.Fatal("an old digest-only invitation unexpectedly contained the original secret")
	}
	claim := testInviteField(t, inviteTestRequest(t, visitor, server.URL, oldLink, nil, http.StatusOK), "claim")
	token := inviteTestDownload(t, visitor, server.URL, oldLink, claim)

	restore := url.Values{"csrf": {csrf}, "original_url": {inviteTestOrigin + oldLink}}
	inviteTestRequest(t, admin, server.URL, detail+"/restore", restore, http.StatusSeeOther)
	if restoredLink := inviteTestLink(t, inviteTestRequest(t, admin, server.URL, detail, nil, http.StatusOK)); restoredLink != oldLink {
		t.Fatal("restoring the original link changed it")
	}
	inviteTestRequest(t, visitor, server.URL, oldLink, nil, http.StatusOK)

	inviteTestRequest(t, admin, server.URL, detail+"/rotate", url.Values{"csrf": {csrf}}, http.StatusSeeOther)
	newLink := inviteTestLink(t, inviteTestRequest(t, admin, server.URL, detail, nil, http.StatusOK))
	if newLink == oldLink || inviteTestDetailPath(newLink) != detail {
		t.Fatal("replacing a link did not keep its original invitation record")
	}
	inviteTestRequest(t, visitor, server.URL, oldLink, nil, http.StatusNotFound)
	inviteTestRequest(t, visitor, server.URL, newLink, nil, http.StatusOK)
	inv, err := db.desktopInviteByID(old.ID)
	if err != nil || inv.Redeemed != 1 || inv.Limit != 2 {
		t.Fatal("replacing an old link reset its claim counts")
	}
	if _, err := db.authenticate(token); err != nil {
		t.Fatal("replacing an old link revoked an already downloaded configuration")
	}
}

func inviteTestRelay(t *testing.T, db store) *relay {
	t.Helper()
	digest := sha256.Sum256([]byte(inviteTestPassword))
	t.Setenv("DSH_RELAY_WEB_ORIGIN", inviteTestOrigin)
	t.Setenv("DSH_RELAY_WEB_KEY", randomSecret(32))
	t.Setenv("DSH_RELAY_ADMIN_PASSWORD_SHA256", hex.EncodeToString(digest[:]))
	return reopenInviteTestRelay(t, db)
}

func reopenInviteTestRelay(t *testing.T, db store) *relay {
	t.Helper()
	web, err := newInviteWeb(db)
	if err != nil {
		t.Fatal(err)
	}
	app := newRelay(db)
	app.web = web
	return app
}

func inviteTestClient(t *testing.T, server *httptest.Server) *http.Client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	return &http.Client{
		Transport: server.Client().Transport,
		Jar:       jar,
		Timeout:   5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type inviteTestResponse struct {
	header http.Header
	body   []byte
}

func inviteTestRequest(t *testing.T, client *http.Client, base, path string, values url.Values, status ...int) inviteTestResponse {
	t.Helper()
	method := http.MethodGet
	var body io.Reader
	if values != nil {
		method = http.MethodPost
		body = strings.NewReader(values.Encode())
	}
	req, err := http.NewRequest(method, base+path, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = "relay.example"
	if values != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", inviteTestOrigin)
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	contents, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range status {
		if res.StatusCode == expected {
			return inviteTestResponse{res.Header, contents}
		}
	}
	t.Fatalf("%s %s returned status %d, expected one of %v", method, strings.Split(path, "/")[1], res.StatusCode, status)
	return inviteTestResponse{}
}

func testInviteField(t *testing.T, res inviteTestResponse, field string) string {
	t.Helper()
	match := regexp.MustCompile(`name="` + field + `" value="([A-Za-z0-9._~+-]+)"`).FindSubmatch(res.body)
	if match == nil {
		t.Fatalf("page did not render the %s field", field)
	}
	return string(match[1])
}

func inviteTestLogin(t *testing.T, client *http.Client, base string) string {
	t.Helper()
	form := inviteTestRequest(t, client, base, testAdminPath+"/login", nil, http.StatusOK)
	assertInviteCookie(t, form, "__Secure-dsh-relay-login")
	if !bytes.Contains(form.body, []byte(`action="`+testAdminPath+`/login"`)) {
		t.Fatal("sign-in form does not submit to the relay admin path")
	}
	csrf := testInviteField(t, form, "csrf")
	signedIn := inviteTestRequest(t, client, base, testAdminPath+"/login",
		url.Values{"csrf": {csrf}, "password": {inviteTestPassword}}, http.StatusSeeOther)
	assertInviteCookie(t, signedIn, "__Secure-dsh-relay-admin")
	if signedIn.header.Get("Location") != testAdminPath {
		t.Fatal("sign-in did not redirect to the relay admin path")
	}
	for _, path := range []string{"/", "/admin", "/dsh-relay/invite/example"} {
		outside, err := url.Parse(base + path)
		if err != nil {
			t.Fatal(err)
		}
		if len(client.Jar.Cookies(outside)) > 0 {
			t.Fatalf("admin cookies would be sent to %s", path)
		}
	}
	return testInviteField(t, inviteTestRequest(t, client, base, testAdminPath, nil, http.StatusOK), "csrf")
}

func assertInviteCookie(t *testing.T, response inviteTestResponse, name string) {
	t.Helper()
	for _, cookie := range (&http.Response{Header: response.header}).Cookies() {
		if cookie.Name == name && cookie.Path == testAdminPath && cookie.Domain == "" &&
			cookie.Secure && cookie.HttpOnly && cookie.SameSite == http.SameSiteStrictMode {
			return
		}
	}
	t.Fatalf("%s cookie is missing secure attributes or the admin path", name)
}

func inviteTestCreate(t *testing.T, client *http.Client, base, csrf, label, limit string) string {
	t.Helper()
	form := url.Values{"csrf": {csrf}, "label": {label}, "limit": {limit}, "hours": {"24"}}
	response := inviteTestRequest(t, client, base, testAdminPath+"/invites", form, http.StatusSeeOther)
	detail := response.header.Get("Location")
	if !strings.HasPrefix(detail, testAdminPath+"/invites/") {
		t.Fatal("creating an invite did not open its management page")
	}
	link := inviteTestLink(t, inviteTestRequest(t, client, base, detail, nil, http.StatusOK))
	if path, _, _ := strings.Cut(detail, "?"); path != inviteTestDetailPath(link) {
		t.Fatal("the management page displayed another invitation's link")
	}
	return link
}

func inviteTestLink(t *testing.T, response inviteTestResponse) string {
	t.Helper()
	link := regexp.MustCompile(`https://relay\.example(/dsh-relay/invite/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+)`).FindSubmatch(response.body)
	if link == nil {
		t.Fatal("the management page did not display a link to the configured origin")
	}
	return string(link[1])
}

func inviteTestDetailPath(link string) string {
	id, _, _ := strings.Cut(strings.TrimPrefix(link, "/dsh-relay/invite/"), "/")
	return testAdminPath + "/invites/" + id
}

func inviteTestDownload(t *testing.T, client *http.Client, base, link, claim string) string {
	t.Helper()
	response := inviteTestRequest(t, client, base, link, url.Values{"claim": {claim}}, http.StatusOK)
	disposition, params, err := mime.ParseMediaType(response.header.Get("Content-Disposition"))
	if err != nil || disposition != "attachment" || params["filename"] != "desktop.json" ||
		response.header.Get("Cache-Control") != "no-store" {
		t.Fatal("download headers do not protect the desktop.json attachment")
	}
	var settings struct {
		RelayURL     string `json:"relayUrl"`
		DesktopToken string `json:"desktopToken"`
	}
	decoder := json.NewDecoder(bytes.NewReader(response.body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&settings); err != nil || settings.RelayURL != inviteTestOrigin ||
		!validToken(settings.DesktopToken, 43, 43) {
		t.Fatal("download does not match the existing desktop.json format")
	}
	return settings.DesktopToken
}
