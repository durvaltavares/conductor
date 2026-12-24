-- NULL inherits the current persona. Empty text or an empty list explicitly overrides it.
ALTER TABLE agents ADD COLUMN local_prompt TEXT;
ALTER TABLE agents ADD COLUMN local_skills TEXT;
ALTER TABLE agents ADD COLUMN role_edited INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agents ADD COLUMN edit_read_only INTEGER NOT NULL DEFAULT 0;
