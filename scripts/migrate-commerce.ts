#!/usr/bin/env bun
/** Offline NStack → PostgreSQL cutover. See docs/commerce-migration.md before use. */
import { loadConfig } from "../src/config.ts";
import { NstackDb, sha256Hex, type Row } from "../src/nstack.ts";
import { PostgresDb } from "../src/postgres.ts";
import { MIGRATIONS } from "../src/schema.ts";

// Reviewed list of tables by migration. Never interpolate identifiers supplied by either server.
const groups = [
  ["users", "sessions", "auth_challenges", "settings", "counters", "cohorts", "enrolments", "seats", "stripe_events", "import_runs"],
  ["course_credit_offers", "course_credit_enrolments"],
  ["credentials", "setup_attempts", "subscriptions", "topups", "payment_ops"],
];
const tables = groups.flat();
type Source = Pick<NstackDb, "ownerNpub" | "appNpub" | "migrations" | "queryAll">;
type Mode = "dry-run" | "apply" | "verify";
class MigrationError extends Error {}

async function sourceVersion(source: Source) {
  const { migrations } = await source.migrations();
  if (groups.length !== MIGRATIONS.length || !migrations.length || migrations.some((m, i) =>
    m.version !== MIGRATIONS[i]?.version || m.checksum !== MIGRATIONS[i]?.checksum)) {
    throw new MigrationError("Unknown source migration history");
  }
  return migrations.length;
}

async function readTable(source: Source, version: number, table: string): Promise<Row[]> {
  return groups.slice(0, version).some(group => group.includes(table))
    ? source.queryAll(table, { order: [{ field: "id", dir: "asc" }] }) : [];
}

// Current columns are text, bigint or null. Keep serialized JSON/encrypted fields byte-exact.
// Sort in JS because the two PostgreSQL installations can use different collations.
function digest(rows: Row[]) {
  const seen = new Set<string>();
  const canonical = rows.map(row => {
    if (typeof row.id !== "string" || seen.has(row.id)) throw new MigrationError("Missing or duplicate row identifier");
    seen.add(row.id);
    return Object.keys(row).sort().map(key => {
      const value = row[key];
      if (value === null || typeof value === "string") return [key, value];
      if (typeof value === "bigint" || Number.isSafeInteger(value)) return [key, String(value)];
      throw new MigrationError("Unsupported or lossy field");
    });
  });
  return sha256Hex(JSON.stringify(canonical.map(row => JSON.stringify(row)).sort()));
}

function validateCounters(counters: Row[], maxima: Map<string, number>) {
  for (const [name, max] of maxima) {
    const next = Number(counters.find(row => row.id === name)?.value ?? 1);
    if (!Number.isSafeInteger(next) || next <= max) throw new MigrationError("Unsafe next ID for " + name);
  }
}

export async function migrateCommerce(source: Source, db: PostgresDb, mode: Mode) {
  const version = await sourceVersion(source);
  const counts: Record<string, number> = {};
  const dryRun = new Error("Rehearsal finished");
  if (mode !== "verify") await db.initialize();

  try {
    await db.transaction(async tx => {
      // Allow reads, reject concurrent writers. An external barrier is required on the source.
      await tx.sql.unsafe("LOCK TABLE " + tables.map(t => "ambulando_web." + t).join(", ") +
        (mode === "verify" ? " IN SHARE MODE NOWAIT" : " IN SHARE ROW EXCLUSIVE MODE NOWAIT"));
      const ready = await tx.isReady();
      if (ready) await tx.assertReady(source.appNpub, source.ownerNpub);
      else if (mode === "verify") throw new MigrationError("No cutover recorded");
      const hashes = new Map<string, string>();
      const maxima = new Map<string, number>();
      let counters: Row[] = [];
      for (const table of tables) {
        const rows = await readTable(source, version, table);
        counts[table] = rows.length;
        hashes.set(table, digest(rows));
        if (table === "counters") counters = rows;
        if (["users", "cohorts", "enrolments"].includes(table)) {
          let max = 0;
          for (const row of rows) {
            const id = Number(row.id);
            if (!Number.isSafeInteger(id) || id < 1 || String(id) !== row.id) throw new MigrationError("Invalid ID in " + table);
            max = Math.max(max, id);
          }
          maxima.set(table, max);
        }
        // Never backfill a previously activated target, even if individual rows were deleted.
        if (ready) continue;
        if ((await tx.sql.unsafe("SELECT 1 FROM ambulando_web." + table + " LIMIT 1")).length) {
          throw new MigrationError("Unmarked destination contains rows in " + table);
        }
        for (const { id, ...data } of rows) {
          if (!await tx.insert(table, id, data)) throw new MigrationError("Import conflict in " + table);
        }
      }
      validateCounters(counters, maxima);
      for (const table of tables) {
        const target = await tx.sql.unsafe("SELECT * FROM ambulando_web." + table);
        if (digest(target) !== hashes.get(table)) throw new MigrationError("Destination mismatch in " + table);
        if (digest(await readTable(source, version, table)) !== hashes.get(table)) {
          throw new MigrationError("Source changed in " + table);
        }
      }
      if (await sourceVersion(source) !== version) throw new MigrationError("Source schema changed");
      if (mode === "dry-run") throw dryRun;
      if (mode === "apply" && !ready) await tx.markReady(source.appNpub, source.ownerNpub);
    });
  } catch (error) {
    if (error !== dryRun) throw error;
  }
  return { mode, sourceVersion: MIGRATIONS[version - 1].version, counts };
}

async function main() {
  const args = Bun.argv.slice(2).join(" ");
  const mode = args === "--dry-run" ? "dry-run" : args === "--verify" ? "verify" :
    args === "--apply --source-frozen" ? "apply" : null;
  if (!mode) throw new MigrationError("Expected --dry-run, --verify or --apply --source-frozen");
  const { nstack } = loadConfig({ webStore: "nstack" });
  const url = process.env.AMBULANDO_WEB_DATABASE_URL;
  if (!nstack?.appNpub || !process.env.NSTACK_URL || !process.env.NSTACK_OWNER_NPUB || !url) {
    throw new MigrationError("Explicit source identity, endpoint, owner and destination configuration required");
  }
  const source = new NstackDb(nstack);
  const db = new PostgresDb(url);
  try {
    const [ledger] = await db.sql`SELECT to_regclass('public.billing_accounts') IS NOT NULL
      AND to_regclass('public.ledger_entries') IS NOT NULL AS present`;
    if (!ledger.present) throw new MigrationError("AI ledger missing from destination");
    console.log(JSON.stringify(await migrateCommerce(source, db, mode)));
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  main().catch(error => {
    // DB exceptions can contain private row data, SQL parameters or connection details.
    console.error(error instanceof MigrationError ? error.message : "Commerce migration failed. Check connectivity, permissions and schema.");
    process.exitCode = 1;
  });
}
