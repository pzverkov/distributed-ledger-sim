#!/usr/bin/env bash
# Checks the limits a public deployment relies on, against both backends:
#   - a transfer body over 16 KiB is refused with 413
#   - MAX_STORED_TRANSFERS refuses new transfers with 503 once reached,
#     while a replayed request_id still answers 200
#   - a transfer sent as text/plain is refused with 415, so another site cannot post one unasked
#   - a browser may send X-Actor
#   - a backend asked to stop exits cleanly instead of being killed
# Recreates each backend with a cap, then puts it back without one.
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-ci/docker-compose.test.yml}"
ZONE="zone-eu"

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

stored() {
  compose exec -T postgres psql -U postgres -d timeledger -tAc \
    "SELECT (SELECT count(*) FROM transactions) + (SELECT count(*) FROM spooled_transfers)" | tr -d '[:space:]'
}

restart() { # <service> <port> <cap>
  MAX_STORED_TRANSFERS="$3" compose up -d --no-build --no-deps --force-recreate "$1" >/dev/null 2>&1
  for _ in $(seq 1 60); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$2/readyz")" = "200" ] && return 0
    sleep 1
  done
  echo "FAIL: $1 did not become ready" >&2
  exit 1
}

post() { # <port> <request_id> <metadata json>
  printf '{"request_id":"%s","from_account":"a","to_account":"b","amount_units":1,"zone_id":"%s","metadata":%s}' "$2" "$ZONE" "$3" |
    curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$1/v1/transfers" \
      -H 'Content-Type: application/json' --data-binary @-
}

expect() { # <description> <got> <want>
  [ "$2" = "$3" ] || { echo "FAIL: $1 - got $2, want $3" >&2; exit 1; }
  echo "ok: $1 ($2)"
}

trap 'restart sim-go 8080 0; restart sim-rust 8081 0' EXIT

big="{\"note\":\"$(head -c 20000 /dev/zero | tr '\0' x)\"}"
for pair in sim-go:8080 sim-rust:8081; do
  svc="${pair%:*}" port="${pair#*:}" id="cap-${pair%:*}-$(date +%s)-$$"
  restart "$svc" "$port" "$(($(stored) + 1))"
  expect "$svc refuses an oversized body" "$(post "$port" "$id-big" "$big")" 413
  expect "$svc accepts the last transfer under the cap" "$(post "$port" "$id-1" '{}')" 200
  expect "$svc refuses a transfer past the cap" "$(post "$port" "$id-2" '{}')" 503
  expect "$svc still answers a replay" "$(post "$port" "$id-1" '{}')" 200
  expect "$svc refuses a body that is not JSON" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$port/v1/transfers" -H 'Content-Type: text/plain' --data-binary '{}')" 415
  allowed="$(curl -s -D - -o /dev/null -X OPTIONS "http://localhost:$port/v1/transfers" -H 'Origin: http://localhost:5173' -H 'Access-Control-Request-Method: POST' | tr -d '\r' | grep -i '^access-control-allow-headers:' | grep -ci 'x-actor' || true)"
  expect "$svc lets a browser send X-Actor" "$allowed" 1
  compose stop "$svc" >/dev/null 2>&1
  expect "$svc stops cleanly" "$(docker inspect -f '{{.State.ExitCode}}' "$(compose ps -aq "$svc")")" 0
done
