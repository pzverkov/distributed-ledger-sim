package messaging

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nats-io/nats.go"
	"log/slog"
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
		_ = msg.Ack()
		return nil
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
	// No DLQ on this consumer, so ack to skip rather than redeliver forever.
	if ev.SchemaVersion != 0 && ev.SchemaVersion != EventSchemaVersion {
		c.log.Warn("unsupported event schema_version, skipping", "event_id", ev.EventID, "schema_version", ev.SchemaVersion)
		_ = msg.Ack()
		return nil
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
