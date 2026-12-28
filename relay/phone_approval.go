package main

import (
	"net/http"
	"time"
)

// A host upgraded to explicit PC approval must also gate new phone logins.
// Persist only the opt-in, never a temporary permission or comparison code.
func (s store) enableApproval(host device) error {
	return s.access(true, func(current *state) error {
		link := current.Links[host.LinkID]
		if host.Role != "desktop" || !link.contains(host) || current.Devices[host.ID] != host {
			return errCredentials
		}
		link.ApprovalRequired = true
		current.Links[link.ID] = link
		return nil
	})
}

type phoneWindow struct {
	desktopID string
	until     time.Time
}

func (r *relay) phoneAllow(w http.ResponseWriter, req *http.Request) {
	r.changePhoneWindow(w, req, true)
}

func (r *relay) phoneCancel(w http.ResponseWriter, req *http.Request) {
	r.changePhoneWindow(w, req, false)
}

func (r *relay) changePhoneWindow(w http.ResponseWriter, req *http.Request, allow bool) {
	r.authMu.Lock()
	defer r.authMu.Unlock()
	host, ok := r.authorizedHost(w, req)
	if !ok {
		return
	}
	if err := r.store.enableApproval(host); err != nil {
		writeError(w, http.StatusServiceUnavailable, "approval_unavailable")
		return
	}
	r.mu.Lock()
	until := time.Now().UTC().Add(pcRequestTTL).Truncate(time.Millisecond)
	if allow {
		r.phoneWindows[host.LinkID] = phoneWindow{host.ID, until}
	} else {
		delete(r.phoneWindows, host.LinkID)
	}
	r.sendControllerPresenceLocked(host.ID, "phone")
	r.mu.Unlock()
	if allow {
		writeJSON(w, http.StatusOK, map[string]time.Time{"expiresAt": until})
	} else {
		noContent(w)
	}
}
