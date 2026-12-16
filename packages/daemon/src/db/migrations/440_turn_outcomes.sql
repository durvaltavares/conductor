ALTER TABLE requests ADD COLUMN turn_id TEXT;
ALTER TABLE requests ADD COLUMN action_number INTEGER;

CREATE TABLE turn_outcomes (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  action_number INTEGER,
  state TEXT NOT NULL CHECK (state IN ('complete', 'manual', 'recovering', 'unresolved')),
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX turn_outcomes_agent ON turn_outcomes(agent_id, state);

ALTER TABLE turn_outcomes ADD COLUMN recovery_message_id TEXT;
CREATE UNIQUE INDEX turn_outcomes_recovery ON turn_outcomes(recovery_message_id);
ALTER TABLE action_items ADD COLUMN blocked_turn_id TEXT;
