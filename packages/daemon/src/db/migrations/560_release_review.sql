-- Only rows present at upgrade can need review. Process once against saved persona settings.
CREATE TABLE release_review (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL,
  operations TEXT
);
INSERT INTO release_review(agent_id, job_id) SELECT id, job_id FROM agents;

-- Only provider-confirmed file writes count. A watcher sees changes, not authors.
CREATE TABLE release_files (
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  path TEXT NOT NULL, head TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(agent_id, job_id, path)
);
