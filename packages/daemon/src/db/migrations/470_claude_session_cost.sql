-- Spend accumulated before a replacement Claude conversation started.
ALTER TABLE agents ADD COLUMN claude_session_cost_base REAL;
