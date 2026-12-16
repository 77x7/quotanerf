ALTER TABLE hourly_aggregates ADD COLUMN pricing_version TEXT;
CREATE INDEX IF NOT EXISTS idx_raw_bursts_received ON raw_bursts(received_at);
