-- An operator-approved deployment is tied to one assignment. Never copy it into a launch or a repeat.
CREATE TABLE environment_grants (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  action_id TEXT NOT NULL UNIQUE REFERENCES action_items(id) ON DELETE CASCADE,
  claimed_at TEXT,
  scope TEXT NOT NULL
);

-- Checking an assigned Action must not claim it. Preserve approval only across its first claim.
CREATE TRIGGER environment_grant_claim AFTER UPDATE OF status ON action_items
WHEN OLD.status = 'assigned' AND NEW.status = 'active'
  AND OLD.agent_id = NEW.agent_id AND OLD.group_id = NEW.group_id
  AND OLD.name = NEW.name AND OLD.description = NEW.description
  AND OLD.dependencies IS NEW.dependencies AND OLD.priority = NEW.priority
BEGIN
  UPDATE environment_grants SET claimed_at = NEW.updated_at
    WHERE agent_id = NEW.agent_id AND action_id = NEW.id
      AND json_extract(scope, '$.actionUpdatedAt') = OLD.updated_at;
END;
