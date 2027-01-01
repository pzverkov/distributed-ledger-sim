#!/usr/bin/env bash
# The Rust backend against a real Redpanda: it starts before the broker, then events reach both
# consumers and an unreadable one reaches the dead-letter table.
set -euo pipefail
compose() { docker compose -f ci/docker-compose.test.yml --profile redpanda "$@"; }
sql() { compose exec -T postgres psql -U postgres -d timeledger -tAc "$1"; }
wait_for() { # <what> <query> <want>
  local got=""
  for _ in $(seq 1 60); do
    got="$(sql "$2")"
    [ "$got" = "$3" ] && { echo "ok: $1 ($got)"; return; }
    sleep 1
  done
  echo "FAIL: $1 - got '$got', want '$3'"
  compose logs --tail=100 sim-rust-redpanda redpanda
  exit 1
}

compose up -d --no-build sim-rust-redpanda
curl -sf --retry 30 --retry-all-errors --retry-delay 1 http://localhost:8082/healthz >/dev/null
compose up -d --no-build redpanda
txn="$(curl -fsS -X POST http://localhost:8082/v1/transfers -H 'Content-Type: application/json' \
  -d '{"request_id":"redpanda-1","from_account":"a","to_account":"b","amount_units":5000,"zone_id":"zone-eu","metadata":{}}' |
  python3 -c 'import sys,json;print(json.load(sys.stdin)["transaction_id"])')"
wait_for "the fraud consumer raises an incident" "SELECT count(*) FROM incidents WHERE related_txn_id='$txn'::uuid" 1
wait_for "the analytics consumer counts it" "SELECT event_count FROM zone_event_stats WHERE zone_id='zone-eu'" 1

poison="00000000-0000-4000-9000-000000000001"
sql "INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload) VALUES('TRANSFER_POSTED','transaction','$poison', jsonb_build_object('event_id','$poison','schema_version',999))" >/dev/null
wait_for "an unreadable event is dead-lettered by both" \
  "SELECT count(DISTINCT consumer) FROM dead_letter_events WHERE payload->>'event_id'='$poison'" 2
