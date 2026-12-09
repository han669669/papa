-- Papa. additive migration: one free trial per card (billing step 5b).
-- Prerequisite: the papa_app role exists, and rls-init.sql and migrations 0002 to 0021 are applied.
-- Transactional and idempotent. It replaces only its own policy.
--
-- trial_cards: one row per subscription that has or had a free trial. card_hash is a SHA-256 of the card's
-- fingerprint at Stripe, never the card number. repeat is true when the same card had a trial before, on any
-- workspace: Papa. then ended this trial at once, and the row is the flag for the owner.
-- org_id has no foreign key on purpose: the row stays when its workspace is removed for good, or a person
-- could get a new trial by removing the workspace. It belongs to no tenant. No request of a person or an AI
-- app can read or write it; only a transaction that sets app.stripe_webhook to 'on' can.

BEGIN;

CREATE TABLE IF NOT EXISTS trial_cards (
  subscription_id text PRIMARY KEY,
  card_hash text NOT NULL,
  org_id uuid NOT NULL,
  repeat boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The database itself allows one first trial per card: of two subscriptions with one card at the same
-- moment, the second insert with repeat = false finds this index and is kept as a repeat instead.
CREATE UNIQUE INDEX IF NOT EXISTS idx_trial_cards_first ON trial_cards (card_hash) WHERE NOT repeat;

ALTER TABLE trial_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE trial_cards FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS trial_cards_webhook_only ON trial_cards;
CREATE POLICY trial_cards_webhook_only ON trial_cards
  USING (current_setting('app.stripe_webhook', true) = 'on')
  WITH CHECK (current_setting('app.stripe_webhook', true) = 'on');

GRANT SELECT, INSERT ON trial_cards TO papa_app;

COMMIT;
