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
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v2/forget", nil)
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
		t.Fatalf("forget returned %d, expected %d", response.StatusCode, status)
	}
}

func assertPhonePresence(t *testing.T, ctx context.Context, conn *websocket.Conn, linked, online bool) {
	t.Helper()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var message phonePresenceMessage
	if err := json.Unmarshal(data, &message); err != nil {
		t.Fatal(err)
	}
	if message.Type != "phone.presence" || message.Linked != linked || message.Online != online {
		t.Fatalf("unexpected phone presence: %s", data)
	}
}

func assertRevoked(t *testing.T, ctx context.Context, conn *websocket.Conn) {
	t.Helper()
	_, _, err := conn.Read(ctx)
	if websocket.CloseStatus(err) != closeRevoked {
		t.Fatalf("expected revoked close 4401, received %v", err)
	}
}
