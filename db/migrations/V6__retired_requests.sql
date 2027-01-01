-- Requests seen before a restore. A retry of one is refused, not applied again.
-- ponytail: no expiry; grows by one row per stored request on each restore.
CREATE TABLE IF NOT EXISTS retired_requests (
  request_id TEXT PRIMARY KEY,
  retired_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
