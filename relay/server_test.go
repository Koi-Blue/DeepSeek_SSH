package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func TestPairForwardOfflineAndRevoke(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	prov, code := enrollDesktop(t, db, "operator")
	other, _ := enrollDesktop(t, db, "other")
	relay := newRelay(db)
	server := httptest.NewServer(relay.routes())
	defer server.Close()
	input := pairInput{Username: other.Username, Password: other.Password, Code: code, DeviceName: "Test Android"}
	_, status := pairHTTP(t, server.URL, input)
	if status != http.StatusUnauthorized {
		t.Fatalf("cross-account pairing returned %d", status)
	}
	input.Username, input.Password = prov.Username, prov.Password
	paired, status := pairHTTP(t, server.URL, input)
	if status != http.StatusOK || paired.DesktopID != prov.DesktopID || paired.Token == "" {
		t.Fatalf("pairing returned status %d", status)
	}
	if _, status := pairHTTP(t, server.URL, input); status != http.StatusUnauthorized {
		t.Fatalf("reused pairing code returned %d", status)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	phone := connect(t, ctx, server.URL, paired.Token)
	defer phone.CloseNow()
	assertPresence(t, ctx, phone, false, false)
	box := strings.Repeat("A", 80)
	request := wireMessage{Type: "request", ID: "test-1", Box: box}
	writeWire(t, ctx, phone, request)
	if message := readWire(t, ctx, phone); message.Error != "desktop_offline" || message.ID != request.ID {
		t.Fatal("offline request was not rejected")
	}
	desk := connect(t, ctx, server.URL, prov.DesktopToken)
	defer desk.CloseNow()
	ready := true
	writeWire(t, ctx, desk, wireMessage{Type: "desktop.status", Ready: &ready})
	assertPresence(t, ctx, phone, true, true)
	writeWire(t, ctx, phone, request)
	forwarded := readWire(t, ctx, desk)
	if forwarded.Type != "request" || forwarded.PhoneID == "" || forwarded.ID != request.ID || forwarded.Box != box {
		t.Fatal("request was not forwarded unchanged")
	}
	writeWire(t, ctx, phone, request)
	if message := readWire(t, ctx, phone); message.Error != "duplicate_pending_request" {
		t.Fatal("duplicate pending request was not rejected")
	}
	response := strings.Repeat("B", 80)
	writeWire(t, ctx, desk, wireMessage{Type: "response", PhoneID: forwarded.PhoneID, ID: forwarded.ID, Box: response})
	if message := readWire(t, ctx, phone); message.Type != "response" || message.ID != request.ID || message.Box != response {
		t.Fatal("response was not forwarded unchanged")
	}
	request.ID = "test-2"
	writeWire(t, ctx, phone, request)
	_ = readWire(t, ctx, desk)
	if err := desk.CloseNow(); err != nil {
		t.Fatal(err)
	}
	assertPresence(t, ctx, phone, false, true)
	if message := readWire(t, ctx, phone); message.Error != "desktop_disconnected" || message.ID != request.ID {
		t.Fatal("pending request was not failed on desktop disconnect")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/v1/unpair", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+paired.Token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		t.Fatalf("self revoke returned %d", res.StatusCode)
	}
	if _, _, err := phone.Read(ctx); err == nil {
		t.Fatal("revoked socket is still active")
	}
	_, res, err = dial(ctx, server.URL, paired.Token)
	if err == nil || res == nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatal("revoked token could still connect")
	}
	res.Body.Close()
}

func TestPairCodeConsumedOnceUnderConcurrency(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	account, code := enrollDesktop(t, db, "operator")
	input := pairInput{Username: account.Username, Password: account.Password, Code: code, DeviceName: "Phone"}
	results := make(chan error, 2)
	var ready sync.WaitGroup
	ready.Add(2)
	for range 2 {
		go func() {
			ready.Done()
			ready.Wait()
			_, err := db.pair(input)
			results <- err
		}()
	}
	first, second := <-results, <-results
	if !(first == nil && second == errCredentials || second == nil && first == errCredentials) {
		t.Fatalf("expected one successful pairing and one rejection, got %v and %v", first, second)
	}
}

func enrollDesktop(t *testing.T, db store, username string) (provisionResult, string) {
	t.Helper()
	var creds provisionResult
	err := db.provision(username, "Windows", func(result provisionResult) error {
		creds = result
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var code string
	err = db.issueCode(creds.DesktopID, time.Minute, func(result codeResult) error {
		code = result.Code
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return creds, code
}

func pairHTTP(t *testing.T, base string, input pairInput) (pairResult, int) {
	t.Helper()
	var result pairResult
	data, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	res, err := http.Post(base+"/v1/pair", "application/json", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if err := json.NewDecoder(res.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	return result, res.StatusCode
}

func dial(ctx context.Context, base, token string) (*websocket.Conn, *http.Response, error) {
	return websocket.Dial(ctx, base+"/v1/socket", &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}},
	})
}

func connect(t *testing.T, ctx context.Context, base, token string) *websocket.Conn {
	t.Helper()
	conn, _, err := dial(ctx, base, token)
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

func assertPresence(t *testing.T, ctx context.Context, conn *websocket.Conn, online, seen bool) {
	t.Helper()
	var message presenceMessage
	if err := wsjson.Read(ctx, conn, &message); err != nil {
		t.Fatal(err)
	}
	if message.Type != "presence" || message.Online != online || (message.LastSeen != nil) != seen {
		t.Fatalf("incorrect presence state: %+v", message)
	}
}

func writeWire(t *testing.T, ctx context.Context, conn *websocket.Conn, message wireMessage) {
	t.Helper()
	if err := wsjson.Write(ctx, conn, message); err != nil {
		t.Fatal(err)
	}
}

func readWire(t *testing.T, ctx context.Context, conn *websocket.Conn) wireMessage {
	t.Helper()
	var message wireMessage
	if err := wsjson.Read(ctx, conn, &message); err != nil {
		t.Fatal(err)
	}
	return message
}
