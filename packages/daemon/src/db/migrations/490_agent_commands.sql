CREATE TABLE agent_commands (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  result TEXT NOT NULL,
  running INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX agent_commands_active ON agent_commands (running);

CREATE TABLE command_cleanups (
  job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE
);
