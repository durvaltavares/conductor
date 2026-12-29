-- The expected digest is reproducible from current settings. No copied prompts or credentials.
CREATE TABLE instruction_sync (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  attempt TEXT, expected TEXT, delivered TEXT, session TEXT, delivered_at TEXT,
  parts TEXT, failed TEXT, refresh INTEGER NOT NULL DEFAULT 0
);
