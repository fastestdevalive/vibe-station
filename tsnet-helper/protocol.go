// The stdio protocol with the daemon. See PROTOCOL.md; testdata/events.jsonl pins the wire form.
package main

import (
	"bytes"
	"encoding/json"
	"io"
)

// Command is one stdin line.
type Command struct {
	Cmd      string `json:"cmd"`
	Hostname string `json:"hostname,omitempty"`
	Target   string `json:"target,omitempty"`
}

// Event is one stdout line. Expired is a pointer so needs_login always carries it
// and other events never do.
type Event struct {
	Type     string `json:"type"`
	State    string `json:"state,omitempty"`
	URL      string `json:"url,omitempty"`
	Expired  *bool  `json:"expired,omitempty"`
	DNSName  string `json:"dnsName,omitempty"`
	Code     string `json:"code,omitempty"`
	Message  string `json:"message,omitempty"`
	AdminURL string `json:"adminUrl,omitempty"`
}

// Problem is the payload of an error event.
type Problem struct {
	Code     string
	Message  string
	AdminURL string
}

const (
	codeFunnelNotAllowed = "funnel_not_allowed"
	codeHTTPSNotEnabled  = "https_not_enabled"
	codeNeedsMachineAuth = "needs_machine_auth"
	codeListenFailed     = "listen_failed"
	codeInternal         = "internal"
)

var (
	problemFunnel = Problem{codeFunnelNotAllowed, "Funnel is not enabled for this device.",
		"https://login.tailscale.com/admin/acls/file"}
	problemHTTPS = Problem{codeHTTPSNotEnabled, "HTTPS certificates are not enabled for this tailnet.",
		"https://login.tailscale.com/admin/dns"}
	problemMachineAuth = Problem{codeNeedsMachineAuth, "This device is waiting for approval.",
		"https://login.tailscale.com/admin/machines"}
)

func stateEvent(state string) Event { return Event{Type: "state", State: state} }

func needsLoginEvent(url string, expired bool) Event {
	return Event{Type: "needs_login", URL: url, Expired: &expired}
}

func runningEvent(dnsName string) Event { return Event{Type: "running", DNSName: dnsName} }

func errorEvent(p Problem) Event {
	return Event{Type: "error", Code: p.Code, Message: p.Message, AdminURL: p.AdminURL}
}

func encodeEvent(e Event) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(e) // only strings and a bool: cannot fail
	return buf.Bytes()
}

// emitter writes events, skipping one identical to the line before it.
type emitter struct {
	w    io.Writer
	last string
}

func (m *emitter) emit(e Event) {
	line := encodeEvent(e)
	if string(line) == m.last {
		return
	}
	m.last = string(line)
	_, _ = m.w.Write(line) // a closed stdout ends with stdin EOF
}

// reset makes the next event go out even if it repeats the last one.
func (m *emitter) reset() { m.last = "" }
