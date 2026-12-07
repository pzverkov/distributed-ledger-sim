package web

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLimitBody(t *testing.T) {
	read := LimitBody(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.ReadAll(r.Body); err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
		}
	}))
	big := strings.Repeat("a", 2<<20)
	for path, want := range map[string]int{"/v1/transfers": 413, "/v1/sim/restore": 200} {
		rec := httptest.NewRecorder()
		read.ServeHTTP(rec, httptest.NewRequest("POST", path, strings.NewReader(big)))
		if rec.Code != want {
			t.Fatalf("%s: got %d, want %d", path, rec.Code, want)
		}
	}
}

func TestPublicMessageHidesInternalErrors(t *testing.T) {
	if got := publicMessage(errors.New("dial tcp 10.0.0.5:5432: refused")); strings.Contains(got, "10.0.0.5") {
		t.Fatalf("leaked internal detail: %q", got)
	}
}
