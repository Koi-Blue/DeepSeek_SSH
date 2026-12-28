package main

import (
	"errors"
	"net/http"
	"time"
)

func issuePCAccess(pc *device, now time.Time) pcCredentials {
	token := randomSecret(32)
	pc.AccessDigest = getDigest(token)
	pc.AccessUntil = now.Add(pcAccessTTL).Unix()
	pc.RefreshUntil = now.Add(pcRefreshTTL).Unix()
	return pcCredentials{Token: token, DesktopID: pc.DesktopID, ExpiresAt: time.Unix(pc.AccessUntil, 0).UTC()}
}

// Issuing a grant only at claim time prevents an unanswered, rejected, or
// abandoned request from evicting the currently authorized PC.
func (s store) claimPC(desktopID string, pending *pcRequest) (pcCredentials, string, error) {
	var result pcCredentials
	var oldID string
	err := s.access(true, func(current *state) error {
		link := current.Links[pending.linkID]
		now := time.Now().UTC()
		if link.DesktopID != desktopID || !link.contains(current.Devices[desktopID]) ||
			!pending.approved || !pending.ExpiresAt.After(now) {
			return errCredentials
		}
		oldID = link.PCID
		delete(current.Devices, oldID)
		refresh := randomSecret(32)
		pc := device{
			ID: randomSecret(15), LinkID: link.ID, DesktopID: desktopID, Username: current.Devices[desktopID].Username,
			Name: pending.DeviceName, Role: "pc", RefreshDigest: getDigest(refresh),
		}
		result = issuePCAccess(&pc, now)
		result.RefreshToken = refresh
		link.PCID = pc.ID
		current.Links[link.ID] = link
		current.Devices[pc.ID] = pc
		return nil
	})
	return result, oldID, err
}

func (r *relay) pcRefresh(w http.ResponseWriter, req *http.Request) {
	refresh, ok := bearer(w, req)
	if !ok {
		return
	}
	r.authMu.Lock()
	defer r.authMu.Unlock()
	digest := getDigest(refresh)
	var credentials pcCredentials
	err := r.store.access(true, func(current *state) error {
		now := time.Now().UTC()
		for _, pc := range current.Devices {
			if pc.Role == "pc" && sameSecret(pc.RefreshDigest, digest) &&
				current.Links[pc.LinkID].contains(pc) && pc.RefreshUntil > now.Unix() {
				credentials = issuePCAccess(&pc, now)
				current.Devices[pc.ID] = pc
				return nil
			}
		}
		return errCredentials
	})
	if errors.Is(err, errCredentials) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
	} else if err != nil {
		writeError(w, http.StatusServiceUnavailable, "refresh_unavailable")
	} else {
		writeJSON(w, http.StatusOK, credentials)
	}
}

func (r *relay) pcRevoke(w http.ResponseWriter, req *http.Request) {
	var input struct {
		PCID string `json:"pcId"`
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
	if !validToken(input.PCID, 20, 20) {
		writeError(w, http.StatusBadRequest, "invalid_input")
		return
	}
	err := r.store.access(true, func(current *state) error {
		link := current.Links[host.LinkID]
		if !link.contains(host) || current.Devices[host.ID] != host || link.PCID != input.PCID {
			return errCredentials
		}
		delete(current.Devices, input.PCID)
		link.PCID = ""
		current.Links[link.ID] = link
		return nil
	})
	if errors.Is(err, errCredentials) {
		writeError(w, http.StatusConflict, "pc_changed")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "revoke_unavailable")
		return
	}
	r.mu.Lock()
	if old := r.peers[input.PCID]; old != nil {
		r.revokePeerLocked(old)
	}
	r.sendControllerPresenceLocked(host.ID, "pc")
	r.mu.Unlock()
	noContent(w)
}

func (r *relay) expirePCLocked(p *peer) {
	if r.peers[p.identity.ID] == p {
		r.closePeerLocked(p, closeAccessExpired, "access expired")
		r.sendControllerPresenceLocked(p.identity.DesktopID, "pc")
	}
}
