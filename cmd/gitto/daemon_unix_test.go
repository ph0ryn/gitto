//go:build unix

package main

import (
	"context"
	"net"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"

	"github.com/ph0ryn/gitto/internal/server"
)

func TestSIGTERMEndsDaemonNormally(t *testing.T) {
	if state := os.Getenv("GITTO_SIGNAL_TEST_STATE"); state != "" {
		if err := serve(state, os.Getenv("GITTO_SIGNAL_TEST_ADDR")); err != nil {
			t.Fatal(err)
		}
		return
	}

	state := t.TempDir()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSIGTERMEndsDaemonNormally$")
	cmd.Env = append(os.Environ(), "GITTO_SIGNAL_TEST_STATE="+state, "GITTO_SIGNAL_TEST_ADDR="+address)
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	done := make(chan struct{})
	var waitErr error
	go func() {
		waitErr = cmd.Wait()
		close(done)
	}()
	defer func() {
		cancel()
		<-done
	}()

	client := server.NewControlClient()
	defer client.CloseIdleConnections()
	baseURL := "http://" + address
	for {
		if _, running, err := probeDaemon(ctx, client, state, baseURL); running && err == nil {
			break
		}
		select {
		case <-done:
			t.Fatalf("daemon exited before it was ready: %v", waitErr)
		case <-ctx.Done():
			t.Fatal("daemon was not ready before the deadline")
		case <-time.After(20 * time.Millisecond):
		}
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
		if waitErr != nil {
			t.Fatalf("daemon did not exit normally after SIGTERM: %v", waitErr)
		}
	case <-ctx.Done():
		t.Fatal("daemon did not stop before the deadline")
	}
	if err := waitForDaemonExit(ctx, state); err != nil {
		t.Fatal(err)
	}
	if _, running, err := probeDaemon(ctx, client, state, baseURL); running || err != nil {
		t.Fatalf("daemon retained the listener: running=%t, error=%v", running, err)
	}
}
