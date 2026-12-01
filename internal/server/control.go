// Package server serves the local Git viewer and its CLI control endpoints.
package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/ph0ryn/gitto/internal/gitread"
	"github.com/ph0ryn/gitto/internal/workspace"
)

const (
	readyPath    = "/control/ready"
	registerPath = "/control/register"
)

type registration struct {
	Path string `json:"path"`
}

// NewControl handles CLI-only requests. The secret is stored in the current
// user's app data directory and is never included in browser-facing responses.
func NewControl(host, secret string, registry *workspace.Registry) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+readyPath, func(w http.ResponseWriter, r *http.Request) {
		nonce := r.Header.Get("Gitto-Challenge")
		decoded, err := hex.DecodeString(nonce)
		if err != nil || len(decoded) != sha256.Size {
			http.Error(w, "invalid challenge", http.StatusBadRequest)
			return
		}
		w.Header().Set("Gitto-Proof", controlProof(secret, nonce))
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST "+registerPath, func(w http.ResponseWriter, r *http.Request) {
		if !hmac.Equal([]byte(r.Header.Get("Authorization")), []byte("Bearer "+secret)) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		var request registration
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		if err := decoder.Decode(&request); err != nil || request.Path == "" {
			http.Error(w, "invalid registration", http.StatusBadRequest)
			return
		}
		repo, err := gitread.Discover(r.Context(), request.Path)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		entry, err := registry.Register(repo.Root, repo.Bare)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(entry)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Host != host || len(r.Header.Values("Origin")) != 0 || len(r.Header.Values("Sec-Fetch-Site")) != 0 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// NewControlClient sends control requests directly to loopback without proxy
// lookup or following redirects from a different service on the port.
func NewControlClient() *http.Client {
	return &http.Client{
		Transport: &http.Transport{},
		Timeout:   4 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// CheckControl verifies that the listener knows the user's secret before the
// CLI sends it either credentials or a repository path.
func CheckControl(ctx context.Context, client *http.Client, baseURL, secret string) error {
	var nonce [sha256.Size]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	challenge := hex.EncodeToString(nonce[:])
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+readyPath, nil)
	if err != nil {
		return err
	}
	request.Header.Set("Gitto-Challenge", challenge)
	res, err := client.Do(request)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent ||
		!hmac.Equal([]byte(res.Header.Get("Gitto-Proof")), []byte(controlProof(secret, challenge))) {
		return fmt.Errorf("port is occupied by a different service (%s)", res.Status)
	}
	return nil
}

// Register asks an already verified daemon to register path.
func Register(ctx context.Context, client *http.Client, baseURL, secret, path string) (workspace.Entry, error) {
	payload, err := json.Marshal(registration{Path: path})
	if err != nil {
		return workspace.Entry{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+registerPath, bytes.NewReader(payload))
	if err != nil {
		return workspace.Entry{}, err
	}
	req.Header.Set("Authorization", "Bearer "+secret)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return workspace.Entry{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		body, readErr := io.ReadAll(io.LimitReader(res.Body, 4096))
		if readErr != nil {
			return workspace.Entry{}, fmt.Errorf("register worktree (%s): %w", res.Status, readErr)
		}
		return workspace.Entry{}, fmt.Errorf("register worktree (%s): %s", res.Status, strings.TrimSpace(string(body)))
	}
	var entry workspace.Entry
	if err := json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&entry); err != nil {
		return workspace.Entry{}, err
	}
	if entry.ID == "" {
		return workspace.Entry{}, fmt.Errorf("registration response missing worktree ID")
	}
	return entry, nil
}

func controlProof(secret, challenge string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(challenge))
	return hex.EncodeToString(mac.Sum(nil))
}
