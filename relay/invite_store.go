package main

import (
	"errors"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

var (
	errInvalidDesktopInvite     = errors.New("invalid desktop invitation")
	errDesktopInviteSettings    = errors.New("invalid desktop invitation settings")
	errDesktopInviteUnavailable = errors.New("desktop invitation unavailable")
	errDesktopInviteLimit       = errors.New("desktop invitation storage limit reached")
	errDesktopInviteKnownClaim  = errors.New("desktop invitation claim already fulfilled")
)

const (
	maxDesktopInvites    = 500
	maxDesktopInviteUses = 50
)

type desktopInvite struct {
	ID           string            `json:"id"`
	Label        string            `json:"label"`
	SecretDigest string            `json:"secretDigest"`
	SealedSecret string            `json:"sealedSecret,omitempty"`
	CreatedAt    time.Time         `json:"createdAt"`
	ExpiresAt    time.Time         `json:"expiresAt"`
	Limit        int               `json:"limit"`
	Redeemed     int               `json:"redeemed"`
	Closed       bool              `json:"closed,omitempty"`
	Claims       map[string]string `json:"claims,omitempty"`
}

func validDesktopInviteLabel(label string) bool {
	return label != "" && utf8.ValidString(label) && utf8.RuneCountInString(label) <= 80 &&
		!strings.ContainsFunc(label, unicode.IsControl)
}

func (s store) createDesktopInvite(label string, lifetime time.Duration, limit int, seal func(id, secret string) (string, error)) (desktopInvite, string, error) {
	label = strings.TrimSpace(label)
	if !validDesktopInviteLabel(label) || lifetime < time.Minute || lifetime > 30*24*time.Hour ||
		limit < 1 || limit > maxDesktopInviteUses {
		return desktopInvite{}, "", errInvalidDesktopInvite
	}
	secret := randomSecret(32)
	invite := desktopInvite{
		ID: randomSecret(15), Label: label, SecretDigest: getDigest(secret), Limit: limit,
	}
	if seal != nil {
		sealed, err := seal(invite.ID, secret)
		if err != nil {
			return desktopInvite{}, "", err
		}
		invite.SealedSecret = sealed
	}
	err := s.access(true, func(current *state) error {
		invite.CreatedAt = time.Now().UTC()
		invite.ExpiresAt = invite.CreatedAt.Add(lifetime)
		if current.DesktopInvites == nil {
			current.DesktopInvites = make(map[string]desktopInvite)
		}
		retentionCutoff := invite.CreatedAt.Add(-30 * 24 * time.Hour)
		for id, previous := range current.DesktopInvites {
			if previous.ExpiresAt.Before(retentionCutoff) {
				delete(current.DesktopInvites, id)
			}
		}
		if len(current.DesktopInvites) >= maxDesktopInvites {
			return errDesktopInviteLimit
		}
		if _, exists := current.DesktopInvites[invite.ID]; exists {
			return errors.New("desktop invitation identifier already exists")
		}
		current.DesktopInvites[invite.ID] = invite
		return nil
	})
	if err != nil {
		return desktopInvite{}, "", err
	}
	return invite, secret, nil
}

func (s store) listDesktopInvites() ([]desktopInvite, error) {
	var invites []desktopInvite
	err := s.access(false, func(current *state) error {
		for _, invite := range current.DesktopInvites {
			invites = append(invites, invite)
		}
		return nil
	})
	sort.Slice(invites, func(i, j int) bool { return invites[i].CreatedAt.After(invites[j].CreatedAt) })
	return invites, err
}

func (s store) desktopInviteByID(id string) (desktopInvite, error) {
	if !validToken(id, 20, 20) {
		return desktopInvite{}, errInvalidDesktopInvite
	}
	var invite desktopInvite
	err := s.access(false, func(current *state) error {
		var exists bool
		invite, exists = current.DesktopInvites[id]
		if !exists {
			return errInvalidDesktopInvite
		}
		return nil
	})
	return invite, err
}

func (s store) modifyDesktopInvite(id string, modify func(*desktopInvite) error) error {
	if !validToken(id, 20, 20) {
		return errInvalidDesktopInvite
	}
	return s.access(true, func(current *state) error {
		invite, exists := current.DesktopInvites[id]
		if !exists {
			return errInvalidDesktopInvite
		}
		if err := modify(&invite); err != nil {
			return err
		}
		current.DesktopInvites[id] = invite
		return nil
	})
}

func (s store) updateDesktopInvite(id, label string, expiresAt time.Time, limit int) error {
	label = strings.TrimSpace(label)
	if !validDesktopInviteLabel(label) || limit < 1 || limit > maxDesktopInviteUses {
		return errDesktopInviteSettings
	}
	return s.modifyDesktopInvite(id, func(invite *desktopInvite) error {
		if invite.Closed {
			return errDesktopInviteUnavailable
		}
		if limit < invite.Redeemed {
			return errDesktopInviteSettings
		}
		// The edit form has minute precision. Keep the stored expiry if that minute is unchanged.
		if !expiresAt.Truncate(time.Minute).Equal(invite.ExpiresAt.Truncate(time.Minute)) {
			now := time.Now()
			if !expiresAt.After(now) || expiresAt.After(now.Add(30*24*time.Hour)) {
				return errDesktopInviteSettings
			}
			invite.ExpiresAt = expiresAt.UTC()
		}
		invite.Label = label
		invite.Limit = limit
		return nil
	})
}

func (s store) rotateDesktopInvite(id string, seal func(id, secret string) (string, error)) error {
	return s.modifyDesktopInvite(id, func(invite *desktopInvite) error {
		if invite.Closed {
			return errDesktopInviteUnavailable
		}
		secret := randomSecret(32)
		sealed, err := seal(id, secret)
		if err != nil {
			return err
		}
		invite.SecretDigest = getDigest(secret)
		invite.SealedSecret = sealed
		return nil
	})
}

func (s store) restoreDesktopInviteSecret(id, secret string, seal func(id, secret string) (string, error)) error {
	if !validInviteCredentials(id, secret) {
		return errInvalidDesktopInvite
	}
	return s.modifyDesktopInvite(id, func(invite *desktopInvite) error {
		if !sameSecret(invite.SecretDigest, getDigest(secret)) {
			return errInvalidDesktopInvite
		}
		if invite.Closed {
			return errDesktopInviteUnavailable
		}
		sealed, err := seal(id, secret)
		if err != nil {
			return err
		}
		invite.SealedSecret = sealed
		return nil
	})
}

func (s store) closeDesktopInvite(id string) error {
	return s.modifyDesktopInvite(id, func(invite *desktopInvite) error {
		invite.Closed = true
		return nil
	})
}

func (s store) deleteDesktopInvite(id string) error {
	if !validToken(id, 20, 20) {
		return errInvalidDesktopInvite
	}
	return s.access(true, func(current *state) error {
		if _, exists := current.DesktopInvites[id]; !exists {
			return errInvalidDesktopInvite
		}
		delete(current.DesktopInvites, id)
		return nil
	})
}

func (s store) getDesktopInvite(id, secret string) (desktopInvite, error) {
	if !validInviteCredentials(id, secret) {
		return desktopInvite{}, errInvalidDesktopInvite
	}
	var invite desktopInvite
	err := s.access(false, func(current *state) error {
		var err error
		invite, err = current.openDesktopInvite(id, secret)
		if err == nil && invite.Redeemed >= invite.Limit {
			return errDesktopInviteUnavailable
		}
		return err
	})
	return invite, err
}

func (s store) redeemDesktopInvite(id, secret, claimID, desktopToken string) (string, error) {
	if !validInviteCredentials(id, secret) || !validToken(claimID, 16, 128) || !validMatchProof(desktopToken) {
		return "", errInvalidDesktopInvite
	}
	claimDigest := getDigest(claimID)
	err := s.access(true, func(current *state) error {
		invite, err := current.openDesktopInvite(id, secret)
		if err != nil {
			return err
		}
		if ownerID, claimed := invite.Claims[claimDigest]; claimed {
			if sameSecret(current.Devices[ownerID].TokenDigest, getDigest(desktopToken)) {
				return errDesktopInviteKnownClaim
			}
			return errDesktopInviteUnavailable
		}
		if invite.Redeemed >= invite.Limit {
			return errDesktopInviteUnavailable
		}
		desktopID := randomSecret(15)
		if _, exists := current.Devices[desktopID]; exists {
			return errors.New("desktop identifier already exists")
		}
		// The owner can create a v2 link using this token. There is no legacy account password.
		owner := desktopOwner(desktopID, "invite-"+desktopID, invite.Label, desktopToken)
		current.Devices[desktopID] = owner
		if invite.Claims == nil {
			invite.Claims = make(map[string]string)
		}
		invite.Claims[claimDigest] = desktopID
		invite.Redeemed++
		current.DesktopInvites[id] = invite
		return nil
	})
	if err != nil && !errors.Is(err, errDesktopInviteKnownClaim) {
		return "", err
	}
	return desktopToken, nil
}

func validInviteCredentials(id, secret string) bool {
	return validToken(id, 20, 20) && validMatchProof(secret)
}

func (current *state) openDesktopInvite(id, secret string) (desktopInvite, error) {
	invite, exists := current.DesktopInvites[id]
	if !exists || !sameSecret(invite.SecretDigest, getDigest(secret)) {
		return desktopInvite{}, errInvalidDesktopInvite
	}
	if invite.Closed || !invite.ExpiresAt.After(time.Now()) {
		return desktopInvite{}, errDesktopInviteUnavailable
	}
	return invite, nil
}
