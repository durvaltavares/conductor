ALTER TABLE turn_outcomes ADD COLUMN confirmed_at TEXT;
ALTER TABLE turn_outcomes ADD COLUMN confirmation_error TEXT;
CREATE INDEX turn_outcomes_confirmation ON turn_outcomes(confirmed_at)
  WHERE state = 'manual' AND confirmed_at IS NOT NULL;
