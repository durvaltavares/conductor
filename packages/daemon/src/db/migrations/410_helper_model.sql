-- ─────────────────────────────────────────────────────────────────────────────
-- 410_helper_model — the model an orchestrator's helpers run on (Amendment 228).
--
-- APPEND-ONLY. Once applied, never edited (db/index.ts records it by name).
--
-- On an engine without tiers (Codex, the ChatGPT subscription), an orchestrator's plain helpers ran
-- on its own model. This is the one you chose for them at launch, a second model of the same engine,
-- or NULL for its own, which is every agent from before this. Off the wire, like `helper_roles`.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE agents ADD COLUMN helper_model TEXT;
