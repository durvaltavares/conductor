-- Workflow SSH runs share a destination, not the project Git checkout.
ALTER TABLE release_requests ADD COLUMN workflow_target TEXT;
UPDATE release_requests SET workflow_target = (
  SELECT json_extract(scope, '$.host') FROM workflow_requests WHERE receipt = release_requests.id
) WHERE id IN (SELECT receipt FROM workflow_requests WHERE receipt IS NOT NULL);
DROP INDEX release_requests_active_project;
CREATE UNIQUE INDEX release_requests_active_project ON release_requests(project_id)
  WHERE workflow_target IS NULL AND state IN ('queued', 'awaiting_approval', 'running');
CREATE INDEX workflow_queue ON release_requests(workflow_target, state, created_at);
