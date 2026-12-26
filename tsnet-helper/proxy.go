// Reverse proxy from the Funnel listener to the loopback MCP port.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"tailscale.com/ipn"
)

const clientIPHeader = "X-Vst-Client-Ip"

type clientIPKey struct{}

// checkTarget accepts only a loopback IP literal with a port: a name could
// resolve elsewhere.
func checkTarget(target string) error {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		return errors.New("target must be a loopback address")
	}
	ip, err := netip.ParseAddr(host)
	n, perr := strconv.ParseUint(port, 10, 16)
	if err != nil || perr != nil || n == 0 || !ip.IsLoopback() {
		return errors.New("target must be a loopback address")
	}
	return nil
}

// clientAddr is the caller's real address. Over Funnel, RemoteAddr is the relay.
func clientAddr(c net.Conn) string {
	if t, ok := c.(*tls.Conn); ok {
		c = t.NetConn()
	}
	if f, ok := c.(*ipn.FunnelConn); ok && f.Src.IsValid() {
		return f.Src.Addr().Unmap().String()
	}
	host, _, err := net.SplitHostPort(c.RemoteAddr().String())
	if err != nil {
		return ""
	}
	return host
}

func newProxyServer(target string) *http.Server {
	dest := &url.URL{Scheme: "http", Host: target}
	quiet := log.New(io.Discard, "", 0)
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(dest)
			r.Out.Host = r.In.Host
			for name := range r.Out.Header {
				if strings.HasPrefix(name, "X-Forwarded-") {
					r.Out.Header.Del(name)
				}
			}
			r.Out.Header.Del(clientIPHeader)
			if ip, ok := r.In.Context().Value(clientIPKey{}).(string); ok && ip != "" {
				r.Out.Header.Set(clientIPHeader, ip)
			}
		},
		// Proxy stays nil: never send this traffic to an environment proxy.
		Transport: &http.Transport{IdleConnTimeout: 90 * time.Second},
		ErrorLog:  quiet,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			w.WriteHeader(http.StatusBadGateway)
		},
	}
	return &http.Server{
		Handler:           proxy,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		IdleTimeout:       2 * time.Minute,
		ErrorLog:          quiet, // TLS handshake noise from the internet
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, clientIPKey{}, clientAddr(c))
		},
	}
}
