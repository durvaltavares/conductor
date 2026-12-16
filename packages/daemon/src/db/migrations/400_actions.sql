-- ─────────────────────────────────────────────────────────────────────────────
-- 400_actions — a project's Actions: named groups of things to do (Amendment 224).
--
-- APPEND-ONLY. Once applied, never edited (db/index.ts records it by name).
--
-- A group is a named list, one per name in its project. `held` is the group on Hold; its other
-- statuses (New, Active, Done) are read from its items, never stored. `agent_id` is the one agent
-- the group is given to, or NULL. No foreign key on it: an assignment outlives nothing, and a
-- removed agent's group reads as unassigned (store.ts checks the agent is there).
--
-- An item is in one group, in `position` order, which is the order an agent works them in.
-- `number` is its #, per project, never reused while the project lasts. `status` is new, assigned,
-- active, hold or closed; `held_from` is what it was before Hold, so taking it off Hold puts it
-- back. `agent_id` is set while it is assigned to an agent, alone or by its group.
-- Removing the project forgets them, like every other row that is only about the project.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS action_groups (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  held        INTEGER NOT NULL DEFAULT 0,
  agent_id    TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS action_items (
  id             TEXT PRIMARY KEY,
  group_id       TEXT NOT NULL REFERENCES action_groups(id) ON DELETE CASCADE,
  project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number         INTEGER NOT NULL,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  priority       INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  status         TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'assigned', 'active', 'hold', 'closed')),
  held_from      TEXT,
  position       INTEGER NOT NULL,
  agent_id       TEXT,
  close_summary  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (project_id, number)
);

CREATE INDEX IF NOT EXISTS idx_action_groups_project ON action_groups(project_id);
CREATE INDEX IF NOT EXISTS idx_action_items_group ON action_items(group_id, position);

-- The last # handed out in each project, so a deleted item's number is not given again.
CREATE TABLE IF NOT EXISTS action_numbers (
  project_id  TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  last        INTEGER NOT NULL
);
