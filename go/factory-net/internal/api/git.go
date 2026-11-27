package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"
)

// GitHandler is also the owner-only control plane for the standalone
// git-proxy subcommand. Never mount it on a git traffic listener.
func GitHandler(proxy *gitproxy.Proxy) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /git/sessions", func(w http.ResponseWriter, r *http.Request) {
		var req gitproxy.Request
		if !gitJSON(w, r, &req) {
			return
		}
		remote, err := proxy.Open(req)
		if err != nil {
			gitError(w, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 201, remote)
	})
	mux.HandleFunc("PUT /git/sessions/{id}/credential", func(w http.ResponseWriter, r *http.Request) {
		var c gitproxy.Credential
		if !gitJSON(w, r, &c) {
			return
		}
		if err := proxy.Update(r.PathValue("id"), c); err != nil {
			gitError(w, err)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /git/sessions/{id}/extend", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ExpiresAt int64 `json:"expiresAt"`
		}
		if !gitJSON(w, r, &req) {
			return
		}
		expiresAt, err := proxy.Extend(r.PathValue("id"), req.ExpiresAt)
		if err != nil {
			gitError(w, err)
			return
		}
		req.ExpiresAt = expiresAt
		writeJSON(w, 200, req)
	})
	mux.HandleFunc("POST /git/sessions/{id}/freeze", func(w http.ResponseWriter, r *http.Request) {
		if err := proxy.Freeze(r.Context(), r.PathValue("id")); err != nil {
			gitError(w, err)
			return
		}
		writeJSON(w, 200, struct {
			Frozen bool `json:"frozen"`
		}{true})
	})
	mux.HandleFunc("GET /git/sessions/{id}/pushes", func(w http.ResponseWriter, r *http.Request) {
		records, err := proxy.Pushes(r.PathValue("id"))
		if err != nil {
			gitError(w, err)
			return
		}
		writeJSON(w, 200, records)
	})
	mux.HandleFunc("DELETE /git/sessions/{id}", func(w http.ResponseWriter, r *http.Request) {
		if err := proxy.Revoke(r.PathValue("id")); err != nil {
			gitError(w, err)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		path := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		if len(path) >= 2 && path[0] == "git" && path[1] == "sessions" &&
			(len(path) <= 3 || len(path) == 4 && (path[3] == "credential" || path[3] == "pushes" || path[3] == "extend" || path[3] == "freeze")) {
			writeError(w, 405, CodeMethodNotAllowed, "method not allowed on this git session endpoint")
			return
		}
		writeError(w, 404, CodeNotFound, "no such git session endpoint")
	})
	return mux
}

func gitJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(v) != nil || dec.Decode(&struct{}{}) != io.EOF {
		writeError(w, 400, CodeBadRequest, "invalid git session request")
		return false
	}
	return true
}

func gitError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		writeError(w, http.StatusRequestTimeout, CodeUnavailable, "waiting for git push evidence was interrupted")
	case errors.Is(err, gitproxy.ErrMissing):
		writeError(w, 404, CodeNotFound, err.Error())
	case errors.Is(err, gitproxy.ErrConflict):
		writeError(w, 409, CodeConflict, err.Error())
	case errors.Is(err, gitproxy.ErrDocker), errors.Is(err, gitproxy.ErrRevocationCapacity):
		writeError(w, 503, CodeUnavailable, err.Error())
	case errors.Is(err, gitproxy.ErrExpiry):
		writeError(w, 400, CodeBadRequest, err.Error())
	default:
		writeError(w, 400, CodeBadRequest, gitproxy.ErrInvalid.Error())
	}
}
