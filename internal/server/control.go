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
	stopPath     = "/control/stop"
)

type registration struct {
	Path string `json:"path"`
}

// NewControl handles CLI-only requests. The secret is stored in the current
// user's app data directory and is never included in browser-facing responses.
// onStop signals a graceful shutdown; without it the stop route reports that
// shutdown is unavailable rather than accepting a request it cannot serve.
func NewControl(host, secret string, registry *workspace.Registry, onStop func()) http.Handler {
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
		if !authorized(r, secret) {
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
	mux.HandleFunc("POST "+stopPath, func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r, secret) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if onStop == nil {
			http.Error(w, "shutdown unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		onStop()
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
	if res.StatusCode != http.StatusNoContent {
		return fmt.Errorf("port is occupied by a different service (%s)", res.Status)
	}
	if !hmac.Equal([]byte(res.Header.Get("Gitto-Proof")), []byte(controlProof(secret, challenge))) {
		return fmt.Errorf("daemon authentication failed at %s: invalid readiness proof", baseURL)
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
	authorizeControl(req, secret)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return workspace.Entry{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return workspace.Entry{}, controlError("register worktree", res)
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

// RequestStop asks an already verified daemon to shut down gracefully. Callers
// must call CheckControl first so the secret is only sent to the user's daemon.
func RequestStop(ctx context.Context, client *http.Client, baseURL, secret string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+stopPath, nil)
	if err != nil {
		return err
	}
	authorizeControl(req, secret)
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		return controlError("stop daemon", res)
	}
	return nil
}

func authorized(r *http.Request, secret string) bool {
	return hmac.Equal([]byte(r.Header.Get("Authorization")), []byte("Bearer "+secret))
}

func authorizeControl(req *http.Request, secret string) {
	req.Header.Set("Authorization", "Bearer "+secret)
}

func controlError(action string, res *http.Response) error {
	body, err := io.ReadAll(io.LimitReader(res.Body, 4096))
	if err != nil {
		return fmt.Errorf("%s (%s): %w", action, res.Status, err)
	}
	return fmt.Errorf("%s (%s): %s", action, res.Status, strings.TrimSpace(string(body)))
}

func controlProof(secret, challenge string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(challenge))
	return hex.EncodeToString(mac.Sum(nil))
}
