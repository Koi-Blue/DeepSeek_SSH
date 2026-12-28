package main

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"time"

	"github.com/coder/websocket"
)

const (
	pcRequestTTL       = 3 * time.Minute
	pcAccessTTL        = 15 * time.Minute
	pcRefreshTTL       = 90 * 24 * time.Hour
	closeAccessExpired = websocket.StatusCode(4403)
)

type pcApproval struct {
	Type       string    `json:"type"`
	RequestID  string    `json:"requestId"`
	DeviceName string    `json:"deviceName"`
	Code       string    `json:"code"`
	ExpiresAt  time.Time `json:"expiresAt"`
}

// Requests exist only in memory under r.mu. Only the applicant gets the
// ticket. The six-digit comparison code is never a credential.
type pcRequest struct {
	pcApproval
	linkID       string
	ticketDigest string
	approved     bool
}

type pcTicket struct {
	Ticket    string    `json:"ticket"`
	RequestID string    `json:"requestId"`
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
	DesktopID string    `json:"desktopId"`
}

type pcCredentials struct {
	Token        string    `json:"token"`
	RefreshToken string    `json:"refreshToken,omitempty"`
	ExpiresAt    time.Time `json:"expiresAt"`
	DesktopID    string    `json:"desktopId"`
}

func (r *relay) requestPC(w http.ResponseWriter, input matchInput) {
	var link matchedLink
	err := r.store.access(false, func(current *state) error {
		link = current.Links[input.ID]
		return nil
	})
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "login_unavailable")
		return
	}
	if link.ID == "" {
		writeError(w, http.StatusNotFound, "desktop_not_registered")
		return
	}
	if !sameSecret(passwordHash(input.PasswordProof, link.PasswordSalt), link.PasswordHash) {
		writeError(w, http.StatusUnauthorized, "invalid_credentials")
		return
	}
	code, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "login_unavailable")
		return
	}
	r.mu.Lock()
	desk := r.peers[link.DesktopID]
	if desk == nil || !desk.ready || !desk.pcApproval || !link.contains(desk.identity) {
		r.mu.Unlock()
		writeError(w, http.StatusConflict, "desktop_offline")
		return
	}
	now := time.Now().UTC()
	if old := r.pcRequests[link.DesktopID]; old != nil && old.ExpiresAt.After(now) {
		r.mu.Unlock()
		writeError(w, http.StatusConflict, "pc_pending")
		return
	}
	ticket := randomSecret(32)
	approval := pcApproval{
		Type: "pc.approval", RequestID: randomSecret(15), DeviceName: input.DeviceName,
		Code: fmt.Sprintf("%06d", code), ExpiresAt: now.Add(pcRequestTTL).Truncate(time.Millisecond),
	}
	r.pcRequests[link.DesktopID] = &pcRequest{pcApproval: approval, linkID: link.ID, ticketDigest: getDigest(ticket)}
	desk.enqueue(approval)
	r.mu.Unlock()
	writeJSON(w, http.StatusAccepted, pcTicket{ticket, approval.RequestID, approval.Code, approval.ExpiresAt, link.DesktopID})
}

func (r *relay) clearApprovalLocked(desktopID string) {
	if desk := r.peers[desktopID]; desk != nil {
		desk.enqueue(map[string]string{"type": "pc.approval", "requestId": ""})
	}
}

func (r *relay) removePCRequestLocked(desktopID string) {
	if pending := r.pcRequests[desktopID]; pending != nil && !pending.approved {
		r.clearApprovalLocked(desktopID)
	}
	delete(r.pcRequests, desktopID)
}

func decodePCAction(w http.ResponseWriter, req *http.Request, dest any) bool {
	if _, ok := bearer(w, req); !ok {
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096))
	decoder.DisallowUnknownFields()
	if decoder.Decode(dest) != nil || decoder.Decode(new(any)) != io.EOF {
		writeError(w, http.StatusBadRequest, "invalid_input")
		return false
	}
	return true
}

func (r *relay) authorizedHost(w http.ResponseWriter, req *http.Request) (device, bool) {
	host, ok := r.authenticate(w, req)
	if ok && (host.Role != "desktop" || host.LinkID == "") {
		writeError(w, http.StatusForbidden, "desktop_required")
		return device{}, false
	}
	return host, ok
}

func (r *relay) pcDecision(w http.ResponseWriter, req *http.Request) {
	var input struct {
		RequestID string `json:"requestId"`
		Decision  string `json:"decision"`
	}
	if !decodePCAction(w, req, &input) {
		return
	}
	r.authMu.Lock()
	defer r.authMu.Unlock()
	host, ok := r.authorizedHost(w, req)
	if !ok {
		return
	}
	if !validToken(input.RequestID, 20, 20) || (input.Decision != "approve" && input.Decision != "reject") {
		writeError(w, http.StatusBadRequest, "invalid_input")
		return
	}
	r.mu.Lock()
	pending := r.pcRequests[host.ID]
	if pending == nil || pending.approved || pending.RequestID != input.RequestID || !pending.ExpiresAt.After(time.Now()) {
		r.mu.Unlock()
		writeError(w, http.StatusGone, "pc_request_gone")
		return
	}
	if input.Decision == "approve" {
		pending.approved = true
		r.clearApprovalLocked(host.ID)
	} else {
		r.removePCRequestLocked(host.ID)
	}
	r.mu.Unlock()
	noContent(w)
}

func noContent(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNoContent)
}

func (r *relay) pcCancel(w http.ResponseWriter, req *http.Request) {
	r.usePCTicket(w, req, true)
}

func (r *relay) pcClaim(w http.ResponseWriter, req *http.Request) {
	r.usePCTicket(w, req, false)
}

func (r *relay) usePCTicket(w http.ResponseWriter, req *http.Request, cancel bool) {
	ticket, ok := bearer(w, req)
	if !ok {
		return
	}
	digest := getDigest(ticket)
	r.authMu.Lock()
	defer r.authMu.Unlock()
	r.mu.Lock()
	var desktopID string
	var pending *pcRequest
	for id, request := range r.pcRequests {
		if sameSecret(request.ticketDigest, digest) {
			desktopID, pending = id, request
			break
		}
	}
	switch {
	case pending == nil || !pending.ExpiresAt.After(time.Now()):
		r.removePCRequestLocked(desktopID)
		r.mu.Unlock()
		writeError(w, http.StatusGone, "pc_request_gone")
	case cancel:
		r.removePCRequestLocked(desktopID)
		r.mu.Unlock()
		noContent(w)
	case !pending.approved:
		r.mu.Unlock()
		writeJSON(w, http.StatusAccepted, map[string]string{"status": "pending"})
	default:
		credentials, oldID, err := r.store.claimPC(desktopID, pending)
		if err == nil || errors.Is(err, errCredentials) {
			delete(r.pcRequests, desktopID)
		}
		if err == nil {
			if old := r.peers[oldID]; old != nil {
				r.revokePeerLocked(old)
			}
			r.sendControllerPresenceLocked(desktopID, "pc")
		}
		r.mu.Unlock()
		if errors.Is(err, errCredentials) {
			writeError(w, http.StatusGone, "pc_request_gone")
		} else if err != nil {
			writeError(w, http.StatusServiceUnavailable, "claim_unavailable")
		} else {
			writeJSON(w, http.StatusOK, credentials)
		}
	}
}
