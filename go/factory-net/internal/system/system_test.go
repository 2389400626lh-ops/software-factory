package system

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"tailscale.com/ipn/ipnstate"
)

func TestDetectLocalAPI(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "fns-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "local.sock")
	if _, err := Detect(t.Context(), socket); err == nil {
		t.Fatal("missing daemon detected")
	}
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	status := make(chan string, 1)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/localapi/v0/status":
			_ = json.NewEncoder(w).Encode(ipnstate.Status{BackendState: <-status})
		case "/localapi/v0/whois":
			if r.URL.Query().Get("addr") != "100.64.0.1:42" {
				t.Error("missing remote address")
			}
			_, _ = w.Write([]byte(`{"Node":{"StableID":"test-node"}}`))
		case "/localapi/v0/dial":
			if r.Header.Get("Dial-Host") == "100.64.0.2" {
				w.Header().Set("Dial-Self", "true")
				w.Header().Set("Dial-Addr", "127.0.0.1:80")
				return
			}
			if r.Header.Get("Dial-Host") != "100.64.0.1" || r.Header.Get("Dial-Port") != "80" {
				t.Error("incorrect dial target")
			}
			conn, buf, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			_, _ = buf.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ts-dial\r\n\r\ntest")
			_ = buf.Flush()
		default:
			http.NotFound(w, r)
		}
	})}
	defer srv.Close()
	go srv.Serve(ln)
	status <- "Stopped"
	if _, err := Detect(t.Context(), socket); err == nil {
		t.Fatal("stopped daemon detected")
	}
	status <- "Running"
	n, err := Detect(t.Context(), socket)
	if err != nil {
		t.Fatal(err)
	}
	who, err := n.WhoIs(t.Context(), "100.64.0.1:42")
	if err != nil || who.Node.StableID != "test-node" {
		t.Fatalf("WhoIs: %v, %v", who, err)
	}
	if _, err := n.Dial(context.Background(), "127.0.0.1:80"); err == nil {
		t.Fatal("accepted a non-tailnet dial")
	}
	if _, err := n.Dial(t.Context(), "100.64.0.2:80"); err == nil {
		t.Fatal("accepted a host-network fallback")
	}
	conn, err := n.Dial(t.Context(), "100.64.0.1:80")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	payload, err := io.ReadAll(conn)
	if err != nil || string(payload) != "test" {
		t.Fatalf("tailnet dial: %v, %q", err, payload)
	}
}
