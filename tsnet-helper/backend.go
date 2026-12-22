// What the helper needs from Tailscale, and the tsnet implementation of it.
package main

import (
	"context"
	"io"
	"log"
	"net"
	"os"
	"strings"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg/nodecap"
	"tailscale.com/tsnet"
)

const funnelPort = 443

// Status is the part of the node's state the helper acts on.
type Status struct {
	NeedsLogin       bool
	NeedsMachineAuth bool
	Running          bool
	// AuthURL is the sign-in page, once the control server has sent one.
	AuthURL string
	// HadLogin is true when this state dir has signed in before.
	HadLogin bool
	DNSName  string
	// Funnel says why Funnel can't be used (only meaningful while Running).
	Funnel *Problem
}

// Backend is the node. tests use a fake.
type Backend interface {
	Start(hostname string) error
	// Changes signals that Status may differ from the last read.
	Changes() <-chan struct{}
	Status(ctx context.Context) (Status, error)
	// Login asks for an interactive sign-in URL.
	Login(ctx context.Context) error
	// Listen opens the public Funnel listener. Call it only while Running.
	Listen() (net.Listener, error)
	Close() error
}

type tsnetBackend struct {
	dir     string
	server  *tsnet.Server
	client  *local.Client
	changes chan struct{}
	ctx     context.Context
	cancel  context.CancelFunc
}

func newTsnetBackend(dir string) *tsnetBackend {
	ctx, cancel := context.WithCancel(context.Background())
	return &tsnetBackend{dir: dir, changes: make(chan struct{}, 1), ctx: ctx, cancel: cancel}
}

// hardenEnv keeps the node interactive-login only and silent. It runs before any
// tsnet code. Libraries that use the std logger could print sign-in URLs, and
// stderr is for errors only, so that logger is discarded too.
func hardenEnv() {
	for _, k := range []string{
		"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID",
		"TS_ID_TOKEN", "TS_AUDIENCE", "TS_CONTROL_URL",
	} {
		_ = os.Unsetenv(k)
	}
	_ = os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	log.SetOutput(io.Discard)
}

func (b *tsnetBackend) Start(hostname string) error {
	discard := func(string, ...any) {}
	b.server = &tsnet.Server{
		Dir:       b.dir,
		Hostname:  hostname,
		Ephemeral: false,
		Logf:      discard,
		UserLogf:  discard,
	}
	client, err := b.server.LocalClient() // starts the server
	if err != nil {
		return err
	}
	b.client = client
	go b.watch()
	return nil
}

func (b *tsnetBackend) signal() {
	select {
	case b.changes <- struct{}{}:
	default:
	}
}

// watch turns IPN bus notifications into change signals, reconnecting until Close.
func (b *tsnetBackend) watch() {
	for b.ctx.Err() == nil {
		watcher, err := b.client.WatchIPNBus(b.ctx, ipn.NotifyInitialState)
		if err == nil {
			for {
				if _, err := watcher.Next(); err != nil {
					break
				}
				b.signal()
			}
			watcher.Close()
		}
		select {
		case <-b.ctx.Done():
		case <-time.After(time.Second):
		}
	}
}

func (b *tsnetBackend) Changes() <-chan struct{} { return b.changes }

func (b *tsnetBackend) Status(ctx context.Context) (Status, error) {
	st, err := b.client.StatusWithoutPeers(ctx)
	if err != nil {
		return Status{}, err
	}
	return statusFrom(st), nil
}

func statusFrom(st *ipnstate.Status) Status {
	expired := st.Self != nil && st.Self.Expired
	out := Status{
		NeedsLogin: st.BackendState == ipn.NeedsLogin.String() || expired,
		AuthURL:    st.AuthURL,
		HadLogin:   st.HaveNodeKey || expired,
	}
	if out.NeedsLogin {
		return out
	}
	out.NeedsMachineAuth = st.BackendState == ipn.NeedsMachineAuth.String()
	out.Running = st.BackendState == ipn.Running.String() && st.Self != nil
	if !out.Running {
		return out
	}
	if len(st.CertDomains) > 0 {
		out.DNSName = st.CertDomains[0] // the name Funnel serves
	} else {
		out.DNSName = strings.TrimSuffix(st.Self.DNSName, ".")
	}
	out.Funnel = checkFunnel(st.Self, len(st.CertDomains) > 0)
	return out
}

// checkFunnel is ipn.CheckFunnelAccess with the two causes told apart.
func checkFunnel(self *ipnstate.PeerStatus, hasCertDomain bool) *Problem {
	if !self.HasCap(nodecap.HTTPS) || !hasCertDomain {
		return &problemHTTPS
	}
	if ipn.CheckFunnelAccess(funnelPort, self) != nil {
		return &problemFunnel
	}
	return nil
}

func (b *tsnetBackend) Login(ctx context.Context) error {
	return b.client.StartLoginInteractive(ctx)
}

func (b *tsnetBackend) Listen() (net.Listener, error) {
	// No FunnelOnly: the same address also works from inside the tailnet.
	return b.server.ListenFunnel("tcp", ":443")
}

func (b *tsnetBackend) Close() error {
	b.cancel()
	if b.client == nil { // never started
		return nil
	}
	return b.server.Close()
}
