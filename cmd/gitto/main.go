package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gofrs/flock"
	"github.com/ph0ryn/gitto/internal/gitread"
	"github.com/ph0ryn/gitto/internal/server"
	"github.com/ph0ryn/gitto/internal/workspace"
	"github.com/ph0ryn/gitto/web"
)

const (
	defaultPort = "47319"
	secretName  = "control.key"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "gitto: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	const usage = "usage: gitto <repository-directory>"
	if len(args) != 1 {
		return errors.New(usage)
	}
	if args[0] == "-h" || args[0] == "--help" {
		fmt.Println(usage)
		return nil
	}
	state, err := stateDirectory()
	if err != nil {
		return err
	}
	address, err := applicationAddress(os.Getenv("GITTO_TEST_PORT"))
	if err != nil {
		return err
	}
	if args[0] == "serve" {
		return serve(state, address)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	repo, err := gitread.Discover(ctx, args[0])
	if err != nil {
		return err
	}
	url, err := registerWorktree(ctx, state, "http://"+address, repo.Root)
	if err != nil {
		return err
	}
	fmt.Println(url)
	return openBrowser(url)
}

func applicationAddress(testPort string) (string, error) {
	port := defaultPort
	if testPort != "" {
		value, err := strconv.ParseUint(testPort, 10, 16)
		if err != nil || value == 0 {
			return "", errors.New("invalid GITTO_TEST_PORT")
		}
		port = strconv.FormatUint(value, 10)
	}
	return net.JoinHostPort("127.0.0.1", port), nil
}

func stateDirectory() (string, error) {
	dir := os.Getenv("GITTO_DATA_DIR")
	if dir == "" {
		config, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(config, "gitto")
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	return dir, nil
}

func registerWorktree(ctx context.Context, state, baseURL, root string) (string, error) {
	lock := flock.New(filepath.Join(state, "startup.lock"))
	defer lock.Close()
	locked, err := lock.TryLockContext(ctx, 25*time.Millisecond)
	if err != nil {
		return "", fmt.Errorf("lock daemon startup: %w", err)
	}
	if !locked {
		return "", errors.New("daemon startup lock unavailable")
	}
	secret, err := controlSecret(state)
	if err != nil {
		return "", err
	}
	client := server.NewControlClient()
	defer client.CloseIdleConnections()
	if err := server.CheckControl(ctx, client, baseURL, secret); err != nil {
		if !connectionRefused(err) {
			return "", err
		}
		if err := startDaemon(ctx, client, state, baseURL, secret); err != nil {
			return "", err
		}
	}
	entry, err := server.Register(ctx, client, baseURL, secret, root)
	if err != nil {
		return "", err
	}
	if !validWorktreeID(entry.ID) {
		return "", errors.New("invalid worktree ID from daemon")
	}
	return baseURL + "/w/" + entry.ID, nil
}

var worktreeID = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func validWorktreeID(id string) bool { return worktreeID.MatchString(id) }

func startDaemon(ctx context.Context, client *http.Client, state, baseURL, secret string) error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	logPath := filepath.Join(state, "serve.log")
	log, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd := exec.Command(executable, "serve")
	cmd.Dir = state
	cmd.Env = append(os.Environ(), "GITTO_DATA_DIR="+state)
	cmd.Stderr = log
	detach(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()

	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("wait for daemon: %w (see %s)", ctx.Err(), logPath)
		case err := <-exited:
			return fmt.Errorf("daemon stopped during startup (%v); see %s", err, logPath)
		case <-ticker.C:
			err := server.CheckControl(ctx, client, baseURL, secret)
			if err == nil {
				return nil
			}
			if !connectionRefused(err) {
				return err
			}
		}
	}
}

func serve(state, listenAddr string) error {
	listener, err := net.Listen("tcp4", listenAddr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", listenAddr, err)
	}
	defer listener.Close()
	secret, err := controlSecret(state)
	if err != nil {
		return err
	}
	registry, err := workspace.OpenRegistry(filepath.Join(state, "registry.json"))
	if err != nil {
		return err
	}
	monitor, err := workspace.NewMonitor()
	if err != nil {
		return err
	}
	defer monitor.Close()
	assets, err := web.Assets()
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.Handle("/control/", server.NewControl(listenAddr, secret, registry))
	mux.Handle("/", server.NewBrowser(listenAddr, registry, monitor, assets))
	httpServer := &http.Server{
		Handler: mux, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second,
	}
	return httpServer.Serve(listener)
}

func controlSecret(state string) (string, error) {
	path := filepath.Join(state, secretName)
	data, err := os.ReadFile(path)
	if err == nil {
		secret := strings.TrimSuffix(string(data), "\n")
		decoded, err := hex.DecodeString(secret)
		if err != nil || len(decoded) != 32 {
			return "", fmt.Errorf("invalid control secret in %s", path)
		}
		return secret, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	var bytes [32]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", err
	}
	secret := hex.EncodeToString(bytes[:])
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if errors.Is(err, os.ErrExist) {
		return controlSecret(state)
	}
	if err != nil {
		return "", err
	}
	_, writeErr := f.WriteString(secret + "\n")
	if err := errors.Join(writeErr, f.Close()); err != nil {
		_ = os.Remove(path)
		return "", err
	}
	return secret, nil
}
