import { expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import { PostgresDb } from "../src/postgres.ts";
import { SEED_COHORT } from "../src/seed.ts";
import { newNstack } from "./helpers.ts";
import { hasPg, withPg } from "./pg-helper.ts";

test("maintenance starts without storage and rejects all website writes including Stripe", async () => {
  const p = Bun.spawn([process.execPath, "src/server.ts"], {
    env: { AMBULANDO_WEB_MAINTENANCE: "true", PORT: "0", AMBULANDO_WEB_STORE: "postgres" },
    stdout: "pipe", stderr: "pipe",
  });
  try {
    const { value } = await p.stdout.getReader().read();
    const port = Number(new TextDecoder().decode(value).match(/localhost:(\d+)/)?.[1]);
    expect(port).toBeGreaterThan(0);
    const base = "http://127.0.0.1:" + port;
    expect(await (await fetch(base + "/health")).json()).toMatchObject({ status: "maintenance" });
    for (const path of ["/api/stripe/webhook", "/api/login", "/api/admin/stripe"]) {
      expect((await fetch(base + path, { method: "POST" })).status).toBe(503);
    }
  } finally {
    p.kill();
    await p.exited;
  }
});

test.skipIf(!hasPg)("cutover binds identity and schema, preserves auth, seat and payment invariants", async () => withPg(async url => {
  const { nstack } = newNstack();
  const config = { webStore: "postgres" as const, webDatabaseUrl: url, secretKey: "test" };
  const db = new PostgresDb(url);
  try {
    await db.initialize();
    await db.initialize();
    const runtime = new URL(url);
    runtime.username = "web_runtime";
    runtime.password = crypto.randomUUID();
    // Synthetic password on a disposable database, never a configured service.
    await db.sql.unsafe("CREATE ROLE web_runtime LOGIN PASSWORD '" + runtime.password + "'");
    await db.sql`GRANT USAGE ON SCHEMA ambulando_web TO web_runtime`;
    await db.sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ambulando_web TO web_runtime`;
    await db.sql`REVOKE INSERT, UPDATE, DELETE ON ambulando_web._schema_migrations, ambulando_web._cutover FROM web_runtime`;
    config.webDatabaseUrl = runtime.toString();
    const restricted = new PostgresDb(config.webDatabaseUrl);
    try {
      await expect(restricted.transaction(tx => tx.markReady("a","b"))).rejects.toThrow();
    } finally { await restricted.close(); }
    await expect(createApp({ config, nstack })).rejects.toThrow(/reconciled/);
    await db.transaction(tx => tx.markReady(nstack.appNpub, nstack.ownerNpub));
    await expect(db.assertReady("wrong", nstack.ownerNpub)).rejects.toThrow(/reconciled/);
    await expect(db.assertReady(nstack.appNpub, "wrong")).rejects.toThrow(/reconciled/);
    await expect(db.query("public.users")).rejects.toThrow();
    await expect(db.query("users", { select: ["id;drop"] })).rejects.toThrow();
    const app = await createApp({ config, nstack });
    try {
      const store = app.store;
      expect(await store.listCohorts()).toHaveLength(0);
      const c = (await store.createCohort({ ...SEED_COHORT, capacity: 1 }))!;
      const users = await Promise.all(["one", "two"].map(async name => {
        const result = await store.createUser({ npub: name, pubkey: name, username: name });
        if (!("user" in result)) throw new Error("user conflict");
        return result.user;
      }));
      expect((await store.usersByIds(users.map(u => u.id))).size).toBe(2);
      await db.transaction(async tx => {
        expect(await tx.update("users", String(users[1].id), { username_lc: "one" })).toBeNull();
        expect((await tx.get("users", String(users[1].id)))?.username_lc).toBe("two");
      });
      await store.createChallenge("once", Date.now() + 60000);
      expect((await Promise.all([store.consumeChallenge("once"), store.consumeChallenge("once")])).filter(Boolean)).toHaveLength(1);
      const attempts = await Promise.all(users.map(u => store.reserve(u, c, Date.now() + 60000)));
      expect(attempts.filter(x => "enrolment" in x)).toHaveLength(1);
      const e = attempts.find(x => "enrolment" in x)!.enrolment;
      const payment = { sessionId: "cs_test", amount: 2500, paymentIntent: "pi_test" };
      await db.sql`ALTER TABLE ambulando_web.enrolments ADD CONSTRAINT simulated_failure CHECK (status <> 'paid')`;
      await expect(store.markPaid(c, e, payment)).rejects.toThrow();
      expect((await db.query("seats"))[0].state).toBe("held");
      await db.sql`ALTER TABLE ambulando_web.enrolments DROP CONSTRAINT simulated_failure`;
      await Promise.all([store.markPaid(c, e, payment), store.markPaid(c, e, payment)]);
      expect(await store.revenue(c.id)).toBe(2500);
      expect(await store.seatsTaken(c.id)).toBe(1);
    } finally { await app.close(); }
    await expect(createApp({ config: { ...config, secretKey: "wrong" }, nstack })).rejects.toThrow("Unable to unlock");
    const restarted = await createApp({ config, nstack });
    try { expect(await restarted.store.revenue(1)).toBe(2500); }
    finally { await restarted.close(); }
    await db.sql`UPDATE ambulando_web._schema_migrations SET checksum='drift'`;
    await expect(createApp({ config, nstack })).rejects.toThrow(/checksum/);
  } finally { await db.close(); }
}), 30000);
