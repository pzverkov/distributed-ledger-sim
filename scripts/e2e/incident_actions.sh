#!/usr/bin/env bash
# Concurrent incident updates must all persist, and checklist ticks are recorded.
# Env: BASE_URL (default http://localhost:8081), ADMIN_KEY (default test-admin-key)
set -euo pipefail

export BASE_URL="${BASE_URL:-http://localhost:8081}"
export ADMIN_KEY="${ADMIN_KEY:-test-admin-key}"
AMOUNT=$((100000 + RANDOM))

curl -fsS -o /dev/null -X POST "$BASE_URL/v1/transfers" -H 'Content-Type: application/json' \
  -d "{\"request_id\":\"inc-$(date +%s)-$$\",\"from_account\":\"inc-a\",\"to_account\":\"inc-b\",\"amount_units\":$AMOUNT,\"zone_id\":\"zone-eu\"}"

find_incident() {
  curl -fsS "$BASE_URL/v1/incidents?limit=2000" | python3 -c "import sys,json;print(next((i['id'] for i in json.load(sys.stdin)['incidents'] if i['details'].get('amount_units')==$AMOUNT), ''))"
}
export ID=""
for _ in $(seq 1 120); do ID="$(find_incident)"; [ -n "$ID" ] && break; sleep 0.5; done
[ -n "$ID" ] || { echo "FAIL: no incident for the large transfer" >&2; exit 1; }

act() { # <json body>
  curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE_URL/v1/incidents/$ID/action" \
    -H 'Content-Type: application/json' -H "X-Admin-Key: $ADMIN_KEY" -H 'X-Actor: e2e' -d "$1"
}
export -f act
check() { # <description> <python expression over incident i>
  curl -fsS "$BASE_URL/v1/incidents/$ID" | python3 -c "import sys,json;i=json.load(sys.stdin);sys.exit(0 if ($2) else 1)" ||
    { echo "FAIL: $1" >&2; curl -s "$BASE_URL/v1/incidents/$ID" >&2; exit 1; }
  echo "ok: $1"
}

seq 1 20 | xargs -P20 -n1 bash -c 'act "{\"action\":\"ACK\",\"note\":\"note-$1\"}" >/dev/null' _
check "20 concurrent notes all persist" "len(i['details'].get('notes', [])) == 20"

[ "$(act '{"action":"CHECK_STEP","step":"confirm-amount"}')" = 200 ] || { echo "FAIL: CHECK_STEP rejected" >&2; exit 1; }
check "ticked step records the actor" "[s for s in i['details']['checklist'] if s['id']=='confirm-amount' and s['done'] and s['by']=='e2e']"
[ "$(act '{"action":"UNCHECK_STEP","step":"confirm-amount"}')" = 200 ] || { echo "FAIL: UNCHECK_STEP rejected" >&2; exit 1; }
check "unticked step is open again" "not any(s['done'] for s in i['details']['checklist'])"
[ "$(act '{"action":"CHECK_STEP","step":"nope"}')" != 200 ] || { echo "FAIL: unknown step accepted" >&2; exit 1; }
check "incident status stays ACK" "i['status'] == 'ACK'"
curl -fsS "$BASE_URL/v1/zones/zone-eu/audit?limit=5" | grep -q INCIDENT_CHECK_STEP || { echo "FAIL: tick not in the zone audit" >&2; exit 1; }
# a snapshot holding incidents and audit rows restores
snap="$(mktemp)"
trap 'rm -f "$snap"' EXIT
curl -fsS -X POST "$BASE_URL/v1/sim/snapshot" -H "X-Admin-Key: $ADMIN_KEY" -o "$snap"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/v1/sim/restore" -H 'Content-Type: application/json' -H "X-Admin-Key: $ADMIN_KEY" --data-binary "@$snap")"
[ "$code" = 200 ] || { echo "FAIL: restore returned $code" >&2; exit 1; }
echo "ok: snapshot restores"
code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE_URL/v1/transfers" -H 'Content-Type: application/json' \
  -d '{"request_id":"empty-account","from_account":"","to_account":"","amount_units":1,"zone_id":"zone-eu"}')"
[ "$code" = 400 ] || { echo "FAIL: transfer with empty accounts returned $code" >&2; exit 1; }
echo "ok: empty accounts rejected"
# a partial controls update leaves the other settings alone
controls() { # <json body>
  curl -fsS -X POST "$BASE_URL/v1/zones/zone-eu/controls" -H 'Content-Type: application/json' -H "X-Admin-Key: $ADMIN_KEY" -d "$1"
}
controls '{"writes_blocked":true,"cross_zone_throttle":40,"spool_enabled":true}' >/dev/null
after="$(controls '{"cross_zone_throttle":70}')"
controls '{"writes_blocked":false,"cross_zone_throttle":100,"spool_enabled":false}' >/dev/null
echo "$after" | python3 -c "import sys,json;c=json.load(sys.stdin);sys.exit(0 if (c['writes_blocked'], c['cross_zone_throttle'], c['spool_enabled']) == (True, 70, True) else 1)" ||
  { echo "FAIL: partial update changed omitted controls: $after" >&2; exit 1; }
echo "ok: partial controls update keeps the rest"
echo "ok: incident actions on $BASE_URL"
