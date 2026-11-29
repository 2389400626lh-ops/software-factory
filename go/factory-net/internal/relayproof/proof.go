// Package relayproof binds streaming admission to the TLS connection carrying the bytes.
package relayproof

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"
)

var raw = base64.RawURLEncoding.Strict()

func hash(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }
func Exporter(state *tls.ConnectionState) ([]byte, error) {
	if state == nil || !state.HandshakeComplete || state.Version != tls.VersionTLS13 {
		return nil, errors.New("relay requires established TLS 1.3")
	}
	return state.ExportKeyingMaterial("EXPORTER-agentrail-relay-v1", []byte{}, 32)
}
func message(r *http.Request, origin, key string, exporter []byte) []byte {
	h := r.Header
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode([]string{
		"factory-relay-v1", origin, h.Get("X-Factory-Node"), key, h.Get("X-Factory-Grant"),
		r.Method, r.URL.RequestURI(), h.Get("Content-Type"),
		hash([]byte(h.Get("Authorization"))), hash([]byte(h.Get("X-Api-Key"))),
		h.Get("X-Device-Time"), h.Get("X-Device-Nonce"), raw.EncodeToString(exporter),
	})
	// encoding/json escapes the two JavaScript line separators; JSON.stringify
	// emits their UTF-8 bytes. Skip other escape pairs, including literal backslashes.
	encoded := bytes.TrimSuffix(b.Bytes(), []byte("\n"))
	if !bytes.Contains(encoded, []byte(`\u202`)) {
		return encoded
	}
	var canonical bytes.Buffer
	for i := 0; i < len(encoded); i++ {
		if encoded[i] == '\\' {
			switch {
			case bytes.HasPrefix(encoded[i:], []byte(`\u2028`)):
				canonical.WriteRune('\u2028')
				i += 5
				continue
			case bytes.HasPrefix(encoded[i:], []byte(`\u2029`)):
				canonical.WriteRune('\u2029')
				i += 5
				continue
			}
			canonical.WriteByte(encoded[i])
			i++
		}
		canonical.WriteByte(encoded[i])
	}
	return canonical.Bytes()
}
func Sign(r *http.Request, origin, node, grant string, key ed25519.PrivateKey, state *tls.ConnectionState) error {
	exporter, err := Exporter(state)
	if err != nil {
		return err
	}
	der, err := x509.MarshalPKIXPublicKey(key.Public())
	if err != nil {
		return err
	}
	nonce := make([]byte, 24)
	if _, err := rand.Read(nonce); err != nil {
		return err
	}
	h := r.Header
	h.Set("X-Factory-Node", node)
	h.Set("X-Factory-Grant", grant)
	h.Set("X-Device-Public", raw.EncodeToString(der))
	h.Set("X-Device-Nonce", raw.EncodeToString(nonce))
	h.Set("X-Device-Time", strconv.FormatInt(time.Now().UnixMilli(), 10))
	h.Set("X-Device-Signature", raw.EncodeToString(ed25519.Sign(key, message(r, origin, "sha256:"+hash(der), exporter))))
	return nil
}
func Valid(r *http.Request, origin, key string, exporter []byte, now time.Time) bool {
	h := r.Header
	for _, name := range []string{"Authorization", "X-Api-Key", "Content-Type", "X-Factory-Node", "X-Factory-Grant", "X-Device-Public", "X-Device-Nonce", "X-Device-Time", "X-Device-Signature"} {
		if len(h.Values(name)) > 1 {
			return false
		}
	}
	if !Fresh(r, now) {
		return false
	}
	nonce, err := raw.DecodeString(h.Get("X-Device-Nonce"))
	if err != nil || len(nonce) != 24 {
		return false
	}
	der, err := raw.DecodeString(h.Get("X-Device-Public"))
	if err != nil || len(der) != 44 || "sha256:"+hash(der) != key {
		return false
	}
	pub, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return false
	}
	pk, ok := pub.(ed25519.PublicKey)
	if !ok {
		return false
	}
	sig, err := raw.DecodeString(h.Get("X-Device-Signature"))
	return err == nil && len(exporter) == 32 && ed25519.Verify(pk, message(r, origin, key, exporter), sig)
}

// Recheck after a potentially slow directory lookup, immediately before consuming the nonce.
func Fresh(r *http.Request, now time.Time) bool {
	text := r.Header.Get("X-Device-Time")
	at, err := strconv.ParseInt(text, 10, 64)
	return err == nil && strconv.FormatInt(at, 10) == text && at >= now.UnixMilli()-60000 && at <= now.UnixMilli()+60000
}
