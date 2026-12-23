CREATE TABLE release_requests (
  id TEXT PRIMARY KEY REFERENCES agent_commands(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  action_id TEXT,
  action_number INTEGER,
  action_revision TEXT,
  scope_hash TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (agent_id, source, scope_hash)
);
CREATE INDEX release_requests_work ON release_requests(state, created_at);
CREATE INDEX release_requests_action ON release_requests(action_id);
CREATE UNIQUE INDEX release_requests_active_project ON release_requests(project_id)
  WHERE state IN ('queued', 'awaiting_approval', 'running');

CREATE TABLE release_messages (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  receipt TEXT NOT NULL REFERENCES release_requests(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, message_id)
);
