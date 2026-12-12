import { SQL, type TransactionSQL } from "bun";
import type { Row, Where } from "./nstack.ts";
import { MIGRATIONS } from "./schema.ts";
import type { WebDb } from "./web-db.ts";

const tables = new Set(MIGRATIONS.flatMap(({ sql }) =>
  Array.from(sql.matchAll(/CREATE TABLE ([a-z_]+) \(/g), m => m[1])));
function ident(name: string) {
  if (!/^[a-z][a-z_0-9]*$/.test(name)) throw new Error("Invalid database identifier");
  return '"' + name + '"';
}
function relation(name: string) {
  if (!tables.has(name)) throw new Error("Unknown website table");
  return "ambulando_web." + ident(name);
}
const comparisons = new Map(Object.entries({ eq: "=", neq: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" }));

class Params {
  values: unknown[] = [];
  bind = (v: unknown) => {
    if (v === undefined) throw new Error("Missing database value");
    return "$" + this.values.push(v);
  };
  predicate(where: Where = {}) {
    const clauses = Object.entries(where).map(([name, op]) => {
      const col = ident(name);
      if ("is_null" in op) return col + (op.is_null ? " IS NULL" : " IS NOT NULL");
      if ("in" in op) return op.in.length ? col + " IN (" + op.in.map(this.bind).join(",") + ")" : "FALSE";
      const [key, val] = Object.entries(op)[0];
      const cmp = comparisons.get(key);
      if (!cmp) throw new Error("Invalid database comparison");
      return col + cmp + this.bind(val);
    });
    return clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  }
}

const migrationLock = "ambulando_web:migrations";
export class PostgresDb implements WebDb {
  readonly sql: SQL;
  readonly atomic?: WebDb["atomic"];

  constructor(url: string | TransactionSQL, readonly appNpub = "") {
    if (typeof url === "string") {
      if (!/^postgres(ql)?:\/\//.test(url)) throw new Error("A PostgreSQL URL is required");
      this.sql = new SQL(url, { max: 10, connectionTimeout: 10 });
      this.atomic = (key, work) => this.locked("ambulando_web:" + key, work);
    } else this.sql = url;
  }

  private async locked<T>(key: string, work: (tx: PostgresDb) => Promise<T>): Promise<T> {
    return await this.sql.begin(async sql => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      return work(new PostgresDb(sql, this.appNpub));
    }) as T;
  }

  transaction<T>(work: (tx: PostgresDb) => Promise<T>): Promise<T> {
    return this.locked(migrationLock, work);
  }

  /** Run only as the migration role. The runtime role cannot create or approve a database. */
  async initialize() {
    await this.transaction(async ({ sql }) => {
      await sql`CREATE SCHEMA IF NOT EXISTS ambulando_web`;
      await sql`SET LOCAL search_path = ambulando_web, pg_catalog`;
      await sql`CREATE TABLE IF NOT EXISTS ambulando_web._schema_migrations(version text PRIMARY KEY, checksum text NOT NULL)`;
      await sql`CREATE TABLE IF NOT EXISTS ambulando_web._cutover(singleton boolean PRIMARY KEY CHECK(singleton), app_npub text NOT NULL, owner_npub text NOT NULL, ready_at timestamptz NOT NULL DEFAULT now())`;
      const applied = await sql`SELECT version, checksum FROM ambulando_web._schema_migrations ORDER BY version`;
      verifyVersions(applied, true);
      for (const m of MIGRATIONS.slice(applied.length)) {
        await sql.unsafe(m.sql).simple();
        await sql`INSERT INTO ambulando_web._schema_migrations VALUES (${m.version}, ${m.checksum})`;
      }
    });
  }

  async isReady(): Promise<boolean> {
    const rows = await this.sql`SELECT singleton FROM ambulando_web._cutover WHERE singleton`;
    return rows.length === 1;
  }
  async markReady(appNpub: string, ownerNpub: string) {
    if (!appNpub || !ownerNpub) throw new Error("Missing cutover identity");
    if (this.atomic) throw new Error("Cutover requires a migration transaction");
    await this.sql`INSERT INTO ambulando_web._cutover(singleton, app_npub, owner_npub) VALUES (true, ${appNpub}, ${ownerNpub})`;
  }
  async assertReady(appNpub: string, ownerNpub: string) {
    verifyVersions(await this.sql`SELECT version, checksum FROM ambulando_web._schema_migrations ORDER BY version`, false);
    const rows = await this.sql`SELECT singleton FROM ambulando_web._cutover WHERE singleton AND app_npub = ${appNpub} AND owner_npub = ${ownerNpub}`;
    if (rows.length !== 1) throw new Error("Website database has not been reconciled for this identity");
  }
  close() { return this.sql.close(); }

  async query(table: string, q: Parameters<WebDb["query"]>[1] = {}): Promise<Row[]> {
    const p = new Params();
    const cols = q.select?.map(ident).join(",") ?? "*";
    const where = p.predicate(q.where);
    const order = q.order?.map(o => ident(o.field) + (o.dir === "desc" ? " DESC" : " ASC")).join(",");
    const page = " LIMIT " + p.bind(q.limit ?? 500) + " OFFSET " + p.bind(q.offset ?? 0);
    return await this.sql.unsafe("SELECT " + cols + " FROM " + relation(table) + where + (order ? " ORDER BY " + order : "") + page, p.values);
  }
  async queryAll(table: string, q: Parameters<WebDb["queryAll"]>[1]): Promise<Row[]> {
    const rows: Row[] = [];
    while (true) {
      const page = await this.query(table, { ...q, offset: rows.length, limit: 500 });
      rows.push(...page);
      if (page.length < 500) return rows;
    }
  }
  async get(table: string, id: string): Promise<Row | null> {
    return (await this.query(table, { where: { id: { eq: id } }, limit: 1 }))[0] ?? null;
  }
  async insert(table: string, id: string, data: Row): Promise<Row | null> {
    if ("id" in data) throw new Error("Cannot override row id");
    const p = new Params();
    const cols = ["id", ...Object.keys(data)].map(ident).join(",");
    const vals = [id, ...Object.values(data)].map(p.bind).join(",");
    const rows = await this.sql.unsafe("INSERT INTO " + relation(table) + " (" + cols + ") VALUES (" + vals + ") ON CONFLICT DO NOTHING RETURNING *", p.values);
    return rows[0] ?? null;
  }
  async update(table: string, id: string, set: Row, where?: Where): Promise<Row | null> {
    if ("id" in set || (where && "id" in where)) throw new Error("Cannot override row id");
    const p = new Params();
    const changes = Object.entries(set).map(([k,v]) => ident(k) + "=" + p.bind(v)).join(",");
    const stmt = "UPDATE " + relation(table) + " SET " + changes + p.predicate({ id: { eq: id }, ...where }) + " RETURNING *";
    const run = async (sql: SQL) => (await sql.unsafe(stmt, p.values))[0] ?? null;
    try {
      // A uniqueness conflict must not abort an enclosing transaction.
      return this.atomic ? await run(this.sql) : await (this.sql as TransactionSQL).savepoint(run);
    } catch (e: any) {
      if (e.errno === "23505" || e.code === "23505") return null;
      throw e;
    }
  }
  async delete(table: string, id: string): Promise<boolean> {
    return (await this.sql.unsafe("DELETE FROM " + relation(table) + " WHERE id=$1 RETURNING id", [id])).length === 1;
  }
}

function verifyVersions(rows: Row[], partial: boolean) {
  if ((!partial && rows.length !== MIGRATIONS.length) ||
      rows.some(({ version, checksum }, i) => MIGRATIONS[i]?.version !== version || MIGRATIONS[i]?.checksum !== checksum)) {
    throw new Error("Website schema version or checksum mismatch");
  }
}
