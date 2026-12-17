CREATE INDEX idx_raw_bursts_community_time
  ON raw_bursts (bucket_utc, start_ts)
  WHERE is_canary = 0;
