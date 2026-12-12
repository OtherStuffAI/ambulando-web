import { hasPg, withPg } from "./pg-helper.ts";
import { expect, test } from "bun:test";
import { migrateCommerce } from "../scripts/migrate-commerce.ts";
import { PostgresDb } from "../src/postgres.ts";
import { MIGRATIONS } from "../src/schema.ts";
import { newNstack } from "./helpers.ts";

const pg = test.skipIf(!hasPg);

function isolated(run: (db: PostgresDb, dbUrl: string) => Promise<void>) {
  return withPg(async url => {
    const db = new PostgresDb(url);
    try { await run(db, url); } finally { await db.close(); }
  });
}

async function fixture(version = MIGRATIONS.length) {
  const { fake, nstack, owner, appSk } = newNstack();
  await nstack.provision();
  await nstack.migrate(MIGRATIONS.slice(0, version));
  // Exercise round trips for every current column including opaque text, NULL, bigints and empty fields.
  for (const [name, table] of fake.tables) {
    if (name === "counters") continue;
    const fields = Object.fromEntries(table.cols.filter(c => c.name !== "id").map(c =>
      [c.name, c.type === "bigint" ? "1734300523123" : c.notNull ? "opaque 🦘\n'{}" : null]));
    await nstack.insert(name, "7", fields);
  }
  for (const table of ["users", "cohorts", "enrolments"]) await nstack.insert("counters", table, { value: 42 });
  fake.calls.length = 0;
  return { fake, nstack, owner, appSk };
}

pg("migrates all pages, preserves history, and never resurrects a deleted session on replay", () => isolated(async db => {
  const { fake, nstack, owner } = await fixture();
  for (let i = 0; i < 500; i++) fake.tables.get("stripe_events")!.rows.set("evt_" + i, {
    id: "evt_" + i, state: "done", received_at: "9007199254740993",
  });
  await db.sql`CREATE TABLE public.ledger_entries (id int PRIMARY KEY)`;
  await db.sql`INSERT INTO public.ledger_entries VALUES (123)`;
  const rehearsal = await migrateCommerce(nstack, db, "dry-run");
  expect(rehearsal.counts.stripe_events).toBe(501);
  expect(Object.keys(rehearsal.counts).sort()).toEqual([...fake.tables.keys()].sort());
  expect(await db.isReady()).toBe(false);
  expect(await db.get("users", "7")).toBeNull();
  const imported = await migrateCommerce(nstack, db, "apply");
  expect(imported.counts).toEqual(rehearsal.counts);
  await db.assertReady(nstack.appNpub, owner);
  await expect(db.assertReady(nstack.appNpub, "wrong-owner")).rejects.toThrow();
  expect(String((await db.get("counters", "users"))!.value)).toBe("42");
  expect(String((await db.get("stripe_events", "evt_499"))!.received_at)).toBe("9007199254740993");
  expect((await db.sql`SELECT id FROM public.ledger_entries`).map((r: { id: number }) => r.id)).toEqual([123]);
  expect((await migrateCommerce(nstack, db, "verify")).counts).toEqual(imported.counts);
  expect(await migrateCommerce(nstack, db, "apply")).toEqual(imported);
  await db.delete("sessions", "7");
  await expect(migrateCommerce(nstack, db, "apply")).rejects.toThrow("Destination mismatch in sessions");
  expect(await db.get("sessions", "7")).toBeNull();
  expect(fake.calls.every(call => call.path === "/migrations" || call.path.endsWith("/query"))).toBe(true);
}), 30000);

pg("rejects untrusted migration versions, unmarked rows and invalid next IDs", () => isolated(async db => {
  const { fake, nstack } = await fixture(2);
  await db.initialize();
  fake.migrations[0].checksum = "different";
  await expect(migrateCommerce(nstack, db, "apply")).rejects.toThrow("Unknown source");
  fake.migrations[0].checksum = MIGRATIONS[0].checksum;
  await db.insert("settings", "existing", { value: "original" });
  await expect(migrateCommerce(nstack, db, "apply")).rejects.toThrow("Unmarked destination");
  expect((await db.get("settings", "existing"))!.value).toBe("original");
  expect(await db.get("users", "7")).toBeNull();
  await db.delete("settings", "existing");
  await nstack.update("counters", "users", { value: 7 });
  await expect(migrateCommerce(nstack, db, "apply")).rejects.toThrow("Unsafe next ID");
  expect(await db.isReady()).toBe(false);
  await nstack.update("counters", "users", { value: 8 });
  const report = await migrateCommerce(nstack, db, "apply");
  expect(report.counts.credentials).toBe(0);
  expect(report.counts.course_credit_offers).toBe(1);
}), 30000);

pg("source changes and altered destination rows roll back the entire import", () => isolated(async db => {
  const { nstack } = await fixture();
  const read = nstack.queryAll.bind(nstack);
  let reads = 0;
  nstack.queryAll = async (name, query) => {
    if (name === "settings" && ++reads === 2) await nstack.update(name, "7", { value: "late change" });
    return read(name, query);
  };
  await expect(migrateCommerce(nstack, db, "apply")).rejects.toThrow("Source changed in settings");
  expect(await db.get("users", "7")).toBeNull();
  await db.sql.unsafe(`CREATE FUNCTION change_value() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.value := 'changed'; RETURN NEW; END $$`);
  await db.sql.unsafe("CREATE TRIGGER alter_value BEFORE INSERT ON ambulando_web.settings FOR EACH ROW EXECUTE FUNCTION change_value()");
  await expect(migrateCommerce(nstack, db, "apply")).rejects.toThrow("Destination mismatch in settings");
  expect(await db.get("payment_ops", "7")).toBeNull();
  expect(await db.isReady()).toBe(false);
}), 30000);

pg("CLI requires a freeze declaration and existing AI database and emits no private fields", () => isolated(async (db, dbUrl) => {
  const { fake, appSk, owner } = await fixture();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      return fake.fetch(req.url, {
        method: req.method, body: req.method === "GET" ? undefined : await req.text(), headers: { authorization: req.headers.get("authorization")! },
      });
    },
  });
  try {
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/migrate-commerce.ts", ...args], {
        env: {
          NSTACK_URL: server.url.origin, NSTACK_OWNER_NPUB: owner, NSTACK_APP_NPUB: fake.appNpub,
          NSTACK_APP_NSEC: Buffer.from(appSk).toString("hex"), AMBULANDO_WEB_DATABASE_URL: dbUrl,
        },
        stdout: "pipe", stderr: "pipe",
      });
      const output = await new Response(child.stdout).text() + await new Response(child.stderr).text();
      expect(output).not.toContain("opaque");
      expect(output).not.toContain(dbUrl);
      expect(output).not.toContain(owner);
      return { status: await child.exited, output };
    };
    expect((await run("--apply")).status).toBe(1);
    expect((await run("--apply", "--source-frozen")).output).toContain("AI ledger missing");
    await db.sql`CREATE TABLE public.billing_accounts (id int)`;
    await db.sql`CREATE TABLE public.ledger_entries (id int)`;
    const result = await run("--apply", "--source-frozen");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.output).counts.payment_ops).toBe(1);
    expect((await run("--verify")).status).toBe(0);
  } finally { server.stop(true); }
}), 30000);
