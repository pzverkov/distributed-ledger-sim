use axum::{Json, extract::State, http::StatusCode, response::IntoResponse};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::config::{MAX_AMOUNT_UNITS, THROTTLE_MAX_PCT};
use crate::error::AppError;
use crate::state::AppState;
use crate::util::{fmt_rfc3339, hash_percent, payload_hash};

#[derive(Serialize, Deserialize)]
pub struct CreateTransferRequest {
    pub request_id: String,
    pub from_account: String,
    pub to_account: String,
    pub amount_units: i64,
    pub zone_id: String,
    #[serde(default = "default_metadata")]
    pub metadata: serde_json::Value,
}

/// Omitted metadata is an empty object, not JSON null, so it matches the
/// `metadata: object` response schema and the column's `'{}'` default.
fn default_metadata() -> serde_json::Value {
    serde_json::json!({})
}

#[derive(Serialize)]
pub struct TransferResponse {
    pub status: String,
    pub transaction_id: String,
    pub request_id: String,
    pub created_at: String,
}

#[derive(Serialize)]
pub struct SpooledResponse {
    pub status: String,
    pub spool_id: String,
    pub request_id: String,
}

pub async fn create_transfer(
    State(st): State<AppState>,
    Json(req): Json<CreateTransferRequest>,
) -> Result<axum::response::Response, AppError> {
    match submit(&st, &req).await {
        // The winner has committed by now, so a second pass finds its row and answers like it.
        Err(AppError::Raced(_)) => submit(&st, &req).await,
        answer => answer,
    }
}

async fn submit(
    st: &AppState,
    req: &CreateTransferRequest,
) -> Result<axum::response::Response, AppError> {
    if req.amount_units <= 0
        || req.request_id.is_empty()
        || req.zone_id.is_empty()
        || req.from_account.is_empty()
        || req.to_account.is_empty()
    {
        return Err(AppError::BadRequest(
            "missing required fields or invalid amount".into(),
        ));
    }
    if req.amount_units > MAX_AMOUNT_UNITS {
        return Err(AppError::BadRequest("amount_units over the maximum".into()));
    }
    let hash = payload_hash(req)?;
    let mut client = st.db.get().await?;
    let tx = client.transaction().await?;

    let (mut blocked_reason, mut spool_enabled) =
        zone_gate(&tx, &req.zone_id, &req.request_id).await?;

    // idempotency check (transactions table)
    let existing = tx
        .query_opt(
            "SELECT id::text, payload_hash, created_at FROM transactions WHERE request_id=$1",
            &[&req.request_id],
        )
        .await?;
    if let Some(r) = existing {
        let ph: String = r.get(1);
        if ph != hash {
            return Err(AppError::Conflict(
                "idempotency conflict: same request_id, different payload".into(),
            ));
        }
        tx.commit().await?;
        let created_at: time::OffsetDateTime = r.get(2);
        return Ok(Json(TransferResponse {
            status: "APPLIED".into(),
            transaction_id: r.get(0),
            request_id: req.request_id.clone(),
            created_at: fmt_rfc3339(created_at),
        })
        .into_response());
    }

    // idempotency check (spooled_transfers table)
    let existing_spool = tx
        .query_opt(
            "SELECT id::text, payload_hash, status FROM spooled_transfers WHERE request_id=$1",
            &[&req.request_id],
        )
        .await?;
    if let Some(r) = existing_spool {
        let ph: String = r.get(1);
        if ph != hash {
            return Err(AppError::Conflict(
                "idempotency conflict: same request_id, different payload".into(),
            ));
        }
        if r.get::<_, String>(2) == "APPLIED" {
            // A replay may have committed since the lookup above, so look again.
            // With still no transaction on record, a restore came in between.
            let applied = tx
                .query_opt(
                    "SELECT 1 FROM transactions WHERE request_id=$1",
                    &[&req.request_id],
                )
                .await?;
            if applied.is_some() {
                return Err(AppError::Raced("a replay applied it mid-lookup".into()));
            }
            return Err(AppError::Conflict(
                "request_id was used before a restore and was not applied again; check the balance before sending it with a new request_id".into(),
            ));
        }
        if r.get::<_, String>(2) == "FAILED" {
            return Err(AppError::Conflict(
                "spooled transfer failed; send it again with a new request_id".into(),
            ));
        }
        tx.commit().await?;
        return Ok((
            StatusCode::ACCEPTED,
            Json(SpooledResponse {
                status: "SPOOLED".into(),
                spool_id: r.get(0),
                request_id: req.request_id.clone(),
            }),
        )
            .into_response());
    }

    let retired = tx
        .query_opt(
            "SELECT 1 FROM retired_requests WHERE request_id=$1",
            &[&req.request_id],
        )
        .await?;
    if retired.is_some() {
        return Err(AppError::Conflict(
            "request_id was used before a restore and was not applied again; check the balance before sending it with a new request_id".into(),
        ));
    }

    // A debit also answers to the sender's own zone. A blocked zone still receives.
    // This read stays after the replay lookups: a restore locks tables in that order.
    if blocked_reason.is_none() {
        let home = tx
            .query_opt(
                "SELECT zone_id FROM accounts WHERE id=$1 AND zone_id<>$2",
                &[&req.from_account, &req.zone_id],
            )
            .await?;
        if let Some(row) = home {
            let zone: String = row.get(0);
            (blocked_reason, spool_enabled) = zone_gate(&tx, &zone, &req.request_id).await?;
        }
    }

    // Replays returned above, so a full store still answers them.
    // ponytail: counts up to the cap on every write, fine for a demo-sized cap;
    // keep a counter if the cap grows past about 100k.
    if st.max_stored_transfers > 0 {
        let full: bool = tx
            .query_one(
                "SELECT (SELECT count(*) FROM (SELECT 1 FROM transactions LIMIT $1) t) \
                 + (SELECT count(*) FROM (SELECT 1 FROM spooled_transfers LIMIT $1) s) >= $1",
                &[&st.max_stored_transfers],
            )
            .await?
            .get(0);
        if full {
            return Err(AppError::Unavailable("transfer limit reached".into()));
        }
    }

    // blocked? spool or reject
    if let Some(reason) = blocked_reason {
        if spool_enabled {
            let spool_row = tx
                .query_one(
                    "INSERT INTO spooled_transfers(request_id,payload_hash,from_account,to_account,amount_units,zone_id,metadata,fail_reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id::text",
                    &[&req.request_id, &hash, &req.from_account, &req.to_account, &req.amount_units, &req.zone_id, &req.metadata, &reason],
                )
                .await?;
            let spool_id: String = spool_row.get(0);

            tx.execute(
                "INSERT INTO audit_log(actor,action,target_type,target_id,reason,details) VALUES('system','SPOOL_TRANSFER','zone',$1,$2, jsonb_build_object('request_id',$3::text,'spool_id',$4::text))",
                &[&req.zone_id, &reason, &req.request_id, &spool_id],
            ).await?;

            tx.commit().await?;
            return Ok((
                StatusCode::ACCEPTED,
                Json(SpooledResponse {
                    status: "SPOOLED".into(),
                    spool_id,
                    request_id: req.request_id.clone(),
                }),
            )
                .into_response());
        }

        return if reason == "zone down" {
            Err(AppError::Unavailable("zone down".into()))
        } else {
            Err(AppError::Unavailable(format!("zone blocked: {reason}")))
        };
    }

    // apply transfer
    let (txn_id, created_at) = apply_transfer_inner(
        &tx,
        &TransferInput {
            request_id: &req.request_id,
            payload_hash: &hash,
            from_account: &req.from_account,
            to_account: &req.to_account,
            amount_units: req.amount_units,
            zone_id: &req.zone_id,
            metadata: &req.metadata,
        },
    )
    .await?;

    tx.commit().await?;
    st.metrics.transfers_total.inc();

    Ok(Json(TransferResponse {
        status: "APPLIED".into(),
        transaction_id: txn_id,
        request_id: req.request_id.clone(),
        created_at: fmt_rfc3339(created_at),
    })
    .into_response())
}

pub struct TransferInput<'a> {
    pub request_id: &'a str,
    pub payload_hash: &'a str,
    pub from_account: &'a str,
    pub to_account: &'a str,
    pub amount_units: i64,
    pub zone_id: &'a str,
    pub metadata: &'a serde_json::Value,
}

/// Why a zone holds a write (None if it lets it through) and whether it spools.
async fn zone_gate(
    tx: &deadpool_postgres::Transaction<'_>,
    zone_id: &str,
    request_id: &str,
) -> Result<(Option<&'static str>, bool), AppError> {
    let status: String = tx
        .query_one("SELECT status FROM zones WHERE id=$1", &[&zone_id])
        .await
        .map_err(|_| AppError::Internal("zone not found".into()))?
        .get(0);

    let ctrl_row = tx
        .query_opt("SELECT writes_blocked, cross_zone_throttle, spool_enabled FROM zone_controls WHERE zone_id=$1", &[&zone_id])
        .await?;
    let (wb, throttle, spool_enabled) = ctrl_row
        .map(|r| (r.get::<_, bool>(0), r.get::<_, i32>(1), r.get::<_, bool>(2)))
        .unwrap_or((false, THROTTLE_MAX_PCT, false));

    // The throttle is deterministic, so a request is held or passed the same way every time.
    let reason = if status == "DOWN" {
        Some("zone down")
    } else if wb {
        Some("writes blocked")
    } else if throttle < THROTTLE_MAX_PCT
        && (throttle <= 0 || hash_percent(request_id) >= throttle as u32)
    {
        Some("throttled")
    } else {
        None
    };
    Ok((reason, spool_enabled))
}

async fn apply_transfer_inner(
    tx: &deadpool_postgres::Transaction<'_>,
    inp: &TransferInput<'_>,
) -> Result<(String, time::OffsetDateTime), AppError> {
    let TransferInput {
        request_id,
        payload_hash: hash,
        from_account,
        to_account,
        amount_units,
        zone_id,
        metadata,
    } = inp;
    // Every transfer locks its rows in account id order, so opposing transfers cannot deadlock.
    let mut legs = [(*from_account, -amount_units), (*to_account, *amount_units)];
    legs.sort_unstable_by_key(|leg| leg.0);
    for (account, _) in legs {
        tx.execute(
            "INSERT INTO accounts(id, zone_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
            &[&account, &zone_id],
        )
        .await?;
    }

    let row = tx
        .query_one(
            "INSERT INTO transactions(request_id,payload_hash,from_account,to_account,amount_units,zone_id,metadata) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id::text, created_at",
            &[&request_id, &hash, &from_account, &to_account, &amount_units, &zone_id, metadata],
        )
        .await?;
    let txn_id: String = row.get(0);
    let created_at: time::OffsetDateTime = row.get(1);

    tx.execute(
        "INSERT INTO postings(txn_id,account_id,direction,amount_units) VALUES($1::text::uuid,$2,'DEBIT',$3),($1::text::uuid,$4,'CREDIT',$3)",
        &[&txn_id, &from_account, &amount_units, &to_account],
    ).await?;

    let payload = json!({
        "event_id": "generated_by_db",
        "type": "TransferPosted",
        "schema_version": crate::config::EVENT_SCHEMA_VERSION,
        "transaction_id": txn_id,
        "request_id": request_id,
        "zone_id": zone_id,
        "amount_units": amount_units,
        "created_at": fmt_rfc3339(created_at),
    });
    // Capture the current trace context so consumers can link to this request.
    let traceparent = crate::otel::current_traceparent();
    tx.execute(
        "INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload,traceparent) VALUES('TransferPosted','transaction',$1,$2,$3)",
        &[&txn_id, &payload, &traceparent],
    ).await?;

    // Balance rows are the contended locks: take them last, right before commit.
    for (account, delta) in legs {
        tx.execute(
            "INSERT INTO balances(account_id,balance_units) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET balance_units=balances.balance_units + EXCLUDED.balance_units, updated_at=now()",
            &[&account, &delta],
        )
        .await?;
    }

    Ok((txn_id, created_at))
}

/// Apply a spooled transfer, bypassing zone gating. Idempotency is still enforced.
/// The spool row is claimed and marked APPLIED in the same transaction as the transfer.
/// Returns false when the row is no longer pending or another replay holds it.
pub async fn apply_spooled(
    st: &AppState,
    spool_id: &str,
    inp: &TransferInput<'_>,
) -> Result<bool, AppError> {
    let TransferInput {
        request_id,
        payload_hash,
        ..
    } = inp;
    let mut client = st.db.get().await?;
    let tx = client.transaction().await?;

    // Take transactions before the spool row, the order a restore locks them in.
    tx.execute("LOCK TABLE transactions IN ROW EXCLUSIVE MODE", &[])
        .await?;

    let claimed = tx
        .query_opt(
            "SELECT 1 FROM spooled_transfers WHERE id=$1::text::uuid AND status='PENDING' FOR UPDATE SKIP LOCKED",
            &[&spool_id],
        )
        .await?;
    if claimed.is_none() {
        return Ok(false);
    }

    // idempotency check
    let existing = tx
        .query_opt(
            "SELECT payload_hash FROM transactions WHERE request_id=$1",
            &[&request_id],
        )
        .await?;
    match existing {
        Some(r) if r.get::<_, String>(0) != *payload_hash => {
            return Err(AppError::Conflict("idempotency conflict".into()));
        }
        Some(_) => {}
        None => {
            apply_transfer_inner(&tx, inp).await?;
        }
    }

    tx.execute(
        "UPDATE spooled_transfers SET status='APPLIED', updated_at=now(), applied_at=now(), fail_reason=NULL WHERE id=$1::text::uuid",
        &[&spool_id],
    )
    .await?;
    tx.commit().await?;
    Ok(true)
}
