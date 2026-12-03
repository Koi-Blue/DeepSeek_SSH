package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDesktopInvitationAtomicClaims(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	const limit = 5
	invite, secret, err := db.createDesktopInvite("办公室", time.Hour, limit, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.redeemDesktopInvite(invite.ID, randomSecret(32), randomSecret(24), randomSecret(32)); !errors.Is(err, errInvalidDesktopInvite) {
		t.Fatalf("incorrect invite secret got %v, want invalid invitation", err)
	}
	type claimResult struct {
		id    string
		token string
		err   error
	}
	const attempts = 20
	results := make(chan claimResult, attempts)
	for range attempts {
		go func() {
			id := randomSecret(24)
			token, err := db.redeemDesktopInvite(invite.ID, secret, id, randomSecret(32))
			results <- claimResult{id: id, token: token, err: err}
		}()
	}
	claims := make(map[string]string)
	for range attempts {
		result := <-results
		if result.err == nil {
			if _, duplicate := claims[result.token]; duplicate {
				t.Fatal("redemptions shared a desktop token")
			}
			claims[result.token] = result.id
		} else if !errors.Is(result.err, errDesktopInviteUnavailable) || result.token != "" {
			t.Errorf("unexpected unsuccessful claim: %v", result.err)
		}
	}
	if len(claims) != limit {
		t.Fatalf("accepted %d claims, want %d", len(claims), limit)
	}
	stored, err := os.ReadFile(db.path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(stored, []byte(secret)) {
		t.Error("stored the plain invitation secret")
	}
	owners := make(map[string]bool)
	for token, claimID := range claims {
		owner, err := db.authenticate(token)
		if err != nil || owner.Role != "desktop" || owner.LinkID != "" || owners[owner.ID] {
			t.Fatalf("claim did not create a distinct desktop owner: %v", err)
		}
		owners[owner.ID] = true
		if bytes.Contains(stored, []byte(token)) {
			t.Error("stored a plain desktop token")
		}
		retried, err := db.redeemDesktopInvite(invite.ID, secret, claimID, token)
		if err != nil || retried != token {
			t.Fatalf("retry did not return the same token: %v", err)
		}
	}
	if err := db.closeDesktopInvite(invite.ID); err != nil {
		t.Fatal(err)
	}
	for token, claimID := range claims {
		if _, err := db.redeemDesktopInvite(invite.ID, secret, claimID, token); !errors.Is(err, errDesktopInviteUnavailable) {
			t.Errorf("closed invitation accepted a retry: %v", err)
		}
		if _, err := db.authenticate(token); err != nil {
			t.Errorf("closing invitation invalidated an issued token: %v", err)
		}
	}
}

func TestDesktopInviteManagementKeepsIssuedCredentials(t *testing.T) {
	db := store{path: filepath.Join(t.TempDir(), "state.json")}
	invite, secret, err := db.createDesktopInvite("旧邀请", time.Hour, 2, nil)
	if err != nil {
		t.Fatal(err)
	}
	var lastSealedSecret string
	seal := func(id, secret string) (string, error) {
		lastSealedSecret = secret
		return getDigest(id + ":" + secret), nil
	}
	other, otherSecret, err := db.createDesktopInvite("另一邀请", time.Hour, 1, seal)
	if err != nil || other.SealedSecret == "" {
		t.Fatalf("create protected invite: %v", err)
	}
	if err := db.restoreDesktopInviteSecret(invite.ID, otherSecret, seal); !errors.Is(err, errInvalidDesktopInvite) {
		t.Fatalf("restoring a different invitation's secret got %v", err)
	}
	if err := db.restoreDesktopInviteSecret(invite.ID, secret, seal); err != nil {
		t.Fatal(err)
	}
	protected, err := db.getDesktopInvite(invite.ID, secret)
	if err != nil || protected.SealedSecret == "" || protected.SecretDigest != invite.SecretDigest {
		t.Fatalf("restore changed the original link or did not persist the sealed secret: %v", err)
	}

	ownerToken := randomSecret(32)
	if _, err := db.redeemDesktopInvite(invite.ID, secret, randomSecret(24), ownerToken); err != nil {
		t.Fatal(err)
	}
	if _, err := db.redeemDesktopInvite(invite.ID, secret, randomSecret(24), randomSecret(32)); err != nil {
		t.Fatal(err)
	}
	owner, err := db.authenticate(ownerToken)
	if err != nil {
		t.Fatal(err)
	}
	input := matchInput{Role: "desktop", ID: "managed-invite", PasswordProof: randomSecret(32), DeviceName: "桌面"}
	desktop, _, err := db.link(input, owner)
	if err != nil {
		t.Fatal(err)
	}
	input.Role, input.DeviceName = "phone", "手机"
	phone, _, err := db.link(input, device{})
	if err != nil {
		t.Fatal(err)
	}

	if err := db.updateDesktopInvite(invite.ID, "改名", invite.ExpiresAt.Truncate(time.Minute), 1); !errors.Is(err, errDesktopInviteSettings) {
		t.Fatalf("lowering the limit below redeemed claims got %v", err)
	}
	if err := db.updateDesktopInvite(invite.ID, "已改名", invite.ExpiresAt.Truncate(time.Minute), 3); err != nil {
		t.Fatal(err)
	}
	updated, err := db.getDesktopInvite(invite.ID, secret)
	if err != nil || updated.Label != "已改名" || updated.Limit != 3 || updated.Redeemed != 2 ||
		!updated.ExpiresAt.Equal(invite.ExpiresAt) || updated.SealedSecret != protected.SealedSecret {
		t.Fatalf("editing did not retain the original invite and claims: %v", err)
	}
	extendedExpiry := time.Now().Add(2 * time.Hour).Truncate(time.Minute)
	if err := db.updateDesktopInvite(invite.ID, updated.Label, extendedExpiry, 3); err != nil {
		t.Fatal(err)
	}
	if err := db.rotateDesktopInvite(invite.ID, seal); err != nil {
		t.Fatal(err)
	}
	if _, err := db.getDesktopInvite(invite.ID, secret); !errors.Is(err, errInvalidDesktopInvite) {
		t.Fatalf("rotated invite accepted the old URL: %v", err)
	}
	rotated, err := db.getDesktopInvite(invite.ID, lastSealedSecret)
	if err != nil || rotated.SealedSecret == updated.SealedSecret || rotated.Redeemed != 2 ||
		len(rotated.Claims) != 2 || !rotated.ExpiresAt.Equal(extendedExpiry) {
		t.Fatalf("rotating lost prior claims or settings: %v", err)
	}
	if err := db.deleteDesktopInvite(invite.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.desktopInviteByID(invite.ID); !errors.Is(err, errInvalidDesktopInvite) {
		t.Fatalf("deleted record still listed: %v", err)
	}
	if _, err := db.getDesktopInvite(invite.ID, lastSealedSecret); !errors.Is(err, errInvalidDesktopInvite) {
		t.Fatalf("deleted record accepted the invite URL: %v", err)
	}
	if _, err := db.getDesktopInvite(other.ID, otherSecret); err != nil {
		t.Fatalf("deletion affected another invite: %v", err)
	}
	for _, token := range []string{ownerToken, desktop.Token, phone.Token} {
		if _, err := db.authenticate(token); err != nil {
			t.Fatalf("deletion invalidated an issued credential: %v", err)
		}
	}
}
