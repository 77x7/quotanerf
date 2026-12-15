ALTER TABLE contributors ADD COLUMN trust_tier TEXT NOT NULL DEFAULT 'community'
  CHECK (trust_tier IN ('community', 'trusted'));
ALTER TABLE raw_bursts ADD COLUMN trust_tier TEXT NOT NULL DEFAULT 'community';

CREATE TABLE IF NOT EXISTS trust_invites (
  code_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  redeemed_at TEXT,
  redeemed_by_hash TEXT REFERENCES contributors(contributor_hash) ON DELETE SET NULL
);

-- The claim and promotion must succeed or roll back as one statement on both D1 and SQLite.
CREATE TRIGGER promote_invited_contributor
AFTER UPDATE OF redeemed_at ON trust_invites
WHEN OLD.redeemed_at IS NULL AND NEW.redeemed_at IS NOT NULL
BEGIN
  UPDATE contributors SET trust_tier = 'trusted' WHERE contributor_hash = NEW.redeemed_by_hash;
END;
