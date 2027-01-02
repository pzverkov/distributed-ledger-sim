#!/usr/bin/env bash
# End-to-end check of the event pipeline against a running stack.
#
# Posts a large transfer and asserts BOTH consumer groups acted on the event:
#   - fraud      -> an incidents row
#   - analytics  -> a zone_event_stats row
# Then posts a duplicate (same request_id) and asserts no double-processing.
#
# Works for either broker: bring the stack up on NATS (default) or Redpanda
# (EVENT_BROKER=redpanda + --profile redpanda) and run this unchanged.
#
# Env:
#   BASE_URL      Rust API base (default http://localhost:8081)
#   GO_URL        Go API base, for the restore check (default http://localhost:8080)
#   COMPOSE_FILE  compose file for psql access (default ci/docker-compose.test.yml)
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:8081}"
COMPOSE_FILE="${COMPOSE_FILE:-ci/docker-compose.test.yml}"
GO_URL="${GO_URL:-http://localhost:8080}"
ADMIN_KEY="${ADMIN_KEY:-test-admin-key}"
ZONE="zone-eu"
REQ_ID="e2e-$(date +%s)-$$"

psql_q() {
  docker compose -f "$COMPOSE_FILE" exec -T postgres \
    psql -U postgres -d timeledger -tAc "$1" | tr -d '[:space:]'
}

post_transfer() {
  curl -fsS -X POST "$BASE_URL/v1/transfers" \
    -H 'Content-Type: application/json' \
    -d "{\"request_id\":\"$REQ_ID\",\"from_account\":\"a\",\"to_account\":\"b\",\"amount_units\":5000,\"zone_id\":\"$ZONE\",\"metadata\":{}}"
}

wait_for() { # <description> <sql returning a count> <expected>
  local desc="$1" sql="$2" want="$3" got
  # Generous window: messaging connects in the background and the dual-backend CI
  # stack shares one broker, so first delivery can lag on a contended runner.
  for _ in $(seq 1 120); do
    got="$(psql_q "$sql")"
    if [ "$got" = "$want" ]; then echo "ok: $desc ($got)"; return 0; fi
    sleep 0.5
  done
  echo "FAIL: $desc - got '$got', want '$want'" >&2
  exit 1
}

# Wait for the backend to report readiness (DB reachable) before driving it.
echo "waiting for $BASE_URL/readyz"
for _ in $(seq 1 60); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/readyz")" = "200" ] && break
  sleep 1
done

echo "posting transfer $REQ_ID (amount 5000, $ZONE)"
TXN_ID="$(post_transfer | python3 -c 'import sys,json;print(json.load(sys.stdin)["transaction_id"])')"
echo "transaction_id=$TXN_ID"

# fraud consumer -> incident
wait_for "fraud incident recorded" \
  "SELECT count(*) FROM incidents WHERE related_txn_id='$TXN_ID'::uuid AND title='Large time transfer'" 1

# the incident names its transaction on both backends, so an operator can open it
for url in "$BASE_URL" "${GO_URL:-http://localhost:8080}"; do
  linked="$(curl -fsS "$url/v1/zones/$ZONE/incidents" | python3 -c "import sys,json;print(sum(i.get('related_txn_id')=='$TXN_ID' for i in json.load(sys.stdin)['incidents']))")"
  [ "$linked" = 1 ] || { echo "FAIL: incident from $url does not link transaction $TXN_ID" >&2; exit 1; }
  echo "ok: incident links its transaction on $url"
done

# analytics consumer -> zone aggregate (>=1 event for the zone)
wait_for "analytics stats present for $ZONE" \
  "SELECT (event_count>0)::int FROM zone_event_stats WHERE zone_id='$ZONE'" 1

# idempotent re-post must not double-process
echo "re-posting duplicate request_id"
post_transfer >/dev/null
sleep 2
wait_for "no duplicate incident" \
  "SELECT count(*) FROM incidents WHERE related_txn_id='$TXN_ID'::uuid AND title='Large time transfer'" 1

# Restarts sim-rust (the job runs at startup) and prints one count from the new report, summed over zones.
fresh_report() { # <field>
  local got=""
  docker compose -f "$COMPOSE_FILE" restart sim-rust >/dev/null 2>&1
  for _ in $(seq 1 60); do
    got="$(curl -s "$BASE_URL/v1/reconciliation" | python3 -c "import sys,json;r=json.load(sys.stdin);print(sum(z['$1'] for z in r['zones']) if r['checked_at'] else '')" 2>/dev/null || true)"
    [ -n "$got" ] && break
    sleep 0.5
  done
  echo "$got"
}

snapshot_restore() { # <base url>
  local snap code
  snap="$(mktemp)"
  curl -fsS --retry 30 --retry-delay 1 --retry-all-errors -X POST "$1/v1/sim/snapshot" -H "X-Admin-Key: $ADMIN_KEY" -o "$snap"
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$1/v1/sim/restore" -H 'Content-Type: application/json' -H "X-Admin-Key: $ADMIN_KEY" --data-binary "@$snap")"
  rm -f "$snap"
  [ "$code" = 200 ] || { echo "FAIL: restore on $1 returned $code" >&2; exit 1; }
}

expect() { # <description> <got> <want>
  [ "$2" = "$3" ] || { echo "FAIL: $1 - got '$2', want '$3'" >&2; exit 1; }
  echo "ok: $1"
}

# reconciliation names the zone whose balance was tampered with. The job runs at
# startup, so restart the backend to get a fresh report. Rust only.
echo "tampering with one balance"
psql_q "UPDATE balances SET balance_units = balance_units + 1 WHERE account_id='a'" >/dev/null
drift="$(fresh_report drift_accounts)"
psql_q "UPDATE balances SET balance_units = balance_units - 1 WHERE account_id='a'" >/dev/null
expect "reconciliation reports the drift" "$drift" 1

# a restored ledger reconciles, whichever backend restored it
for url in "$BASE_URL" "$GO_URL"; do
  snapshot_restore "$url"
  expect "no drift after restore on $url" "$(fresh_report drift_accounts)" 0
  expect "opening entry balances after restore on $url" "$(fresh_report unbalanced_transactions)" 0
done

# restoring an inconsistent snapshot must not hide it
psql_q "UPDATE balances SET balance_units = balance_units + 1 WHERE account_id='a'" >/dev/null
snapshot_restore "$GO_URL"
expect "inconsistent snapshot stays flagged" "$(fresh_report unbalanced_transactions)" 1

http_code() { # <method> <url> [body file]
  curl -s -o /dev/null -w '%{http_code}' --retry 30 --retry-delay 1 --retry-connrefused -X "$1" "$2" \
    -H 'Content-Type: application/json' -H "X-Admin-Key: $ADMIN_KEY" ${3:+--data-binary "@$3"}
}

body="$(mktemp)"

# restore truncates the ledger, so a file that is not a snapshot must not start it
accounts="$(psql_q 'SELECT count(*) FROM balances')"
echo '{"hello":"wrong file"}' >"$body"
for url in "$BASE_URL" "$GO_URL"; do
  expect "wrong file refused on $url" "$(http_code POST "$url/v1/sim/restore" "$body")" 400
  expect "ledger untouched on $url" "$(psql_q 'SELECT count(*) FROM balances')" "$accounts"
done

# a snapshot larger than 2 MiB restores on both
curl -fsS -X POST "$GO_URL/v1/sim/snapshot" -H "X-Admin-Key: $ADMIN_KEY" \
  | python3 -c 'import json,sys;s=json.load(sys.stdin);s["note"]="x"*(3<<20);json.dump(s,sys.stdout)' >"$body"
for url in "$BASE_URL" "$GO_URL"; do
  expect "3 MiB snapshot restores on $url" "$(http_code POST "$url/v1/sim/restore" "$body")" 200
done

# a ledger too large for one snapshot says so instead of dropping accounts
psql_q "INSERT INTO accounts(id, zone_id) SELECT 'bulk-' || g, 'zone-eu' FROM generate_series(1, 20001) g" >/dev/null
for url in "$BASE_URL" "$GO_URL"; do
  expect "oversized ledger refuses to snapshot on $url" "$(http_code POST "$url/v1/sim/snapshot")" 409
done
psql_q "DELETE FROM accounts WHERE id LIKE 'bulk-%'" >/dev/null
rm -f "$body"

echo "e2e PASSED"

# An outage longer than a few redeliveries must not lose an event. Analytics is checked because only
# sim-rust creates that consumer; sim-go is off so the fraud one is not its doing either.
docker compose -f "$COMPOSE_FILE" stop sim-go >/dev/null 2>&1
counted() { psql_q "SELECT coalesce(sum(event_count),0) FROM zone_event_stats WHERE zone_id='zone-sa'"; }
BEFORE="$(counted)"
psql_q "CREATE OR REPLACE FUNCTION e2e_down() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''injected outage''; END'; CREATE TRIGGER e2e_down BEFORE INSERT OR UPDATE ON zone_event_stats FOR EACH ROW EXECUTE FUNCTION e2e_down(); CREATE TRIGGER e2e_down BEFORE INSERT ON dead_letter_events FOR EACH ROW EXECUTE FUNCTION e2e_down()" >/dev/null
curl -fsS -X POST "$BASE_URL/v1/transfers" -H 'Content-Type: application/json' -d "{\"request_id\":\"$REQ_ID-outage\",\"from_account\":\"a\",\"to_account\":\"b\",\"amount_units\":1,\"zone_id\":\"zone-sa\",\"metadata\":{}}" >/dev/null
sleep 15
psql_q "DROP TRIGGER e2e_down ON zone_event_stats; DROP TRIGGER e2e_down ON dead_letter_events; DROP FUNCTION e2e_down()" >/dev/null
wait_for "the event is counted once the database recovers" \
  "SELECT coalesce(sum(event_count),0) FROM zone_event_stats WHERE zone_id='zone-sa'" "$((BEFORE + 1))"
docker compose -f "$COMPOSE_FILE" start sim-go >/dev/null 2>&1

# A broker that is down when sim-rust starts must not switch messaging off for good.
docker compose -f "$COMPOSE_FILE" stop sim-go nats >/dev/null 2>&1
docker compose -f "$COMPOSE_FILE" restart sim-rust >/dev/null 2>&1
sleep 25
docker compose -f "$COMPOSE_FILE" start nats >/dev/null 2>&1
LATE_TXN="$(curl -fsS -X POST "$BASE_URL/v1/transfers" -H 'Content-Type: application/json' -d "{\"request_id\":\"$REQ_ID-late\",\"from_account\":\"a\",\"to_account\":\"b\",\"amount_units\":5000,\"zone_id\":\"$ZONE\",\"metadata\":{}}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["transaction_id"])')"
wait_for "sim-rust picks up a broker that started late" \
  "SELECT count(*) FROM incidents WHERE related_txn_id='$LATE_TXN'::uuid" 1
docker compose -f "$COMPOSE_FILE" start sim-go >/dev/null 2>&1

# An event no consumer can read ends up in the dead-letter table. Analytics is checked because only
# sim-rust creates that consumer.
POISON="00000000-0000-4000-9000-$(printf '%012d' $$)"
psql_q "INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload) VALUES('TRANSFER_POSTED','transaction','$POISON', jsonb_build_object('event_id','$POISON','schema_version',999))" >/dev/null
wait_for "an unreadable event is dead-lettered" \
  "SELECT count(*) FROM dead_letter_events WHERE consumer='analytics-v1' AND payload->>'event_id'='$POISON'" 1

# A body the outbox cannot hold, published straight to the stream. JSONB refuses the NUL in it.
ODD="00000000-0000-4000-c000-$(printf '%012d' $$)"
docker run --rm --network "container:$(docker compose -f "$COMPOSE_FILE" ps -q nats)" natsio/nats-box:0.20.2 \
  nats -s nats://127.0.0.1:4222 pub -H "Nats-Msg-Id:$ODD" events.transfer_posted "{\"schema_version\":999,\"note\":\"\u0000\"}" >/dev/null 2>&1
wait_for "a body the table refuses is still dead-lettered" \
  "SELECT count(*) FROM dead_letter_events WHERE consumer='analytics-v1' AND event_id='$ODD'" 1

# sim-go serves and catches up when the broker is down as it starts. sim-rust is off so the incident is sim-go's.
docker compose -f "$COMPOSE_FILE" stop sim-rust nats >/dev/null 2>&1
docker compose -f "$COMPOSE_FILE" restart sim-go >/dev/null 2>&1
curl -sf --retry 15 --retry-all-errors --retry-delay 1 http://localhost:8080/healthz >/dev/null || { echo "FAIL: sim-go serves while the broker is down"; exit 1; }
GO_TXN="$(curl -fsS -X POST http://localhost:8080/v1/transfers -H 'Content-Type: application/json' -d "{\"request_id\":\"$REQ_ID-golate\",\"from_account\":\"a\",\"to_account\":\"b\",\"amount_units\":5000,\"zone_id\":\"$ZONE\",\"metadata\":{}}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["transaction_id"])')"
docker compose -f "$COMPOSE_FILE" start nats >/dev/null 2>&1
wait_for "sim-go picks up a broker that started late" \
  "SELECT count(*) FROM incidents WHERE related_txn_id='$GO_TXN'::uuid" 1
docker compose -f "$COMPOSE_FILE" start sim-rust >/dev/null 2>&1

# A broker that comes back without its data gets the stream and consumers again, with no backend restart.
docker compose -f "$COMPOSE_FILE" stop sim-go >/dev/null 2>&1
docker compose -f "$COMPOSE_FILE" up -d --force-recreate --no-deps nats >/dev/null 2>&1
LOST_TXN="$(curl -fsS -X POST "$BASE_URL/v1/transfers" -H 'Content-Type: application/json' -d "{\"request_id\":\"$REQ_ID-lost\",\"from_account\":\"a\",\"to_account\":\"b\",\"amount_units\":5000,\"zone_id\":\"$ZONE\",\"metadata\":{}}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["transaction_id"])')"
wait_for "sim-rust carries on after the broker lost its data" \
  "SELECT count(*) FROM incidents WHERE related_txn_id='$LOST_TXN'::uuid" 1
docker compose -f "$COMPOSE_FILE" start sim-go >/dev/null 2>&1

# The Go fraud consumer raises one incident per event, however often the event arrives.
# Both backends share the consumer, so sim-rust is off while sim-go is checked.
compose() { docker compose -f "$COMPOSE_FILE" "$@"; }
if [ -n "$(compose ps -q sim-go)" ]; then
  trap 'compose start sim-rust >/dev/null 2>&1' EXIT
  compose stop sim-rust >/dev/null 2>&1
  large() { # <request_id>
    curl -fsS -X POST "$GO_URL/v1/transfers" -H 'Content-Type: application/json' \
      -d "{\"request_id\":\"$1\",\"from_account\":\"a\",\"to_account\":\"b\",\"amount_units\":5000,\"zone_id\":\"$ZONE\",\"metadata\":{}}" |
      python3 -c 'import sys,json;print(json.load(sys.stdin)["transaction_id"])'
  }
  incidents() { echo "SELECT count(*) FROM incidents WHERE related_txn_id='$1'::uuid"; }

  first="$(large "$REQ_ID-go1")"
  wait_for "sim-go raises an incident" "$(incidents "$first")" 1
  # The same event again under a new message id.
  psql_q "INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload) SELECT event_type,aggregate_type,aggregate_id, payload || jsonb_build_object('event_id', id::text) FROM outbox_events WHERE aggregate_id='$first'" >/dev/null
  later="$(large "$REQ_ID-go2")"
  wait_for "sim-go reads on past the repeat" "$(incidents "$later")" 1
  wait_for "sim-go raises no second incident for it" "$(incidents "$first")" 1

  # A restore can remove a transaction while its event is still on the stream.
  orphan="00000000-0000-4000-8000-$(printf '%012d' $$)"
  psql_q "INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload) VALUES('TRANSFER_POSTED','transaction','$orphan', jsonb_build_object('event_id','$orphan','schema_version',1,'transaction_id','$orphan','zone_id','$ZONE','amount_units',5000))" >/dev/null
  wait_for "sim-go gives up on an event whose transaction is gone" \
    "SELECT count(*) FROM inbox_events WHERE consumer='fraud-v1' AND event_id='$orphan'" 1

  unread="00000000-0000-4000-a000-$(printf '%012d' $$)"
  psql_q "INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload) VALUES('TRANSFER_POSTED','transaction','$unread', jsonb_build_object('event_id','$unread','schema_version',999))" >/dev/null
  wait_for "sim-go dead-letters an event it cannot read" \
    "SELECT count(*) FROM dead_letter_events WHERE consumer='fraud-v1' AND event_id='$unread'" 1

  # A body the outbox cannot hold, published straight to the stream.
  odd="00000000-0000-4000-b000-$(printf '%012d' $$)"
  docker run --rm --network "container:$(compose ps -q nats)" natsio/nats-box:0.20.2 \
    nats -s nats://127.0.0.1:4222 pub events.transfer_posted "{\"event_id\":\"$odd\",\"schema_version\":999,\"n\":1e-20000}" >/dev/null 2>&1
  wait_for "sim-go dead-letters a body the table refuses" \
    "SELECT count(*) FROM dead_letter_events WHERE consumer='fraud-v1' AND event_id='$odd'" 1

  compose up -d --force-recreate --no-deps nats >/dev/null 2>&1
  after="$(large "$REQ_ID-go3")"
  wait_for "sim-go carries on after the broker lost its data" "$(incidents "$after")" 1
fi
