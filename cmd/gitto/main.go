package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ph0ryn/gitto/internal/gitread"
	"github.com/ph0ryn/gitto/internal/server"
	"github.com/ph0ryn/gitto/internal/version"
)

const (
	defaultPort = "47319"
	secretName  = "control.key"
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "gitto: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	const usage = "usage: gitto [repository-directory] | gitto --status | gitto --stop | gitto --version"
	if len(args) == 0 {
		args = []string{"."}
	}
	if len(args) > 1 {
		return errors.New(usage)
	}
	switch args[0] {
	case "-h", "--help":
		fmt.Fprintln(out, usage)
		return nil
	case "-v", "--version":
		fmt.Fprintf(out, "gitto %s\n", version.Current())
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
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	baseURL := "http://" + address
	switch args[0] {
	case "--status":
		client := server.NewControlClient()
		defer client.CloseIdleConnections()
		_, running, err := probeDaemon(ctx, client, state, baseURL)
		if err != nil {
			return err
		}
		if running {
			fmt.Fprintln(out, "gitto is running")
		} else {
			fmt.Fprintln(out, "gitto is stopped")
		}
		return nil
	case "--stop":
		stopped, err := stopDaemon(ctx, state, baseURL)
		if err != nil {
			return err
		}
		if stopped {
			fmt.Fprintln(out, "gitto stopped")
		} else {
			fmt.Fprintln(out, "gitto is already stopped")
		}
		return nil
	case "serve":
		return serve(state, address)
	}
	repo, err := gitread.Discover(ctx, args[0])
	if err != nil {
		return err
	}
	url, err := registerWorktree(ctx, state, baseURL, repo.Root)
	if err != nil {
		return err
	}
	fmt.Fprintln(out, url)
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
	return filepath.Abs(dir)
}

func registerWorktree(ctx context.Context, state, baseURL, root string) (string, error) {
	lock, err := lockStartup(ctx, state)
	if err != nil {
		return "", err
	}
	defer lock.Close()
	client := server.NewControlClient()
	defer client.CloseIdleConnections()
	secret, running, err := probeDaemon(ctx, client, state, baseURL)
	if err != nil {
		return "", err
	}
	if !running {
		if err := waitForDaemonExit(ctx, state); err != nil {
			return "", err
		}
		secret, err = controlSecret(state)
		if err != nil {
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

func readControlSecret(state string) (string, error) {
	path := filepath.Join(state, secretName)
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	secret := strings.TrimSuffix(string(data), "\n")
	decoded, err := hex.DecodeString(secret)
	if err != nil || len(decoded) != 32 {
		return "", fmt.Errorf("invalid control secret in %s", path)
	}
	return secret, nil
}

func controlSecret(state string) (string, error) {
	secret, err := readControlSecret(state)
	if err == nil {
		return secret, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	var bytes [32]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return "", err
	}
	secret = hex.EncodeToString(bytes[:])
	path := filepath.Join(state, secretName)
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
