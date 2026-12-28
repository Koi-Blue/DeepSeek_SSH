package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

var errCredentials = errors.New("invalid credentials or pairing code")

type account struct {
	Username     string `json:"username"`
	PasswordSalt string `json:"salt"`
	PasswordHash string `json:"passwordHash"`
}

type device struct {
	ID            string `json:"id"`
	DesktopID     string `json:"desktopId"`
	Username      string `json:"username"`
	Role          string `json:"role"`
	Name          string `json:"name"`
	TokenDigest   string `json:"tokenDigest,omitempty"`
	LinkID        string `json:"linkId,omitempty"`
	AccessDigest  string `json:"accessDigest,omitempty"`
	AccessUntil   int64  `json:"accessUntil,omitempty"`
	RefreshDigest string `json:"refreshDigest,omitempty"`
	RefreshUntil  int64  `json:"refreshUntil,omitempty"`
}

type enrollment struct {
	DesktopID string    `json:"desktopId"`
	Digest    string    `json:"digest"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type state struct {
	Accounts       map[string]account       `json:"accounts"`
	Devices        map[string]device        `json:"devices"`
	Codes          []enrollment             `json:"codes"`
	Links          map[string]matchedLink   `json:"links,omitempty"`
	DesktopInvites map[string]desktopInvite `json:"desktopInvites,omitempty"`
}

type store struct{ path string }

func (s store) access(write bool, update func(*state) error) error {
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(s.path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := lockFile(lock); err != nil {
		return err
	}
	current := state{Accounts: make(map[string]account), Devices: make(map[string]device), Links: make(map[string]matchedLink)}
	data, err := os.ReadFile(s.path)
	if err == nil {
		if err := json.Unmarshal(data, &current); err != nil {
			return fmt.Errorf("invalid relay state: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if current.Accounts == nil || current.Devices == nil {
		return errors.New("invalid relay state: missing records")
	}
	if current.Links == nil {
		current.Links = make(map[string]matchedLink)
	}
	if err := update(&current); err != nil || !write {
		return err
	}
	temp, err := os.CreateTemp(dir, ".dsh-state-*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if err := json.NewEncoder(temp).Encode(current); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Rename(temp.Name(), s.path); err != nil {
		return err
	}
	return nil
}

func randomSecret(bytes int) string {
	data := make([]byte, bytes)
	if _, err := rand.Read(data); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(data)
}

func getDigest(secret string) string {
	value := sha256.Sum256([]byte(secret))
	return base64.RawURLEncoding.EncodeToString(value[:])
}

func sameSecret(first, second string) bool {
	return subtle.ConstantTimeCompare([]byte(first), []byte(second)) == 1
}

func passwordHash(password, salt string) string {
	value, err := pbkdf2.Key(sha256.New, password, []byte(salt), 600_000, 32)
	if err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(value)
}

func validToken(value string, minLength, maxLength int) bool {
	if len(value) < minLength || len(value) > maxLength {
		return false
	}
	for _, character := range value {
		if !(character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z' ||
			character >= '0' && character <= '9' || character == '-' || character == '_' || character == '.') {
			return false
		}
	}
	return true
}

type provisionResult struct {
	Username     string `json:"username"`
	Password     string `json:"password"`
	DesktopID    string `json:"desktopId"`
	DesktopToken string `json:"desktopToken"`
}

func (s store) provision(username, name string, output func(provisionResult) error) error {
	result := provisionResult{
		Username: username, Password: randomSecret(24), DesktopID: randomSecret(15), DesktopToken: randomSecret(32),
	}
	if !validToken(username, 1, 48) {
		return errors.New("username must be 1–48 letters, digits, dots, hyphens or underscores")
	}
	salt := randomSecret(16)
	hash := passwordHash(result.Password, salt)
	return s.access(true, func(current *state) error {
		if _, exists := current.Accounts[username]; exists {
			return errors.New("account already exists")
		}
		if err := output(result); err != nil {
			return err
		}
		current.Accounts[username] = account{Username: username, PasswordSalt: salt, PasswordHash: hash}
		current.Devices[result.DesktopID] = desktopOwner(result.DesktopID, username, name, result.DesktopToken)
		return nil
	})
}

func desktopOwner(id, username, name, token string) device {
	return device{
		ID: id, DesktopID: id, Username: username, Role: "desktop",
		Name: name, TokenDigest: getDigest(token),
	}
}

type codeResult struct {
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func (s store) issueCode(desktopID string, lifetime time.Duration, output func(codeResult) error) error {
	now := time.Now().UTC()
	result := codeResult{Code: randomSecret(9), ExpiresAt: now.Add(lifetime)}
	return s.access(true, func(current *state) error {
		if desk, exists := current.Devices[desktopID]; !exists || desk.Role != "desktop" || desk.LinkID != "" {
			return errors.New("desktop was not found")
		}
		if err := output(result); err != nil {
			return err
		}
		active := current.Codes[:0]
		for _, code := range current.Codes {
			if code.ExpiresAt.After(now) && code.DesktopID != desktopID {
				active = append(active, code)
			}
		}
		current.Codes = append(active, enrollment{DesktopID: desktopID, Digest: getDigest(result.Code), ExpiresAt: result.ExpiresAt})
		return nil
	})
}

type pairInput struct {
	Username   string `json:"username"`
	Password   string `json:"password"`
	Code       string `json:"code"`
	DeviceName string `json:"deviceName"`
}

type pairResult struct {
	Token     string `json:"token"`
	DesktopID string `json:"desktopId"`
}

func (s store) pair(input pairInput) (pairResult, error) {
	var record account
	var result pairResult
	if err := s.access(false, func(current *state) error {
		record = current.Accounts[input.Username]
		return nil
	}); err != nil {
		return result, err
	}
	salt := record.PasswordSalt
	if salt == "" {
		salt = "relay-dummy-salt-value"
	}
	hash := passwordHash(input.Password, salt)
	if !sameSecret(hash, record.PasswordHash) || record.Username == "" {
		return result, errCredentials
	}
	codeDigest := getDigest(input.Code)
	err := s.access(true, func(current *state) error {
		if current.Accounts[input.Username] != record {
			return errCredentials
		}
		for index, code := range current.Codes {
			desktop := current.Devices[code.DesktopID]
			if !code.ExpiresAt.After(time.Now()) || desktop.Username != record.Username || !sameSecret(codeDigest, code.Digest) {
				continue
			}
			count := 0
			for _, registered := range current.Devices {
				if registered.DesktopID == desktop.ID && registered.Role == "phone" {
					count++
				}
			}
			if count >= 10 {
				return errors.New("maximum number of phones reached")
			}
			result = pairResult{Token: randomSecret(32), DesktopID: desktop.ID}
			phone := device{
				ID: randomSecret(15), DesktopID: desktop.ID, Username: record.Username, Role: "phone",
				Name: input.DeviceName, TokenDigest: getDigest(result.Token),
			}
			current.Devices[phone.ID] = phone
			current.Codes = append(current.Codes[:index], current.Codes[index+1:]...)
			return nil
		}
		return errCredentials
	})
	return result, err
}

func (s store) authenticate(token string) (device, error) {
	return s.authenticateDevice(token, false)
}

func (s store) authenticateDevice(token string, allowRefresh bool) (device, error) {
	digest := getDigest(token)
	var identity device
	err := s.access(false, func(current *state) error {
		now := time.Now().Unix()
		for _, entry := range current.Devices {
			matches := sameSecret(entry.TokenDigest, digest)
			if entry.Role == "pc" {
				// Never accept legacy PC tokens issued without host approval.
				matches = entry.LinkID != "" && entry.RefreshUntil > now && entry.RefreshDigest != "" &&
					((entry.AccessUntil > now && sameSecret(entry.AccessDigest, digest)) ||
						(allowRefresh && sameSecret(entry.RefreshDigest, digest)))
			}
			if matches {
				if entry.LinkID != "" && !current.Links[entry.LinkID].contains(entry) {
					return errCredentials
				}
				identity = entry
				return nil
			}
		}
		return errCredentials
	})
	return identity, err
}

func (s store) revoke(role, id string) error {
	return s.access(true, func(current *state) error {
		controller, exists := current.Devices[id]
		if !exists || !isController(role) || controller.Role != role {
			return errCredentials
		}
		if controller.LinkID != "" {
			link := current.Links[controller.LinkID]
			if !link.contains(controller) {
				return errCredentials
			}
			current.deleteLink(link)
			return nil
		}
		delete(current.Devices, id)
		return nil
	})
}
