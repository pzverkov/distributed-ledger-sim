package web

import (
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"strings"

	"time-ledger-sim/go/internal/ledger"
)

const (
	maxBodyBytes     = 1 << 20
	maxRestoreBytes  = 32 << 20 // admin-gated snapshot upload
	maxTransferBytes = 16 << 10 // public write path
)

// LimitBody caps how much of a request body any handler can read.
func LimitBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		limit := int64(maxBodyBytes)
		switch r.URL.Path {
		case "/v1/sim/restore":
			limit = maxRestoreBytes
		case "/v1/transfers":
			limit = maxTransferBytes
		}
		r.Body = http.MaxBytesReader(w, r.Body, limit)
		next.ServeHTTP(w, r)
	})
}

// RequireJSON refuses a POST body of any other content type. A browser sends a text/plain
// POST across origins without a preflight, so decoding one would let any page write.
func RequireJSON(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.ContentLength != 0 {
			t, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if t != "application/json" && !strings.HasSuffix(t, "+json") {
				http.Error(w, "content-type must be application/json", http.StatusUnsupportedMediaType)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// publicMessage returns the text of errors meant for callers and nothing else.
func publicMessage(err error) string {
	var user ledger.UserError
	if errors.As(err, &user) {
		return user.Error()
	}
	return "internal error"
}

// fail logs the cause and answers without database or network detail.
func fail(w http.ResponseWriter, err error, status int) {
	msg := publicMessage(err)
	if msg == "internal error" {
		slog.Error("request failed", "status", status, "err", err.Error())
		if status == http.StatusNotFound {
			msg = "not found"
		}
	}
	http.Error(w, msg, status)
}
