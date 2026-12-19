CREATE TABLE allowance_local (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  secret TEXT NOT NULL,
  gateway_budget REAL,
  gateway_revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO allowance_local (id, secret) VALUES (1, lower(hex(randomblob(32))));

CREATE TABLE allowance_samples (
  window TEXT NOT NULL,
  account TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  resets_at INTEGER NOT NULL,
  budget REAL NOT NULL,
  checked_at INTEGER NOT NULL,
  remaining REAL NOT NULL,
  UNIQUE (window, account, starts_at, resets_at, budget, checked_at)
);
CREATE INDEX allowance_samples_age ON allowance_samples (checked_at);
