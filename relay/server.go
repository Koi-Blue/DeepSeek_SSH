package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const maxMessage = 2 * 1024 * 1024

type wireMessage struct {
	Type    string `json:"type"`
	ID      string `json:"id,omitempty"`
	PhoneID string `json:"phoneId,omitempty"`
	Box     string `json:"box,omitempty"`
	Ready   *bool  `json:"ready,omitempty"`
	Error   string `json:"error,omitempty"`
}

type presenceMessage struct {
	Type     string     `json:"type"`
	Online   bool       `json:"online"`
	LastSeen *time.Time `json:"lastSeen"`
}

type peer struct {
	identity device
	conn     *websocket.Conn
	queue    chan []byte
	cancel   context.CancelFunc
	window   time.Time
	requests int
	ready    bool
	revoked  bool
}

func (p *peer) enqueue(value any) {
	encoded, err := json.Marshal(value)
	if err != nil {
		p.cancel()
		return
	}
	select {
	case p.queue <- encoded:
	default:
		p.cancel()
	}
}

type requestKey struct{ phoneID, id string }

type pendingRequest struct {
	desktop *peer
	phone   *peer
	until   time.Time
}

type relay struct {
	store         store
	web           *inviteWeb
	authMu        sync.Mutex
	mu            sync.Mutex
	peers         map[string]*peer
	pending       map[requestKey]pendingRequest
	lastSeen      map[string]time.Time
	pairWindow    time.Time
	pairCount     int
	pairSlots     chan struct{}
	disableLegacy bool
}

func newRelay(db store) *relay {
	return &relay{
		store: db, peers: make(map[string]*peer), pending: make(map[requestKey]pendingRequest),
		lastSeen: make(map[string]time.Time), pairSlots: make(chan struct{}, 2),
		disableLegacy: envOr("DSH_RELAY_DISABLE_LEGACY", "0") == "1",
	}
}

func (r *relay) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("POST /v1/pair", r.pair)
	mux.HandleFunc("POST /v1/unpair", r.unpair)
	mux.HandleFunc("GET /v1/socket", r.upgrade)
	mux.HandleFunc("POST /v2/login", r.login)
	mux.HandleFunc("POST /v2/forget", r.forget)
	mux.HandleFunc("GET /v2/socket", r.upgrade)
	if r.web != nil {
		r.web.register(mux)
	}
	return mux
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func (r *relay) pair(w http.ResponseWriter, req *http.Request) {
	if r.disableLegacy {
		writeError(w, http.StatusGone, "legacy_pairing_disabled")
		return
	}
	var input pairInput
	decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || decoder.Decode(new(any)) != io.EOF ||
		!validToken(input.Username, 1, 48) || !validToken(input.Code, 12, 12) ||
		len(input.Password) < 1 || len(input.Password) > 128 ||
		len(input.DeviceName) < 1 || len(input.DeviceName) > 120 {
		writeError(w, http.StatusBadRequest, "invalid_pairing_input")
		return
	}
	if !r.allowPair(w) {
		return
	}
	defer func() { <-r.pairSlots }()
	result, err := r.store.pair(input)
	if errors.Is(err, errCredentials) {
		writeError(w, http.StatusUnauthorized, "invalid_credentials_or_code")
		return
	}
	if err != nil {
		log.Printf("pairing unavailable: %v", err)
		writeError(w, http.StatusServiceUnavailable, "pairing_unavailable")
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (r *relay) authenticate(w http.ResponseWriter, req *http.Request) (device, bool) {
	value, prefix := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	if !prefix || !validToken(value, 43, 43) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return device{}, false
	}
	identity, err := r.store.authenticate(value)
	if errors.Is(err, errCredentials) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return device{}, false
	}
	if err != nil {
		log.Printf("authentication unavailable: %v", err)
		writeError(w, http.StatusServiceUnavailable, "authentication_unavailable")
		return device{}, false
	}
	return identity, true
}

func (r *relay) unpair(w http.ResponseWriter, req *http.Request) {
	r.authMu.Lock()
	defer r.authMu.Unlock()
	identity, ok := r.authenticate(w, req)
	if !ok {
		return
	}
	if identity.Role != "phone" || identity.LinkID != "" || r.disableLegacy {
		writeError(w, http.StatusForbidden, "phone_required")
		return
	}
	if err := r.store.revoke(identity.ID); err != nil && !errors.Is(err, errCredentials) {
		log.Printf("unpair unavailable: %v", err)
		writeError(w, http.StatusServiceUnavailable, "unpair_unavailable")
		return
	}
	r.mu.Lock()
	if phone := r.peers[identity.ID]; phone != nil {
		r.disconnectLocked(phone)
	}
	r.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (r *relay) upgrade(w http.ResponseWriter, req *http.Request) {
	r.authMu.Lock()
	identity, ok := r.authenticate(w, req)
	if !ok {
		r.authMu.Unlock()
		return
	}
	if identity.LinkID == "" && (req.URL.Path == "/v2/socket" || r.disableLegacy) {
		r.authMu.Unlock()
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	conn, err := websocket.Accept(w, req, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		r.authMu.Unlock()
		return
	}
	conn.SetReadLimit(maxMessage)
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	defer conn.CloseNow()
	p := &peer{identity: identity, conn: conn, queue: make(chan []byte, 12), cancel: cancel}
	r.mu.Lock()
	if existing := r.peers[identity.ID]; existing != nil {
		r.disconnectLocked(existing)
	}
	r.peers[identity.ID] = p
	if identity.Role == "phone" {
		p.enqueue(r.presenceLocked(identity.DesktopID))
	}
	if identity.LinkID != "" {
		r.sendPhonePresenceLocked(identity.DesktopID)
	}
	r.mu.Unlock()
	r.authMu.Unlock()
	defer func() {
		r.mu.Lock()
		r.disconnectLocked(p)
		r.mu.Unlock()
	}()
	go p.writeLoop(ctx)
	go p.heartbeat(ctx)
	for {
		kind, data, err := conn.Read(ctx)
		if err != nil || kind != websocket.MessageText {
			return
		}
		var msg wireMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			return
		}
		if !r.process(p, msg) {
			return
		}
	}
}

func (p *peer) writeLoop(ctx context.Context) {
	for {
		select {
		case data := <-p.queue:
			writeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			err := p.conn.Write(writeCtx, websocket.MessageText, data)
			cancel()
			if err != nil {
				p.cancel()
				return
			}
		case <-ctx.Done():
			return
		}
	}
}

func (p *peer) heartbeat(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := p.conn.Ping(pingCtx)
			cancel()
			if err != nil {
				p.cancel()
				return
			}
		case <-ctx.Done():
			return
		}
	}
}

func (r *relay) disconnectLocked(p *peer) {
	if r.peers[p.identity.ID] != p {
		return
	}
	delete(r.peers, p.identity.ID)
	if !p.revoked {
		p.cancel()
	}
	if p.identity.Role == "desktop" {
		if p.ready {
			r.lastSeen[p.identity.DesktopID] = time.Now().UTC()
		}
		r.broadcastPresenceLocked(p.identity.DesktopID)
		r.failDesktopRequestsLocked(p)
	} else {
		for key, pending := range r.pending {
			if pending.phone == p {
				delete(r.pending, key)
			}
		}
		if p.identity.LinkID != "" && !p.revoked {
			r.sendPhonePresenceLocked(p.identity.DesktopID)
		}
	}
}

func (r *relay) presenceLocked(desktopID string) presenceMessage {
	desk := r.peers[desktopID]
	result := presenceMessage{Type: "presence", Online: desk != nil && desk.ready}
	if last, found := r.lastSeen[desktopID]; found {
		result.LastSeen = &last
	}
	return result
}

func (r *relay) broadcastPresenceLocked(desktopID string) {
	msg := r.presenceLocked(desktopID)
	for _, phone := range r.peers {
		if phone.identity.Role == "phone" && phone.identity.DesktopID == desktopID {
			phone.enqueue(msg)
		}
	}
}

func (r *relay) failDesktopRequestsLocked(p *peer) {
	for key, pending := range r.pending {
		if pending.desktop == p {
			delete(r.pending, key)
			pending.phone.enqueue(wireMessage{Type: "error", ID: key.id, Error: "desktop_disconnected"})
		}
	}
}

func (r *relay) process(p *peer, msg wireMessage) bool {
	now := time.Now().UTC()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.peers[p.identity.ID] != p {
		return p.revoked
	}
	if now.Sub(p.window) >= 10*time.Second {
		p.window, p.requests = now, 0
	}
	p.requests++
	if p.requests > 80 {
		return false
	}
	if p.identity.Role == "phone" {
		return r.phoneRequestLocked(p, msg, now)
	}
	return r.desktopMessageLocked(p, msg, now)
}

func (r *relay) phoneRequestLocked(phone *peer, msg wireMessage, now time.Time) bool {
	if msg.Type != "request" || !validToken(msg.ID, 1, 100) || !validToken(msg.Box, 38, maxMessage-1024) {
		return false
	}
	desk := r.peers[phone.identity.DesktopID]
	if desk == nil || !desk.ready {
		phone.enqueue(wireMessage{Type: "error", ID: msg.ID, Error: "desktop_offline"})
		return true
	}
	key := requestKey{phone.identity.ID, msg.ID}
	if _, exists := r.pending[key]; exists {
		phone.enqueue(wireMessage{Type: "error", ID: msg.ID, Error: "duplicate_pending_request"})
		return true
	}
	inFlight := 0
	for id := range r.pending {
		if id.phoneID == phone.identity.ID {
			inFlight++
		}
	}
	if inFlight >= 6 || len(r.pending) >= 80 {
		phone.enqueue(wireMessage{Type: "error", ID: msg.ID, Error: "too_many_pending_requests"})
		return true
	}
	r.pending[key] = pendingRequest{desktop: desk, phone: phone, until: now.Add(75 * time.Second)}
	desk.enqueue(wireMessage{Type: "request", ID: msg.ID, PhoneID: phone.identity.ID, Box: msg.Box})
	return true
}

func (r *relay) desktopMessageLocked(desk *peer, msg wireMessage, now time.Time) bool {
	switch msg.Type {
	case "desktop.status":
		if msg.Ready == nil {
			return false
		}
		wasReady := desk.ready
		desk.ready = *msg.Ready
		if desk.ready || wasReady {
			r.lastSeen[desk.identity.ID] = now
		}
		if desk.ready != wasReady {
			r.broadcastPresenceLocked(desk.identity.ID)
			if !desk.ready {
				r.failDesktopRequestsLocked(desk)
			}
		}
	case "response":
		if !validToken(msg.ID, 1, 100) || !validToken(msg.PhoneID, 1, 100) || !validToken(msg.Box, 38, maxMessage-1024) {
			return false
		}
		key := requestKey{msg.PhoneID, msg.ID}
		request, exists := r.pending[key]
		if exists && request.desktop == desk {
			delete(r.pending, key)
			request.phone.enqueue(wireMessage{Type: "response", ID: msg.ID, Box: msg.Box})
		}
	case "event":
		if !validToken(msg.PhoneID, 1, 100) || !validToken(msg.Box, 38, maxMessage-1024) {
			return false
		}
		phone := r.peers[msg.PhoneID]
		if phone != nil && phone.identity.Role == "phone" && phone.identity.DesktopID == desk.identity.ID {
			phone.enqueue(wireMessage{Type: "event", Box: msg.Box})
		}
	default:
		return false
	}
	return true
}

func (r *relay) maintain(ctx context.Context) {
	ticker := time.NewTicker(4 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			r.sweep(now)
		}
	}
}

func (r *relay) sweep(now time.Time) {
	// Copy the peer set before reading storage so concurrent upgrades are not
	// disconnected by a snapshot taken before their pairing completed.
	r.mu.Lock()
	snapshot := make([]*peer, 0, len(r.peers))
	for _, p := range r.peers {
		snapshot = append(snapshot, p)
	}
	r.mu.Unlock()
	if len(snapshot) > 0 {
		var devices map[string]device
		err := r.store.access(false, func(current *state) error {
			devices = current.Devices
			return nil
		})
		r.mu.Lock()
		for _, p := range snapshot {
			if err == nil && devices[p.identity.ID] != p.identity && p.identity.LinkID != "" {
				r.revokePeerLocked(p)
			} else if err != nil || devices[p.identity.ID] != p.identity {
				r.disconnectLocked(p)
			}
		}
		r.mu.Unlock()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for key, pending := range r.pending {
		if !pending.until.After(now) {
			delete(r.pending, key)
			pending.phone.enqueue(wireMessage{Type: "error", ID: key.id, Error: "request_timed_out"})
		}
	}
}
