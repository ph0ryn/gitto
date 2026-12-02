package main

import (
	"context"
	"errors"
	"net"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gofrs/flock"
	"github.com/ph0ryn/gitto/internal/server"
)

func TestStartupTimeoutReapsItsChild(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-test.run=^TestStartupChild$")
	cmd.Env = append(os.Environ(), "GITTO_STARTUP_CHILD_TEST=1")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Millisecond)
	defer cancel()
	// Deliberately give the probe no result before the timeout.
	err := waitForStartedDaemon(ctx, cmd, "test.log", func(c context.Context) error {
		<-c.Done()
		return c.Err()
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("waitForStartedDaemon: %v", err)
	}
	if cmd.ProcessState == nil || cmd.ProcessState.Success() {
		t.Fatalf("child was not killed and reaped: %v", cmd.ProcessState)
	}
}

func TestStartupChild(t *testing.T) {
	if os.Getenv("GITTO_STARTUP_CHILD_TEST") != "1" {
		return
	}
	time.Sleep(10 * time.Second)
}

func TestDaemonStatusDoesNotCreateState(t *testing.T) {
	dir := t.TempDir() + "/absent"
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	client := server.NewControlClient()
	defer client.CloseIdleConnections()
	_, running, err := probeDaemon(context.Background(), client, dir, "http://"+address)
	if err != nil || running {
		t.Fatalf("probeDaemon = %t, %v", running, err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("status created the state directory: %v", err)
	}
}

func TestStopDoesNotSucceedUntilDaemonReleasesItsLock(t *testing.T) {
	state := t.TempDir()
	secret, err := controlSecret(state)
	if err != nil {
		t.Fatal(err)
	}
	runtime := flock.New(filepath.Join(state, runtimeLockName))
	defer runtime.Close()
	if held, err := runtime.TryLock(); err != nil || !held {
		t.Fatalf("hold daemon lock: %t, %v", held, err)
	}
	var requested atomic.Bool
	srv := httptest.NewUnstartedServer(nil)
	srv.Config.Handler = server.NewControl(srv.Listener.Addr().String(), secret, nil, func() {
		requested.Store(true)
	})
	srv.Start()
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	stopped, err := stopDaemon(ctx, state, srv.URL)
	if !requested.Load() {
		t.Fatalf("stop was not accepted by the daemon: %v", err)
	}
	if stopped || !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "unconfirmed") {
		t.Fatalf("stopDaemon = %t, %v; want an unconfirmed stop", stopped, err)
	}
}
