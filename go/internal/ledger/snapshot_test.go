package ledger

import "testing"

func TestOnlyAV2SnapshotMayReplaceTheLedger(t *testing.T) {
	ok := map[string]any{"version": "v2", "zones": []any{}, "accounts": []any{}}
	if err := checkSnapshot(ok); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []map[string]any{
		nil,
		{"hello": "wrong file"},
		{"version": "v2", "zones": []any{}},
		{"version": "v1", "zones": []any{}, "accounts": []any{}},
	} {
		if checkSnapshot(bad) == nil {
			t.Fatalf("accepted %v", bad)
		}
	}
}
