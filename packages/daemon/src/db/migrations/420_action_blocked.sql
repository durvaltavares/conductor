-- ─────────────────────────────────────────────────────────────────────────────
-- 420_action_blocked — why an Action is blocked, in its agent's words (Amendment 231).
--
-- APPEND-ONLY. Once applied, never edited (db/index.ts records it by name).
--
-- An agent that cannot finish an Action without the user (access, a decision, a DNS record) calls
-- `action_blocked`: the item goes on hold, so the agent goes on to its next, and this keeps what it
-- needs. NULL for every item that isn't blocked, which is every item from before this. Cleared when the
-- item comes off hold, is reopened or is closed.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE action_items ADD COLUMN blocked_reason TEXT;
