import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const binary = (name: string) => Bun.which(process.env.PG_BIN ? join(process.env.PG_BIN, name) : name);
const initdb = binary("initdb");
const pgCtl = binary("pg_ctl");
export const hasPg = !!initdb && !!pgCtl && process.getuid?.() !== 0;

/** Start a fresh loopback-only cluster. Never connect to a caller's database. */
export async function withPg(work: (url: string) => Promise<void>) {
  if (!initdb || !pgCtl || !hasPg) throw new Error("Run as a non-root user with initdb and pg_ctl on PATH or set PG_BIN");
  const dir = mkdtempSync(join(tmpdir(), "web-pg-"));
  const data = join(dir, "data");
  const password = crypto.randomUUID();
  let started = false;
  try {
    execFileSync(initdb, ["-D", data, "-U", "postgres", "--auth-host=scram-sha-256", "--auth-local=trust", "--pwfile=/dev/stdin", "--no-sync"], { input: password + "\n" });
    const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = socket.port;
    socket.stop();
    execFileSync(pgCtl, ["-D", data, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -F`, "-l", join(dir, "pg.log"), "-w", "start"]);
    started = true;
    await work(`postgres://postgres:${password}@127.0.0.1:${port}/postgres`);
  } finally {
    if (started) execFileSync(pgCtl, ["-D", data, "-m", "immediate", "-w", "stop"]);
    rmSync(dir, { recursive: true, force: true });
  }
}
