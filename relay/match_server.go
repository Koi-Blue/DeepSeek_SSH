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

type phonePresenceMessage struct {
	Type   string `json:"type"`
	Linked bool   `json:"linked"`
	Online bool   `json:"online"`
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
	var input matchInput
	decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF ||
		(input.Role != "desktop" && input.Role != "phone") || !validMatchID(input.ID) ||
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
	result, replaced, err := r.store.link(input, owner)
	switch {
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
	if old := r.peers[replaced.ID]; old != nil {
		r.revokePeerLocked(old)
	}
	r.sendPhonePresenceLocked(result.DesktopID)
	r.mu.Unlock()
	writeJSON(w, http.StatusOK, result)
}

func (r *relay) forget(w http.ResponseWriter, req *http.Request) {
	r.authMu.Lock()
	defer r.authMu.Unlock()
	identity, ok := r.authenticate(w, req)
	if !ok {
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
	// Remove the phone first so it receives only the revoked close, rather
	// than a transient offline event when the desktop socket also closes.
	for i := len(removed) - 1; i >= 0; i-- {
		if old := r.peers[removed[i].ID]; old != nil {
			r.revokePeerLocked(old)
		}
	}
	delete(r.lastSeen, identity.DesktopID)
	r.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (r *relay) revokePeerLocked(p *peer) {
	if r.peers[p.identity.ID] != p {
		return
	}
	p.revoked = true
	r.disconnectLocked(p)
	go func() {
		defer p.cancel()
		_ = p.conn.Close(closeRevoked, "authorization revoked")
	}()
}

func (r *relay) sendPhonePresenceLocked(desktopID string) {
	desk := r.peers[desktopID]
	if desk == nil || desk.identity.LinkID == "" {
		return
	}
	var phoneID string
	err := r.store.access(false, func(current *state) error {
		link := current.Links[desk.identity.LinkID]
		if link.DesktopID == desktopID && current.Devices[link.PhoneID].LinkID == link.ID {
			phoneID = link.PhoneID
		}
		return nil
	})
	if err != nil {
		return
	}
	desk.enqueue(phonePresenceMessage{
		Type: "phone.presence", Linked: phoneID != "", Online: phoneID != "" && r.peers[phoneID] != nil,
	})
}
