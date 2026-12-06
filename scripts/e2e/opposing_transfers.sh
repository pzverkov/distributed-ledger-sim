#!/usr/bin/env bash
# Opposing transfers on one account pair must all apply (no deadlock).
# Env: BASE_URL (default http://localhost:8081)
set -euo pipefail

export BASE_URL="${BASE_URL:-http://localhost:8081}"
export REQ_ID="opp-$(date +%s)-$$"

post_opposing() {
  local from=opp-a to=opp-b
  if [ $(($1 % 2)) = 1 ]; then from=opp-b to=opp-a; fi
  curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE_URL/v1/transfers" -H 'Content-Type: application/json' \
    -d "{\"request_id\":\"$REQ_ID-$1\",\"from_account\":\"$from\",\"to_account\":\"$to\",\"amount_units\":1,\"zone_id\":\"zone-eu\"}"
}
export -f post_opposing

ok="$(seq 1 400 | xargs -P32 -n1 bash -c 'post_opposing "$1"' _ | grep -c '^200$' || true)"
[ "$ok" = 400 ] || { echo "FAIL: only $ok of 400 opposing transfers applied" >&2; exit 1; }
echo "ok: 400 opposing transfers applied on $BASE_URL"
