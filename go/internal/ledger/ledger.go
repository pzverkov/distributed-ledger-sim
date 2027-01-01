package ledger

import (
	"context"
	"encoding/json"
	"errors"
	"hash/fnv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"log/slog"

	"time-ledger-sim/go/internal/messaging"
)

type Ledger struct {
	db  *pgxpool.Pool
	log *slog.Logger
	// MaxStoredTransfers refuses new public transfers once this many are applied
	// or spooled. 0 means no limit.
	MaxStoredTransfers int
}

func New(db *pgxpool.Pool, log *slog.Logger) *Ledger {
	return &Ledger{db: db, log: log}
}

type Zone struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Status    string    `json:"status"`
	UpdatedAt time.Time `json:"updated_at"`
}

type Transaction struct {
	ID        string
	RequestID string
	CreatedAt time.Time
}

type CreateTransferInput struct {
	RequestID   string
	PayloadHash string
	FromAccount string
	ToAccount   string
	AmountUnits int64
	ZoneID      string
	Metadata    map[string]any
}

var (
	ErrIdempotencyConflict = errors.New("idempotency conflict")
	ErrZoneDown            = errors.New("zone down")
	ErrZoneBlocked         = errors.New("zone blocked")
	ErrStoreFull           = errors.New("transfer limit reached")
	ErrSpoolFailed         = errors.New("spooled transfer failed; send it again with a new request_id")
	ErrRetired             = errors.New("request_id was used before a restore and was not applied again; check the balance before sending it with a new request_id")
)

func IsIdempotencyConflict(err error) bool { return errors.Is(err, ErrIdempotencyConflict) }
func IsZoneDown(err error) bool            { return errors.Is(err, ErrZoneDown) }
func IsZoneBlocked(err error) bool         { return errors.Is(err, ErrZoneBlocked) }
func IsStoreFull(err error) bool           { return errors.Is(err, ErrStoreFull) }
func IsSpoolFailed(err error) bool         { return errors.Is(err, ErrSpoolFailed) }
func IsRetired(err error) bool             { return errors.Is(err, ErrRetired) }

func (l *Ledger) ListZones(ctx context.Context) ([]Zone, error) {
	return listZones(ctx, l.db)
}

func listZones(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}) ([]Zone, error) {
	rows, err := q.Query(ctx, `SELECT id,name,status,updated_at FROM zones ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Zone{}
	for rows.Next() {
		var z Zone
		if err := rows.Scan(&z.ID, &z.Name, &z.Status, &z.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, z)
	}
	return out, rows.Err()
}

func (l *Ledger) getZoneStatusTx(ctx context.Context, tx pgx.Tx, zoneID string) (string, error) {
	var status string
	err := tx.QueryRow(ctx, `SELECT status FROM zones WHERE id=$1`, zoneID).Scan(&status)
	if err != nil {
		return "", err
	}
	return status, nil
}

func (l *Ledger) ensureAccount(ctx context.Context, tx pgx.Tx, accountID, zoneID string) error {
	// Insert if missing
	_, err := tx.Exec(ctx, `INSERT INTO accounts(id, zone_id) VALUES($1,$2) ON CONFLICT (id) DO NOTHING`, accountID, zoneID)
	return err
}

func (l *Ledger) CreateTransfer(ctx context.Context, in CreateTransferInput) (*Transaction, *string, error) {
	txn, spoolID, err := l.createTransfer(ctx, in)
	// Another request inserted the same request_id first. It has committed, so a second pass answers like it.
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		return l.createTransfer(ctx, in)
	}
	return txn, spoolID, err
}

// zoneGateTx reports why a zone holds a write ("" if it lets it through) and whether it spools.
func (l *Ledger) zoneGateTx(ctx context.Context, tx pgx.Tx, zoneID, requestID string) (string, bool, error) {
	status, err := l.getZoneStatusTx(ctx, tx, zoneID)
	if err != nil {
		return "", false, err
	}
	c, err := l.getZoneControlsTx(ctx, tx, zoneID)
	if err != nil {
		return "", false, err
	}
	// The throttle is deterministic, so a request is held or passed the same way every time.
	thr := c.CrossZoneThrottle
	switch {
	case status == "DOWN":
		return "zone down", c.SpoolEnabled, nil
	case c.WritesBlocked:
		return "writes blocked", c.SpoolEnabled, nil
	case thr < 100 && (thr <= 0 || l.hashPercent(requestID) >= thr):
		return "throttled", c.SpoolEnabled, nil
	}
	return "", c.SpoolEnabled, nil
}

func (l *Ledger) createTransfer(ctx context.Context, in CreateTransferInput) (*Transaction, *string, error) {
	// serialize metadata
	metaBytes, err := json.Marshal(in.Metadata)
	if err != nil {
		return nil, nil, err
	}

	tx, err := l.db.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	blockedReason, spool, err := l.zoneGateTx(ctx, tx, in.ZoneID, in.RequestID)
	if err != nil {
		return nil, nil, err
	}

	// idempotency check (applies to both applied and spooled cases)
	var existingID string
	var existingHash string
	var createdAt time.Time
	err = tx.QueryRow(ctx, `SELECT id::text,payload_hash,created_at FROM transactions WHERE request_id=$1`, in.RequestID).
		Scan(&existingID, &existingHash, &createdAt)
	if err == nil {
		if existingHash != in.PayloadHash {
			return nil, nil, ErrIdempotencyConflict
		}
		_ = tx.Commit(ctx)
		return &Transaction{ID: existingID, RequestID: in.RequestID, CreatedAt: createdAt}, nil, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, err
	}

	// idempotency check for previously spooled transfer
	var existingSpoolID string
	var existingSpoolHash string
	var existingSpoolStatus string
	err = tx.QueryRow(ctx, `SELECT id::text,payload_hash,status FROM spooled_transfers WHERE request_id=$1`, in.RequestID).
		Scan(&existingSpoolID, &existingSpoolHash, &existingSpoolStatus)
	if err == nil {
		if existingSpoolHash != in.PayloadHash {
			return nil, nil, ErrIdempotencyConflict
		}
		if existingSpoolStatus == "APPLIED" {
			// A replay may have committed since the lookup above, so look again.
			// With still no transaction on record, a restore came in between.
			err = tx.QueryRow(ctx, `SELECT id::text,created_at FROM transactions WHERE request_id=$1`, in.RequestID).
				Scan(&existingID, &createdAt)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, nil, ErrRetired
			}
			if err != nil {
				return nil, nil, err
			}
			_ = tx.Commit(ctx)
			return &Transaction{ID: existingID, RequestID: in.RequestID, CreatedAt: createdAt}, nil, nil
		}
		if existingSpoolStatus == "FAILED" {
			return nil, nil, ErrSpoolFailed
		}
		_ = tx.Commit(ctx)
		return nil, &existingSpoolID, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, err
	}

	var retired bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM retired_requests WHERE request_id=$1)`, in.RequestID).Scan(&retired); err != nil {
		return nil, nil, err
	}
	if retired {
		return nil, nil, ErrRetired
	}

	// A debit also answers to the sender's own zone. A blocked zone still receives.
	// This read stays after the replay lookups: a restore locks tables in that order.
	if blockedReason == "" {
		var home string
		err = tx.QueryRow(ctx, `SELECT zone_id FROM accounts WHERE id=$1 AND zone_id<>$2`, in.FromAccount, in.ZoneID).Scan(&home)
		if err == nil {
			if blockedReason, spool, err = l.zoneGateTx(ctx, tx, home, in.RequestID); err != nil {
				return nil, nil, err
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, err
		}
	}

	// Replays returned above, so a full store still answers them.
	// ponytail: counts up to the cap on every write, fine for a demo-sized cap;
	// keep a counter if the cap grows past about 100k.
	if l.MaxStoredTransfers > 0 {
		var full bool
		err = tx.QueryRow(ctx, `SELECT (SELECT count(*) FROM (SELECT 1 FROM transactions LIMIT $1) t)
			+ (SELECT count(*) FROM (SELECT 1 FROM spooled_transfers LIMIT $1) s) >= $1`, l.MaxStoredTransfers).Scan(&full)
		if err != nil {
			return nil, nil, err
		}
		if full {
			return nil, nil, ErrStoreFull
		}
	}

	// blocked? -> spool if enabled
	if blockedReason != "" {
		if spool {
			spoolID, err := l.spoolTransferTx(ctx, tx, in, metaBytes, blockedReason)
			if err != nil {
				return nil, nil, err
			}
			if err := tx.Commit(ctx); err != nil {
				return nil, nil, err
			}
			return nil, &spoolID, nil
		}
		// no spooling
		if blockedReason == "zone down" {
			return nil, nil, ErrZoneDown
		}
		return nil, nil, ErrZoneBlocked
	}

	txnID, createdAt, err := l.applyTransferTx(ctx, tx, in, metaBytes)
	if err != nil {
		return nil, nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, nil, err
	}
	return &Transaction{ID: txnID, RequestID: in.RequestID, CreatedAt: createdAt}, nil, nil
}

func (l *Ledger) SetZoneStatus(ctx context.Context, zoneID, status, actor, reason string) (*Zone, error) {
	if status != "OK" && status != "DEGRADED" && status != "DOWN" {
		return nil, UserError("invalid status")
	}
	tx, err := l.db.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var z Zone
	err = tx.QueryRow(ctx, `
    UPDATE zones SET status=$2, updated_at=now() WHERE id=$1
    RETURNING id,name,status,updated_at
  `, zoneID, status).Scan(&z.ID, &z.Name, &z.Status, &z.UpdatedAt)
	if err != nil {
		return nil, err
	}

	_, err = tx.Exec(ctx, `
    INSERT INTO audit_log(actor,action,target_type,target_id,reason,details)
    VALUES($1,'SET_ZONE_STATUS','zone',$2,$3, jsonb_build_object('status',$4::text))
  `, actor, zoneID, reason, status)
	if err != nil {
		return nil, err
	}

	if status == "DOWN" {
		_, _ = tx.Exec(ctx, `
      INSERT INTO incidents(zone_id,severity,title,details)
      VALUES($1,'CRITICAL','Zone marked DOWN', jsonb_build_object('reason',$2::text,'actor',$3::text))
    `, zoneID, reason, actor)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &z, nil
}

type Incident struct {
	ID           string         `json:"id"`
	ZoneID       string         `json:"zone_id"`
	RelatedTxnID *string        `json:"related_txn_id"`
	Severity     string         `json:"severity"`
	Status       string         `json:"status"`
	Title        string         `json:"title"`
	Details      map[string]any `json:"details"`
	DetectedAt   time.Time      `json:"detected_at"`
}

func (l *Ledger) ListRecentIncidents(ctx context.Context, limit int) ([]Incident, error) {
	if limit <= 0 || limit > 2000 {
		limit = 500
	}
	rows, err := l.db.Query(ctx, `
    SELECT id::text, zone_id, related_txn_id::text, severity, status, title, details, detected_at
    FROM incidents
    ORDER BY detected_at DESC
    LIMIT $1
  `, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Incident{}
	for rows.Next() {
		var inc Incident
		var related *string
		var detailsBytes []byte
		if err := rows.Scan(&inc.ID, &inc.ZoneID, &related, &inc.Severity, &inc.Status, &inc.Title, &detailsBytes, &inc.DetectedAt); err != nil {
			return nil, err
		}
		inc.RelatedTxnID = related
		_ = json.Unmarshal(detailsBytes, &inc.Details)
		out = append(out, inc)
	}
	return out, rows.Err()
}

func (l *Ledger) ListIncidentsByZone(ctx context.Context, zoneID string) ([]Incident, error) {
	rows, err := l.db.Query(ctx, `
    SELECT id::text, zone_id, related_txn_id::text, severity, status, title, details, detected_at
    FROM incidents WHERE zone_id=$1 ORDER BY detected_at DESC LIMIT 200
  `, zoneID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Incident{}
	for rows.Next() {
		var inc Incident
		var related *string
		var detailsBytes []byte
		if err := rows.Scan(&inc.ID, &inc.ZoneID, &related, &inc.Severity, &inc.Status, &inc.Title, &detailsBytes, &inc.DetectedAt); err != nil {
			return nil, err
		}
		inc.RelatedTxnID = related
		_ = json.Unmarshal(detailsBytes, &inc.Details)
		out = append(out, inc)
	}
	return out, rows.Err()
}

func (l *Ledger) GetIncident(ctx context.Context, id string) (*Incident, error) {
	var inc Incident
	var related *string
	var detailsBytes []byte
	err := l.db.QueryRow(ctx, `
    SELECT id::text, zone_id, related_txn_id::text, severity, status, title, details, detected_at
    FROM incidents WHERE id=$1::uuid
  `, id).Scan(&inc.ID, &inc.ZoneID, &related, &inc.Severity, &inc.Status, &inc.Title, &detailsBytes, &inc.DetectedAt)
	if err != nil {
		return nil, err
	}
	inc.RelatedTxnID = related
	_ = json.Unmarshal(detailsBytes, &inc.Details)
	return &inc, nil
}

func (l *Ledger) Snapshot(ctx context.Context) (map[string]any, error) {
	snap := map[string]any{
		"version":    "v2",
		"created_at": time.Now().UTC().Format(time.RFC3339Nano),
		"note":       "Restore replaces transaction history with an opening entry; balances/incidents/controls/spool/audit are restored.",
	}

	// One instant for every table, so the balances and the spool agree.
	tx, err := l.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Wait out a restore before the first read: a truncate looks empty to an older snapshot.
	// The order is the one a restore locks in.
	if _, err := tx.Exec(ctx, `LOCK TABLE zone_controls, incidents, spooled_transfers, accounts, balances IN ACCESS SHARE MODE`); err != nil {
		return nil, err
	}

	zones, err := listZones(ctx, tx)
	if err != nil {
		return nil, err
	}
	snap["zones"] = zones

	// zone controls
	rows, err := tx.Query(ctx, `SELECT zone_id, writes_blocked, cross_zone_throttle, spool_enabled, updated_at FROM zone_controls ORDER BY zone_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ctrls := []map[string]any{}
	for rows.Next() {
		var zid string
		var wb bool
		var thr int
		var sp bool
		var ua time.Time
		if err := rows.Scan(&zid, &wb, &thr, &sp, &ua); err != nil {
			return nil, err
		}
		ctrls = append(ctrls, map[string]any{
			"zone_id":             zid,
			"writes_blocked":      wb,
			"cross_zone_throttle": thr,
			"spool_enabled":       sp,
			"updated_at":          ua.UTC().Format(time.RFC3339Nano),
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	snap["zone_controls"] = ctrls

	// accounts + balances (joined)
	abRows, err := tx.Query(ctx, `
    SELECT a.id, a.zone_id, COALESCE(b.balance_units,0) as balance_units
    FROM accounts a
    LEFT JOIN balances b ON b.account_id=a.id
    ORDER BY a.id
    LIMIT $1
  `, maxSnapshotAccounts+1)
	if err != nil {
		return nil, err
	}
	defer abRows.Close()
	accts := []map[string]any{}
	for abRows.Next() {
		var id, zid string
		var bal int64
		if err := abRows.Scan(&id, &zid, &bal); err != nil {
			return nil, err
		}
		accts = append(accts, map[string]any{"id": id, "zone_id": zid, "balance_units": bal})
	}
	if len(accts) > maxSnapshotAccounts {
		return nil, ErrSnapshotTooLarge
	}
	if err := abRows.Err(); err != nil {
		return nil, err
	}
	snap["accounts"] = accts

	// incidents
	incRows, err := tx.Query(ctx, `
    SELECT id::text, zone_id, related_txn_id::text, severity, status, title, details, detected_at
    FROM incidents
    ORDER BY detected_at DESC
    LIMIT 5000
  `)
	if err != nil {
		return nil, err
	}
	defer incRows.Close()
	incs := []map[string]any{}
	for incRows.Next() {
		var id, zid, sev, st, title string
		var related *string
		var detailsBytes []byte
		var dt time.Time
		if err := incRows.Scan(&id, &zid, &related, &sev, &st, &title, &detailsBytes, &dt); err != nil {
			return nil, err
		}
		var d any
		_ = json.Unmarshal(detailsBytes, &d)
		m := map[string]any{
			"id":             id,
			"zone_id":        zid,
			"related_txn_id": related,
			"severity":       sev,
			"status":         st,
			"title":          title,
			"details":        d,
			"detected_at":    dt.UTC().Format(time.RFC3339Nano),
		}
		incs = append(incs, m)
	}
	if err := incRows.Err(); err != nil {
		return nil, err
	}
	snap["incidents"] = incs

	// spool: pending first, and never drop one
	var pending int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM spooled_transfers WHERE status='PENDING'`).Scan(&pending); err != nil {
		return nil, err
	}
	if pending > maxSnapshotRows {
		return nil, ErrTooManyPending
	}
	spRows, err := tx.Query(ctx, `
    SELECT id::text, request_id, payload_hash, from_account, to_account, amount_units, zone_id, metadata, status, fail_reason, created_at, updated_at, applied_at
    FROM spooled_transfers
    ORDER BY status <> 'PENDING', created_at DESC
    LIMIT $1
  `, maxSnapshotRows)
	if err != nil {
		return nil, err
	}
	defer spRows.Close()
	spools := []map[string]any{}
	for spRows.Next() {
		var id, req, ph, from, to, zid, st string
		var amt int64
		var meta []byte
		var fail *string
		var ca, ua time.Time
		var aa *time.Time
		if err := spRows.Scan(&id, &req, &ph, &from, &to, &amt, &zid, &meta, &st, &fail, &ca, &ua, &aa); err != nil {
			return nil, err
		}
		var m any
		_ = json.Unmarshal(meta, &m)
		item := map[string]any{
			"id":           id,
			"request_id":   req,
			"payload_hash": ph,
			"from_account": from,
			"to_account":   to,
			"amount_units": amt,
			"zone_id":      zid,
			"metadata":     m,
			"status":       st,
			"fail_reason":  fail,
			"created_at":   ca.UTC().Format(time.RFC3339Nano),
			"updated_at":   ua.UTC().Format(time.RFC3339Nano),
			"applied_at":   nil,
		}
		if aa != nil {
			item["applied_at"] = aa.UTC().Format(time.RFC3339Nano)
		}
		spools = append(spools, item)
	}
	if err := spRows.Err(); err != nil {
		return nil, err
	}
	snap["spooled_transfers"] = spools

	// audit tail
	aRows, err := tx.Query(ctx, `
    SELECT id::text, actor, action, target_type, target_id, reason, details, created_at
    FROM audit_log
    ORDER BY created_at DESC
    LIMIT 2000
  `)
	if err != nil {
		return nil, err
	}
	defer aRows.Close()
	audits := []map[string]any{}
	for aRows.Next() {
		var id, actor, action, tt, tid string
		var reason *string
		var details []byte
		var ca time.Time
		if err := aRows.Scan(&id, &actor, &action, &tt, &tid, &reason, &details, &ca); err != nil {
			return nil, err
		}
		var d any
		_ = json.Unmarshal(details, &d)
		audits = append(audits, map[string]any{
			"id":          id,
			"actor":       actor,
			"action":      action,
			"target_type": tt,
			"target_id":   tid,
			"reason":      reason,
			"details":     d,
			"created_at":  ca.UTC().Format(time.RFC3339Nano),
		})
	}
	if err := aRows.Err(); err != nil {
		return nil, err
	}
	snap["audit_log"] = audits

	return snap, nil
}

// retireRequests remembers every request the truncate is about to forget.
const retireRequests = `
    INSERT INTO retired_requests(request_id)
    SELECT request_id FROM transactions WHERE payload_hash <> 'restore'
    UNION ALL SELECT request_id FROM spooled_transfers
    ON CONFLICT DO NOTHING`

const openingEntry = `
WITH t AS (
    INSERT INTO transactions(request_id, payload_hash, from_account, to_account, amount_units, zone_id)
    SELECT 'restore-' || gen_random_uuid(), 'restore', 'opening-balances', 'opening-balances',
           GREATEST(SUM(GREATEST(balance_units, 0)), 1)::bigint, (SELECT id FROM zones ORDER BY id LIMIT 1)
    FROM balances WHERE balance_units <> 0 HAVING COUNT(*) > 0
    RETURNING id
)
INSERT INTO postings(txn_id, account_id, direction, amount_units)
SELECT t.id, b.account_id, CASE WHEN b.balance_units > 0 THEN 'CREDIT' ELSE 'DEBIT' END, ABS(b.balance_units)
FROM t, balances b WHERE b.balance_units <> 0`

// maxSnapshotAccounts bounds one snapshot. Past it the export fails rather than drop balances.
const maxSnapshotAccounts = 20000

// maxSnapshotRows is the most pending transfers one snapshot carries.
const maxSnapshotRows = 5000

var (
	ErrSnapshotTooLarge = UserError("more than 20000 accounts; use a database backup")
	ErrNotSnapshot      = UserError("not a v2 snapshot")
	ErrTooManyPending   = UserError("more than 5000 pending transfers; replay them or use a database backup")
)

// checkSnapshot refuses anything that is not a snapshot: Restore truncates the ledger.
func checkSnapshot(snap map[string]any) error {
	_, zones := snap["zones"].([]any)
	_, accounts := snap["accounts"].([]any)
	if snap["version"] != "v2" || !zones || !accounts {
		return ErrNotSnapshot
	}
	return nil
}

// intOf reads a snapshot integer, exactly when the decoder kept it as a json.Number.
func intOf(v any) int64 {
	switch n := v.(type) {
	case json.Number:
		i, _ := n.Int64()
		return i
	case float64:
		return int64(n)
	}
	return 0
}

func (l *Ledger) Restore(ctx context.Context, snap map[string]any, actor string) error {
	if err := checkSnapshot(snap); err != nil {
		return err
	}
	tx, err := l.db.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Wait out transfers in flight and hold new ones, so no request ID slips past.
	// The order is the one writers take them in: consumers before transactions.
	if _, err := tx.Exec(ctx, `LOCK TABLE zone_controls, inbox_events, incidents, transactions, spooled_transfers IN ACCESS EXCLUSIVE MODE`); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, retireRequests); err != nil {
		return err
	}

	// Hard reset mutable state for a consistent restore.
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE postings RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE transactions RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE balances RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE accounts RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE incidents RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE outbox_events RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE inbox_events RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE spooled_transfers RESTART IDENTITY CASCADE`)
	_, _ = tx.Exec(ctx, `TRUNCATE TABLE zone_controls RESTART IDENTITY CASCADE`)

	// zones: update statuses only
	if zs, ok := snap["zones"].([]any); ok {
		for _, it := range zs {
			m, _ := it.(map[string]any)
			id, _ := m["id"].(string)
			status, _ := m["status"].(string)
			if id != "" && (status == "OK" || status == "DEGRADED" || status == "DOWN") {
				_, _ = tx.Exec(ctx, `UPDATE zones SET status=$2, updated_at=now() WHERE id=$1`, id, status)
			}
		}
	}

	// zone controls
	if cs, ok := snap["zone_controls"].([]any); ok {
		for _, it := range cs {
			m, _ := it.(map[string]any)
			zid, _ := m["zone_id"].(string)
			if zid == "" {
				continue
			}
			wb, _ := m["writes_blocked"].(bool)
			thr := int(intOf(m["cross_zone_throttle"]))
			sp, _ := m["spool_enabled"].(bool)
			_, _ = tx.Exec(ctx, `
        INSERT INTO zone_controls(zone_id,writes_blocked,cross_zone_throttle,spool_enabled,updated_at)
        VALUES($1,$2,$3,$4,now())
        ON CONFLICT (zone_id) DO UPDATE
          SET writes_blocked=EXCLUDED.writes_blocked,
              cross_zone_throttle=EXCLUDED.cross_zone_throttle,
              spool_enabled=EXCLUDED.spool_enabled,
              updated_at=now()
      `, zid, wb, thr, sp)
		}
	} else {
		// seed defaults if absent
		_, _ = tx.Exec(ctx, `INSERT INTO zone_controls(zone_id) SELECT id FROM zones ON CONFLICT DO NOTHING`)
	}

	// accounts + balances
	if acs, ok := snap["accounts"].([]any); ok {
		for _, it := range acs {
			m, _ := it.(map[string]any)
			id, _ := m["id"].(string)
			zid, _ := m["zone_id"].(string)
			if id == "" {
				continue
			}
			if zid == "" {
				zid = "zone-eu"
			}
			_, _ = tx.Exec(ctx, `INSERT INTO accounts(id, zone_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, id, zid)

			bal := intOf(m["balance_units"])
			_, _ = tx.Exec(ctx, `INSERT INTO balances(account_id,balance_units,updated_at) VALUES($1,$2,now()) ON CONFLICT (account_id) DO UPDATE SET balance_units=EXCLUDED.balance_units, updated_at=now()`, id, bal)
		}
	}

	// Transaction history is not in the snapshot. One opening entry carries the balances,
	// so they still reconcile; it only balances if the snapshot was consistent.
	if _, err := tx.Exec(ctx, openingEntry); err != nil {
		return err
	}

	// incidents
	if ins, ok := snap["incidents"].([]any); ok {
		for _, it := range ins {
			m, _ := it.(map[string]any)
			zid, _ := m["zone_id"].(string)
			sev, _ := m["severity"].(string)
			st, _ := m["status"].(string)
			title, _ := m["title"].(string)
			details := m["details"]
			if zid == "" || title == "" {
				continue
			}
			if sev == "" {
				sev = "INFO"
			}
			if st == "" {
				st = "OPEN"
			}
			b, _ := json.Marshal(details)
			// Restore resets transaction history, so no incident can keep its link.
			_, _ = tx.Exec(ctx, `INSERT INTO incidents(zone_id,severity,status,title,details) VALUES($1,$2,$3,$4,$5::jsonb)`,
				zid, sev, st, title, string(b))
		}
	}

	// spooled transfers
	if sp, ok := snap["spooled_transfers"].([]any); ok {
		for _, it := range sp {
			m, _ := it.(map[string]any)
			req, _ := m["request_id"].(string)
			if req == "" {
				continue
			}
			ph, _ := m["payload_hash"].(string)
			from, _ := m["from_account"].(string)
			to, _ := m["to_account"].(string)
			zid, _ := m["zone_id"].(string)
			amt := intOf(m["amount_units"])
			st, _ := m["status"].(string)
			if st == "" {
				st = "PENDING"
			}
			failAny := m["fail_reason"]
			var fail *string
			if fs, ok := failAny.(string); ok && fs != "" {
				fail = &fs
			}
			meta := m["metadata"]
			mb, _ := json.Marshal(meta)

			if fail != nil {
				_, _ = tx.Exec(ctx, `
          INSERT INTO spooled_transfers(request_id,payload_hash,from_account,to_account,amount_units,zone_id,metadata,status,fail_reason,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,now())
          ON CONFLICT (request_id) DO NOTHING
        `, req, ph, from, to, amt, zid, string(mb), st, *fail)
			} else {
				_, _ = tx.Exec(ctx, `
          INSERT INTO spooled_transfers(request_id,payload_hash,from_account,to_account,amount_units,zone_id,metadata,status,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,now())
          ON CONFLICT (request_id) DO NOTHING
        `, req, ph, from, to, amt, zid, string(mb), st)
			}
		}
	}

	// The audit log outlives a restore. The snapshot's tail only fills an empty one.
	var noAudit bool
	if err := tx.QueryRow(ctx, `SELECT NOT EXISTS (SELECT 1 FROM audit_log)`).Scan(&noAudit); err != nil {
		return err
	}
	if al, ok := snap["audit_log"].([]any); ok && noAudit {
		for _, it := range al {
			m, _ := it.(map[string]any)
			actor, _ := m["actor"].(string)
			action, _ := m["action"].(string)
			tt, _ := m["target_type"].(string)
			tid, _ := m["target_id"].(string)
			if actor == "" || action == "" || tt == "" || tid == "" {
				continue
			}
			reasonAny := m["reason"]
			var reason *string
			if rs, ok := reasonAny.(string); ok && rs != "" {
				reason = &rs
			}
			details := m["details"]
			db, _ := json.Marshal(details)
			if reason != nil {
				_, _ = tx.Exec(ctx, `INSERT INTO audit_log(actor,action,target_type,target_id,reason,details,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,now())`,
					actor, action, tt, tid, *reason, string(db))
			} else {
				_, _ = tx.Exec(ctx, `INSERT INTO audit_log(actor,action,target_type,target_id,details,created_at) VALUES($1,$2,$3,$4,$5::jsonb,now())`,
					actor, action, tt, tid, string(db))
			}
		}
	}

	taken, _ := snap["created_at"].(string)
	if _, err := tx.Exec(ctx, `INSERT INTO audit_log(actor,action,target_type,target_id,details) VALUES($1,'RESTORE','ledger','snapshot',jsonb_build_object('snapshot_created_at',$2::text))`, actor, taken); err != nil {
		return err
	}

	return tx.Commit(ctx)
}

type BalanceRow struct {
	AccountID    string    `json:"account_id"`
	BalanceUnits int64     `json:"balance_units"`
	UpdatedAt    time.Time `json:"updated_at"`
}

func (l *Ledger) ListBalances(ctx context.Context, limit int) ([]BalanceRow, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := l.db.Query(ctx, `
    SELECT account_id, balance_units, updated_at
    FROM balances
    ORDER BY updated_at DESC
    LIMIT $1
  `, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []BalanceRow{}
	for rows.Next() {
		var b BalanceRow
		if err := rows.Scan(&b.AccountID, &b.BalanceUnits, &b.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, nil
}

type TransactionRow struct {
	ID          string    `json:"id"`
	RequestID   string    `json:"request_id"`
	FromAccount string    `json:"from_account"`
	ToAccount   string    `json:"to_account"`
	AmountUnits int64     `json:"amount_units"`
	ZoneID      string    `json:"zone_id"`
	CreatedAt   time.Time `json:"created_at"`
}

type PostingRow struct {
	AccountID   string `json:"account_id"`
	Direction   string `json:"direction"`
	AmountUnits int64  `json:"amount_units"`
}

type TransactionDetail struct {
	TransactionRow
	Metadata map[string]any `json:"metadata"`
	Postings []PostingRow   `json:"postings"`
}

func (l *Ledger) ListTransactions(ctx context.Context, limit int) ([]TransactionRow, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := l.db.Query(ctx, `
    SELECT id::text, request_id, from_account, to_account, amount_units, zone_id, created_at
    FROM transactions
    ORDER BY created_at DESC
    LIMIT $1
  `, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []TransactionRow{}
	for rows.Next() {
		var t TransactionRow
		if err := rows.Scan(&t.ID, &t.RequestID, &t.FromAccount, &t.ToAccount, &t.AmountUnits, &t.ZoneID, &t.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

func (l *Ledger) GetTransaction(ctx context.Context, id string) (*TransactionDetail, error) {
	var t TransactionDetail
	var metaBytes []byte
	err := l.db.QueryRow(ctx, `
    SELECT id::text, request_id, from_account, to_account, amount_units, zone_id, created_at, metadata
    FROM transactions
    WHERE id::text = $1
  `, id).Scan(&t.ID, &t.RequestID, &t.FromAccount, &t.ToAccount, &t.AmountUnits, &t.ZoneID, &t.CreatedAt, &metaBytes)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(metaBytes, &t.Metadata)

	rows, err := l.db.Query(ctx, `
    SELECT account_id, direction, amount_units
    FROM postings
    WHERE txn_id::text = $1
    ORDER BY direction ASC
  `, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	posts := []PostingRow{}
	for rows.Next() {
		var p PostingRow
		if err := rows.Scan(&p.AccountID, &p.Direction, &p.AmountUnits); err != nil {
			return nil, err
		}
		posts = append(posts, p)
	}
	t.Postings = posts
	return &t, nil
}

// --- internal helpers for transfer application and spooling ---

func (l *Ledger) hashPercent(s string) int {
	h := fnv.New32a()
	_, _ = h.Write([]byte(s))
	return int(h.Sum32() % 100)
}

func (l *Ledger) getZoneControlsTx(ctx context.Context, tx pgx.Tx, zoneID string) (*ZoneControls, error) {
	// ensure row exists
	_, _ = tx.Exec(ctx, `INSERT INTO zone_controls(zone_id) VALUES($1) ON CONFLICT DO NOTHING`, zoneID)
	var c ZoneControls
	err := tx.QueryRow(ctx, `
    SELECT zone_id, writes_blocked, cross_zone_throttle, spool_enabled, updated_at
    FROM zone_controls
    WHERE zone_id=$1
  `, zoneID).Scan(&c.ZoneID, &c.WritesBlocked, &c.CrossZoneThrottle, &c.SpoolEnabled, &c.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (l *Ledger) spoolTransferTx(ctx context.Context, tx pgx.Tx, in CreateTransferInput, metaBytes []byte, failReason string) (string, error) {
	// idempotency within spool table
	var existingID string
	var existingHash string
	err := tx.QueryRow(ctx, `SELECT id::text, payload_hash FROM spooled_transfers WHERE request_id=$1`, in.RequestID).
		Scan(&existingID, &existingHash)
	if err == nil {
		if existingHash != in.PayloadHash {
			return "", ErrIdempotencyConflict
		}
		return existingID, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}

	var id string
	err = tx.QueryRow(ctx, `
    INSERT INTO spooled_transfers(request_id,payload_hash,from_account,to_account,amount_units,zone_id,metadata,status,fail_reason,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,'PENDING',$8,now())
    RETURNING id::text
  `, in.RequestID, in.PayloadHash, in.FromAccount, in.ToAccount, in.AmountUnits, in.ZoneID, string(metaBytes), failReason).Scan(&id)
	if err != nil {
		return "", err
	}

	_, _ = tx.Exec(ctx, `
    INSERT INTO audit_log(actor,action,target_type,target_id,reason,details)
    VALUES('system','SPOOL_TRANSFER','zone',$1,$2, jsonb_build_object('request_id',$3::text,'spool_id',$4::text))
  `, in.ZoneID, failReason, in.RequestID, id)

	return id, nil
}

func (l *Ledger) applyTransferTx(ctx context.Context, tx pgx.Tx, in CreateTransferInput, metaBytes []byte) (string, time.Time, error) {
	var txnID string
	var createdAt time.Time
	// Every transfer locks its rows in account id order, so opposing transfers cannot deadlock.
	type leg struct {
		account string
		delta   int64
	}
	legs := [2]leg{{in.FromAccount, -in.AmountUnits}, {in.ToAccount, in.AmountUnits}}
	if legs[1].account < legs[0].account {
		legs[0], legs[1] = legs[1], legs[0]
	}
	// simulation simplification: all accounts live in the initiating zone
	for _, lg := range legs {
		if err := l.ensureAccount(ctx, tx, lg.account, in.ZoneID); err != nil {
			return "", time.Time{}, err
		}
	}
	err := tx.QueryRow(ctx, `
    INSERT INTO transactions(request_id,payload_hash,from_account,to_account,amount_units,zone_id,metadata)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
    RETURNING id::text, created_at
  `, in.RequestID, in.PayloadHash, in.FromAccount, in.ToAccount, in.AmountUnits, in.ZoneID, string(metaBytes)).Scan(&txnID, &createdAt)
	if err != nil {
		return "", time.Time{}, err
	}

	// postings
	_, err = tx.Exec(ctx, `
    INSERT INTO postings(txn_id,account_id,direction,amount_units)
    VALUES($1::uuid,$2,'DEBIT',$3),
          ($1::uuid,$4,'CREDIT',$3)
  `, txnID, in.FromAccount, in.AmountUnits, in.ToAccount)
	if err != nil {
		return "", time.Time{}, err
	}

	// transactional outbox event => JetStream => fraud consumer
	payload := map[string]any{
		"event_id":       "generated_by_db",
		"schema_version": messaging.EventSchemaVersion,
		"transaction_id": txnID,
		"zone_id":        in.ZoneID,
		"amount_units":   in.AmountUnits,
		"created_at":     createdAt.UTC().Format(time.RFC3339Nano),
	}
	pb, _ := json.Marshal(payload)

	_, err = tx.Exec(ctx, `
    INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload)
    VALUES('TRANSFER_POSTED','transaction',$1,$2::jsonb)
  `, txnID, string(pb))
	if err != nil {
		return "", time.Time{}, err
	}

	// balance projection (allow negative; this is a sim).
	// Balance rows are the contended locks: take them last, right before commit.
	for _, lg := range legs {
		_, err = tx.Exec(ctx, `
    INSERT INTO balances(account_id,balance_units,updated_at)
    VALUES($1,$2,now())
    ON CONFLICT (account_id) DO UPDATE
      SET balance_units = balances.balance_units + EXCLUDED.balance_units,
          updated_at = now()
  `, lg.account, lg.delta)
		if err != nil {
			return "", time.Time{}, err
		}
	}

	return txnID, createdAt, nil
}

// applySpooled applies a spooled transfer, bypassing zone gating.
// The spool row is claimed and marked APPLIED in the same transaction as the transfer.
// It returns false when the row is no longer pending or another replay holds it.
func (l *Ledger) applySpooled(ctx context.Context, spoolID string, in CreateTransferInput) (bool, error) {
	metaBytes, err := json.Marshal(in.Metadata)
	if err != nil {
		return false, err
	}

	tx, err := l.db.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Take transactions before the spool row, the order a restore locks them in.
	if _, err := tx.Exec(ctx, `LOCK TABLE transactions IN ROW EXCLUSIVE MODE`); err != nil {
		return false, err
	}

	var claimed int
	err = tx.QueryRow(ctx, `SELECT 1 FROM spooled_transfers WHERE id=$1::uuid AND status='PENDING' FOR UPDATE SKIP LOCKED`, spoolID).Scan(&claimed)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}

	// idempotency
	var existingHash string
	err = tx.QueryRow(ctx, `SELECT payload_hash FROM transactions WHERE request_id=$1`, in.RequestID).Scan(&existingHash)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		if _, _, err := l.applyTransferTx(ctx, tx, in, metaBytes); err != nil {
			return false, err
		}
	case err != nil:
		return false, err
	case existingHash != in.PayloadHash:
		return false, ErrIdempotencyConflict
	}

	if _, err := tx.Exec(ctx, `UPDATE spooled_transfers SET status='APPLIED', updated_at=now(), applied_at=now(), fail_reason=NULL WHERE id=$1::uuid`, spoolID); err != nil {
		return false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return true, nil
}
