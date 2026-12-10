-- Ambulando managed-AI ledger. Amounts are BIGINT pico-USD (10^-12 USD), customer retail.
-- Authoritative history is ledger_entries (append-only). lots.remaining, billing_accounts.debt and
-- calls.state are projections updated in the same transaction as their entries; /admin/v1/audit re-derives them.

CREATE TABLE billing_accounts (
  id uuid PRIMARY KEY,
  owner_kind text NOT NULL CHECK (owner_kind IN ('person', 'workspace')),
  owner_ref text NOT NULL,
  debt bigint NOT NULL DEFAULT 0 CHECK (debt >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_kind, owner_ref)
);

CREATE TABLE account_admins (
  account_id uuid NOT NULL REFERENCES billing_accounts(id),
  npub text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, npub)
);

CREATE TABLE lots (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES billing_accounts(id),
  kind text NOT NULL CHECK (kind IN ('monthly_included', 'purchased', 'adopted')),
  source_ref text NOT NULL UNIQUE,
  amount bigint NOT NULL CHECK (amount > 0),
  remaining bigint NOT NULL CHECK (remaining >= 0),
  period_start timestamptz,
  expires_at timestamptz,
  params_hash text NOT NULL,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'monthly_included' OR (period_start IS NOT NULL AND expires_at IS NOT NULL))
);
CREATE UNIQUE INDEX lots_monthly_period_uq ON lots (account_id, period_start) WHERE kind = 'monthly_included';
CREATE INDEX lots_account_idx ON lots (account_id);

CREATE TABLE tariffs (
  id text PRIMARY KEY,
  model text NOT NULL,
  input_pico_per_token bigint NOT NULL CHECK (input_pico_per_token >= 0),
  cached_input_pico_per_token bigint CHECK (cached_input_pico_per_token >= 0),
  output_pico_per_token bigint NOT NULL CHECK (output_pico_per_token >= 0),
  max_output_tokens integer NOT NULL CHECK (max_output_tokens > 0),
  notes text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only: the newest row per model is the active tariff; tariff_id NULL retires the model.
CREATE TABLE tariff_activations (
  id bigserial PRIMARY KEY,
  model text NOT NULL,
  tariff_id text REFERENCES tariffs(id),
  activated_by text NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tariff_activations_model_idx ON tariff_activations (model, id DESC);

CREATE TABLE grants (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES billing_accounts(id),
  payer_npub text NOT NULL,
  agent_npub text NOT NULL,
  workspace_id text,
  expires_at timestamptz,
  terms_hash text NOT NULL,
  evidence jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text,
  revocation_evidence jsonb
);
CREATE INDEX grants_agent_idx ON grants (agent_npub);
CREATE INDEX grants_account_idx ON grants (account_id);

CREATE TABLE calls (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES billing_accounts(id),
  grant_id uuid NOT NULL REFERENCES grants(id),
  agent_npub text NOT NULL,
  model text NOT NULL,
  tariff_id text NOT NULL REFERENCES tariffs(id),
  upstream_host text NOT NULL,
  path text NOT NULL,
  ciphertext_sha256 text NOT NULL,
  hold_amount bigint NOT NULL CHECK (hold_amount >= 0),
  state text NOT NULL CHECK (state IN ('held', 'dispatched', 'settled', 'released', 'pending_reconcile', 'resolved_released', 'resolved_written_off')),
  reason text,
  upstream_status integer,
  usage_raw text,
  usage jsonb,
  charge bigint,
  cost_signal text,
  resolution jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX calls_account_open_idx ON calls (account_id) WHERE state IN ('held', 'dispatched', 'pending_reconcile');
CREATE INDEX calls_state_idx ON calls (state);

CREATE TABLE ledger_entries (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES billing_accounts(id),
  kind text NOT NULL CHECK (kind IN ('allocation', 'hold', 'hold_release', 'charge', 'expiry', 'reversal', 'adjustment', 'debt', 'debt_repayment', 'write_off')),
  -- lot_delta: change to lots.remaining (lot_id set); debt_delta: change to billing_accounts.debt; hold_delta: change to open holds.
  lot_id uuid REFERENCES lots(id),
  lot_delta bigint NOT NULL DEFAULT 0,
  debt_delta bigint NOT NULL DEFAULT 0,
  hold_delta bigint NOT NULL DEFAULT 0,
  call_id uuid REFERENCES calls(id),
  idempotency_key text NOT NULL UNIQUE,
  actor text NOT NULL,
  memo jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_account_idx ON ledger_entries (account_id, id);

CREATE TABLE reversals (
  source_ref text PRIMARY KEY,
  lot_id uuid NOT NULL REFERENCES lots(id),
  amount bigint NOT NULL CHECK (amount > 0),
  removed bigint NOT NULL,
  debt_added bigint NOT NULL,
  params_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE nip98_seen (
  event_id text PRIMARY KEY,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX nip98_seen_at_idx ON nip98_seen (seen_at);

CREATE FUNCTION reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER tariffs_immutable BEFORE UPDATE OR DELETE ON tariffs FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER tariff_activations_append_only BEFORE UPDATE OR DELETE ON tariff_activations FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER reversals_append_only BEFORE UPDATE OR DELETE ON reversals FOR EACH ROW EXECUTE FUNCTION reject_mutation();
