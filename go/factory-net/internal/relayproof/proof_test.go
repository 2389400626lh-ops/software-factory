package relayproof

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestGolden(t *testing.T) {
	var v struct {
		Origin, Method, Path, Key, Exporter string
		Headers                             map[string]string
	}
	b, err := os.ReadFile("testdata/admission.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(v.Method, v.Path, nil)
	for k, val := range v.Headers {
		r.Header.Set(k, val)
	}
	x, _ := raw.DecodeString(v.Exporter)
	now := time.UnixMilli(1796000000000)
	if !Valid(r, v.Origin, v.Key, x, now) {
		t.Fatal("golden proof rejected")
	}
	x[0] ^= 1
	if Valid(r, v.Origin, v.Key, x, now) {
		t.Fatal("foreign exporter accepted")
	}
}
