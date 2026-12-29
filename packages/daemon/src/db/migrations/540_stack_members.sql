-- No backfill. Names, roles and job labels cannot prove membership.
CREATE TABLE stack_members (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  stack_id TEXT NOT NULL,
  row_id TEXT NOT NULL,
  baseline TEXT NOT NULL,
  brief_changed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX stack_members_by_stack ON stack_members(stack_id);
