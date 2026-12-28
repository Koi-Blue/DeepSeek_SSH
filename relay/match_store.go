package main

import (
	"encoding/base64"
	"errors"
	"time"
)

var (
	errDesktopNotRegistered = errors.New("desktop not registered")
	errDesktopAlreadyLinked = errors.New("desktop already linked")
	errPhoneApproval        = errors.New("phone approval required")
)

type matchedLink struct {
	ID               string `json:"id"`
	OwnerID          string `json:"ownerId"`
	PasswordSalt     string `json:"salt"`
	PasswordHash     string `json:"passwordHash"`
	DesktopID        string `json:"desktopId"`
	PhoneID          string `json:"phoneId,omitempty"`
	PCID             string `json:"pcId,omitempty"`
	ApprovalRequired bool   `json:"approvalRequired,omitempty"`
}

func isController(role string) bool {
	return role == "phone" || role == "pc"
}

// A relay predating PC support can drop pcId when rewriting state while
// retaining the PC device record. A detached record must not grant access.
func (link matchedLink) contains(d device) bool {
	if link.ID == "" || d.ID == "" || link.ID != d.LinkID || link.DesktopID != d.DesktopID {
		return false
	}
	switch d.Role {
	case "desktop":
		return d.ID == link.DesktopID
	case "phone":
		return d.ID == link.PhoneID
	case "pc":
		return d.ID == link.PCID
	default:
		return false
	}
}

type matchInput struct {
	Role          string `json:"role"`
	ID            string `json:"id"`
	PasswordProof string `json:"passwordProof"`
	DeviceName    string `json:"deviceName"`
}

func validMatchID(id string) bool {
	if !validToken(id, 3, 64) || id[0] == '.' || id[0] == '-' || id[0] == '_' {
		return false
	}
	for _, ch := range id {
		if ch >= 'A' && ch <= 'Z' {
			return false
		}
	}
	return true
}

func validMatchProof(proof string) bool {
	if len(proof) != 43 {
		return false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(proof)
	return err == nil && len(raw) == 32
}

func (s store) link(input matchInput, owner device) (pairResult, device, error) {
	return s.linkWithApproval(input, owner, phoneWindow{}, false)
}

func (s store) linkWithApproval(input matchInput, owner device, window phoneWindow, protect bool) (pairResult, device, error) {
	var old device
	var result pairResult
	// PC authorization is issued exclusively by claimPC after a host decision.
	if input.Role != "desktop" && input.Role != "phone" {
		return result, old, errCredentials
	}
	var observed matchedLink
	if err := s.access(false, func(current *state) error {
		observed = current.Links[input.ID]
		return nil
	}); err != nil {
		return result, old, err
	}
	if observed.ID == "" && isController(input.Role) {
		return result, old, errDesktopNotRegistered
	}
	if observed.ID != "" && input.Role == "desktop" && observed.OwnerID != owner.ID {
		return result, old, errDesktopAlreadyLinked
	}
	salt := observed.PasswordSalt
	if salt == "" {
		salt = randomSecret(16)
	}
	hash := passwordHash(input.PasswordProof, salt)
	if observed.ID != "" && !sameSecret(hash, observed.PasswordHash) {
		return result, old, errCredentials
	}

	err := s.access(true, func(current *state) error {
		link := current.Links[input.ID]
		if input.Role == "desktop" {
			if owner.ID == "" || owner.Role != "desktop" || owner.LinkID != "" || current.Devices[owner.ID] != owner {
				return errCredentials
			}
			for _, exists := range current.Links {
				if exists.OwnerID == owner.ID && exists.ID != input.ID {
					return errDesktopAlreadyLinked
				}
			}
		}
		// The hash was calculated outside the file lock. Only allow changing
		// device records for the same link generation that was authenticated.
		// A concurrent controller login can rotate a token but never those fields.
		if link.DesktopID != observed.DesktopID {
			if link.ID == "" && isController(input.Role) {
				return errDesktopNotRegistered
			}
			if link.ID != "" && input.Role == "desktop" && link.OwnerID != owner.ID {
				return errDesktopAlreadyLinked
			}
			return errCredentials
		}
		if link.ID == "" {
			if input.Role != "desktop" {
				return errDesktopNotRegistered
			}
			link = matchedLink{
				ID: input.ID, OwnerID: owner.ID, PasswordSalt: salt, PasswordHash: hash,
				DesktopID: randomSecret(15),
			}
		}
		slot := &link.DesktopID
		if input.Role == "desktop" && protect {
			link.ApprovalRequired = true
		}
		if input.Role == "phone" {
			if link.ApprovalRequired && (window.desktopID != link.DesktopID || !window.until.After(time.Now())) {
				return errPhoneApproval
			}
			slot = &link.PhoneID
		}
		if *slot == "" {
			*slot = randomSecret(15)
		}
		deviceID := *slot
		old = current.Devices[deviceID]
		result = pairResult{Token: randomSecret(32), DesktopID: link.DesktopID}
		current.Devices[deviceID] = device{
			ID: deviceID, DesktopID: link.DesktopID, Username: current.Devices[link.OwnerID].Username,
			Role: input.Role, Name: input.DeviceName, TokenDigest: getDigest(result.Token), LinkID: link.ID,
		}
		current.Links[link.ID] = link
		return nil
	})
	return result, old, err
}

func (current *state) deleteLink(link matchedLink) []device {
	var removed []device
	for _, id := range []string{link.DesktopID, link.PhoneID, link.PCID} {
		if id != "" {
			removed = append(removed, current.Devices[id])
			delete(current.Devices, id)
		}
	}
	delete(current.Links, link.ID)
	return removed
}

func (s store) logoutPC(identity device) error {
	return s.access(true, func(current *state) error {
		link := current.Links[identity.LinkID]
		if identity.Role != "pc" || !link.contains(identity) || current.Devices[identity.ID] != identity {
			return errCredentials
		}
		delete(current.Devices, identity.ID)
		link.PCID = ""
		current.Links[link.ID] = link
		return nil
	})
}

func (s store) forgetLink(identity device) ([]device, error) {
	var removed []device
	err := s.access(true, func(current *state) error {
		link := current.Links[identity.LinkID]
		if identity.Role == "pc" || !link.contains(identity) || current.Devices[identity.ID] != identity {
			return errCredentials
		}
		removed = current.deleteLink(link)
		return nil
	})
	return removed, err
}
