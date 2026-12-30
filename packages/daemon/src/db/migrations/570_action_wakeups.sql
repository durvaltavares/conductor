-- Only assignments made through actions_manage request automatic notification after
-- dependencies clear. Ordinary screen assignments retain their existing Start offer.
CREATE TABLE IF NOT EXISTS action_wakeups (
  action_id TEXT PRIMARY KEY REFERENCES action_items(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE
);

CREATE TRIGGER IF NOT EXISTS cancel_action_wakeup
AFTER UPDATE OF status, agent_id ON action_items
WHEN NEW.status IN ('new', 'active', 'closed') OR NEW.agent_id IS NOT OLD.agent_id
BEGIN
  DELETE FROM action_wakeups WHERE action_id = NEW.id;
END;
