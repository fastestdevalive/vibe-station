// vst-tsnet: puts the MCP port on the internet through Tailscale Funnel, as its
// own tailnet device. Driven by the daemon over stdio (PROTOCOL.md). It never
// runs the `tailscale` CLI and touches no state dir but its own.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// version is set by scripts/build-tsnet.sh.
var version = "dev"

const recheckEvery = 30 * time.Second

// shutdownGrace bounds a clean stop; the daemon kills the helper soon after anyway.
const shutdownGrace = 2 * time.Second

func main() {
	stateDir := flag.String("state-dir", "", "the helper's own state directory")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	if *stateDir == "" || flag.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "usage: vst-tsnet --state-dir <dir> | --version")
		os.Exit(2)
	}
	if err := prepareStateDir(*stateDir); err != nil {
		fmt.Fprintln(os.Stderr, "state dir:", err)
		os.Exit(1)
	}
	hardenEnv()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	h := &helper{
		backend: newTsnetBackend(*stateDir),
		out:     &emitter{w: os.Stdout},
		errs:    os.Stderr,
		onStop:  func() { time.AfterFunc(shutdownGrace, func() { os.Exit(0) }) },
	}
	ticker := time.NewTicker(recheckEvery)
	defer ticker.Stop()
	h.run(ctx, os.Stdin, ticker.C)
}

func prepareStateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

type listenResult struct {
	ln  net.Listener
	err error
}

// helper is the state machine. Everything runs on the run() goroutine; only the
// blocking Listen call is off it.
type helper struct {
	backend Backend
	out     *emitter
	errs    io.Writer
	onStop  func()

	target  string
	started bool
	server  *http.Server // set while the Funnel listener is open
	dnsName string       // the name that listener was opened for

	listened     chan listenResult
	listening    bool // a Listen call is in flight
	listenFailed bool // wait for the next recheck before trying again

	wasRunning bool
	loginAsked bool // this signed-out episode already has a URL or a request for one
}

func readCommands(ctx context.Context, r io.Reader, errs io.Writer) <-chan Command {
	out := make(chan Command)
	go func() {
		defer close(out)
		scanner := bufio.NewScanner(r)
		for scanner.Scan() {
			var cmd Command
			if err := json.Unmarshal(scanner.Bytes(), &cmd); err != nil {
				fmt.Fprintln(errs, "ignoring a command that is not JSON")
				continue
			}
			select {
			case out <- cmd:
			case <-ctx.Done():
				return
			}
		}
	}()
	return out
}

// run returns on `stop`, stdin EOF or a signal.
func (h *helper) run(ctx context.Context, stdin io.Reader, recheck <-chan time.Time) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer h.shutdown()
	h.listened = make(chan listenResult, 1)
	commands := readCommands(ctx, stdin, h.errs)
	var changes <-chan struct{}
	for {
		select {
		case <-ctx.Done():
			return
		case cmd, ok := <-commands:
			if !ok || cmd.Cmd == "stop" {
				return
			}
			switch cmd.Cmd {
			case "start":
				if h.start(ctx, cmd) {
					changes = h.backend.Changes()
				}
			case "login":
				h.login(ctx)
			default:
				fmt.Fprintln(h.errs, "unknown command")
			}
		case <-changes:
			h.evaluate(ctx)
		case <-recheck:
			h.listenFailed = false
			if h.started {
				h.evaluate(ctx)
			}
		case r := <-h.listened:
			h.opened(ctx, r)
		}
	}
}

func (h *helper) start(ctx context.Context, cmd Command) bool {
	if h.started {
		fmt.Fprintln(h.errs, "already started")
		return false
	}
	if cmd.Hostname == "" {
		h.out.emit(errorEvent(Problem{Code: codeInternal, Message: "No hostname was given."}))
		return false
	}
	if err := checkTarget(cmd.Target); err != nil {
		h.out.emit(errorEvent(Problem{Code: codeInternal, Message: "The target must be a loopback address."}))
		return false
	}
	h.target = cmd.Target
	h.out.emit(stateEvent("starting"))
	if err := h.backend.Start(cmd.Hostname); err != nil {
		fmt.Fprintln(h.errs, "start:", err)
		h.out.emit(errorEvent(Problem{Code: codeInternal, Message: "tsnet failed to start."}))
		return false
	}
	h.started = true
	h.evaluate(ctx)
	return true
}

// login handles the `login` command: the current state is reported again, with
// a fresh URL request when signed out.
func (h *helper) login(ctx context.Context) {
	if !h.started {
		fmt.Fprintln(h.errs, "login before start")
		return
	}
	st, err := h.backend.Status(ctx)
	if err == nil && st.NeedsLogin {
		h.requestLogin(ctx)
	}
	h.out.reset()
	h.listenFailed = false
	h.evaluate(ctx)
}

func (h *helper) requestLogin(ctx context.Context) {
	h.loginAsked = true
	if err := h.backend.Login(ctx); err != nil {
		fmt.Fprintln(h.errs, "login:", err)
	}
}

// evaluate reads the status and brings the listener and the daemon up to date.
func (h *helper) evaluate(ctx context.Context) {
	st, err := h.backend.Status(ctx)
	if err != nil {
		if ctx.Err() == nil {
			fmt.Fprintln(h.errs, "status:", err)
			h.out.emit(errorEvent(Problem{Code: codeInternal, Message: "Couldn't read the Tailscale status."}))
		}
		return
	}
	if !st.NeedsLogin {
		h.loginAsked = false
	}
	switch {
	case st.NeedsLogin:
		h.closeServer()
		expired := h.wasRunning || st.HadLogin
		if st.AuthURL != "" {
			h.loginAsked = true
			h.out.emit(needsLoginEvent(st.AuthURL, expired))
		} else if expired && !h.loginAsked {
			// A first sign-in gets its URL from tsnet itself; an expired key doesn't.
			h.requestLogin(ctx)
		}
	case st.NeedsMachineAuth:
		h.closeServer()
		h.out.emit(errorEvent(problemMachineAuth))
	case st.Running:
		h.wasRunning = true
		if st.Funnel != nil {
			h.closeServer()
			h.out.emit(errorEvent(*st.Funnel))
			return
		}
		if h.server != nil && h.dnsName != st.DNSName {
			h.closeServer() // renamed: the Funnel entry is per name
		}
		if h.server != nil {
			h.out.emit(runningEvent(h.dnsName))
		} else if !h.listening && !h.listenFailed {
			h.listening = true
			go func() {
				ln, err := h.backend.Listen()
				h.listened <- listenResult{ln, err}
			}()
		}
	}
}

func (h *helper) opened(ctx context.Context, r listenResult) {
	h.listening = false
	if r.err != nil {
		h.listenFailed = true
		h.out.emit(errorEvent(Problem{Code: codeListenFailed, Message: r.err.Error()}))
		return
	}
	// The status may have moved on while Listen was running.
	st, err := h.backend.Status(ctx)
	if err != nil || !st.Running || st.Funnel != nil {
		_ = r.ln.Close()
		h.evaluate(ctx)
		return
	}
	server := newProxyServer(h.target)
	h.server, h.dnsName = server, st.DNSName
	go func() { _ = server.Serve(r.ln) }()
	h.out.emit(runningEvent(h.dnsName))
}

func (h *helper) closeServer() {
	if h.server != nil {
		_ = h.server.Close() // closes the listener, which removes the Funnel entry
		h.server = nil
	}
}

func (h *helper) shutdown() {
	if h.onStop != nil {
		h.onStop()
	}
	h.closeServer()
	if err := h.backend.Close(); err != nil {
		fmt.Fprintln(h.errs, "close:", err)
	}
}
