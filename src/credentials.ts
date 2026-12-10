import * as opaque from "@serenity-kit/opaque";
import { randomBytes } from "node:crypto";
import { verifyEvent } from "nostr-tools/pure";
import type { NstackDb } from "./nstack.ts";
import { num } from "./schema.ts";
import type { SecretBox } from "./secrets.ts";
import { DEFAULT_KSF, KSF_VALUES, PROOF_KIND, validNcryptsec, type Nip49Backup } from "./shared/credentials.ts";

export class CredentialError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }

export interface Credential { user_id: number; opaque_record: string; ksf: string; backup_scheme: "nip49"; ncryptsec: string; revision: number; origin: string; created_at: number; updated_at: number }

const SETUP_KEY = "opaque_server_setup";
const LOGIN_TTL_MS = 2 * 60_000;
const MAX_PENDING_LOGINS = 10_000;
const toCredential = (r: any): Credential => ({ user_id: num(r.id), opaque_record: r.opaque_record, ksf: r.ksf, backup_scheme: r.backup_scheme, ncryptsec: r.ncryptsec, revision: num(r.revision), origin: r.origin, created_at: num(r.created_at), updated_at: num(r.updated_at) });

/**
 * Server side of password-local accounts. The OPAQUE server setup is a long-lived secret sealed with
 * APP_SECRET_KEY in NStack settings; losing either makes every OPAQUE login fail, so it is created once and never
 * overwritten. Pending login states are short-lived and held in memory (single website instance).
 */
export class Credentials {
  private pending = new Map<string, { state: string; userId: number | null; identifier: string; expires: number }>();
  private constructor(private db: NstackDb, private sealedSetup: string | null) {}
  private opened: string | null = null;

  /** Never overwrites an existing setup. An unreadable one (wrong APP_SECRET_KEY) disables OPAQUE routes, not the site. */
  static async create(db: NstackDb, box: SecretBox): Promise<Credentials> {
    await opaque.ready;
    let sealed = (await db.get("settings", SETUP_KEY))?.value as string | undefined;
    if (!sealed) {
      // First writer wins; a concurrent instance re-reads the winner instead of overwriting it.
      await db.insert("settings", SETUP_KEY, { value: await box.seal(opaque.server.createSetup()) });
      sealed = (await db.get("settings", SETUP_KEY))!.value as string;
    }
    const c = new Credentials(db, sealed!);
    try {
      const setup = await box.open(sealed!);
      opaque.server.getPublicKey(setup);
      c.opened = setup;
    } catch {
      console.error("OPAQUE server setup could not be opened with APP_SECRET_KEY; password sign-in is disabled until the original key is restored.");
    }
    return c;
  }

  private get setup(): string {
    if (!this.opened) throw new CredentialError(503, "Password sign-in is temporarily unavailable.", "credentials_unavailable");
    return this.opened;
  }

  serverPublicKey() { return opaque.server.getPublicKey(this.setup); }

  async get(userId: number): Promise<Credential | null> {
    const r = await this.db.get("credentials", String(userId));
    return r ? toCredential(r) : null;
  }

  registrationResponse(identifier: string, registrationRequest: string) {
    const serverSetup = this.setup;
    if (typeof registrationRequest !== "string" || registrationRequest.length > 1000) throw new CredentialError(400, "Invalid registration request");
    try { return opaque.server.createRegistrationResponse({ serverSetup, userIdentifier: identifier, registrationRequest }).registrationResponse; }
    catch { throw new CredentialError(400, "Invalid registration request"); }
  }

  /** Uniform for unknown users and users without OPAQUE credentials (dummy record inside opaque-ke). */
  async loginStart(identifier: string, startLoginRequest: string, user: { id: number; password_hash?: string | null } | null, legacyLogin = false) {
    const serverSetup = this.setup;
    if (typeof startLoginRequest !== "string" || startLoginRequest.length > 1000) throw new CredentialError(400, "Invalid login request");
    const cred = user ? await this.get(user.id) : null;
    let result;
    try { result = opaque.server.startLogin({ serverSetup, userIdentifier: identifier, registrationRecord: cred?.opaque_record ?? null, startLoginRequest }); }
    catch { throw new CredentialError(400, "Invalid login request"); }
    this.prune();
    if (this.pending.size >= MAX_PENDING_LOGINS) throw new CredentialError(429, "Too many sign-in attempts in progress. Try again shortly.");
    const loginId = randomBytes(18).toString("base64url");
    this.pending.set(loginId, { state: result.serverLoginState, userId: cred ? user!.id : null, identifier, expires: Date.now() + LOGIN_TTL_MS });
    // Username existence is already observable through signup conflicts; this only tells an unmigrated account's client
    // that the (pending-decision) legacy route still applies, so migrated users never send a password on failure.
    const legacyFallback = legacyLogin && !!user && !cred && !!user.password_hash;
    return { loginId, loginResponse: result.loginResponse, ksf: cred?.ksf ?? DEFAULT_KSF, ...(legacyFallback ? { legacyFallback: true } : {}) };
  }

  /** Single use. Returns the authenticated user id, or throws the same error for every failure. */
  loginFinish(loginId: string, finishLoginRequest: string): { userId: number; identifier: string } {
    const p = typeof loginId === "string" ? this.pending.get(loginId) : undefined;
    if (p) this.pending.delete(loginId);
    const fail = () => new CredentialError(401, "Incorrect username or password", "invalid_credentials");
    if (!p || p.expires < Date.now() || typeof finishLoginRequest !== "string" || !finishLoginRequest || finishLoginRequest.length > 1000) throw Object.assign(fail(), { identifier: p?.identifier });
    try { opaque.server.finishLogin({ serverLoginState: p.state, finishLoginRequest }); }
    catch { throw Object.assign(fail(), { identifier: p.identifier }); }
    if (p.userId === null) throw Object.assign(fail(), { identifier: p.identifier });
    return { userId: p.userId, identifier: p.identifier };
  }

  private prune() {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
  }

  /** Validate a client-supplied credential bundle. The server cannot check the password or decrypt the backup. */
  static validate(b: any, expectedNpub: string): { registrationRecord: string; ksf: string; backup: Nip49Backup } {
    if (!b || typeof b.registrationRecord !== "string" || !/^[A-Za-z0-9_-]{100,1000}$/.test(b.registrationRecord)) throw new CredentialError(400, "Invalid OPAQUE registration record");
    if (!KSF_VALUES.includes(b.ksf)) throw new CredentialError(400, "Unsupported key stretching");
    const bk = b.backup;
    if (!bk || bk.version !== 2 || bk.scheme !== "nip49" || bk.npub !== expectedNpub || !validNcryptsec(bk.ncryptsec)) throw new CredentialError(400, "Invalid NIP-49 identity backup");
    return { registrationRecord: b.registrationRecord, ksf: b.ksf, backup: { version: 2, scheme: "nip49", npub: bk.npub, ncryptsec: bk.ncryptsec } };
  }

  /** Proof of key possession: a fresh signed event over a single-use challenge and an explicit purpose. */
  static async verifyProof(event: any, pubkey: string, purpose: string, consumeChallenge: (nonce: string) => Promise<boolean>) {
    let ok = false;
    try { ok = !!event && event.kind === PROOF_KIND && event.pubkey === pubkey && verifyEvent(event); } catch { ok = false; }
    if (!ok || Math.abs(Date.now() / 1000 - event.created_at) > 300) throw new CredentialError(401, "Key possession proof is invalid or stale");
    const tag = (n: string) => event.tags.find((t: string[]) => t[0] === n)?.[1];
    if (tag("purpose") !== purpose) throw new CredentialError(401, "Key possession proof has the wrong purpose");
    const nonce = tag("challenge");
    if (!nonce || !(await consumeChallenge(nonce))) throw new CredentialError(401, "Challenge expired or already used");
  }

  /** Create (expectedRevision 0) or compare-and-set replace the user's credential. */
  async put(userId: number, c: { registrationRecord: string; ksf: string; backup: Nip49Backup }, expectedRevision: number, origin: string): Promise<Credential> {
    const now = Date.now();
    const data = { opaque_record: c.registrationRecord, ksf: c.ksf, backup_scheme: "nip49", ncryptsec: c.backup.ncryptsec, origin, updated_at: now };
    if (expectedRevision === 0) {
      const row = await this.db.insert("credentials", String(userId), { ...data, revision: 1, created_at: now });
      if (!row) throw new CredentialError(409, "Credentials changed concurrently. Reload and try again.", "revision_conflict");
      return toCredential(row);
    }
    const row = await this.db.update("credentials", String(userId), { ...data, revision: expectedRevision + 1 }, { revision: { eq: expectedRevision } });
    if (!row) throw new CredentialError(409, "Credentials changed concurrently. Reload and try again.", "revision_conflict");
    return toCredential(row);
  }
}
