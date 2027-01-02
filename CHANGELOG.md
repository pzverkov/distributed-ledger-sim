# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- Both backends set the NATS stream and consumers up again when the broker comes back without its data

## [0.11.2] - 2027-01-02

The Go backend now starts without NATS and records the events it cannot read, and neither backend retries a dead letter for good. No migration and no manual step.

### Fixed
- Go: the API starts while NATS is down and connects when it arrives
- Go: an event the fraud consumer cannot read reaches `dead_letter_events`
- A body Postgres refuses is kept as hex in `dead_letter_events`; before, a NUL in it kept the event coming back

### Changed
- Rust builds and tests on 1.101, as the image does
- CI runs the Redpanda path end to end; the local stack uses Redpanda 26.2.2

## [0.11.1] - 2027-01-01

No event is lost when the database or broker is away: 0.11.0 could drop one after five redeliveries, with no record. No migration and no manual step.

### Fixed
- Rust: dead letters reach `dead_letter_events`; every write failed before
- Rust: an outage longer than five redeliveries no longer drops events; an existing NATS consumer loses its delivery limit on start
- Rust: a broker that is down at startup no longer leaves messaging off
- Redpanda: a failed dead-letter write no longer skips the event
- Go: the fraud consumer stops retrying an event whose transaction a restore removed

## [0.11.0] - 2027-01-01

The ledger keeps its record straight: a retried or queued transfer applies once and a blocked zone holds its accounts. Run the new `V6` migration before starting the new backends.

### Upgrade notes
- Stop the old backends, run the `V6` migration, then start the new ones; old backends skip the new checks
- A snapshot holds no request IDs, so a restore into another database does not refuse earlier retries
- A transfer over 1000000000000 units now answers 400
- A retry of a request made before a restore answers 409; check the balance before sending it with a new `request_id`
- A blocked, throttled or down zone now holds debits of its accounts through any zone; credits still arrive
- A restore keeps the audit log and only fills an empty one from the snapshot
- The Go backend answers 415 to a body that is not `application/json`, as the Rust backend does

### Fixed
- Go: amounts past 2^53 no longer hash alike, and a restore keeps large balances exact
- Identical concurrent requests get the same answer instead of a 500
- A retry of a spooled transfer that failed answers 409 instead of `SPOOLED`
- Concurrent spool replays no longer mark applied transfers `FAILED`
- A database error during replay leaves the transfer `PENDING` for the next replay
- Naming another zone no longer gets a debit past a blocked zone
- A client retry after a restore no longer applies the transfer twice, also when the transfer committed during the restore
- A restore records itself in the audit log
- A snapshot taken during a restore waits for it instead of coming back empty
- A retry of a replayed transfer from before a restore answers 409 instead of `SPOOLED`
- A snapshot reads the ledger at one instant and refuses to drop pending transfers
- A restore no longer deadlocks with a consumer writing an incident
- A redelivered event raises one incident in the Go backend
- Both backends drain on SIGTERM
- The console sends a manual transfer once and refuses amounts the backends refuse
- A browser may send `X-Actor`

### Changed
- The dev compose file passes deployment settings through from the host
- Base images: Rust 1.101, newer Go 1.27

## [0.10.0] - 2026-12-22

Safer to put on the internet: the rate limit holds against a forged header, storage has a cap and a release must pass the security checks. If you run with `TRUST_PROXY_HEADERS` on, upgrade.

### Upgrade notes
- A transfer body over 16 KiB now answers 413; trim `metadata`.

### Added
- `MAX_STORED_TRANSFERS` caps stored transfers, so a public deployment cannot grow without bound

### Security
- With `TRUST_PROXY_HEADERS` on, the rate limit keys on the address your proxy appends, so a forged `X-Forwarded-For` no longer gets a caller a fresh limit
- Releases stop unless the commit passes the security checks

## [0.9.1] - 2026-12-22

If you run the Go backend, upgrade: 0.9.0 calls a vulnerable version of golang.org/x/net. No API or configuration changes.

### Security
- Go: golang.org/x/net 0.64.0 (GO-2026-7051) and klauspost/compress 1.20.2 (GHSA-fpmh-frq8-7rj8)
- CI: CodeQL action 4.39.7 (GHSA-r4rr-x8p7-qv2x)

### Changed
- Vulnerability checks run daily
- Dependency updates follow major.minor; security fixes still arrive as soon as they publish
- Rust and web dependencies updated, including tokio 1.54.2, Vite 8.4.4 and TypeScript 7.1.2

## [0.9.0] - 2026-12-09

Restoring the wrong file no longer empties the ledger, so upgrade. Operators get a rebuilt console that works on phones, and the public page runs a demo.

### Upgrade notes
- Restore answers 400 to anything that is not a v2 snapshot with `zones` and `accounts`. Send a file that snapshot export produced.
- Snapshot export answers 409 past 20000 accounts; it used to drop the rest without saying so.

### Added
- The public console runs a demo in the browser: transfers, zone controls, spool and incidents, labelled as simulated
- Operator console with Zones, Incidents and Ledger views, a ten-zone warning strip, full ids and the time transfer behind each alert
- The console fits phones and tablets: a compact zone strip, readable incident rows, tappable controls

### Changed
- Console times show in UTC

### Fixed
- Rust returns the related transaction on incidents, as Go does
- Console shows negative balances instead of 0s
- Console notifications clear while auto refresh runs
- Restore refuses a file that is not a snapshot; it used to empty the ledger
- Rust restores snapshots up to 32 MiB, matching Go
- A ledger past 20000 accounts refuses to export instead of dropping accounts
- The console asks before it restores
- The console reports an unreachable backend and shows zones as unknown, not DOWN

### Security
- The audit job fails if the locked curve25519-dalek differs from the version the advisory ignore covers

## [0.8.1] - 2026-12-08

Reconciliation no longer reports false mismatches after a snapshot restore. Upgrading needs no action; building from source now takes Go 1.27 and Rust 1.100.

### Fixed
- A restored ledger reconciles: restore records balances as one opening entry instead of leaving every account in drift

### Changed
- Build with Go 1.27 and Rust 1.100

## [0.8.0] - 2026-12-07

Fixes incident actions and snapshot restore, patches serde_json and hardens request handling, so upgrade. Operators gain runbook checklists plus a ledger reconciliation panel.

### Upgrade notes
- Zone controls updates keep every setting you omit. Send a field explicitly to reset it.
- Rust rejects transfers with an empty account id.
- Go limits request bodies to 1 MiB (32 MiB for snapshot restore) and answers internal failures without database detail.

### Security
- Update serde_json 1.0.157 (RUSTSEC-2026-0649, RUSTSEC-2026-0650)
- The Rust backend rejects transfers with an empty account id
- The Go backend caps request bodies, bounds slow uploads and no longer returns database error text
- Pin GitHub Actions by commit and container base images by digest
- CI, audits and the dashboard build install from the committed lockfiles

### Fixed
- A partial zone controls update keeps the omitted settings; it used to reset them and could unblock writes
- Incident ACK, assign and resolve on the Rust backend returned 500
- Snapshot restore returned 500 when the snapshot held incidents (Go and Rust)
- Concurrent actions on one incident could drop each other's notes

### Added
- Large-transfer incidents carry a runbook checklist; each tick records the operator in the audit log
- Reconciliation panel in the console and `GET /v1/reconciliation` on the Rust backend; Go reports it as not available
- Releases carry binaries, the web console, CycloneDX SBOMs and build attestations (docs/RELEASING.md)

### Known issues
- Snapshot restore resets transaction history but keeps balances, so reconciliation reports drift after a restore

## [0.7.1] - 2026-12-07

Updates three Rust crates to patched versions and lifts the Rust outbox drain rate from 200 to about 9000 events/s. 0.7.0 shipped with the unpatched crates, so upgrade.

### Security
- Update url 2.5.9, ctutils 0.4.9 and libz-sys 1.1.33
- cargo-audit now checks the committed lockfile

### Changed
- The Rust outbox publisher drains about 9000 events/s, up from 200, in a same-machine run (docs/rust-performance-research.md)
- The Rust image and CI tests build from the committed Cargo.lock

## [0.7.0] - 2026-12-06

Concurrent transfers in opposite directions between two accounts no longer deadlock, in Go and Rust. Upgrading needs no action.

### Security
- cargo-audit ignores RUSTSEC-2026-0620 until async-nats moves to a newer nkeys; stable builds do not select the affected backend

### Fixed
- Transfers lock account and balance rows in account id order, so opposing transfers on one pair all apply
- Balance rows lock last: Rust hot-pair p95 fell from 145 ms to 15 ms in a same-machine run (docs/rust-performance-research.md)

### Changed
- Rust is the reference backend and Go keeps HTTP API parity (docs/adr/0002-rust-reference-backend.md)
- Update async-nats 0.53, rdkafka 0.40, sha2 0.11.3, pgx 5.13, nats.go 1.56, vite 8.4.1, @vitejs/plugin-react 6.3 and @types/react 19.3.3

## [0.6.0] - 2026-11-16

### Added
- Zone map shows a badge with the count of open warn and critical incidents per zone
- Code of conduct, issue templates and a pull request template
- Degraded and down zones show a guidance banner in Controls: what the state means, whether the playbook controls are in effect, and a one-click apply when they differ

### Changed
- Console moves to a Material 3 Expressive look: green-tinted tonal surfaces, a 4 and 8dp spacing grid, larger corner radii, pill buttons, status-tinted zone tiles and self-hosted Google Sans Flex

## [0.5.0] - 2026-11-15

### Security
- Update tokio to 1.54.1

### Changed
- Zone map draws real world geography (Natural Earth 110m) with zones placed by latitude and longitude
- Zone map is keyboard and screen reader accessible, shows status by glyph as well as color, and adds hover and focus tooltips, a live status summary, a legend and a pulse on down zones only (respects reduced motion)
- Update async-nats, pgx, nats.go, vite and @vitejs/plugin-react

## [0.4.3] - 2026-10-21

### Security
- Update golang.org/x/net to 0.61.0 (GO-2026-6617) and source-map-js to 1.2.2

### Changed
- Update web, Go and Rust dependencies, including OpenTelemetry 0.33, async-nats 0.50 and tower-http 0.7
- CI fetches the latest Go patch release so stdlib fixes are picked up

## [0.4.2] - 2026-08-25

### Added
- Degraded and down zones show a guidance banner in Controls: what the state means, whether the playbook controls are in effect, and a one-click apply when they differ
- Go vs Rust backend benchmark writeup in `docs/benchmarks.md`

### Fixed
- Updated go, rust, and web dependencies to clear all open dependabot security alerts (x/crypto, grpc, postcss, tokio-postgres, postgres-protocol, cmov, crossbeam-epoch)

## [0.4.1] - 2026-06-18

### Added
- Go backend: dependency-aware `/readyz` readiness probe (bounded DB ping, 503 when unhealthy), matching the Rust backend
- `/v1/version` reports the git commit and build date on both backends, injected at build time (Go via ldflags, Rust via `option_env!`); `just infra-up`/`build-go`/`build-rust` and the compose build args supply them

## [0.4.0] - 2026-06-17

### Added
- Swappable messaging broker behind `EventPublisher`/`EventConsumer`/`EventHandler` traits with `OutboxStore`/`FraudStore`/`AnalyticsStore` DB ports; `EVENT_BROKER` selects NATS JetStream (default) or Redpanda (Kafka API, `redpanda` cargo feature). See ADR 0001
- Analytics consumer group (`zone_event_stats`) demonstrating fan-out alongside the fraud consumer
- Dead-letter queue for poison events and an outbox/inbox/DLQ retention job
- Event schema versioning: `schema_version` stamped on every event; consumers reject unsupported versions (see `docs/event-schema.md`)
- Continuous ledger reconciliation job that flags balance-vs-postings drift and unbalanced transactions via Prometheus gauges
- Per-client rate limiting on `POST /v1/transfers` (`RATE_LIMIT_RPS`, `TRUST_PROXY_HEADERS`), returning 429
- OpenTelemetry tracing with W3C trace context propagated from the transfer through the outbox and broker into the consumers
- Readiness probe `/readyz` (dependency-aware), request and statement timeouts, and load shedding
- `outbox_backlog` Prometheus gauge as the pipeline backlog SLI
- Failure-path unit tests and `cargo bench` micro-benchmarks; e2e and load tooling (`scripts/e2e`, `scripts/load`); contributing, security, architecture, parity, event-schema, and backup/DR docs

### Changed
- Outbox publisher is multi-replica safe (`FOR UPDATE SKIP LOCKED`); broker connect retries in the background so a startup race cannot permanently disable messaging
- DB connection pool is bounded and recycling in both backends (verified recycling / lifetime + health-check bounds)
- Admin-guard failures return 401, and the admin key is compared in constant time
- Web `App.tsx` split into shared types and presentational components
- Flyway-convention migration names; handlers unified on `AppError`; internal error detail no longer leaked to clients
- CI: golangci-lint gate, gofmt-simplify, contract-test image-build caching, Schemathesis pinned and scoped to conformance phases

### Security
- BREAKING: operator mutations (zone status/controls, spool replay, incident actions) now require `X-Admin-Key`; the request-body `actor` field is removed and the audit actor is derived from the `X-Actor` header, so an unauthenticated request can no longer write a forged audit record
- Production startup guard refuses a weak or unset `ADMIN_KEY` when `APP_ENV=production`
- Broker authentication via `NATS_CREDS` (JWT/nkey file) or an authenticated/`tls://` `NATS_URL`
- Dropped a vulnerable transitive `esbuild` by moving the web build to Vite 8

### Fixed
- SQL parameter type-inference bugs (uuid binds, `jsonb_build_object` casts) across the handler write paths and the Go fraud consumer
- Omitted transfer `metadata` defaults to an empty object instead of null
- Contract-test flakes: e2e timing, Schemathesis transport retries, and transient registry pull timeouts

### Bumped
- Dependency updates across the Go, Rust, and web stacks to current versions

## [0.3.1] - 2026-04-28

### Changed
- Routine dependency maintenance across Go, Rust, and web stacks; brought transitive and direct dependencies up to current patch versions.

### Bumped
- Go: `pgx/v5` 5.8.0 to 5.9.2, `nats.go` 1.50.0 to 1.51.0, `otel` and `otel/sdk` 1.42.0 to 1.43.0, `otel/exporters/otlp/otlptrace/otlptracehttp` 1.42.0 to 1.43.0
- Rust: `tokio` 1.50.0 to 1.52.1, `axum` 0.8.8 to 0.8.9, `rand` and `rustls-webpki` to current patch versions
- Web: `react` and `react-dom` 19.2.4 to 19.2.5, `vite` 7.3.1 to 7.3.2, `typescript` 5.9.3 to 6.0.3, `postcss` 8.5.8 to 8.5.12
- CI: `actions/upload-pages-artifact` v4 to v5

## [0.3.0] - 2026-04-05

### Added
- Rust backend: full feature parity with Go (zone controls, spool, audit, incident actions, NATS messaging)
- Rust backend: modular architecture (12 source files mirroring Go's internal/ layout)
- Rust backend: structured JSON error responses via AppError enum
- Rust backend: NATS JetStream outbox publisher and fraud consumer with graceful shutdown
- Rust backend: full snapshot/restore parity (zones, controls, accounts, incidents, spool, audit)
- Schemathesis contract tests in CI validating both backends against OpenAPI spec
- CI test compose (ci/docker-compose.test.yml) for lightweight contract testing
- Comprehensive unit tests: 25 tests across Go (10) and Rust (15)
- Cross-language FNV-1a 32-bit parity tests anchoring deterministic throttle behavior
- AppError tests verifying all HTTP status codes and JSON response bodies
- Committed go.sum (removed from .gitignore)

### Changed
- Rust main.rs reduced from 674 lines to 65 lines (modular extraction)
- Rust transfer path: zone gating with controls check, deterministic throttle, spool support
- Rust transfers return 202 + SpooledResponse when zone is blocked and spool enabled
- OpenAPI spec updated to v0.3.0: fixed envelope wrapping, required fields, VersionInfo schema
- Go Dockerfile now copies go.sum for reproducible builds
- Rust Dockerfile pinned to rust:1.93-bookworm (replaced unstable rust:stable tag)

### Fixed
- FNV hash cross-language parity bug: Rust was using 64-bit FNV (fnv crate) instead of 32-bit FNV-1a matching Go. Replaced with manual implementation. Without this fix, deterministic throttling would produce different results between backends.
- tokio-util and futures incorrectly placed in dev-dependencies instead of dependencies

### Removed
- fnv crate dependency (replaced with manual FNV-1a 32-bit for Go parity)

## [0.2.0] - 2026-04-04

### Added
- Release workflow (manual workflow_dispatch with CHANGELOG extraction)
- CHANGELOG.md following Keep a Changelog format
- `justfile` polyglot task runner replacing Makefile (test, lint, build, infra, dev recipes)
- Dashboard connection health banner (persistent offline/loading indicator)
- Dashboard auto-polling with visibility-aware refresh (10s connected, 5s offline retry)
- Last-updated timestamp in dashboard toolbar
- `rust-toolchain.toml` for reproducible Rust builds
- Committed lockfiles: `web/package-lock.json`, `rust/sim/Cargo.lock`

### Changed
- Rust edition 2021 to 2024
- Rust Dockerfile runtime: `debian:bookworm-slim` to `gcr.io/distroless/cc:nonroot` (nonroot user)
- Axum route syntax: deprecated `:param` to `{param}`
- Zone map dots show gray (unknown) instead of red (DOWN) when backend is unreachable
- Dashboard initial load uses `Promise.allSettled` for partial failure resilience

### Fixed
- RUSTSEC-2026-0049 (rustls-webpki CRL bypass) by bumping async-nats 0.46 to 0.47
- grpc authorization bypass (google.golang.org/grpc 1.79.2 to 1.79.3)

### Removed
- `lazy_static` dependency (unused)
- `Makefile` (replaced by justfile)

### Security
- Bumped: async-nats, grpc, sha2, nats.go, pgx, @types/react, actions/deploy-pages

## [0.1.0] - 2025-04-04

### Added
- Double-entry ledger with integer units (1 unit = 1 second)
- 10 worldwide zones with operator-controlled status (OK/DEGRADED/DOWN)
- Fraud/ops incidents per zone with clickable details
- At-least-once messaging with NATS JetStream + transactional outbox + inbox dedup
- Go backend (primary MVP) with full feature set: transfers, zones, controls, spool, audit
- Rust backend with core ledger endpoints (transfers, zones, balances, transactions)
- React operator console (Vite + TypeScript) with zone map, blast radius visualization
- Observability: structured logs, Prometheus metrics, OpenTelemetry traces (Jaeger)
- Docker Compose dev stack (Postgres, NATS, Flyway, OTel Collector, Jaeger, Prometheus, Grafana)
- CI: build/test for Go, Rust, and web
- Security: CodeQL, govulncheck, cargo-audit, npm audit
- GitHub Pages deployment for dashboard
- OpenAPI 3.0 specification
- Snapshot/restore admin endpoints
