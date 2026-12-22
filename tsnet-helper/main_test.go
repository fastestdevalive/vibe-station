package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn"
)

type fakeBackend struct {
	changes chan struct{}
	status  chan Status // holds exactly the current status
	started chan string
}

func newFake(st Status) *fakeBackend {
	f := &fakeBackend{make(chan struct{}, 1), make(chan Status, 1), make(chan string, 1)}
	f.status <- st
	return f
}

func (f *fakeBackend) set(st Status) {
	<-f.status
	f.status <- st
	f.changes <- struct{}{}
}

func (f *fakeBackend) Start(hostname string) error { f.started <- hostname; return nil }
func (f *fakeBackend) Changes() <-chan struct{}    { return f.changes }
func (f *fakeBackend) Login(context.Context) error { return nil }
func (f *fakeBackend) Close() error                { return nil }
func (f *fakeBackend) Listen() (net.Listener, error) {
	return net.Listen("tcp", "127.0.0.1:0")
}
func (f *fakeBackend) Status(context.Context) (Status, error) {
	st := <-f.status
	f.status <- st
	return st, nil
}

type session struct {
	stdin  *io.PipeWriter
	events *bufio.Scanner
	done   chan struct{}
}

func startSession(t *testing.T, backend Backend) *session {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	s := &session{inW, bufio.NewScanner(outR), make(chan struct{})}
	h := &helper{backend: backend, out: &emitter{w: outW}, errs: io.Discard}
	go func() {
		h.run(context.Background(), inR, nil)
		outW.Close()
		close(s.done)
	}()
	t.Cleanup(func() { inW.Close(); go io.Copy(io.Discard, outR); <-s.done })
	return s
}

func (s *session) send(t *testing.T, line string) {
	t.Helper()
	if _, err := io.WriteString(s.stdin, line+"\n"); err != nil {
		t.Fatal(err)
	}
}

func (s *session) expect(t *testing.T, want string) {
	t.Helper()
	if !s.events.Scan() {
		t.Fatalf("stdout closed, wanted %s", want)
	}
	if got := s.events.Text(); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

const startLine = `{"cmd":"start","hostname":"studio-mac-mcp","target":"127.0.0.1:7621"}`

func TestSignInRunExpire(t *testing.T) {
	f := newFake(Status{NeedsLogin: true, AuthURL: "https://login.tailscale.com/a/0000000000000"})
	s := startSession(t, f)
	s.send(t, startLine)
	s.expect(t, `{"type":"state","state":"starting"}`)
	s.expect(t, `{"type":"needs_login","url":"https://login.tailscale.com/a/0000000000000","expired":false}`)
	if got := <-f.started; got != "studio-mac-mcp" {
		t.Fatalf("hostname %q", got)
	}
	f.set(Status{Running: true, DNSName: "studio-mac-mcp.tail4c2e.ts.net"})
	s.expect(t, `{"type":"running","dnsName":"studio-mac-mcp.tail4c2e.ts.net"}`)
	f.set(Status{NeedsLogin: true, AuthURL: "https://login.tailscale.com/a/1111111111111"})
	s.expect(t, `{"type":"needs_login","url":"https://login.tailscale.com/a/1111111111111","expired":true}`)
}

func TestFunnelDenied(t *testing.T) {
	s := startSession(t, newFake(Status{Running: true, DNSName: "x.ts.net", Funnel: &problemFunnel}))
	s.send(t, startLine)
	s.expect(t, `{"type":"state","state":"starting"}`)
	s.expect(t, `{"type":"error","code":"funnel_not_allowed","message":"Funnel is not enabled for this device.","adminUrl":"https://login.tailscale.com/admin/acls/file"}`)
}

func TestStdinEOFExits(t *testing.T) {
	s := startSession(t, newFake(Status{}))
	s.send(t, startLine)
	s.expect(t, `{"type":"state","state":"starting"}`)
	s.stdin.Close()
	select {
	case <-s.done:
	case <-time.After(10 * time.Second):
		t.Fatal("still running after stdin EOF")
	}
}

func TestNonLoopbackTargetRejected(t *testing.T) {
	for _, target := range []string{"192.168.1.2:7621", "0.0.0.0:7621", "localhost:7621", "example.com:80", ":7621", "127.0.0.1:0"} {
		if checkTarget(target) == nil {
			t.Errorf("%q accepted", target)
		}
	}
	f := newFake(Status{})
	s := startSession(t, f)
	s.send(t, `{"cmd":"start","hostname":"h","target":"10.0.0.1:7621"}`)
	s.expect(t, `{"type":"error","code":"internal","message":"The target must be a loopback address."}`)
	if len(f.started) != 0 {
		t.Fatal("backend started for a rejected target")
	}
}

func TestProxyReplacesClientHeaders(t *testing.T) {
	var got *http.Request
	upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = r }))
	defer upstream.Close()
	front := httptest.NewUnstartedServer(nil)
	front.Config = newProxyServer(upstream.Listener.Addr().String())
	front.Start()
	defer front.Close()

	req, _ := http.NewRequest("POST", front.URL+"/mcp", nil)
	req.Host = "studio-mac-mcp.tail4c2e.ts.net"
	req.Header.Set("x-vst-client-ip", "6.6.6.6")
	req.Header.Set("X-Forwarded-For", "6.6.6.6")
	req.Header.Set("X-Forwarded-Port", "1")
	req.Header.Set("Connection", "x-vst-client-ip")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if v := got.Header.Values("x-vst-client-ip"); len(v) != 1 || v[0] != "127.0.0.1" {
		t.Errorf("client ip %q", v)
	}
	for name := range got.Header {
		if strings.HasPrefix(name, "X-Forwarded-") {
			t.Errorf("%s passed through", name)
		}
	}
	if got.Host != "studio-mac-mcp.tail4c2e.ts.net" {
		t.Errorf("host %q", got.Host)
	}

	funnel := tls.Server(&ipn.FunnelConn{Src: netip.MustParseAddrPort("203.0.113.9:5555")}, &tls.Config{})
	if ip := clientAddr(funnel); ip != "203.0.113.9" {
		t.Errorf("funnel client %q", ip)
	}
}

// The daemon's tests read the same file, so both sides agree on the wire form.
func TestEventsMatchSharedFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/events.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.SplitAfter(string(data), "\n") {
		if line == "" {
			continue
		}
		var e Event
		dec := json.NewDecoder(strings.NewReader(line))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&e); err != nil {
			t.Fatal(err)
		}
		if got := string(encodeEvent(e)); got != line {
			t.Errorf("got  %swant %s", got, line)
		}
	}
}
