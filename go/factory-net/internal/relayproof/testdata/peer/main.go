// A one-connection TLS peer for the Node and Bun exporter interop test.
package main

import (
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/relayproof"
)

func main() {
	s := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := relayproof.Exporter(r.TLS)
		if err != nil {
			panic(err)
		}
		fmt.Fprint(w, base64.RawURLEncoding.EncodeToString(b))
	}))
	s.TLS = &tls.Config{MinVersion: tls.VersionTLS13}
	s.StartTLS()
	defer s.Close()
	json.NewEncoder(os.Stdout).Encode(map[string]string{"origin": s.URL, "ca": string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Certificate().Raw}))})
	io.Copy(io.Discard, os.Stdin)
}
