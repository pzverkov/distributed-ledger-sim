#!/usr/bin/env bash
# Checks the ledger's record keeping against both backends:
#   - two replays at once apply each spooled transfer once and leave it APPLIED
#   - a database error during replay leaves the transfer PENDING, and the next replay applies it
#   - a transfer that can never apply is marked FAILED, so it does not hold up the queue
#   - a transfer over the per-transfer maximum is refused
#   - a balance past 2^53 comes back from a snapshot unchanged
#   - identical concurrent requests all get the same answer
#   - a retry of a spooled transfer that failed is told so
#   - a retry after a restore is refused, not applied again
#   - a restore keeps the audit log and records itself
#   - a transfer that commits while a restore runs is still remembered
#   - a snapshot asked for while a restore runs is not empty
#   - a snapshot that would drop pending transfers is refused
#   - an account in a blocked zone cannot be debited through another zone, and can still receive
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-ci/docker-compose.test.yml}"
ZONE="zone-eu"
KEY="test-admin-key"
RUN="li-$(date +%s)-$$"

sql() { docker compose -f "$COMPOSE_FILE" exec -T postgres psql -U postgres -d timeledger -tAqc "$1" | tr -d '\r'; }

api() { # <port> <path> <json>
  curl -s -X POST "http://localhost:$1$2" -H 'Content-Type: application/json' -H "X-Admin-Key: $KEY" --data-binary "$3"
}

transfer() { # <port> <request_id> <from> <to> <amount> [zone]
  api "$1" /v1/transfers "{\"request_id\":\"$2\",\"from_account\":\"$3\",\"to_account\":\"$4\",\"amount_units\":$5,\"zone_id\":\"${6:-$ZONE}\",\"metadata\":{}}"
}

status() { # <port> <request_id> <from> <to> <amount> [zone]
  curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$1/v1/transfers" -H 'Content-Type: application/json' \
    --data-binary "{\"request_id\":\"$2\",\"from_account\":\"$3\",\"to_account\":\"$4\",\"amount_units\":$5,\"zone_id\":\"${6:-$ZONE}\",\"metadata\":{}}"
}

block() { # <port> <true|false> [zone] [spool]
  api "$1" "/v1/zones/${3:-$ZONE}/controls" "{\"writes_blocked\":$2,\"spool_enabled\":${4:-true},\"reason\":\"e2e\"}" >/dev/null
}

replay() { api "$1" "/v1/zones/$ZONE/spool/replay" '{"limit":100,"reason":"e2e"}'; }

spooled() { # <request_id prefix>
  sql "SELECT coalesce(string_agg(status || '=' || n, ' ' ORDER BY status), '') FROM (SELECT status, count(*) n FROM spooled_transfers WHERE request_id LIKE '$1%' GROUP BY status) s"
}

balance() { sql "SELECT coalesce(sum(balance_units), 0) FROM balances WHERE account_id='$1'"; }

expect() { # <description> <got> <want>
  [ "$2" = "$3" ] || { echo "FAIL: $1 - got '$2', want '$3'" >&2; exit 1; }
  echo "ok: $1 ($2)"
}

cleanup() {
  sql "DROP TRIGGER IF EXISTS e2e_fail ON transactions; DROP FUNCTION IF EXISTS e2e_fail()" >/dev/null 2>&1 || true
  block 8080 false || true
  block 8080 false zone-na || true
}
trap cleanup EXIT

for pair in sim-go:8080 sim-rust:8081; do
  svc="${pair%:*}" port="${pair#*:}" id="$RUN-${pair%:*}"

  block "$port" true
  for i in $(seq 1 100); do transfer "$port" "$id-r$i" "$id-a" "$id-b" 1 >/dev/null; done
  block "$port" false
  replay "$port" >/dev/null & replay "$port" >/dev/null & wait
  expect "$svc marks concurrently replayed transfers applied" "$(spooled "$id-r")" "APPLIED=100"
  expect "$svc applies each of them once" "$(balance "$id-b")" 100

  block "$port" true
  transfer "$port" "$id-t" "$id-c" "$id-d" 7 >/dev/null
  block "$port" false
  sql "CREATE OR REPLACE FUNCTION e2e_fail() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.request_id = ''$id-t'' THEN RAISE EXCEPTION ''injected'' USING ERRCODE = ''40001''; END IF; RETURN NEW; END'; CREATE TRIGGER e2e_fail BEFORE INSERT ON transactions FOR EACH ROW EXECUTE FUNCTION e2e_fail()" >/dev/null
  replay "$port" >/dev/null
  expect "$svc keeps a transfer pending after a database error" "$(spooled "$id-t")" "PENDING=1"
  sql "DROP TRIGGER e2e_fail ON transactions" >/dev/null
  replay "$port" >/dev/null
  expect "$svc applies it on the next replay" "$(spooled "$id-t") $(balance "$id-d")" "APPLIED=1 7"

  # A full balance column cannot take another unit, now or on any later replay.
  block "$port" true
  transfer "$port" "$id-o" "$id-e" "$id-f" 1 >/dev/null
  block "$port" false
  sql "INSERT INTO accounts(id, zone_id) VALUES('$id-f', '$ZONE'); INSERT INTO balances(account_id, balance_units) VALUES('$id-f', 9223372036854775807)" >/dev/null
  replay "$port" >/dev/null
  expect "$svc fails a transfer that cannot apply" "$(spooled "$id-o")" "FAILED=1"
  expect "$svc tells a retry that it failed" "$(status "$port" "$id-o" "$id-e" "$id-f" 1)" 409
  sql "UPDATE balances SET balance_units = 0 WHERE account_id='$id-f'" >/dev/null

  codes="$(mktemp)"
  for round in 1 2 3 4 5; do
    for _ in $(seq 1 20); do echo "$(status "$port" "$id-same$round" "$id-i" "$id-j" 1)" >>"$codes" & done
    wait
  done
  expect "$svc answers identical concurrent requests alike" "$(grep -o '[0-9]\{3\}' "$codes" | sort -u | tr '\n' ' ')" "200 "
  expect "$svc applies each of those once" "$(balance "$id-j")" 5
  rm -f "$codes"

  expect "$svc accepts the largest transfer" "$(status "$port" "$id-max" "$id-g" "$id-h" 1000000000000)" 200
  expect "$svc refuses a larger one" "$(status "$port" "$id-over" "$id-g" "$id-h" 1000000000001)" 400

  sql "UPDATE balances SET balance_units = 9007199254740993 WHERE account_id='$id-h'; UPDATE balances SET balance_units = -9007199254740993 WHERE account_id='$id-g'" >/dev/null
  snap="$(mktemp)"
  api "$port" /v1/sim/snapshot '{}' >"$snap"
  api "$port" /v1/sim/restore "@$snap" >/dev/null
  rm -f "$snap"
  expect "$svc restores a large balance exactly" "$(balance "$id-h")" 9007199254740993
  sql "UPDATE balances SET balance_units = 0 WHERE account_id IN ('$id-g', '$id-h')" >/dev/null

  transfer "$port" "$id-k" "$id-k1" "$id-k2" 3 >/dev/null
  audits="$(sql "SELECT count(*) FROM audit_log")"
  snap="$(mktemp)"
  api "$port" /v1/sim/snapshot '{}' >"$snap"
  api "$port" /v1/sim/restore "@$snap" >/dev/null
  rm -f "$snap"
  expect "$svc refuses a retry from before the restore" "$(status "$port" "$id-k" "$id-k1" "$id-k2" 3)" 409
  expect "$svc does not apply it again" "$(balance "$id-k2")" 3
  expect "$svc refuses a retry of a replayed transfer from before the restore" "$(status "$port" "$id-r1" "$id-a" "$id-b" 1)" 409
  expect "$svc keeps the audit log and records the restore" "$(sql "SELECT (count(*) = $audits + 1) || ' ' || bool_or(action = 'RESTORE') FROM audit_log")" "true true"

  # Hold a transfer open, restore underneath it, then let it commit.
  snap="$(mktemp)"
  api "$port" /v1/sim/snapshot '{}' >"$snap"
  # The incident first, as the fraud consumer holds that table while it reaches for transactions.
  sql "BEGIN; INSERT INTO incidents(zone_id,severity,title,details) VALUES('$ZONE','INFO','$id-late','{}'); SELECT pg_sleep(4); INSERT INTO transactions(request_id,payload_hash,from_account,to_account,amount_units,zone_id) VALUES('$id-late','x','a','b',1,'$ZONE'); COMMIT" >/dev/null &
  for _ in $(seq 1 50); do
    [ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'BEGIN%$id-late%' AND wait_event = 'PgSleep'")" = 1 ] && break
    sleep 0.1
  done
  restored="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$port/v1/sim/restore" -H 'Content-Type: application/json' -H "X-Admin-Key: $KEY" --data-binary "@$snap")"
  wait
  rm -f "$snap"
  expect "$svc restores while writers are mid-transaction" "$restored" 200
  expect "$svc remembers a transfer that commits during a restore" "$(sql "SELECT count(*) FROM retired_requests WHERE request_id='$id-late'")" 1

  # Stall a restore behind a writer, then ask for a snapshot while it holds its locks.
  snap="$(mktemp)" during="$(mktemp)"
  api "$port" /v1/sim/snapshot '{}' >"$snap"
  sql "BEGIN; INSERT INTO incidents(zone_id,severity,title,details) VALUES('$ZONE','INFO','$id-hold','{}'); SELECT pg_sleep(4); COMMIT" >/dev/null &
  for _ in $(seq 1 50); do
    [ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'BEGIN%$id-hold%' AND wait_event = 'PgSleep'")" = 1 ] && break
    sleep 0.1
  done
  api "$port" /v1/sim/restore "@$snap" >/dev/null &
  for _ in $(seq 1 50); do
    [ "$(sql "SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'LOCK TABLE%' AND wait_event_type = 'Lock'")" = 1 ] && break
    sleep 0.1
  done
  api "$port" /v1/sim/snapshot '{}' >"$during"
  wait
  expect "$svc does not snapshot a half restored ledger" "$(grep -c "\"$id-k2\"" "$during")" 1
  rm -f "$snap" "$during"

  sql "INSERT INTO spooled_transfers(request_id,payload_hash,from_account,to_account,amount_units,zone_id,fail_reason) SELECT '$id-bulk' || i, 'x', 'a', 'b', 1, '$ZONE', 'e2e' FROM generate_series(1, 5001) i" >/dev/null
  expect "$svc refuses a snapshot that would drop pending transfers" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$port/v1/sim/snapshot" -H "X-Admin-Key: $KEY")" 409
  sql "DELETE FROM spooled_transfers WHERE request_id LIKE '$id-bulk%'" >/dev/null

  # src and dst live in $ZONE, far in zone-na.
  transfer "$port" "$id-z1" "$id-src" "$id-dst" 10 >/dev/null
  transfer "$port" "$id-z2" "$id-far" "$id-far2" 1 zone-na >/dev/null
  block "$port" true "$ZONE" false
  expect "$svc refuses a debit of a blocked zone through another" "$(status "$port" "$id-z3" "$id-src" "$id-far" 2 zone-na)" 503
  expect "$svc lets a blocked zone receive" "$(status "$port" "$id-z4" "$id-far" "$id-dst" 2 zone-na)" 200

  block "$port" true
  expect "$svc spools such a debit" "$(status "$port" "$id-z5" "$id-src" "$id-far" 3 zone-na)" 202
  api "$port" /v1/zones/zone-na/spool/replay '{"limit":100,"reason":"e2e"}' >/dev/null
  expect "$svc keeps it pending while the sender's zone is blocked" "$(spooled "$id-z5")" "PENDING=1"
  block "$port" false
  api "$port" /v1/zones/zone-na/spool/replay '{"limit":100,"reason":"e2e"}' >/dev/null
  expect "$svc applies it once the sender's zone opens" "$(spooled "$id-z5") $(balance "$id-src")" "APPLIED=1 -13"
  expect "$svc records the zone the transfer named" "$(sql "SELECT zone_id FROM transactions WHERE request_id='$id-z5'")" "zone-na"
done
