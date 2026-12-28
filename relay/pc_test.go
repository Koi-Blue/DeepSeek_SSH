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
	"github.com/coder/websocket/wsjson"
)

func pcAction(t *testing.T, ctx context.Context, base, action, token string, input any, status int, output any) {
	t.Helper()
	body, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v2/"+action, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	if action == "login" {
		req.Header.Set("X-DSH-PC-Approval", "1")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != status {
		t.Fatalf("%s returned %d, want %d", action, res.StatusCode, status)
	}
	if output != nil {
		if err := json.NewDecoder(res.Body).Decode(output); err != nil {
			t.Fatal(err)
		}
	}
}

func startProtectedHost(t *testing.T, ctx context.Context, r *relay, base string, host pairResult) *websocket.Conn {
	t.Helper()
	desk := connectMatched(ctx, t, base, host.Token)
	assertPhonePresence(t, ctx, desk, false, false)
	ready := true
	writeWire(t, ctx, desk, wireMessage{Type: "desktop.status", Ready: &ready, PCApproval: true})
	for {
		r.mu.Lock()
		peer := r.peers[host.DesktopID]
		ok := peer != nil && peer.ready && peer.pcApproval
		r.mu.Unlock()
		if ok {
			return desk
		}
		if ctx.Err() != nil {
			t.Fatal(ctx.Err())
		}
		time.Sleep(time.Millisecond)
	}
}

func readPCApproval(t *testing.T, ctx context.Context, desk *websocket.Conn, expected string) pcApproval {
	t.Helper()
	var msg pcApproval
	if err := wsjson.Read(ctx, desk, &msg); err != nil {
		t.Fatal(err)
	}
	if msg.Type != "pc.approval" || msg.RequestID != expected {
		t.Fatalf("unexpected PC approval: %+v", msg)
	}
	return msg
}

func requestApproval(t *testing.T, ctx context.Context, base string, desk *websocket.Conn, input matchInput) pcTicket {
	t.Helper()
	var ticket pcTicket
	pcAction(t, ctx, base, "login", "", struct {
		matchInput
		ApprovalRequired bool `json:"approvalRequired"`
	}{input, true}, 202, &ticket)
	msg := readPCApproval(t, ctx, desk, ticket.RequestID)
	if msg.Code != ticket.Code || len(msg.Code) != 6 || msg.DeviceName != input.DeviceName || len(ticket.Ticket) != 43 ||
		!msg.ExpiresAt.Equal(ticket.ExpiresAt) || time.Until(ticket.ExpiresAt) > pcRequestTTL || time.Until(ticket.ExpiresAt) < 2*time.Minute {
		t.Fatal("host and applicant received inconsistent challenge")
	}
	return ticket
}

func approvePC(t *testing.T, ctx context.Context, base string, desk *websocket.Conn, host string, input matchInput) pcCredentials {
	t.Helper()
	ticket := requestApproval(t, ctx, base, desk, input)
	pcAction(t, ctx, base, "pc/claim", ticket.Ticket, nil, 202, nil)
	decision := map[string]string{"requestId": ticket.RequestID, "decision": "approve"}
	pcAction(t, ctx, base, "pc/decision", host, decision, 204, nil)
	readPCApproval(t, ctx, desk, "")
	var pc pcCredentials
	pcAction(t, ctx, base, "pc/claim", ticket.Ticket, nil, 200, &pc)
	pcAction(t, ctx, base, "pc/claim", ticket.Ticket, nil, 410, nil)
	if pc.DesktopID != ticket.DesktopID || pc.Token == pc.RefreshToken || len(pc.Token) != 43 || len(pc.RefreshToken) != 43 ||
		time.Until(pc.ExpiresAt) > pcAccessTTL || time.Until(pc.ExpiresAt) < 14*time.Minute {
		t.Fatal("invalid PC grant")
	}
	return pc
}

func setupPC(t *testing.T) (context.Context, *relay, string, pairResult, matchInput, *websocket.Conn) {
	t.Helper()
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	owner, _ := enrollDesktop(t, db, "owner")
	r := newRelay(db)
	server := httptest.NewServer(r.routes())
	t.Cleanup(server.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	input := matchInput{"pc", "office", randomSecret(32), "Windows"}
	var host pairResult
	pcAction(t, ctx, server.URL, "login", owner.DesktopToken, matchInput{"desktop", input.ID, input.PasswordProof, "Linux"}, 200, &host)
	phone := matchInput{"phone", input.ID, input.PasswordProof, "Android"}
	matchLoginTest(ctx, t, server.URL, "", phone, 403, "phone_approval_required")
	desk := startProtectedHost(t, ctx, r, server.URL, host)
	return ctx, r, server.URL, host, input, desk
}

func TestPCApprovalLifecycle(t *testing.T) {
	ctx, r, base, host, input, desk := setupPC(t)
	pc := approvePC(t, ctx, base, desk, host.Token, input)
	assertControllerPresence(t, ctx, desk, "pc", true, false)
	// Even an earlier PC client omitting approvalRequired cannot sign in directly.
	var ticket pcTicket
	pcAction(t, ctx, base, "login", "", input, 202, &ticket)
	readPCApproval(t, ctx, desk, ticket.RequestID)
	matchLoginTest(ctx, t, base, "", input, 409, "pc_pending")
	decision := map[string]string{"requestId": ticket.RequestID, "decision": "reject"}
	pcAction(t, ctx, base, "pc/decision", pc.Token, decision, 403, nil)
	desk.CloseNow()
	desk = startProtectedHost(t, ctx, r, base, host)
	assertControllerPresence(t, ctx, desk, "pc", true, false)
	readPCApproval(t, ctx, desk, ticket.RequestID)
	pcAction(t, ctx, base, "pc/decision", host.Token, decision, 204, nil)
	readPCApproval(t, ctx, desk, "")
	pcAction(t, ctx, base, "pc/claim", ticket.Ticket, nil, 410, nil)
	ticket = requestApproval(t, ctx, base, desk, input)
	pcAction(t, ctx, base, "pc/cancel", ticket.Ticket, nil, 204, nil)
	readPCApproval(t, ctx, desk, "")
	pcAction(t, ctx, base, "pc/claim", ticket.Ticket, nil, 410, nil)
	ticket = requestApproval(t, ctx, base, desk, input)
	r.sweep(ticket.ExpiresAt.Add(time.Second))
	readPCApproval(t, ctx, desk, "")
	pcAction(t, ctx, base, "pc/claim", ticket.Ticket, nil, 410, nil)
	ticket = requestApproval(t, ctx, base, desk, input)
	decision = map[string]string{"requestId": ticket.RequestID, "decision": "approve"}
	pcAction(t, ctx, base, "pc/decision", host.Token, decision, 204, nil)
	readPCApproval(t, ctx, desk, "")
	if _, err := r.store.authenticate(pc.Token); err != nil {
		t.Fatal("approved but unclaimed request evicted active PC")
	}
	pcAction(t, ctx, base, "pc/cancel", ticket.Ticket, nil, 204, nil)
	pcAction(t, ctx, base, "logout", pc.RefreshToken, nil, 204, nil)
	assertControllerPresence(t, ctx, desk, "pc", false, false)
}

func TestPCAccessRefreshAndRevocation(t *testing.T) {
	ctx, r, base, host, input, desk := setupPC(t)
	pc := approvePC(t, ctx, base, desk, host.Token, input)
	var presence controllerPresenceMessage
	if err := wsjson.Read(ctx, desk, &presence); err != nil {
		t.Fatal(err)
	}
	if presence.PCID == "" || presence.DeviceName != input.DeviceName {
		t.Fatal("missing grant identity")
	}
	if _, err := r.store.authenticate(pc.RefreshToken); err != errCredentials {
		t.Fatal("refresh token used as access")
	}
	pcAction(t, ctx, base, "pc/refresh", pc.Token, nil, 401, nil)
	client := connectMatched(ctx, t, base, pc.Token)
	assertPresence(t, ctx, client, true, true)
	assertControllerPresence(t, ctx, desk, "pc", true, true)
	var next pcCredentials
	pcAction(t, ctx, base, "pc/refresh", pc.RefreshToken, nil, 200, &next)
	if next.Token == pc.Token || next.RefreshToken != "" || next.DesktopID != host.DesktopID {
		t.Fatal("bad refresh")
	}
	r.sweep(time.Now())
	writeWire(t, ctx, client, wireMessage{Type: "request", ID: "after-refresh", Box: randomSecret(48)})
	if msg := readWire(t, ctx, desk); msg.ID != "after-refresh" {
		t.Fatal("refresh dropped original socket")
	}
	r.sweep(pc.ExpiresAt)
	if _, _, err := client.Read(ctx); websocket.CloseStatus(err) != closeAccessExpired {
		t.Fatalf("expected expired close, got %v", err)
	}
	assertControllerPresence(t, ctx, desk, "pc", true, false)
	client = connectMatched(ctx, t, base, next.Token)
	assertPresence(t, ctx, client, true, true)
	assertControllerPresence(t, ctx, desk, "pc", true, true)
	pcAction(t, ctx, base, "pc/revoke", host.Token, map[string]string{"pcId": randomSecret(15)}, 409, nil)
	pcAction(t, ctx, base, "pc/revoke", host.Token, map[string]string{"pcId": presence.PCID}, 204, nil)
	assertRevoked(t, ctx, client)
	assertControllerPresence(t, ctx, desk, "pc", false, false)
	pcAction(t, ctx, base, "pc/refresh", pc.RefreshToken, nil, 401, nil)
	if _, err := r.store.authenticate(next.Token); err != errCredentials {
		t.Fatal("access survived revoke")
	}
	if _, err := r.store.authenticate(host.Token); err != nil {
		t.Fatal("PC revoke removed host")
	}
}

func TestPCGrantExpiryAndLegacyTokens(t *testing.T) {
	ctx, r, base, host, input, desk := setupPC(t)
	pc := approvePC(t, ctx, base, desk, host.Token, input)
	id, err := r.store.authenticate(pc.Token)
	if err != nil {
		t.Fatal(err)
	}
	update := func(d device) {
		t.Helper()
		if err := r.store.access(true, func(current *state) error {
			current.Devices[d.ID] = d
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	id.AccessUntil = time.Now().Add(-time.Second).Unix()
	id.RefreshUntil = time.Now().Add(time.Hour).Unix()
	update(id)
	if _, err := r.store.authenticate(pc.Token); err != errCredentials {
		t.Fatal("expired access token accepted")
	}
	var next pcCredentials
	pcAction(t, ctx, base, "pc/refresh", pc.RefreshToken, nil, 200, &next)
	id, err = r.store.authenticate(next.Token)
	if err != nil || time.Until(time.Unix(id.RefreshUntil, 0)) < pcRefreshTTL-time.Minute {
		t.Fatal("renewal did not extend refresh lifetime")
	}
	id.RefreshUntil = time.Now().Unix()
	update(id)
	pcAction(t, ctx, base, "pc/refresh", pc.RefreshToken, nil, 401, nil)
	legacy := randomSecret(32)
	id.TokenDigest = getDigest(legacy)
	id.AccessDigest, id.RefreshDigest = "", ""
	id.AccessUntil, id.RefreshUntil = 0, 0
	update(id)
	if _, err := r.store.authenticate(legacy); err != errCredentials {
		t.Fatal("pre-approval PC token accepted")
	}
	pcAction(t, ctx, base, "pc/refresh", legacy, nil, 401, nil)
}

func TestSingleUsePhoneWindow(t *testing.T) {
	ctx, r, base, host, input, desk := setupPC(t)
	input.Role = "phone"
	until := func(linked bool) *time.Time {
		t.Helper()
		var msg controllerPresenceMessage
		if err := wsjson.Read(ctx, desk, &msg); err != nil {
			t.Fatal(err)
		}
		if msg.Type != "phone.presence" || msg.Linked != linked {
			t.Fatalf("expected phone presence, got %+v", msg)
		}
		return msg.AllowUntil
	}
	var allowance struct{ ExpiresAt time.Time }
	pcAction(t, ctx, base, "phone/allow", host.Token, nil, 200, &allowance)
	if deadline := until(false); deadline == nil || !deadline.Equal(allowance.ExpiresAt) {
		t.Fatal("phone authorization window not reported")
	}
	wrong := input
	wrong.PasswordProof = randomSecret(32)
	matchLoginTest(ctx, t, base, "", wrong, 401, "invalid_credentials")
	phone := matchLoginTest(ctx, t, base, "", input, 200, "")
	if until(true) != nil {
		t.Fatal("phone login did not consume the authorization window")
	}
	matchLoginTest(ctx, t, base, "", input, 403, "phone_approval_required")
	pcAction(t, ctx, base, "phone/allow", phone.Token, nil, 403, nil)
	pcAction(t, ctx, base, "phone/allow", host.Token, nil, 200, &allowance)
	until(true)
	pcAction(t, ctx, base, "phone/cancel", host.Token, nil, 204, nil)
	if until(true) != nil {
		t.Fatal("canceled window still available")
	}
	matchLoginTest(ctx, t, base, "", input, 403, "phone_approval_required")
	pcAction(t, ctx, base, "phone/allow", host.Token, nil, 200, &allowance)
	until(true)
	r.sweep(allowance.ExpiresAt)
	if until(true) != nil {
		t.Fatal("expired window still available")
	}
	matchLoginTest(ctx, t, base, "", input, 403, "phone_approval_required")
	pcAction(t, ctx, base, "phone/allow", host.Token, nil, 200, nil)
	restarted := httptest.NewServer(newRelay(r.store).routes())
	defer restarted.Close()
	matchLoginTest(ctx, t, restarted.URL, "", input, 403, "phone_approval_required")
	cell := connectMatched(ctx, t, restarted.URL, phone.Token)
	assertPresence(t, ctx, cell, false, false)
}
