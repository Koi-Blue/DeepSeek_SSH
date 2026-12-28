package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestMatchedLinkLifecycle(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	owner, _ := enrollDesktop(t, db, "owner")
	server := httptest.NewServer(newRelay(db).routes())
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	login := func(base, token, role, id, proof string, status int, code string) pairResult {
		t.Helper()
		return matchLoginTest(ctx, t, base, token, matchInput{
			Role: role, ID: id, PasswordProof: proof, DeviceName: "Test device",
		}, status, code)
	}
	proof, wrong := randomSecret(32), randomSecret(32)
	login(server.URL, "", "phone", "shared-id", proof, 404, "desktop_not_registered")
	login(server.URL, "", "desktop", "shared-id", proof, 401, "unauthorized")
	desktop := login(server.URL, owner.DesktopToken, "desktop", "shared-id", proof, 200, "")
	login(server.URL, owner.DesktopToken, "desktop", "other-id", proof, 409, "desktop_already_linked")
	login(server.URL, owner.DesktopToken, "desktop", "shared-id", wrong, 401, "invalid_credentials")
	login(server.URL, "", "phone", "shared-id", wrong, 401, "invalid_credentials")
	desk := connectMatched(ctx, t, server.URL, desktop.Token)
	assertPhonePresence(t, ctx, desk, false, false)
	phone := login(server.URL, "", "phone", "shared-id", proof, 200, "")
	if phone.DesktopID != desktop.DesktopID {
		t.Fatal("phone bound to a different desktop")
	}
	assertPhonePresence(t, ctx, desk, true, false)
	cell := connectMatched(ctx, t, server.URL, phone.Token)
	assertPhonePresence(t, ctx, desk, true, true)
	assertPresence(t, ctx, cell, false, false)
	ready := true
	writeWire(t, ctx, desk, wireMessage{Type: "desktop.status", Ready: &ready})
	assertPresence(t, ctx, cell, true, true)

	// An ordinary reconnect preserves both credentials and the pairing.
	cell.CloseNow()
	assertPhonePresence(t, ctx, desk, true, false)
	cell = connectMatched(ctx, t, server.URL, phone.Token)
	assertPhonePresence(t, ctx, desk, true, true)
	assertPresence(t, ctx, cell, true, true)

	// Relogin rotates only the desktop's token and preserves the phone binding.
	reconnected := login(server.URL, owner.DesktopToken, "desktop", "shared-id", proof, 200, "")
	if reconnected.DesktopID != desktop.DesktopID || reconnected.Token == desktop.Token {
		t.Fatal("relogin failed to preserve the pairing or rotate its token")
	}
	assertRevoked(t, ctx, desk)
	assertPresence(t, ctx, cell, false, true)
	desk = connectMatched(ctx, t, server.URL, reconnected.Token)
	assertPhonePresence(t, ctx, desk, true, true)

	// Forget by phone revokes both existing sockets and both reconnect tokens.
	forgetMatched(t, ctx, server.URL, phone.Token, http.StatusNoContent)
	assertRevoked(t, ctx, cell)
	assertRevoked(t, ctx, desk)
	forgetMatched(t, ctx, server.URL, reconnected.Token, http.StatusUnauthorized)
	login(server.URL, "", "phone", "shared-id", proof, 404, "desktop_not_registered")
	fresh := login(server.URL, owner.DesktopToken, "desktop", "shared-id", wrong, 200, "")
	if fresh.DesktopID == desktop.DesktopID {
		t.Fatal("new pairing reused retired desktop identity")
	}
	// Forget by desktop works when the phone is offline.
	offlinePhone := login(server.URL, "", "phone", "shared-id", wrong, 200, "")
	forgetMatched(t, ctx, server.URL, fresh.Token, http.StatusNoContent)
	forgetMatched(t, ctx, server.URL, offlinePhone.Token, http.StatusUnauthorized)
}

func TestMatchedCredentialsPersistWithLegacySocketsDisabled(t *testing.T) {
	t.Setenv("DSH_RELAY_DISABLE_LEGACY", "1")
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	owner, _ := enrollDesktop(t, db, "owner")
	before := httptest.NewServer(newRelay(db).routes())
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	proof := randomSecret(32)
	desktop := matchLoginTest(ctx, t, before.URL, owner.DesktopToken,
		matchInput{"desktop", "shared-id", proof, "Desktop"}, 200, "")
	phone := matchLoginTest(ctx, t, before.URL, "",
		matchInput{"phone", "shared-id", proof, "Phone"}, 200, "")
	before.Close()
	after := httptest.NewServer(newRelay(db).routes())
	defer after.Close()
	_, response, err := dial(ctx, after.URL, owner.DesktopToken)
	if err == nil || response == nil || response.StatusCode != http.StatusUnauthorized {
		t.Fatal("legacy owner token authorized a connection")
	}
	response, err = after.Client().Post(after.URL+"/v1/pair", "application/json", bytes.NewBufferString("{}"))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusGone {
		t.Fatal("legacy pairing route is still available")
	}
	desk := connectMatched(ctx, t, after.URL, desktop.Token)
	assertPhonePresence(t, ctx, desk, true, false)
	cell := connectMatched(ctx, t, after.URL, phone.Token)
	assertPhonePresence(t, ctx, desk, true, true)
	assertPresence(t, ctx, cell, false, false)
	cell.Close(websocket.StatusNormalClosure, "")
	assertPhonePresence(t, ctx, desk, true, false)
	desk.Close(websocket.StatusNormalClosure, "")
}

func TestPCAndPhoneShareHost(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	owner, _ := enrollDesktop(t, db, "owner")
	server := httptest.NewServer(newRelay(db).routes())
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	proof := randomSecret(32)
	pcInput := matchInput{"pc", "shared-id", proof, "Windows"}
	matchLoginTest(ctx, t, server.URL, "", pcInput, 404, "desktop_not_registered")
	desktop := matchLoginTest(ctx, t, server.URL, owner.DesktopToken,
		matchInput{"desktop", "shared-id", proof, "Linux"}, 200, "")
	matchLoginTest(ctx, t, server.URL, "",
		matchInput{"pc", "shared-id", randomSecret(32), "Windows"}, 401, "invalid_credentials")
	phone := matchLoginTest(ctx, t, server.URL, "",
		matchInput{"phone", "shared-id", proof, "Android"}, 200, "")
	desk := connectMatched(ctx, t, server.URL, desktop.Token)
	assertPhonePresence(t, ctx, desk, true, false)
	cell := connectMatched(ctx, t, server.URL, phone.Token)
	assertPhonePresence(t, ctx, desk, true, true)
	assertPresence(t, ctx, cell, false, false)
	ready := true
	// Older plugins are reachable by their phone but cannot approve a PC.
	writeWire(t, ctx, desk, wireMessage{Type: "desktop.status", Ready: &ready})
	assertPresence(t, ctx, cell, true, true)
	matchLoginTest(ctx, t, server.URL, "", pcInput, 409, "desktop_offline")
	ready = false
	writeWire(t, ctx, desk, wireMessage{Type: "desktop.status", Ready: &ready, PCApproval: true})
	assertPresence(t, ctx, cell, false, true)
	ready = true
	writeWire(t, ctx, desk, wireMessage{Type: "desktop.status", Ready: &ready, PCApproval: true})
	assertPresence(t, ctx, cell, true, true)
	matchLoginTest(ctx, t, server.URL, "", matchInput{"phone", "shared-id", proof, "Android"}, 403, "phone_approval_required")
	if _, err := db.authenticate(phone.Token); err != nil {
		t.Fatal("enabling host approval invalidated the existing phone")
	}
	if err := db.issueCode(desktop.DesktopID, time.Minute, func(codeResult) error { return nil }); err == nil {
		t.Fatal("legacy enrollment code issued for a v2 host")
	}
	pc := approvePC(t, ctx, server.URL, desk, desktop.Token, pcInput)
	if pc.DesktopID != desktop.DesktopID {
		t.Fatal("PC linked to another host")
	}
	assertControllerPresence(t, ctx, desk, "pc", true, false)
	client := connectMatched(ctx, t, server.URL, pc.Token)
	assertControllerPresence(t, ctx, desk, "pc", true, true)
	assertPresence(t, ctx, client, true, true)

	// The relay must replace forged routing IDs. Two controllers can use the
	// same request ID concurrently without receiving each other's responses.
	request := func(conn *websocket.Conn, forgedID string) string {
		t.Helper()
		box := randomSecret(48)
		writeWire(t, ctx, conn, wireMessage{Type: "request", ID: "same", PhoneID: forgedID, Box: box})
		msg := readWire(t, ctx, desk)
		if msg.Type != "request" || msg.ID != "same" || msg.PhoneID == "" || msg.PhoneID == forgedID || msg.Box != box {
			t.Fatalf("bad controller routing: %+v", msg)
		}
		return msg.PhoneID
	}
	phoneID := request(cell, "forged")
	pcID := request(client, phoneID)
	pcBox, phoneBox := randomSecret(48), randomSecret(48)
	writeWire(t, ctx, desk, wireMessage{Type: "event", PhoneID: pcID, Box: pcBox})
	writeWire(t, ctx, desk, wireMessage{Type: "response", ID: "same", PhoneID: pcID, Box: pcBox})
	writeWire(t, ctx, desk, wireMessage{Type: "response", ID: "same", PhoneID: phoneID, Box: phoneBox})
	if msg := readWire(t, ctx, client); msg.Type != "event" || msg.Box != pcBox {
		t.Fatal("PC event was misrouted")
	}
	if msg := readWire(t, ctx, client); msg.Type != "response" || msg.Box != pcBox {
		t.Fatal("PC response was misrouted")
	}
	if msg := readWire(t, ctx, cell); msg.Type != "response" || msg.Box != phoneBox {
		t.Fatal("phone response was misrouted")
	}

	// Only the PC token rotates. It cannot revoke the replacement via logout.
	replacement := approvePC(t, ctx, server.URL, desk, desktop.Token, pcInput)
	assertRevoked(t, ctx, client)
	assertControllerPresence(t, ctx, desk, "pc", true, false)
	client = connectMatched(ctx, t, server.URL, replacement.Token)
	assertControllerPresence(t, ctx, desk, "pc", true, true)
	assertPresence(t, ctx, client, true, true)
	logout := func(token string, status int) {
		t.Helper()
		revokeMatched(t, ctx, server.URL, "logout", token, status)
	}
	logout(pc.Token, 401)
	logout(desktop.Token, 403)
	logout(phone.Token, 403)
	logout(replacement.Token, 204)
	assertRevoked(t, ctx, client)
	assertControllerPresence(t, ctx, desk, "pc", false, false)
	logout(replacement.Token, 401)
	if request(cell, "forged") != phoneID {
		t.Fatal("PC logout changed phone routing")
	}
	fresh := approvePC(t, ctx, server.URL, desk, desktop.Token, pcInput)
	assertControllerPresence(t, ctx, desk, "pc", true, false)
	client = connectMatched(ctx, t, server.URL, fresh.Token)
	assertControllerPresence(t, ctx, desk, "pc", true, true)
	assertPresence(t, ctx, client, true, true)
	if request(client, phoneID) == pcID {
		t.Fatal("PC logout did not retire controller ID")
	}

	forgetMatched(t, ctx, server.URL, fresh.Token, http.StatusForbidden)
	forgetMatched(t, ctx, server.URL, desktop.Token, http.StatusNoContent)
	for _, conn := range []*websocket.Conn{desk, cell, client} {
		assertRevoked(t, ctx, conn)
	}
	for _, token := range []string{desktop.Token, phone.Token, fresh.Token} {
		forgetMatched(t, ctx, server.URL, token, http.StatusUnauthorized)
	}
}

func TestPCOnlyPersistenceAndAdminRevoke(t *testing.T) {
	t.Setenv("DSH_RELAY_DISABLE_LEGACY", "1")
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	t.Setenv("DSH_RELAY_STATE", db.path)
	owner, _ := enrollDesktop(t, db, "owner")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	r := newRelay(db)
	before := httptest.NewServer(r.routes())
	proof := randomSecret(32)
	desktop := matchLoginTest(ctx, t, before.URL, owner.DesktopToken,
		matchInput{"desktop", "pc-only", proof, "Windows"}, 200, "")
	beforeDesk := startProtectedHost(t, ctx, r, before.URL, desktop)
	pc := approvePC(t, ctx, before.URL, beforeDesk, desktop.Token, matchInput{"pc", "pc-only", proof, "Linux"})
	beforeDesk.CloseNow()
	before.Close()
	after := httptest.NewServer(newRelay(db).routes())
	defer after.Close()
	var refreshed pcCredentials
	pcAction(t, ctx, after.URL, "pc/refresh", pc.RefreshToken, nil, 200, &refreshed)
	pc.Token = refreshed.Token
	client := connectMatched(ctx, t, after.URL, pc.Token)
	assertPresence(t, ctx, client, false, false)
	writeWire(t, ctx, client, wireMessage{Type: "request", ID: "offline", Box: randomSecret(48)})
	if msg := readWire(t, ctx, client); msg.Error != "desktop_offline" {
		t.Fatal("offline request accepted")
	}
	desk := connectMatched(ctx, t, after.URL, desktop.Token)
	assertPhonePresence(t, ctx, desk, false, false)
	assertControllerPresence(t, ctx, desk, "pc", true, true)
	ready := true
	writeWire(t, ctx, client, wireMessage{Type: "desktop.status", Ready: &ready})
	if _, _, err := client.Read(ctx); err == nil {
		t.Fatal("PC was allowed to act as a host")
	}
	assertControllerPresence(t, ctx, desk, "pc", true, false)
	identity, err := db.authenticate(pc.Token)
	if err != nil || identity.Role != "pc" {
		t.Fatal("PC credentials did not persist")
	}
	if err := run([]string{"revoke", "--phone-id", identity.ID}); err == nil {
		t.Fatal("PC was revoked as a phone")
	}
	if err := run([]string{"revoke", "--pc-id", identity.ID}); err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{desktop.Token, pc.Token} {
		if _, err := db.authenticate(token); err != errCredentials {
			t.Fatalf("expected revoked token, received %v", err)
		}
	}
}

func TestDetachedPCRemainsUnauthorizedAfterUpgrade(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	owner, _ := enrollDesktop(t, db, "owner")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	r := newRelay(db)
	server := httptest.NewServer(r.routes())
	defer server.Close()
	proof := randomSecret(32)
	hostInput := matchInput{"desktop", "shared-id", proof, "Linux"}
	desktop := matchLoginTest(ctx, t, server.URL, owner.DesktopToken, hostInput, 200, "")
	pcInput := matchInput{"pc", hostInput.ID, proof, "Windows"}
	desk := startProtectedHost(t, ctx, r, server.URL, desktop)
	pc := approvePC(t, ctx, server.URL, desk, desktop.Token, pcInput)
	identity, err := db.authenticate(pc.Token)
	if err != nil {
		t.Fatal(err)
	}
	client := connectMatched(ctx, t, server.URL, pc.Token)
	assertPresence(t, ctx, client, true, true)
	// Simulate an older relay rewriting the link without the new pcId field.
	if err := db.access(true, func(current *state) error {
		link := current.Links[identity.LinkID]
		link.PCID = ""
		current.Links[identity.LinkID] = link
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	r.sweep(time.Now())
	assertRevoked(t, ctx, client)
	if _, err := db.authenticate(pc.Token); err != errCredentials {
		t.Fatal("detached PC still authenticated")
	}
	forgetMatched(t, ctx, server.URL, desktop.Token, http.StatusNoContent)
	fresh := matchLoginTest(ctx, t, server.URL, owner.DesktopToken, hostInput, 200, "")
	freshDesk := startProtectedHost(t, ctx, r, server.URL, fresh)
	freshPC := approvePC(t, ctx, server.URL, freshDesk, fresh.Token, pcInput)
	if err := db.revoke("pc", identity.ID); err != errCredentials {
		t.Fatal("detached PC ID revoked a new link")
	}
	if _, err := db.forgetLink(identity); err != errCredentials {
		t.Fatal("detached PC forgot a new link")
	}
	for _, token := range []string{fresh.Token, freshPC.Token} {
		if _, err := db.authenticate(token); err != nil {
			t.Fatal(err)
		}
	}
}

func matchLoginTest(ctx context.Context, t *testing.T, base, token string, input matchInput, status int, code string) pairResult {
	t.Helper()
	body, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v2/login", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var output struct {
		pairResult
		Error string `json:"error"`
	}
	if err := json.NewDecoder(response.Body).Decode(&output); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != status || output.Error != code {
		t.Fatalf("login returned %d %s, expected %d %s", response.StatusCode, output.Error, status, code)
	}
	return output.pairResult
}

func connectMatched(ctx context.Context, t *testing.T, base, token string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.Dial(ctx, base+"/v2/socket", &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}

func forgetMatched(t *testing.T, ctx context.Context, base, token string, status int) {
	t.Helper()
	revokeMatched(t, ctx, base, "forget", token, status)
}

func revokeMatched(t *testing.T, ctx context.Context, base, action, token string, status int) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v2/"+action, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != status {
		t.Fatalf("%s returned %d, expected %d", action, response.StatusCode, status)
	}
}

func assertPhonePresence(t *testing.T, ctx context.Context, conn *websocket.Conn, linked, online bool) {
	t.Helper()
	assertControllerPresence(t, ctx, conn, "phone", linked, online)
}

func assertControllerPresence(t *testing.T, ctx context.Context, conn *websocket.Conn, role string, linked, online bool) {
	t.Helper()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var message controllerPresenceMessage
	if err := json.Unmarshal(data, &message); err != nil {
		t.Fatal(err)
	}
	if message.Type != role+".presence" || message.Linked != linked || message.Online != online {
		t.Fatalf("unexpected %s presence: %s", role, data)
	}
}

func assertRevoked(t *testing.T, ctx context.Context, conn *websocket.Conn) {
	t.Helper()
	_, _, err := conn.Read(ctx)
	if websocket.CloseStatus(err) != closeRevoked {
		t.Fatalf("expected revoked close 4401, received %v", err)
	}
}
