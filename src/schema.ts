import { sha256Hex, type NstackDb } from "./nstack.ts";

/**
 * Relational schema for the app's NStack namespace. Row ids are text; legacy integer ids are
 * kept verbatim as decimal strings so existing ids, cookies and URLs survive the move.
 * Timestamps are epoch milliseconds (bigint, returned as strings by Postgres: see num()).
 * Unique indexes carry every invariant the app relies on (no check-then-insert races).
 * Migrations are append-only and checksummed by NStack; never edit an applied one.
 */
const V1 = `
CREATE TABLE users (
  id text PRIMARY KEY,
  npub text NOT NULL,
  pubkey text NOT NULL,
  username text,
  username_lc text,
  email text,
  display_name text NOT NULL DEFAULT '',
  agent_name text NOT NULL DEFAULT '',
  password_hash text,
  backup_json text,
  created_at bigint NOT NULL,
  avatar_url text NOT NULL DEFAULT '',
  agent_npub text NOT NULL DEFAULT '',
  agent_avatar text NOT NULL DEFAULT '',
  agent_role text NOT NULL DEFAULT '',
  encrypted_agent_nsec text NOT NULL DEFAULT '',
  agent_encryption_scheme text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX users_npub_uq ON users (npub);
CREATE UNIQUE INDEX users_pubkey_uq ON users (pubkey);
CREATE UNIQUE INDEX users_username_lc_uq ON users (username_lc);
CREATE TABLE sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  method text NOT NULL,
  expires_at bigint NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
CREATE TABLE auth_challenges (
  id text PRIMARY KEY,
  expires_at bigint NOT NULL
);
CREATE INDEX auth_challenges_expires_idx ON auth_challenges (expires_at);
CREATE TABLE settings (
  id text PRIMARY KEY,
  value text NOT NULL
);
CREATE TABLE counters (
  id text PRIMARY KEY,
  value bigint NOT NULL
);
CREATE TABLE cohorts (
  id text PRIMARY KEY,
  slug text NOT NULL,
  title text NOT NULL,
  tagline text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  highlights text NOT NULL DEFAULT '[]',
  modules text NOT NULL DEFAULT '[]',
  start_date text NOT NULL DEFAULT '',
  end_date text NOT NULL DEFAULT '',
  schedule text NOT NULL DEFAULT '',
  location text NOT NULL DEFAULT '',
  price_cents bigint NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'aud',
  capacity bigint NOT NULL DEFAULT 20,
  status text NOT NULL DEFAULT 'draft',
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX cohorts_slug_uq ON cohorts (slug);
CREATE TABLE enrolments (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  cohort_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  amount_cents bigint NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'aud',
  stripe_session_id text,
  stripe_payment_intent text,
  reserved_until bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  paid_at bigint
);
CREATE UNIQUE INDEX enrolments_user_cohort_uq ON enrolments (user_id, cohort_id);
CREATE INDEX enrolments_cohort_idx ON enrolments (cohort_id);
CREATE INDEX enrolments_session_idx ON enrolments (stripe_session_id);
CREATE TABLE seats (
  id text PRIMARY KEY,
  cohort_id text NOT NULL,
  seat_no bigint NOT NULL,
  holder text NOT NULL,
  state text NOT NULL,
  reserved_until bigint NOT NULL DEFAULT 0
);
CREATE INDEX seats_cohort_idx ON seats (cohort_id);
CREATE INDEX seats_holder_idx ON seats (holder);
CREATE TABLE stripe_events (
  id text PRIMARY KEY,
  received_at bigint NOT NULL,
  state text NOT NULL DEFAULT 'received'
);
CREATE TABLE import_runs (
  id text PRIMARY KEY,
  source_sha256 text NOT NULL,
  counts text NOT NULL,
  table_checksums text NOT NULL,
  imported_at bigint NOT NULL
);
`;

const V2 = `
CREATE TABLE course_credit_offers (
  id text PRIMARY KEY,
  offer_version text NOT NULL
);
CREATE TABLE course_credit_enrolments (
  id text PRIMARY KEY,
  owner_npub text NOT NULL,
  offer_version text NOT NULL,
  terms_json text NOT NULL,
  checkout_key text NOT NULL,
  checkout_session_id text,
  enrollment_ref text NOT NULL,
  order_id text,
  account_id text,
  metadata_json text,
  funding_state text NOT NULL DEFAULT 'pending',
  created_at bigint NOT NULL
);
CREATE UNIQUE INDEX course_credit_order_uq ON course_credit_enrolments (order_id);
`;

// Password-local credentials (OPAQUE record + NIP-49 backup), managed-AI commerce and setup attempts.
// Additive tables only: legacy users, password hashes and backups stay untouched until a verified migration.
const V3 = `
CREATE TABLE credentials (
  id text PRIMARY KEY,
  opaque_record text NOT NULL,
  ksf text NOT NULL,
  backup_scheme text NOT NULL,
  ncryptsec text NOT NULL,
  revision bigint NOT NULL,
  origin text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE TABLE setup_attempts (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  npub text NOT NULL,
  kind text NOT NULL,
  state text NOT NULL,
  checkout_key text NOT NULL,
  checkout_session_id text,
  subscription_id text,
  customer_id text,
  workspace_state text NOT NULL DEFAULT 'pending',
  workspace_ref text,
  ai_state text NOT NULL DEFAULT 'pending',
  return_hash text,
  return_expires_at bigint NOT NULL DEFAULT 0,
  last_error text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX setup_attempts_user_idx ON setup_attempts (user_id);
CREATE INDEX setup_attempts_session_idx ON setup_attempts (checkout_session_id);
CREATE TABLE subscriptions (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  npub text NOT NULL,
  attempt_id text NOT NULL,
  customer_id text,
  status text NOT NULL,
  current_period_end bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX subscriptions_user_idx ON subscriptions (user_id);
CREATE TABLE topups (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  npub text NOT NULL,
  amount_cents bigint NOT NULL,
  checkout_key text NOT NULL,
  checkout_session_id text,
  state text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX topups_user_idx ON topups (user_id);
CREATE INDEX topups_session_idx ON topups (checkout_session_id);
CREATE TABLE payment_ops (
  id text PRIMARY KEY,
  kind text NOT NULL,
  user_id text NOT NULL,
  npub text NOT NULL,
  source_ref text NOT NULL,
  state text NOT NULL,
  attempts bigint NOT NULL DEFAULT 0,
  params_json text NOT NULL,
  result_json text,
  last_error text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX payment_ops_user_idx ON payment_ops (user_id);
CREATE INDEX payment_ops_state_idx ON payment_ops (state);
`;

export const MIGRATIONS = [{ version: "0001_initial", sql: V1 }, { version: "0002_course_credit_bindings", sql: V2 }, { version: "0003_local_agent_accounts", sql: V3 }].map((m) => ({ ...m, checksum: `sha256:${sha256Hex(m.sql)}` }));

/** Idempotent: NStack records checksums per version and refuses a changed version. */
export async function ensureSchema(db: NstackDb) {
  await db.provision();
  await db.migrate(MIGRATIONS);
}

export const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
