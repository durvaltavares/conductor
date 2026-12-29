-- An authenticated owner message is single use. Restart invalidates unclaimed messages.
CREATE TABLE workflow_requests (
  message TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  boot TEXT NOT NULL,
  started INTEGER NOT NULL,
  selection TEXT NOT NULL,
  scope TEXT,
  receipt TEXT UNIQUE REFERENCES release_requests(id) ON DELETE CASCADE
);
CREATE INDEX workflow_agent ON workflow_requests(agent_id);
