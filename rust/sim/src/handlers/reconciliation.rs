//! Ledger reconciliation: re-derive balances from the immutable postings.
//!
//! The background job runs the query; the HTTP handler only serves its last
//! result, so an open endpoint never triggers a full ledger scan.

use axum::{Json, extract::State};
use serde::Serialize;

use crate::state::AppState;
use crate::util::fmt_rfc3339;

#[derive(Serialize, Clone, Default)]
pub struct Report {
    /// `None` until the first run finishes.
    pub checked_at: Option<String>,
    pub zones: Vec<ZoneReport>,
}

#[derive(Serialize, Clone)]
pub struct ZoneReport {
    pub zone_id: String,
    pub drift_accounts: i64,
    pub unbalanced_transactions: i64,
}

// One statement, so both counts come from the same snapshot.
const QUERY: &str = "
WITH net AS (
    SELECT account_id, SUM(CASE direction WHEN 'CREDIT' THEN amount_units ELSE -amount_units END) AS net
    FROM postings GROUP BY account_id
), drift AS (
    SELECT a.zone_id, COUNT(*) AS n
    FROM balances b
    JOIN accounts a ON a.id = b.account_id
    LEFT JOIN net ON net.account_id = b.account_id
    WHERE b.balance_units <> COALESCE(net.net, 0)
    GROUP BY a.zone_id
), unbalanced AS (
    SELECT t.zone_id, COUNT(*) AS n
    FROM transactions t
    JOIN (SELECT txn_id FROM postings GROUP BY txn_id
          HAVING SUM(CASE direction WHEN 'CREDIT' THEN amount_units ELSE -amount_units END) <> 0) p
      ON p.txn_id = t.id
    GROUP BY t.zone_id
)
SELECT z.id, COALESCE(d.n, 0)::bigint, COALESCE(u.n, 0)::bigint
FROM zones z
LEFT JOIN drift d ON d.zone_id = z.id
LEFT JOIN unbalanced u ON u.zone_id = z.id
ORDER BY z.id";

pub async fn check(client: &tokio_postgres::Client) -> Result<Report, tokio_postgres::Error> {
    let zones = client
        .query(QUERY, &[])
        .await?
        .iter()
        .map(|r| ZoneReport {
            zone_id: r.get(0),
            drift_accounts: r.get(1),
            unbalanced_transactions: r.get(2),
        })
        .collect();
    Ok(Report {
        checked_at: Some(fmt_rfc3339(time::OffsetDateTime::now_utc())),
        zones,
    })
}

pub async fn get_reconciliation(State(st): State<AppState>) -> Json<Report> {
    Json(st.reconciliation.read().await.clone())
}
