//go:build integration

package main

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Run two plugin instances against the real v2 HTTPS/WSS routes, entirely on loopback.
func TestPCPlugin(t *testing.T) {
	dir := t.TempDir()
	db := store{path: filepath.Join(dir, "state.json")}
	owner, _ := enrollDesktop(t, db, "pc-test")
	server := httptest.NewTLSServer(newRelay(db).routes())
	defer server.Close()
	ca := filepath.Join(dir, "ca.pem")
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(ca, cert, 0600); err != nil {
		t.Fatal(err)
	}
	config, err := json.Marshal(map[string]string{
		"relayUrl": server.URL, "caPath": ca, "desktopToken": owner.DesktopToken,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "desktop.json"), config, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "../desktop-link/test/pc-integration.mjs", dir)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
}
