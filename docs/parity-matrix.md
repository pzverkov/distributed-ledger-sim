# Go vs Rust parity matrix

Both backends implement the same HTTP API (validated in CI by Schemathesis against
`api/openapi.yaml`). They diverge in messaging and in a few periodic ops jobs.
The Rust backend is the reference implementation and the Go gaps below are
intentional ([ADR 0002](adr/0002-rust-reference-backend.md)).

## HTTP API (full parity)

| Endpoint | Go | Rust |
| --- | --- | --- |
| `GET /healthz`, `GET /metrics`, `GET /v1/version` | yes | yes |
| `GET /v1/zones`, `POST /v1/zones/{id}/status` | yes | yes |
| `POST /v1/transfers` | yes | yes |
| `GET /v1/balances` | yes | yes |
| `GET /v1/transactions`, `GET /v1/transactions/{id}` | yes | yes |
| `GET /v1/zones/{id}/incidents`, `GET /v1/incidents`, `GET /v1/incidents/{id}`, `POST /v1/incidents/{id}/action` | yes | yes |
| `GET/POST /v1/zones/{id}/controls` | yes | yes |
| `GET /v1/zones/{id}/spool`, `POST /v1/zones/{id}/spool/replay` | yes | yes |
| `GET /v1/zones/{id}/audit` | yes | yes |
| `POST /v1/sim/snapshot`, `POST /v1/sim/restore` (admin) | yes | yes |

## Ledger and ops (full parity)

| Capability | Go | Rust |
| --- | --- | --- |
| Double-entry postings, idempotency, inbox/outbox | yes | yes |
| Zone controls (block, throttle, spool) | yes | yes |
| Deterministic FNV-1a throttle (cross-language parity test) | yes | yes |
| Snapshot/restore | yes | yes |

## Messaging (Rust ahead)

| Capability | Go | Rust |
| --- | --- | --- |
| Transactional outbox publisher | yes | yes |
| Fraud consumer with inbox dedup | yes | yes |
| Analytics consumer group (`zone_event_stats`, fan-out) | no | yes |
| Swappable broker behind traits | no | yes (`EventPublisher`/`EventConsumer`/`EventHandler`) |
| NATS JetStream | yes | yes (default) |
| Redpanda / Kafka API | no | yes (`--features redpanda`) |
| Explicit ack-on-success, redelivery on error | partial | yes |
| Trace context propagated across the broker | no | yes |
| Dead-letter queue for poison events | partial (unreadable events) | yes |
| Event `schema_version` stamped + unknown version rejected | yes | yes |

## Security and resilience

| Capability | Go | Rust |
| --- | --- | --- |
| Admin-key guard on operator mutations, audit actor from `X-Actor` | yes | yes |
| Per-client rate limit on `POST /v1/transfers` (keyed by peer IP, or the proxy-appended address) | yes | yes |
| 16 KiB transfer body limit, optional stored transfer cap (`MAX_STORED_TRANSFERS`) | yes | yes |
| Production weak/unset `ADMIN_KEY` startup guard (`APP_ENV`) | yes | yes |
| NATS auth via `NATS_CREDS` / authenticated URL | yes | yes |
| Bounded, recycling DB connection pool | yes | yes |
| Outbox/inbox/DLQ retention job | no | yes |
| Continuous ledger reconciliation (balance/posting invariants) | no | yes |
| `GET /v1/reconciliation` and the console panel | no (501) | yes |

## Observability (full parity)

Structured JSON logs, Prometheus metrics, OpenTelemetry traces (OTLP -> Jaeger).
The Rust backend additionally propagates the W3C trace context through the outbox
and broker, so transfer and consumer spans share one trace, and exposes ledger
reconciliation drift gauges.
