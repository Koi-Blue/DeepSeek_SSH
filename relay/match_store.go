package main

import (
	"encoding/base64"
	"errors"
)

var (
	errDesktopNotRegistered = errors.New("desktop not registered")
	errDesktopAlreadyLinked = errors.New("desktop already linked")
)

type matchedLink struct {
	ID           string `json:"id"`
	OwnerID      string `json:"ownerId"`
	PasswordSalt string `json:"salt"`
	PasswordHash string `json:"passwordHash"`
	DesktopID    string `json:"desktopId"`
	PhoneID      string `json:"phoneId,omitempty"`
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
	var old device
	var result pairResult
	var observed matchedLink
	if err := s.access(false, func(current *state) error {
		observed = current.Links[input.ID]
		return nil
	}); err != nil {
		return result, old, err
	}
	if observed.ID == "" && input.Role == "phone" {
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
		// A concurrent phone login can rotate a token but never those fields.
		if link.DesktopID != observed.DesktopID {
			if link.ID == "" && input.Role == "phone" {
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
		deviceID := link.DesktopID
		if input.Role == "phone" {
			if link.PhoneID == "" {
				link.PhoneID = randomSecret(15)
			}
			deviceID = link.PhoneID
		}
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
	removed := []device{current.Devices[link.DesktopID], current.Devices[link.PhoneID]}
	delete(current.Links, link.ID)
	delete(current.Devices, link.DesktopID)
	delete(current.Devices, link.PhoneID)
	return removed
}

func (s store) forgetLink(identity device) ([]device, error) {
	var removed []device
	err := s.access(true, func(current *state) error {
		if identity.LinkID == "" || current.Devices[identity.ID] != identity {
			return errCredentials
		}
		link, exists := current.Links[identity.LinkID]
		if !exists {
			return errCredentials
		}
		removed = current.deleteLink(link)
		return nil
	})
	return removed, err
}
