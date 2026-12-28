package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"time"

	"github.com/coder/websocket"
)

const closeRevoked = websocket.StatusCode(4401)

type controllerPresenceMessage struct {
	Type       string     `json:"type"`
	Linked     bool       `json:"linked"`
	Online     bool       `json:"online"`
	PCID       string     `json:"pcId,omitempty"`
	DeviceName string     `json:"deviceName,omitempty"`
	AllowUntil *time.Time `json:"allowUntil,omitempty"`
}

func (r *relay) allowPair(w http.ResponseWriter) bool {
	r.mu.Lock()
	if time.Since(r.pairWindow) >= time.Minute {
		r.pairWindow, r.pairCount = time.Now(), 0
	}
	if r.pairCount >= 18 {
		r.mu.Unlock()
		writeError(w, http.StatusTooManyRequests, "pairing_rate_limited")
		return false
	}
	r.pairCount++
	r.mu.Unlock()
	select {
	case r.pairSlots <- struct{}{}:
		return true
	default:
		writeError(w, http.StatusTooManyRequests, "pairing_rate_limited")
		return false
	}
}

func (r *relay) login(w http.ResponseWriter, req *http.Request) {
	var body struct {
		matchInput
		ApprovalRequired bool `json:"approvalRequired"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096))
	decoder.DisallowUnknownFields()
	err := decoder.Decode(&body)
	input := body.matchInput
	if err != nil || decoder.Decode(new(any)) != io.EOF ||
		(input.Role != "desktop" && !isController(input.Role)) || !validMatchID(input.ID) ||
		!validMatchProof(input.PasswordProof) || len(input.DeviceName) < 1 || len(input.DeviceName) > 120 {
		writeError(w, http.StatusBadRequest, "invalid_login_input")
		return
	}
	var owner device
	if input.Role == "desktop" {
		identity, ok := r.authenticate(w, req)
		if !ok {
			return
		}
		if identity.Role != "desktop" || identity.LinkID != "" {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		owner = identity
	}
	if !r.allowPair(w) {
		return
	}
	defer func() { <-r.pairSlots }()

	r.authMu.Lock()
	defer r.authMu.Unlock()
	if input.Role == "pc" {
		r.requestPC(w, input)
		return
	}
	r.mu.Lock()
	window := r.phoneWindows[input.ID]
	r.mu.Unlock()
	result, replaced, err := r.store.linkWithApproval(input, owner, window, req.Header.Get("X-DSH-PC-Approval") == "1")
	switch {
	case errors.Is(err, errPhoneApproval):
		writeError(w, http.StatusForbidden, "phone_approval_required")
		return
	case errors.Is(err, errCredentials):
		writeError(w, http.StatusUnauthorized, "invalid_credentials")
		return
	case errors.Is(err, errDesktopNotRegistered):
		writeError(w, http.StatusNotFound, "desktop_not_registered")
		return
	case errors.Is(err, errDesktopAlreadyLinked):
		writeError(w, http.StatusConflict, "desktop_already_linked")
		return
	case err != nil:
		log.Printf("matching login unavailable: %v", err)
		writeError(w, http.StatusServiceUnavailable, "login_unavailable")
		return
	}
	r.mu.Lock()
	if input.Role == "phone" {
		delete(r.phoneWindows, input.ID)
	}
	if old := r.peers[replaced.ID]; old != nil {
		r.revokePeerLocked(old)
	}
	r.sendControllerPresenceLocked(result.DesktopID, input.Role)
	r.mu.Unlock()
	writeJSON(w, http.StatusOK, result)
}

func (r *relay) logout(w http.ResponseWriter, req *http.Request) {
	r.authMu.Lock()
	defer r.authMu.Unlock()
	identity, ok := r.authenticateDevice(w, req, true)
	if !ok {
		return
	}
	if identity.Role != "pc" {
		writeError(w, http.StatusForbidden, "pc_required")
		return
	}
	if err := r.store.logoutPC(identity); errors.Is(err, errCredentials) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	} else if err != nil {
		log.Printf("logout unavailable: %v", err)
		writeError(w, http.StatusServiceUnavailable, "logout_unavailable")
		return
	}
	r.mu.Lock()
	if old := r.peers[identity.ID]; old != nil {
		r.revokePeerLocked(old)
	}
	r.sendControllerPresenceLocked(identity.DesktopID, identity.Role)
	r.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (r *relay) forget(w http.ResponseWriter, req *http.Request) {
	r.authMu.Lock()
	defer r.authMu.Unlock()
	identity, ok := r.authenticate(w, req)
	if !ok {
		return
	}
	if identity.Role == "pc" {
		writeError(w, http.StatusForbidden, "pc_forbidden")
		return
	}
	removed, err := r.store.forgetLink(identity)
	if errors.Is(err, errCredentials) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if err != nil {
		log.Printf("forget unavailable: %v", err)
		writeError(w, http.StatusServiceUnavailable, "forget_unavailable")
		return
	}
	r.mu.Lock()
	// Remove controllers first so they receive only the revoked close, rather
	// than a transient offline event when the desktop socket also closes.
	for i := len(removed) - 1; i >= 0; i-- {
		if old := r.peers[removed[i].ID]; old != nil {
			r.revokePeerLocked(old)
		}
	}
	delete(r.lastSeen, identity.DesktopID)
	delete(r.pcRequests, identity.DesktopID)
	delete(r.phoneWindows, identity.LinkID)
	r.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (r *relay) revokePeerLocked(p *peer) {
	r.closePeerLocked(p, closeRevoked, "authorization revoked")
}

func (r *relay) closePeerLocked(p *peer, code websocket.StatusCode, reason string) {
	if r.peers[p.identity.ID] != p {
		return
	}
	p.revoked = true
	r.disconnectLocked(p)
	go func() {
		defer p.cancel()
		_ = p.conn.Close(code, reason)
	}()
}

func (r *relay) sendControllerPresenceLocked(desktopID, changedRole string) {
	desk := r.peers[desktopID]
	if desk == nil || desk.identity.LinkID == "" {
		return
	}
	var link matchedLink
	var pc device
	err := r.store.access(false, func(current *state) error {
		link = current.Links[desk.identity.LinkID]
		if !link.contains(current.Devices[link.PhoneID]) {
			link.PhoneID = ""
		}
		pc = current.Devices[link.PCID]
		if !link.contains(pc) || pc.RefreshDigest == "" || pc.RefreshUntil <= time.Now().Unix() {
			link.PCID = ""
		}
		return nil
	})
	if err != nil || link.DesktopID != desktopID {
		return
	}
	send := func(role, id string) {
		msg := controllerPresenceMessage{
			Type: role + ".presence", Linked: id != "", Online: id != "" && r.peers[id] != nil,
		}
		if role == "pc" && id != "" {
			msg.PCID, msg.DeviceName = id, pc.Name
		}
		if window := r.phoneWindows[link.ID]; role == "phone" && window.desktopID == desktopID && window.until.After(time.Now()) {
			msg.AllowUntil = &window.until
		}
		desk.enqueue(msg)
	}
	// Preserve the original phone-only stream when no PC has been linked.
	if changedRole == "desktop" || changedRole == "phone" {
		send("phone", link.PhoneID)
	}
	if changedRole == "pc" || (changedRole == "desktop" && link.PCID != "") {
		send("pc", link.PCID)
	}
}
