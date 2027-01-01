package messaging

import "testing"

func TestStorableKeepsWhatJSONBRefuses(t *testing.T) {
	if got := storable([]byte(`{"a":1}`)); got != `{"a":1}` {
		t.Errorf("plain JSON changed: %s", got)
	}
	for body, want := range map[string]string{
		"\x00":     `{"raw_hex":"00"}`,
		"\xff":     `{"raw_hex":"ff"}`,
		`"\u0000"`: `{"raw_hex":"225c753030303022"}`,
		`1e999999`: `{"raw_hex":"3165393939393939"}`,
		"\"\xff\"": `{"raw_hex":"22ff22"}`,
	} {
		if got := storable([]byte(body)); got != want {
			t.Errorf("storable(%q) = %s, want %s", body, got, want)
		}
	}
}
