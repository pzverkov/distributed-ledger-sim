package messaging

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go"
	"log/slog"
	"math"
	"strings"
	"unicode/utf8"
)

type FraudConsumer struct {
	db  *pgxpool.Pool
	js  nats.JetStreamContext
	log *slog.Logger
}

func NewFraudConsumer(db *pgxpool.Pool, js nats.JetStreamContext, log *slog.Logger) *FraudConsumer {
	return &FraudConsumer{db: db, js: js, log: log}
}

type transferPosted struct {
	EventID       string `json:"event_id"`
	SchemaVersion int    `json:"schema_version"`
	TransactionID string `json:"transaction_id"`
	ZoneID        string `json:"zone_id"`
	AmountUnits   int64  `json:"amount_units"`
	CreatedAt     string `json:"created_at"`
}

func (c *FraudConsumer) Run(ctx context.Context) {
	sub, err := c.js.PullSubscribe("events.transfer_posted", "fraud-v1", nats.BindStream(StreamName))
	if err != nil {
		c.log.Error("fraud subscribe failed", "err", err.Error())
		return
	}

	for {
		select {
		case <-ctx.Done():
			return
		default:
		}

		msgs, err := sub.Fetch(10, nats.MaxWait(1*time.Second))
		if err != nil && err != nats.ErrTimeout {
			c.log.Warn("fetch failed", "err", err.Error())
			continue
		}
		for _, msg := range msgs {
			_ = c.handleMsg(ctx, msg)
		}
	}
}

func (c *FraudConsumer) handleMsg(ctx context.Context, msg *nats.Msg) error {
	var ev transferPosted
	if err := json.Unmarshal(msg.Data, &ev); err != nil {
		return c.deadLetter(ctx, msg, msg.Header.Get("Nats-Msg-Id"), err.Error())
	}
	if ev.EventID == "" {
		// fallback: JetStream msg id header
		ev.EventID = msg.Header.Get("Nats-Msg-Id")
	}
	if ev.EventID == "" {
		_ = msg.Ack()
		return nil
	}

	// Reject an unsupported schema version (0 means absent => treat as current).
	// Retrying cannot help, so it goes straight to the dead-letter table.
	if ev.SchemaVersion != 0 && ev.SchemaVersion != EventSchemaVersion {
		return c.deadLetter(ctx, msg, ev.EventID, fmt.Sprintf("unsupported event schema_version %d", ev.SchemaVersion))
	}

	// The event and its incident commit together, so a redelivery finds both or neither.
	tx, err := c.db.Begin(ctx)
	if err != nil {
		return err // retry => at-least-once
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tag, err := tx.Exec(ctx, `INSERT INTO inbox_events(consumer,event_id) VALUES('fraud-v1',$1::uuid) ON CONFLICT DO NOTHING`, ev.EventID)
	if err != nil {
		c.log.Warn("inbox insert failed", "event_id", ev.EventID, "err", err.Error())
		return err
	}
	if tag.RowsAffected() == 0 {
		_ = msg.Ack()
		return nil
	}

	// basic fraud rule: unusually large transfer triggers incident
	if ev.AmountUnits >= 3600 { // 1 hour worth (in seconds)
		// A restore can remove the transaction while its event is still on the stream. With no
		// row to point at there is no incident, and retrying cannot bring one back.
		tag, err := tx.Exec(ctx, `
      INSERT INTO incidents(zone_id, related_txn_id, severity, title, details)
      SELECT $1, $2::uuid, 'WARN', 'Large time transfer', jsonb_build_object('amount_units',$3::bigint,'rule','large_transfer','checklist','[{"id":"confirm-amount","label":"Confirm the amount with the sender","done":false},{"id":"review-history","label":"Review recent transfers on both accounts","done":false},{"id":"decide","label":"Hold the account or clear the alert","done":false}]'::jsonb)
      WHERE EXISTS (SELECT 1 FROM transactions WHERE id = $2::uuid)
    `, ev.ZoneID, ev.TransactionID, ev.AmountUnits)
		if err != nil {
			c.log.Warn("incident insert failed", "event_id", ev.EventID, "err", err.Error())
			return err
		}
		if tag.RowsAffected() == 0 {
			c.log.Warn("transaction is gone, no incident raised", "event_id", ev.EventID, "transaction_id", ev.TransactionID)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	_ = msg.Ack()
	return nil
}

// deadLetter records an unreadable event, then acks it. A failed write leaves it on the stream.
func (c *FraudConsumer) deadLetter(ctx context.Context, msg *nats.Msg, eventID, reason string) error {
	delivered := uint64(1)
	if meta, err := msg.Metadata(); err == nil {
		delivered = meta.NumDelivered
	}
	_, err := c.db.Exec(ctx, `INSERT INTO dead_letter_events(consumer,event_id,payload,error,delivered) VALUES('fraud-v1',NULLIF($1,''),$2,$3,$4)`,
		strings.ToValidUTF8(strings.ReplaceAll(eventID, "\x00", ""), ""), storable(msg.Data), reason, int32(min(delivered, math.MaxInt32)))
	if err != nil {
		c.log.Warn("dead-letter write failed", "event_id", eventID, "err", err.Error())
		return err
	}
	c.log.Warn("event dead-lettered", "event_id", eventID, "reason", reason)
	_ = msg.Ack()
	return nil
}

// storable renders a body for the jsonb column, which refuses NUL, invalid UTF-8, lone
// surrogates and huge numbers. Anything carrying a unicode escape is kept as hex, to be safe.
func storable(data []byte) string {
	var v any
	if json.Unmarshal(data, &v) == nil && utf8.Valid(data) && !bytes.Contains(data, []byte(`\u`)) {
		return string(data)
	}
	return `{"raw_hex":"` + hex.EncodeToString(data) + `"}`
}
