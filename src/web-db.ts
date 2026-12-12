import type { NstackDb } from "./nstack.ts";

/** App-owned records only. NStack shared services and AI allocations keep their signed APIs. */
export type WebDb = Pick<NstackDb, "appNpub" | "query" | "queryAll" | "get" | "insert" | "update" | "delete"> & {
  atomic?<T>(key: string, work: (tx: WebDb) => Promise<T>): Promise<T>;
};

export function atomic<T>(db: WebDb, key: string, work: (tx: WebDb) => Promise<T>): Promise<T> {
  return db.atomic ? db.atomic(key, work) : work(db);
}
