package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/gofrs/flock"
	"github.com/ph0ryn/gitto/internal/server"
	"github.com/ph0ryn/gitto/internal/workspace"
	"github.com/ph0ryn/gitto/web"
)

const (
	runtimeLockName = "daemon.lock"
	lockRetry       = 25 * time.Millisecond
)

func lockStartup(ctx context.Context, state string) (*flock.Flock, error) {
	if err := os.MkdirAll(state, 0o700); err != nil {
		return nil, err
	}
	lock := flock.New(filepath.Join(state, "startup.lock"))
	held, err := lock.TryLockContext(ctx, lockRetry)
	if !held {
		_ = lock.Close()
		return nil, fmt.Errorf("lock daemon startup: %w", err)
	}
	return lock, nil
}

func probeDaemon(ctx context.Context, client *http.Client, state, baseURL string) (secret string, running bool, err error) {
	secret, keyErr := readControlSecret(state)
	if keyErr != nil && !errors.Is(keyErr, os.ErrNotExist) {
		return "", false, keyErr
	}
	if err := server.CheckControl(ctx, client, baseURL, secret); err != nil {
		if connectionRefused(err) {
			return secret, false, nil
		}
		if keyErr != nil {
			return "", false, fmt.Errorf("cannot identify listener at %s without a local control key: %w", baseURL, err)
		}
		return "", false, err
	}
	if keyErr != nil {
		return "", false, fmt.Errorf("listener at %s has no matching local control key", baseURL)
	}
	return secret, true, nil
}

func waitForDaemonExit(ctx context.Context, state string) error {
	lock := flock.New(filepath.Join(state, runtimeLockName))
	defer lock.Close()
	held, err := lock.TryLockContext(ctx, lockRetry)
	if !held {
		return fmt.Errorf("wait for daemon lock release: %w", err)
	}
	return lock.Unlock()
}

func stopDaemon(ctx context.Context, state, baseURL string) (bool, error) {
	startup, err := lockStartup(ctx, state)
	if err != nil {
		return false, err
	}
	defer startup.Close()
	client := server.NewControlClient()
	defer client.CloseIdleConnections()
	secret, running, err := probeDaemon(ctx, client, state, baseURL)
	if err != nil {
		return false, err
	}
	if running {
		if err := server.RequestStop(ctx, client, baseURL, secret); err != nil && !connectionRefused(err) {
			return false, fmt.Errorf("request daemon stop: %w", err)
		}
	}
	if err := waitForDaemonExit(ctx, state); err != nil {
		return false, fmt.Errorf("daemon stop unconfirmed: %w", err)
	}
	_, stillRunning, err := probeDaemon(ctx, client, state, baseURL)
	if err != nil {
		return false, fmt.Errorf("daemon stop unconfirmed: %w", err)
	}
	if stillRunning {
		return false, errors.New("daemon stop unconfirmed: listener is still running")
	}
	return running, nil
}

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
	return waitForStartedDaemon(ctx, cmd, logPath, func(ctx context.Context) error {
		return server.CheckControl(ctx, client, baseURL, secret)
	})
}

func waitForStartedDaemon(ctx context.Context, cmd *exec.Cmd, logPath string, checkReady func(context.Context) error) (failure error) {
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	reaped := false
	defer func() {
		if failure == nil || reaped {
			return
		}
		if err := cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
			failure = errors.Join(failure, fmt.Errorf("stop failed child: %w", err))
		}
		<-exited
	}()

	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("wait for daemon: %w (see %s)", ctx.Err(), logPath)
		case err := <-exited:
			reaped = true
			return fmt.Errorf("daemon stopped during startup (%v); see %s", err, logPath)
		case <-ticker.C:
			err := checkReady(ctx)
			if ctxErr := ctx.Err(); ctxErr != nil {
				return fmt.Errorf("wait for daemon: %w (see %s)", ctxErr, logPath)
			}
			if err == nil {
				return nil
			}
			if !connectionRefused(err) {
				return fmt.Errorf("verify daemon startup: %w", err)
			}
		}
	}
}

func serve(state, address string) error {
	if err := os.MkdirAll(state, 0o700); err != nil {
		return err
	}
	runtimeLock := flock.New(filepath.Join(state, runtimeLockName))
	defer runtimeLock.Close()
	held, err := runtimeLock.TryLock()
	if err != nil {
		return fmt.Errorf("lock daemon runtime: %w", err)
	}
	if !held {
		return errors.New("a daemon already owns this data directory")
	}

	signals, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	stop, requestStop := context.WithCancel(signals)
	defer requestStop()
	listener, err := net.Listen("tcp4", address)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", address, err)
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
	requests, cancelRequests := context.WithCancel(context.Background())
	defer cancelRequests()
	mux := http.NewServeMux()
	mux.Handle("/control/", server.NewControl(address, secret, registry, requestStop))
	mux.Handle("/", server.NewBrowser(address, registry, monitor, assets))
	httpServer := &http.Server{
		Handler: mux, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second,
		BaseContext: func(net.Listener) context.Context { return requests },
	}
	httpServer.RegisterOnShutdown(cancelRequests)
	served := make(chan error, 1)
	go func() { served <- httpServer.Serve(listener) }()
	select {
	case err := <-served:
		return err
	case <-stop.Done():
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(ctx); err != nil {
			_ = httpServer.Close()
			<-served
			return fmt.Errorf("finish daemon shutdown: %w", err)
		}
		err := <-served
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}
