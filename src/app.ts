import { models } from "./models.ts";
import { CourseCredits, CourseCreditError, enrollmentId } from "./course-credit.ts";
import { PRESET_AVATARS, presetAvatar, presetSvg, canonicalPreset } from "./preset-avatars.ts";
import { creditUrl, selfCredit } from "./self-credit.ts";
import { historyPrices } from "./history-prices.ts";
import { analyticsQuery } from "./analytics.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { decodePointer, npubEncode, verifyEvent } from "applesauce-core/helpers";
import { type Config, loadConfig, npubToHex } from "./config.ts";
import { NstackDb, NstackError } from "./nstack.ts";
import { PostgresDb } from "./postgres.ts";
import { ensureSchema } from "./schema.ts";
import { Store, type User, type Cohort, type CohortFields } from "./store.ts";
import { SEED_COHORT } from "./seed.ts";
import { SecretBox } from "./secrets.ts";
import { realStripe, verifyStripeSignature, type StripeClient, type StripeFactory, type CheckoutSession } from "./stripe.ts";
import type { BackupBundle } from "./shared/backup.ts";
import { renderPage, setupPage } from "./views.ts";
import { clientBundle, APP_CSS } from "./assets.ts";
import { WEBSITE_BUILD } from "./version.ts";
import { Credentials, CredentialError } from "./credentials.ts";
import { Commerce, CommerceError, type WorkspaceProvisioner } from "./commerce.ts";
import { AiLedger, AiLedgerError } from "./ai-ledger.ts";

export const AUTH_KIND = 22242;
const SESSION_TTL_MS = 14 * 24 * 3600_000;
const RESERVATION_MS = 32 * 60_000;
const CURRENCIES = ["aud", "usd", "eur", "gbp", "nzd", "cad"];

export interface AppOptions {
  config?: Partial<Config>;
  stripeFactory?: StripeFactory;
  /** Injected NStack client (tests); otherwise built from config.nstack. */
  nstack?: NstackDb;
  /** Injected AI ledger client (tests); otherwise built from config.aiServiceUrl and the app key. */
  aiLedger?: AiLedger | null;
  provisioner?: WorkspaceProvisioner;
}

export type { User } from "./store.ts";

class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".md": "text/markdown; charset=utf-8",
  ".json": "application/json", ".ico": "image/x-icon", ".mp4": "video/mp4",
};

export function maskKey(key: string | null): string | null {
  if (!key) return null;
  const m = key.match(/^([a-z]+_(?:test|live)_)/);
  return `${m ? m[1] : key.slice(0, 3)}••••${key.slice(-4)}`;
}

export async function createApp(opts: AppOptions = {}) {
  const config = loadConfig(opts.config);
  const tariffsUrl = creditUrl(config.aiReportUrl).replace(/self-credit$/, "tariffs");
  let nstack = opts.nstack;
  if (!nstack) {
    if (!config.nstack) throw new Error("NStack is not configured: set NSTACK_URL, NSTACK_OWNER_NPUB, NSTACK_APP_NPUB and NSTACK_APP_NSEC");
    nstack = new NstackDb(config.nstack);
  }
  const { appNpub, ownerNpub } = nstack;
  const box = await SecretBox.create({ secretKey: config.secretKey });
  const pg = config.webStore === "postgres" ? new PostgresDb(config.webDatabaseUrl!, nstack.appNpub) : null;
  const db = pg ?? nstack;
  const store = new Store(db);
  if (pg) {
    try { await pg.assertReady(appNpub, ownerNpub); } catch (err) { await pg.close(); throw err; }
  } else {
    if (config.nstack?.ensureSchema !== false) await ensureSchema(nstack);
    await store.seedIfEmpty(SEED_COHORT);
  }
  const courseCredits = new CourseCredits(db, config);
  const credentials = await Credentials.create(db, box).catch(async error => { await pg?.close(); throw error; });
  const reports = config.aiReportUrl && config.aiReportSecret ? new AiLedger(config.aiReportUrl, config.aiReportSecret) : null;
  const aiLedger = opts.aiLedger !== undefined ? opts.aiLedger : config.aiServiceUrl && config.nstack ? new AiLedger(config.aiServiceUrl, config.nstack.appSecret, config.nstack.fetch) : null;
  const stripeFactory = opts.stripeFactory ?? realStripe;
  const loginAttempts = new Map<string, { n: number; reset: number }>();

  // ---------- settings ----------
  const getSetting = (k: string) => store.getSetting(k);
  const setSetting = (k: string, v: string) => store.setSetting(k, v);
  const delSetting = (k: string) => store.delSetting(k);
  const getSecret = async (k: string) => { const v = await getSetting(k); return v ? box.open(v) : null; };

  async function stripeSettings() {
    const sk = await getSecret("stripe_secret");
    const wh = await getSecret("stripe_webhook");
    const pk = await getSetting("stripe_publishable");
    return { sk, wh, pk };
  }
  if (pg) {
    try {
      credentials.serverPublicKey();
      await stripeSettings();
    } catch {
      await pg.close();
      throw new Error("Unable to unlock migrated credentials or Stripe settings");
    }
  }
  async function stripeView() {
    const { sk, wh, pk } = await stripeSettings();
    return {
      configured: !!(sk && pk),
      mode: sk ? (sk.includes("_live_") ? "live" : "test") : null,
      publishableKey: pk,
      secretKeyHint: maskKey(sk),
      secretKeyConfigured: !!sk,
      webhookSecretConfigured: !!wh,
      webhookSecretHint: wh ? `whsec_••••${wh.slice(-4)}` : null,
    };
  }
  async function stripeClient(): Promise<StripeClient | null> {
    const { sk } = await stripeSettings();
    return sk ? stripeFactory(sk) : null;
  }

  const commerce = new Commerce(db, aiLedger, async () => (await stripeView()).mode as "test" | "live" | null, config.commerceLiveEnabled, opts.provisioner);

  // ---------- sessions / auth ----------
  const cookieName = "amb_session";
  function readCookie(req: Request, name: string) {
    const c = req.headers.get("cookie") ?? "";
    for (const part of c.split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === name) return decodeURIComponent(v.join("="));
    }
    return null;
  }
  function sessionCookie(req: Request, token: string | null) {
    const secure = new URL(req.url).protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
    const base = `${cookieName}=${token ?? ""}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
    return token ? `${base}; Max-Age=${SESSION_TTL_MS / 1000}` : `${base}; Max-Age=0`;
  }
  async function createSession(userId: number, method: "nostr" | "password") {
    const token = randomBytes(32).toString("base64url");
    await store.createSession(sha(token), userId, method, Date.now() + SESSION_TTL_MS);
    return token;
  }
  async function currentSession(req: Request): Promise<{ user: User; method: string; isAdmin: boolean } | null> {
    const token = readCookie(req, cookieName);
    if (!token) return null;
    const row = await store.sessionUser(sha(token));
    if (!row) return null;
    return { user: row.user, method: row.method, isAdmin: row.method === "nostr" && config.adminPubkeys.has(row.user.pubkey) };
  }
  const requireUser = async (req: Request) => (await currentSession(req)) ?? (() => { throw new HttpError(401, "Sign in required", "unauthenticated"); })();
  const requireAdmin = async (req: Request) => {
    const s = await requireUser(req);
    if (!s.isAdmin) throw new HttpError(403, "Admin access required", "forbidden");
    return s;
  };

  /** Session cookie, or (native apps) an exact-request NIP-98 signature by the account key. Event ids are single-use. */
  async function payerFrom(req: Request, url: URL, raw = ""): Promise<User> {
    const session = await currentSession(req);
    if (session) return session.user;
    const h = req.headers.get("authorization");
    if (!h?.startsWith("Nostr ")) throw new HttpError(401, "Sign in required", "unauthenticated");
    let ev: any;
    try { ev = JSON.parse(Buffer.from(h.slice(6), "base64").toString("utf8")); } catch { throw new HttpError(401, "Invalid authorization", "unauthenticated"); }
    const tag = (n: string) => (ev?.tags ?? []).filter((t: string[]) => t[0] === n).map((t: string[]) => t[1]);
    const expectedUrl = `${origin(req)}${url.pathname}${url.search}`;
    let valid = false;
    try { valid = ev.kind === 27235 && verifyEvent(ev); } catch { valid = false; }
    const payload = tag("payload");
    if (!valid || Math.abs(Date.now() / 1000 - ev.created_at) > 60 || tag("u").length !== 1 || tag("u")[0] !== expectedUrl || tag("method")[0]?.toUpperCase() !== req.method
      || (raw ? payload.length !== 1 || payload[0] !== sha(raw) : payload.length > 1)) throw new HttpError(401, "Invalid authorization", "unauthenticated");
    if (!(await db.insert("auth_challenges", `nip98:${ev.id}`, { expires_at: Date.now() + 10 * 60_000 }))) throw new HttpError(401, "Authorization already used", "unauthenticated");
    const user = await store.userByPubkey(ev.pubkey);
    if (!user) throw new HttpError(401, "No account for this key", "unauthenticated");
    return user;
  }
  const payer = (u: User) => ({ id: u.id, npub: u.npub, email: u.email });

  function userView(u: User, isAdmin = false) {
    return { id: u.id, npub: u.npub, username: u.username, email: u.email, displayName: u.display_name, avatarUrl: u.avatar_url, agentName: u.agent_name, agentNpub: u.agent_npub, agentAvatar: u.agent_avatar, agentRole: u.agent_role, hasAgentKey: !!u.encrypted_agent_nsec, hasPassword: !!u.password_hash, hasBackup: !!u.backup_json, isAdmin };
  }
  async function userViewFull(u: User, isAdmin = false) {
    const cred = await credentials.get(u.id);
    return { ...userView(u, isAdmin), credentialScheme: cred ? "opaque" : u.password_hash ? "legacy_password" : "none", hasBackup: !!cred || !!u.backup_json };
  }
  /** Authenticated backup projection: OPAQUE accounts get their NIP-49 backup, legacy accounts their legacy bundle. */
  async function backupView(u: User) {
    const cred = await credentials.get(u.id);
    if (cred) return { backup: { version: 2, scheme: "nip49", npub: u.npub, ncryptsec: cred.ncryptsec }, credential: { scheme: "opaque", revision: cred.revision, ksf: cred.ksf } };
    return { backup: u.backup_json ? JSON.parse(u.backup_json) : null, credential: { scheme: u.password_hash ? "legacy_password" : "none", revision: 0 } };
  }

  // ---------- cohorts ----------
  async function cohortView(c: Cohort) {
    const [taken, enrolled] = await Promise.all([store.seatsTaken(c.id), store.paidCount(c.id)]);
    return {
      id: c.id, slug: c.slug, title: c.title, tagline: c.tagline, description: c.description,
      highlights: JSON.parse(c.highlights) as string[], modules: JSON.parse(c.modules) as { title: string; summary: string }[],
      startDate: c.start_date, endDate: c.end_date, schedule: c.schedule, location: c.location,
      priceCents: c.price_cents, currency: c.currency, capacity: c.capacity, status: c.status,
      courseCredit: await courseCredits.view(c),
      enrolled, seatsLeft: Math.max(0, c.capacity - taken),
    };
  }
  const cohortViews = (rows: Cohort[]) => Promise.all(rows.map(cohortView));
  const cohortBySlug = (slug: string) => store.cohortBySlug(slug);
  const cohortById = (id: number) => store.cohortById(id);

  function parseCohort(body: any, existing?: Cohort) {
    const str = (k: string, max: number, fallback = "") => {
      const v = body[k] === undefined ? fallback : String(body[k] ?? "").trim();
      if (v.length > max) throw new HttpError(400, `${k} is too long`);
      return v;
    };
    const title = str("title", 160, existing?.title);
    if (!title) throw new HttpError(400, "Title is required");
    const slug = str("slug", 80, existing?.slug) || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new HttpError(400, "Slug must be lowercase letters, numbers and hyphens");
    const date = (k: string, fb: string) => {
      const v = str(k, 10, fb);
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, `${k} must be YYYY-MM-DD`);
      return v;
    };
    const startDate = date("startDate", existing?.start_date ?? ""), endDate = date("endDate", existing?.end_date ?? "");
    if (startDate && endDate && endDate < startDate) throw new HttpError(400, "End date must be after start date");
    const price = body.priceCents !== undefined ? body.priceCents : body.priceDollars !== undefined ? Math.round(Number(body.priceDollars) * 100) : existing?.price_cents ?? 0;
    if (!Number.isInteger(price) || price < 0 || price > 100_000_00) throw new HttpError(400, "Price is invalid");
    const currency = str("currency", 3, existing?.currency ?? "aud").toLowerCase();
    if (!CURRENCIES.includes(currency)) throw new HttpError(400, `Currency must be one of ${CURRENCIES.join(", ")}`);
    const capacity = body.capacity !== undefined ? Number(body.capacity) : existing?.capacity ?? 20;
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10_000) throw new HttpError(400, "Capacity must be a whole number of at least 1");
    const status = str("status", 20, existing?.status ?? "draft");
    if (!["draft", "published", "archived"].includes(status)) throw new HttpError(400, "Status must be draft, published or archived");
    const list = (v: unknown, fb: string) => {
      if (v === undefined) return fb;
      const arr = (Array.isArray(v) ? v : String(v).split("\n")).map((x) => String(x).trim()).filter(Boolean);
      return JSON.stringify(arr.slice(0, 40));
    };
    let modules = existing?.modules ?? "[]";
    if (body.modules !== undefined) {
      const arr = Array.isArray(body.modules) ? body.modules : String(body.modules).split("\n").map((l) => l.trim()).filter(Boolean);
      modules = JSON.stringify(arr.slice(0, 40).map((m: any) => {
        if (typeof m === "string") { const [t, ...rest] = m.split(/\s+[—–-]\s+/); return { title: t.trim(), summary: rest.join(" — ").trim() }; }
        return { title: String(m.title ?? "").trim(), summary: String(m.summary ?? "").trim() };
      }).filter((m: any) => m.title));
    }
    return {
      slug, title, tagline: str("tagline", 240, existing?.tagline), description: str("description", 10_000, existing?.description),
      highlights: list(body.highlights, existing?.highlights ?? "[]"), modules, start_date: startDate, end_date: endDate,
      schedule: str("schedule", 160, existing?.schedule), location: str("location", 160, existing?.location),
      price_cents: price, currency, capacity, status,
    };
  }

  // ---------- enrolment settlement ----------
  async function settle(enrolmentId: number, s: CheckoutSession, requireCreditRefresh = false): Promise<"paid" | "failed" | "pending"> {
    const enr = await store.enrolmentById(enrolmentId);
    if (!enr) return "pending";
    const creditReceipt = await courseCredits.record(enrolmentId);
    if (creditReceipt && (s.payment_status === "paid" || s.payment_status === "no_payment_required")) await courseCredits.validatePayment(enrolmentId, s);
    const paid = s.payment_status === "paid" || s.payment_status === "no_payment_required";
    if (paid) {
      const cohort = await store.cohortById(enr.cohort_id);
      if (cohort) await store.markPaid(cohort, enr, { sessionId: s.id, amount: s.amount_total ?? null, paymentIntent: s.payment_intent ?? null });
      if (creditReceipt) {
        try { await courseCredits.refresh(enrolmentId, s); }
        catch (e) { if (requireCreditRefresh) throw e; }
      }
      return "paid";
    }
    if (s.status === "expired") {
      await store.markFailed(enr, { sessionId: s.id });
      return "failed";
    }
    return "pending";
  }

  // ---------- validation ----------
  function validateBackup(b: any, expectedNpub: string): BackupBundle {
    const s = (v: unknown, max = 2000) => typeof v === "string" && v.length > 0 && v.length <= max;
    if (!b || b.npub !== expectedNpub || !s(b.encrypted_nsec) || !s(b.kdf_salt, 100) || !s(b.cipher_iv, 100)
      || b.kdf_params?.name !== "PBKDF2" || b.kdf_params?.hash !== "SHA-256" || !(b.kdf_params?.iterations >= 100_000 && b.kdf_params.iterations <= 5_000_000)) {
      throw new HttpError(400, "Invalid encrypted key backup");
    }
    return { npub: b.npub, encrypted_nsec: b.encrypted_nsec, kdf_salt: b.kdf_salt, cipher_iv: b.cipher_iv, kdf_params: { name: "PBKDF2", hash: "SHA-256", iterations: b.kdf_params.iterations } };
  }
  const cleanName = (v: unknown, label: string, max = 80, required = false) => {
    const s = String(v ?? "").trim();
    if (required && !s) throw new HttpError(400, `${label} is required`);
    if (s.length > max) throw new HttpError(400, `${label} must be ${max} characters or fewer`);
    return s;
  };
  const cleanImage = (v: unknown, label: string, allowPreset = false) => {
    const s = String(v ?? "").trim();
    if (!s) return "";
    if (allowPreset) { const preset = canonicalPreset(s); if (preset) return preset; }
    if (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(s)) {
      if (s.length > 120_000) throw new HttpError(400, `${label} image is too large (max ~90KB)`);
      return s;
    }
    if (s.length > 500) throw new HttpError(400, `${label} URL is too long`);
    let u: URL;
    try { u = new URL(s); } catch { throw new HttpError(400, `${label} must be an https image URL or an uploaded image`); }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new HttpError(400, `${label} must be an https image URL or an uploaded image`);
    return s;
  };
  /** Structural check of a NIP-44 v2 payload (base64, version byte 2, >= 99 bytes). The server cannot and does not decrypt it. */
  const isNip44Payload = (v: unknown) => {
    if (typeof v !== "string" || v.length < 132 || v.length > 4096 || !/^[A-Za-z0-9+/]+=*$/.test(v)) return false;
    const bytes = Buffer.from(v, "base64");
    return bytes.length >= 99 && bytes[0] === 2;
  };

  // ---------- API ----------
  async function body(req: Request): Promise<any> {
    if (!(req.headers.get("content-type") ?? "").includes("application/json")) throw new HttpError(415, "JSON body required");
    try { return await req.json(); } catch { throw new HttpError(400, "Invalid JSON"); }
  }
  const origin = (req: Request) => config.baseUrl ?? new URL(req.url).origin;

  async function api(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const m = req.method;

    if (path === "/api/admin/ai/tariffs" || path === "/api/admin/ai/tariffs/activate") {
      const activate = path.endsWith("/activate");
      if (m !== "POST" && (activate || m !== "GET")) throw new HttpError(405, "Unsupported method");
      const { user } = await requireAdmin(req);
      if (m === "POST" && req.headers.get("origin") !== new URL(origin(req)).origin) throw new HttpError(403, "Invalid origin");
      return models(req, tariffsUrl, user.pubkey, activate);
    }

    if (path === "/api/admin/ai/self-credit" || path === "/api/admin/ai/historical") {
      if (m !== "POST") throw new HttpError(405, "POST required");
      const { user } = await requireAdmin(req);
      if (req.headers.get("origin") !== new URL(origin(req)).origin) throw new HttpError(403, "Invalid origin");
      return selfCredit(req, creditUrl(config.aiReportUrl), user.pubkey, user.npub, path.endsWith("/historical"));
    }

    // CSRF defence: state-changing calls must be same-origin JSON (webhook is signature-authenticated).
    if (m !== "GET" && m !== "HEAD" && path !== "/api/stripe/webhook") {
      const o = req.headers.get("origin");
      if (o && new URL(o).host !== (req.headers.get("x-forwarded-host") ?? url.host)) throw new HttpError(403, "Cross-origin request blocked");
    }

    if (path === "/api/auth/challenge" && m === "GET") {
      const nonce = randomBytes(16).toString("hex");
      await store.createChallenge(nonce, Date.now() + 5 * 60_000);
      return json({ challenge: nonce, kind: AUTH_KIND });
    }

    if (path === "/api/auth/nostr" && m === "POST") {
      const { event } = await body(req);
      if (!event || typeof event !== "object" || event.kind !== AUTH_KIND || !Array.isArray(event.tags)) throw new HttpError(400, "Invalid auth event");
      let valid = false;
      try { valid = verifyEvent(event); } catch { /* invalid */ }
      if (!valid) throw new HttpError(401, "Signature verification failed");
      if (Math.abs(Date.now() / 1000 - event.created_at) > 300) throw new HttpError(401, "Auth event is too old");
      const nonce = event.tags.find((t: string[]) => t[0] === "challenge")?.[1];
      if (!nonce) throw new HttpError(401, "Missing challenge");
      // Single-use: the delete must remove exactly one unexpired row.
      if (!(await store.consumeChallenge(nonce))) throw new HttpError(401, "Challenge expired or already used");
      const pubkey: string = event.pubkey;
      const npub = npubEncode(pubkey);
      let user = await store.userByPubkey(pubkey);
      if (!user) {
        const created = await store.createUser({ npub, pubkey });
        user = "user" in created ? created.user : await store.userByPubkey(pubkey);
        if (!user) throw new HttpError(409, "That key already has an account.", "npub_taken");
      }
      const token = await createSession(user.id, "nostr");
      return json({ user: userView(user, config.adminPubkeys.has(pubkey)) }, 200, { "set-cookie": sessionCookie(req, token) });
    }

    if (path === "/api/auth/opaque/register/start" && m === "POST") {
      const b = await body(req);
      const s = await currentSession(req);
      const identifier = s ? (s.user.username ?? "") : cleanName(b.identifier, "Username or email", 120, true).toLowerCase();
      if (!identifier) throw new HttpError(400, "This account has no username to register a password for.");
      if (s && b.identifier !== undefined && String(b.identifier).toLowerCase() !== identifier) throw new HttpError(400, "Registration must use your account username.");
      if (!s && !/^[a-z0-9._@+-]{3,120}$/.test(identifier)) throw new HttpError(400, "Username may only use letters, numbers and . _ @ + -");
      return json({ registrationResponse: credentials.registrationResponse(identifier, b.registrationRequest), identifier, serverPublicKey: credentials.serverPublicKey() });
    }

    if (path === "/api/auth/opaque/login/start" && m === "POST") {
      const b = await body(req);
      const identifier = String(b.identifier ?? "").trim().toLowerCase().slice(0, 120);
      const att = loginAttempts.get(identifier || "-");
      if (att && att.reset > Date.now() && att.n >= 10) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
      const user = identifier ? await store.userByUsername(identifier) : null;
      return json(await credentials.loginStart(identifier || "-", b.startLoginRequest, user));
    }

    if (path === "/api/auth/opaque/login/finish" && m === "POST") {
      const b = await body(req);
      let done;
      try { done = credentials.loginFinish(b.loginId, b.finishLoginRequest); }
      catch (e: any) {
        const key = e.identifier ?? "-";
        const prev = loginAttempts.get(key);
        const cur = prev && prev.reset > Date.now() ? prev : { n: 0, reset: Date.now() + 10 * 60_000 };
        cur.n++; loginAttempts.set(key, cur);
        throw e;
      }
      loginAttempts.delete(done.identifier);
      const user = (await store.userById(done.userId))!;
      const token = await createSession(user.id, "password");
      return json({ user: await userViewFull(user, false), ...(await backupView(user)) }, 200, { "set-cookie": sessionCookie(req, token) });
    }

    if (path === "/api/auth/recovery/request" && m === "POST") {
      // Verified-email recovery is the chosen path, but no verified addresses or authorised transactional mail exist yet.
      // Uniform response for every identifier; nothing is sent, deleted or changed.
      await body(req).catch(() => ({}));
      throw new HttpError(503, "Email recovery is not available yet. Your account and encrypted backup are preserved. If you are signed in on another device, open your account there to secure your password, or sign in with your Nostr key.", "email_recovery_unavailable");
    }

    if (path === "/api/auth/signup" && m === "POST") {
      const b = await body(req);
      const displayName = cleanName(b.displayName, "Name", 80, true);
      const identifier = cleanName(b.identifier, "Username or email", 120, true).toLowerCase();
      if (!/^[a-z0-9._@+-]{3,120}$/.test(identifier)) throw new HttpError(400, "Username may only use letters, numbers and . _ @ + -");
      const npub = String(b.backup?.npub ?? "");
      const pubkey = npubToHex(npub);
      if (!pubkey) throw new HttpError(400, "A valid npub is required");
      const cred = Credentials.validate(b, npub);
      await Credentials.verifyProof(b.proof, pubkey, "signup", (n) => store.consumeChallenge(n));
      const agentName = b.agentName !== undefined ? cleanName(b.agentName, "Chief of Staff name", 60) : "";
      const created = await store.createUser({ npub, pubkey, username: identifier, email: identifier.includes("@") ? identifier : null, display_name: displayName, agent_name: agentName });
      if (!("user" in created)) {
        throw created.conflict === "username"
          ? new HttpError(409, "That username is already taken. Sign in instead.", "username_taken")
          : new HttpError(409, "That key already has an account. Sign in instead.", "npub_taken");
      }
      try { await credentials.put(created.user.id, cred, 0, "new"); }
      catch (e) { await store.deleteUser(created.user.id); throw e; }
      const token = await createSession(created.user.id, "password");
      return json({ user: await userViewFull(created.user) }, 200, { "set-cookie": sessionCookie(req, token) });
    }

    if (path === "/api/me/credentials" && m === "PUT") {
      const s = await requireUser(req);
      const b = await body(req);
      if (!s.user.username) throw new HttpError(400, "This account has no username to register a password for.");
      const cred = Credentials.validate(b, s.user.npub);
      await Credentials.verifyProof(b.proof, s.user.pubkey, "credentials", (n) => store.consumeChallenge(n));
      const existing = await credentials.get(s.user.id);
      const expected = Number(b.expectedRevision ?? 0);
      if (!Number.isSafeInteger(expected) || expected < 0) throw new HttpError(400, "Invalid expectedRevision");
      if ((existing?.revision ?? 0) !== expected) throw new HttpError(409, "Credentials changed concurrently. Reload and try again.", "revision_conflict");
      const saved = await credentials.put(s.user.id, cred, expected, existing ? "change" : s.user.password_hash ? "legacy_password_migration" : "added");
      // Only after the OPAQUE credential is durable does the legacy hash stop working (no lockout on partial failure).
      if (s.user.password_hash) await store.db.update("users", String(s.user.id), { password_hash: null }, { password_hash: { eq: s.user.password_hash } });
      const user = (await store.userById(s.user.id))!;
      return json({ user: await userViewFull(user, s.isAdmin), credential: { scheme: "opaque", revision: saved.revision, ksf: saved.ksf } });
    }

    if (m === "GET" && (path === "/api/ai/usage" || path === "/api/admin/ai/usage")) {
      const operator = path === "/api/admin/ai/usage";
      const user = operator ? (await requireAdmin(req)).user : await payerFrom(req, url);
      const viewer = req.headers.get("x-report-viewer");
      if (viewer !== null && viewer !== user.npub) throw new HttpError(403, "Account changed", "forbidden");
      if (operator && url.searchParams.has("analytics")) {
        const query = analyticsQuery(url.searchParams);
        if (!query) throw new HttpError(400, "Invalid analytics filters", "bad_request");
        try {
          if (reports) return json(await reports.analytics(query));
        } catch { /* Never expose ledger errors. */ }
        throw new HttpError(503, "AI reporting unavailable", "unavailable");
      }
      const before = url.searchParams.get("before");
      if ([...url.searchParams.keys()].some(k => k !== "before") || url.searchParams.getAll("before").length > 1 ||
          (before !== null && !(operator ? /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/ : /^[1-9][0-9]{0,18}$/).test(before))) {
        throw new HttpError(400, "Invalid page", "bad_request");
      }
      if (!reports) throw new HttpError(503, "AI reporting unavailable", "unavailable");
      try {
        if (operator) return json(await reports.operatorUsage(before));
        const report = await reports.usage(user.npub, before);
        if (report.owner?.kind !== "person" || report.owner.npub !== user.npub) throw new Error("Unexpected owner");
        return json({ ...report, history: await historyPrices(reports, user.npub, report.history ?? []) });
      } catch {
        throw new HttpError(503, "AI reporting unavailable", "unavailable");
      }
    }
    if (path === "/api/ai/account" && m === "GET") {
      const u = await payerFrom(req, url);
      return json(await commerce.accountView(payer(u)));
    }
    if (path === "/api/ai/topups" && m === "POST") {
      const raw = await req.text();
      const u = await payerFrom(req, url, raw);
      const b = JSON.parse(raw || "{}");
      return json(await commerce.startTopup(payer(u), Number(b.amountCents), await stripeClient(), origin(req), b.returnTo === "app" ? "app" : "web"));
    }
    let tm = path.match(/^\/api\/ai\/topups\/([0-9a-f-]{36})$/);
    if (tm && m === "GET") return json(await commerce.refreshTopup(tm[1], payer(await payerFrom(req, url)), await stripeClient()));
    if (path === "/api/ai/retry" && m === "POST") {
      const raw = await req.text();
      return json(await commerce.retryFailed(payer(await payerFrom(req, url, raw)), await stripeClient()));
    }
    if (path === "/api/cloud/setup" && m === "POST") {
      const raw = await req.text();
      const u = await payerFrom(req, url, raw);
      const b = JSON.parse(raw || "{}");
      return json(await commerce.startCloud(payer(u), await stripeClient(), origin(req), b.returnTo === "app" ? "app" : "web"));
    }
    tm = path.match(/^\/api\/cloud\/setup\/([0-9a-f-]{36})$/);
    if (tm && m === "GET") return json(await commerce.refreshCloud(tm[1], payer(await payerFrom(req, url)), await stripeClient()));
    tm = path.match(/^\/api\/cloud\/setup\/([0-9a-f-]{36})\/return$/);
    if (tm && m === "POST") {
      const raw = await req.text();
      return json(await commerce.issueReturn(tm[1], payer(await payerFrom(req, url, raw))));
    }
    if (path === "/api/cloud/return/redeem" && m === "POST") {
      const b = await body(req);
      const attemptId = String(b.attemptId ?? "");
      const a = /^[0-9a-f-]{36}$/.test(attemptId) ? await db.get("setup_attempts", attemptId) : null;
      if (!a) throw new HttpError(404, "Setup not found");
      await Credentials.verifyProof(b.proof, npubToHex(a.npub) ?? "", "setup-return", (token) => commerce.consumeReturn(attemptId, token, a.npub));
      return json({ ready: await commerce.attemptView(attemptId) });
    }

    if (path === "/api/auth/login" && m === "POST") {
      if (!config.legacyPasswordLogin) throw new HttpError(410, "Password sign-in now happens on your device. Update the app or use the website sign-in.", "legacy_login_retired");
      const b = await body(req);
      const id = String(b.identifier ?? "").trim().toLowerCase();
      const password = String(b.password ?? "");
      const key = id || "-";
      const att = loginAttempts.get(key);
      if (att && att.reset > Date.now() && att.n >= 10) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
      const user = await store.userByUsername(id);
      // Migrated accounts never accept the legacy route, even if the hash removal has not completed yet.
      const ok = !!user?.password_hash && !(await credentials.get(user.id)) && await Bun.password.verify(password, user.password_hash);
      if (!ok) {
        const cur = att && att.reset > Date.now() ? att : { n: 0, reset: Date.now() + 10 * 60_000 };
        cur.n++; loginAttempts.set(key, cur);
        throw new HttpError(401, "Incorrect username or password");
      }
      loginAttempts.delete(key);
      const token = await createSession(user!.id, "password");
      return json({ user: userView(user!), backup: user!.backup_json ? JSON.parse(user!.backup_json) : null }, 200, { "set-cookie": sessionCookie(req, token) });
    }

    if (path === "/api/auth/logout" && m === "POST") {
      const token = readCookie(req, cookieName);
      if (token) await store.deleteSession(sha(token));
      return json({ ok: true }, 200, { "set-cookie": sessionCookie(req, null) });
    }

    if (path === "/api/me") {
      if (m === "GET") {
        const s = await currentSession(req);
        return json({ user: s ? await userViewFull(s.user, s.isAdmin) : null });
      }
      if (m === "PATCH") {
        const s = await requireUser(req);
        const b = await body(req);
        const displayName = b.displayName !== undefined ? cleanName(b.displayName, "Display name") : s.user.display_name;
        const agentName = b.agentName !== undefined ? cleanName(b.agentName, "Chief of Staff name", 60, true) : s.user.agent_name;
        const avatarUrl = b.avatarUrl !== undefined ? cleanImage(b.avatarUrl, "Avatar", true) : s.user.avatar_url;
        const u = await store.updateUser(s.user.id, { display_name: displayName, agent_name: agentName, avatar_url: avatarUrl });
        return json({ user: userView(u, s.isAdmin) });
      }
    }

    if (path === "/api/account/credit-config" && m === "GET") {
      await requireUser(req);
      return json({ base_url: config.nstack?.baseUrl ?? null });
    }

    if (path === "/api/account/chief-of-staff") {
      const s = await requireUser(req);
      const agentView = (u: User) => ({
        agent_name: u.agent_name, agent_avatar: u.agent_avatar, agent_role: u.agent_role, agent_npub: u.agent_npub,
        encrypted_agent_nsec: u.encrypted_agent_nsec, agent_encryption_scheme: u.agent_encryption_scheme,
      });
      if (m === "GET") return json({ chiefOfStaff: agentView(s.user) });
      if (m === "POST" || m === "PUT") {
        const b = await body(req);
        const name = cleanName(b.agent_name, "Chief of Staff name", 60, true);
        const role = cleanName(b.agent_role, "Role", 200);
        const avatar = cleanImage(b.agent_avatar, "Chief of Staff avatar", true);
        const hasKey = b.agent_npub !== undefined || b.encrypted_agent_nsec !== undefined;
        let npub = s.user.agent_npub, enc = s.user.encrypted_agent_nsec, scheme = s.user.agent_encryption_scheme;
        if (hasKey) {
          let ok = false;
          try { const d = decodePointer(String(b.agent_npub ?? "")); ok = d.type === "npub"; } catch { /* invalid */ }
          if (!ok) throw new HttpError(400, "Invalid agent npub");
          if (b.agent_npub === s.user.npub) throw new HttpError(400, "The agent needs its own key, separate from yours");
          if (b.agent_encryption_scheme !== "nip44_self") throw new HttpError(400, "Unsupported encryption scheme");
          if (!isNip44Payload(b.encrypted_agent_nsec)) throw new HttpError(400, "encrypted_agent_nsec must be a NIP-44 encrypted payload. Plaintext keys are never accepted.");
          npub = b.agent_npub; enc = b.encrypted_agent_nsec; scheme = b.agent_encryption_scheme;
        }
        const u = await store.updateUser(s.user.id, { agent_name: name, agent_role: role, agent_avatar: avatar, agent_npub: npub, encrypted_agent_nsec: enc, agent_encryption_scheme: scheme });
        return json({ chiefOfStaff: agentView(u), user: userView(u, s.isAdmin) });
      }
    }

    if (path === "/api/me/backup" && m === "GET") {
      const s = await requireUser(req);
      return json(await backupView(s.user));
    }

    if (path === "/api/me/enrolments" && m === "GET") {
      const s = await requireUser(req);
      return json({ enrolments: await myEnrolments(s.user.id) });
    }

    if (path === "/api/courses" && m === "GET") {
      return json({ courses: await cohortViews(await store.listCohorts({ published: true })) });
    }
    let mm = path.match(/^\/api\/courses\/([a-z0-9-]+)$/);
    if (mm && m === "GET") {
      const c = await cohortBySlug(mm[1]);
      if (!c || c.status === "draft") throw new HttpError(404, "Course not found");
      return json({ course: await cohortView(c) });
    }

    const creditCheckout = path.match(/^\/api\/enrolments\/(\d+)\/credit-checkout$/);
    if (creditCheckout && m === "POST") {
      const session = await requireUser(req), id = Number(creditCheckout[1]);
      const enrolment = await store.enrolmentById(id);
      if (!enrolment || enrolment.user_id !== session.user.id || enrolment.status === "paid") throw new HttpError(404, "Pending enrolment not found");
      const cohort = await cohortById(enrolment.cohort_id);
      if (!cohort || cohort.status !== "published") throw new HttpError(409, "Course is not available");
      if ((await stripeView()).mode !== "test") throw new HttpError(503, "Course service credit requires test payments.");
      const held = await store.reserve(session.user, cohort, Date.now() + RESERVATION_MS);
      if ("error" in held) throw new HttpError(409, held.error === "cohort_full" ? "This cohort is full." : "This enrolment is already paid.");
      const binding = await courseCredits.bind(id, session.user.npub, String((await body(req)).order_id ?? ""));
      const stripe = await stripeClient();
      if (!stripe) throw new HttpError(503, "Stripe is not configured");
      const terms = JSON.parse(binding.terms_json);
      const attempt = await courseCredits.checkoutAttempt(id, stripe);
      const cs = attempt.existing ?? await stripe.createCheckoutSession({ enrolmentId: id, clientReferenceId: binding.enrollment_ref, metadata: JSON.parse(binding.metadata_json),
        cohortTitle: cohort.title, amountCents: terms.gross_amount_cents, currency: terms.gross_currency.toLowerCase(), customerEmail: session.user.email ?? undefined,
        idempotencyKey: attempt.row.checkout_key, successUrl: `${origin(req)}/courses/${cohort.slug}/enrol/complete?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${origin(req)}/courses/${cohort.slug}/enrol?cancelled=1` });
      await courseCredits.attachCheckout(id, attempt.row.checkout_key, cs.id);
      await store.attachCheckout(id, cs.id);
      return json({ status: "pending", checkoutUrl: cs.url, user: userView(session.user) });
    }

    mm = path.match(/^\/api\/courses\/([a-z0-9-]+)\/enrol$/);
    if (mm && m === "POST") return enrol(req, mm[1]);

    if (path === "/api/enrolments/confirm" && m === "GET") {
      const s = await requireUser(req);
      const sid = url.searchParams.get("session_id") ?? "";
      if (!/^cs_[A-Za-z0-9_]+$/.test(sid)) throw new HttpError(400, "Invalid session id");
      const stripe = await stripeClient();
      if (!stripe) throw new HttpError(503, "Stripe is not configured", "stripe_not_configured");
      const cs = await stripe.retrieveCheckoutSession(sid).catch((e) => { throw new HttpError(502, `Stripe error: ${e.message}`); });
      const enr = await store.enrolmentById(enrollmentId(cs.client_reference_id));
      if (!enr || enr.user_id !== s.user.id) throw new HttpError(404, "Enrolment not found");
      const status = await settle(enr.id, cs);
      return json({ courseCredit: await courseCredits.receipt(enr.id), status, enrolment: (await myEnrolments(s.user.id)).find((e) => e.id === enr.id), user: userView(s.user, s.isAdmin) });
    }

    if (path === "/api/stripe/webhook" && m === "POST") {
      const { wh } = await stripeSettings();
      const raw = await req.text();
      if (!wh) throw new HttpError(400, "Webhook secret not configured");
      if (!verifyStripeSignature(raw, req.headers.get("stripe-signature"), wh)) throw new HttpError(400, "Invalid signature");
      const ev = JSON.parse(raw);
      if (await store.beginStripeEvent(ev.id)) return json({ received: true, duplicate: true });
      const obj = ev.data?.object;
      const commerceRef = typeof obj?.client_reference_id === "string" && /^(setup|topup):/.test(obj.client_reference_id);
      if (!commerceRef && /^checkout\.session\.(completed|async_payment_succeeded|async_payment_failed|expired)$/.test(ev.type) && obj?.client_reference_id) {
        const enrId = enrollmentId(obj.client_reference_id);
        if (ev.type === "checkout.session.async_payment_failed") {
          const enr = await store.enrolmentById(enrId);
          if (enr) await store.markFailed(enr);
        } else await settle(enrId, obj, true);
      }
      // Commerce work that is still retryable leaves the event unfinished so Stripe redelivers it.
      if (!(await commerce.handleEvent(ev, await stripeClient()))) return json({ received: true, retry: true }, 500);
      await store.finishStripeEvent(ev.id);
      return json({ received: true });
    }

    if (path.startsWith("/api/admin/")) return admin(req, url);

    throw new HttpError(404, "Not found");
  }

  async function myEnrolments(userId: number) {
    const rows = await store.enrolmentsForUser(userId);
    const cohorts = await store.cohortsByIds(rows.map((r) => r.cohort_id));
    return (await Promise.all(rows.map(async (r) => {
      const c = cohorts.get(r.cohort_id);
      return c ? [{ id: r.id, status: r.status, amountCents: r.amount_cents, currency: r.currency, createdAt: r.created_at, paidAt: r.paid_at, courseCredit: await courseCredits.receipt(r.id), title: c.title, slug: c.slug, startDate: c.start_date, schedule: c.schedule, location: c.location }] : [];
    }))).flat();
  }

  async function enrol(req: Request, slug: string): Promise<Response> {
    const b = await body(req);
    const cohort = await cohortBySlug(slug);
    if (!cohort || cohort.status !== "published") throw new HttpError(404, "Course not found");
    const creditOffer = await courseCredits.view(cohort);
    if (creditOffer && (await stripeView()).mode !== "test") throw new HttpError(503, "Course service credit requires configured test payments.", "course_credit_unavailable");
    if (creditOffer && !creditOffer.enabled) throw new HttpError(503, "Course service credit is not activated. Checkout is unavailable for this offer.", "course_credit_unavailable");
    const stripe = await stripeClient();
    if (cohort.price_cents > 0 && !stripe) {
      throw new HttpError(503, "Payments are not set up yet. The administrator needs to add Stripe keys in /admin.", "stripe_not_configured");
    }

    const session = await currentSession(req);
    let user: User;
    let newUser = false;
    let newToken: string | null = null;

    if (session) {
      user = session.user;
      if (b.agentName !== undefined) {
        user = await store.updateUser(user.id, { agent_name: cleanName(b.agentName, "Chief of Staff name", 60, true) });
      } else if (!user.agent_name) throw new HttpError(400, "Chief of Staff name is required");
    } else {
      if (!config.legacyPasswordSignup) throw new HttpError(410, "Create your account first: passwords now stay on your device.", "legacy_signup_retired");
      const displayName = cleanName(b.displayName, "Name", 80, true);
      const identifier = cleanName(b.identifier, "Username or email", 120, true).toLowerCase();
      if (!/^[a-z0-9._@+-]{3,120}$/.test(identifier)) throw new HttpError(400, "Username may only use letters, numbers and . _ @ + -");
      const password = String(b.password ?? "");
      if (password.length < 8) throw new HttpError(400, "Password must be at least 8 characters");
      if (password.length > 200) throw new HttpError(400, "Password is too long");
      if (b.passwordConfirm !== undefined && b.passwordConfirm !== password) throw new HttpError(400, "Passwords do not match");
      const agentName = cleanName(b.agentName, "Chief of Staff name", 60, true);
      const npub = String(b.backup?.npub ?? "");
      const pubkey = npubToHex(npub);
      if (!pubkey) throw new HttpError(400, "A valid npub is required");
      const backup = validateBackup(b.backup, npub);
      if (await store.userByUsername(identifier)) throw new HttpError(409, "That username is already taken. Sign in instead.", "username_taken");
      if (await store.userByPubkey(pubkey)) throw new HttpError(409, "That key already has an account. Sign in instead.", "npub_taken");
      // Advisory pre-check so a full cohort does not create accounts; the seat claim below is authoritative.
      if (await store.seatsTaken(cohort.id) >= cohort.capacity) throw new HttpError(409, "This cohort is full.", "cohort_full");
      const hash = await Bun.password.hash(password);
      const email = identifier.includes("@") ? identifier : null;
      // Unique indexes arbitrate concurrent signups; the loser gets the same messages as above.
      const created = await store.createUser({ npub, pubkey, username: identifier, email, display_name: displayName, agent_name: agentName, password_hash: hash, backup_json: JSON.stringify(backup) });
      if (!("user" in created)) {
        throw created.conflict === "username"
          ? new HttpError(409, "That username is already taken. Sign in instead.", "username_taken")
          : new HttpError(409, "That key already has an account. Sign in instead.", "npub_taken");
      }
      user = created.user;
      newUser = true;
    }

    const reserved = await store.reserve(user, cohort, Date.now() + RESERVATION_MS);
    if ("error" in reserved) {
      if (newUser) await store.deleteUser(user.id);
      throw reserved.error === "already_enrolled"
        ? new HttpError(409, "You are already enrolled in this cohort.", "already_enrolled")
        : new HttpError(409, "This cohort is full.", "cohort_full");
    }
    const enrolmentId = reserved.enrolment.id;
    if (!session) newToken = await createSession(user.id, "password");
    const headers: Record<string, string> = newToken ? { "set-cookie": sessionCookie(req, newToken) } : {};
    const u = user;
    let credit;
    try { credit = await courseCredits.prepare(reserved.enrolment, cohort, u.npub); }
    catch (e) {
      if (e instanceof CourseCreditError) return json({ error: e.message, code: "course_credit_unavailable", user: userView(u) }, e.status, headers);
      throw e;
    }
    if (credit) return json({ status: "credit_prepare", credit, enrolmentId, user: userView(u) }, 200, headers);

    if (cohort.price_cents === 0) {
      await settle(enrolmentId, { id: `free_${enrolmentId}`, payment_status: "no_payment_required", amount_total: 0 } as CheckoutSession);
      return json({ status: "paid", user: userView(u), redirect: `/courses/${slug}/enrol/complete` }, 200, headers);
    }
    try {
      const cs = await stripe!.createCheckoutSession({
        enrolmentId, cohortTitle: cohort.title, amountCents: cohort.price_cents, currency: cohort.currency,
        customerEmail: u.email ?? undefined, idempotencyKey: randomUUID(),
        successUrl: `${origin(req)}/courses/${slug}/enrol/complete?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin(req)}/courses/${slug}/enrol?cancelled=1`,
      });
      await store.attachCheckout(enrolmentId, cs.id);
      return json({ status: "pending", checkoutUrl: cs.url, user: userView(u) }, 200, headers);
    } catch (e: any) {
      return json({ error: `Could not start payment: ${e.message}`, code: "stripe_error", user: userView(u) }, 502, headers);
    }
  }

  async function admin(req: Request, url: URL): Promise<Response> {
    await requireAdmin(req);
    const path = url.pathname, m = req.method;

    if (path === "/api/admin/course-credit-offers" && m === "GET") return json({ enabled: config.courseCreditEnabled, offers: config.courseCreditOffers });
    if (path === "/api/admin/users" && m === "GET") {
      const raw = url.searchParams.get("after");
      if (raw !== null && !/^[1-9][0-9]{0,14}$/.test(raw)) throw new HttpError(400, "Invalid user cursor");
      return json(await store.adminUserPage(raw));
    }

    if (path === "/api/admin/credential-readiness" && m === "GET") {
      return json(await store.credentialReadiness());
    }

    if (path === "/api/admin/stripe") {
      if (m === "GET") return json({ stripe: await stripeView(), webhookUrl: `${origin(req)}/api/stripe/webhook` });
      if (m === "PUT") {
        const b = await body(req);
        const pk = b.publishableKey !== undefined ? String(b.publishableKey).trim() : undefined;
        const sk = b.secretKey ? String(b.secretKey).trim() : undefined;
        const wh = b.webhookSecret ? String(b.webhookSecret).trim() : undefined;
        if (pk !== undefined && pk !== "" && !/^pk_(test|live)_[A-Za-z0-9]{8,}$/.test(pk)) throw new HttpError(400, "Publishable key must look like pk_test_… or pk_live_…");
        if (sk && !/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(sk)) throw new HttpError(400, "Secret key must look like sk_test_… or sk_live_…");
        if (wh && !/^whsec_[A-Za-z0-9+/=_-]{8,}$/.test(wh)) throw new HttpError(400, "Webhook secret must look like whsec_…");
        const finalPk = pk ?? await getSetting("stripe_publishable");
        const finalSk = sk ?? await getSecret("stripe_secret");
        if (finalPk && finalSk && finalPk.split("_")[1] !== finalSk.split("_")[1]) throw new HttpError(400, "Publishable and secret keys must both be test or both be live");
        if (pk) await setSetting("stripe_publishable", pk);
        if (sk) await setSetting("stripe_secret", await box.seal(sk));
        if (wh) await setSetting("stripe_webhook", await box.seal(wh));
        if (b.clearWebhookSecret === true) await delSetting("stripe_webhook");
        return json({ stripe: await stripeView() });
      }
    }
    if (path === "/api/admin/stripe/test" && m === "POST") {
      const stripe = await stripeClient();
      if (!stripe) throw new HttpError(400, "No Stripe secret key saved yet");
      try {
        const r = await stripe.checkKey();
        return json({ ok: r.ok, error: r.error ?? null, mode: (await stripeView()).mode });
      } catch (e: any) {
        return json({ ok: false, error: e?.message ?? "Could not reach Stripe", mode: (await stripeView()).mode });
      }
    }

    if (path === "/api/admin/cohorts") {
      if (m === "GET") {
        const rows = await store.listCohorts();
        return json({ cohorts: await Promise.all(rows.map(async (c) => ({ ...(await cohortView(c)), revenueCents: await store.revenue(c.id) }))) });
      }
      if (m === "POST") {
        const b = await body(req);
        const c = parseCohort(b);
        if (b.creditOfferVersion) throw new HttpError(400, "Historical service-credit offers cannot be selected for new cohorts.");
        courseCredits.validateSelection(c, "");
        // The unique slug index decides concurrent creates.
        const created = await store.createCohort(c);
        if (!created) throw new HttpError(409, "A cohort with that slug already exists");
        await courseCredits.setSelection(created, String(b.creditOfferVersion ?? ""));
        return json({ cohort: await cohortView(created) }, 201);
      }
    }
    let mm = path.match(/^\/api\/admin\/cohorts\/(\d+)$/);
    if (mm) {
      const cur = await cohortById(Number(mm[1]));
      if (!cur) throw new HttpError(404, "Cohort not found");
      if (m === "GET") return json({ cohort: await cohortView(cur) });
      if (m === "PUT" || m === "PATCH") {
        const b = await body(req);
        const c = parseCohort(b, cur);
        const existingVersion = await courseCredits.selection(cur.id) ?? "";
        const creditVersion = String(b.creditOfferVersion ?? existingVersion);
        if (creditVersion !== existingVersion) throw new HttpError(400, "Historical service-credit selection is preserved and cannot be changed.");
        courseCredits.validateSelection(c, creditVersion);
        const clash = await cohortBySlug(c.slug);
        if (clash && clash.id !== cur.id) throw new HttpError(409, "A cohort with that slug already exists");
        if (c.capacity < await store.paidCount(cur.id)) throw new HttpError(400, "Capacity cannot be lower than the seats already paid for");
        const updated = await store.updateCohort(cur.id, c);
        if (updated) await courseCredits.setSelection(updated, creditVersion);
        if (!updated) throw new HttpError(409, "A cohort with that slug already exists");
        return json({ cohort: await cohortView(updated) });
      }
    }
    mm = path.match(/^\/api\/admin\/cohorts\/(\d+)\/signups$/);
    if (mm && m === "GET") {
      const cur = await cohortById(Number(mm[1]));
      if (!cur) throw new HttpError(404, "Cohort not found");
      const rows = await store.enrolmentsForCohort(cur.id);
      const users = await store.usersByIds(rows.map((r) => r.user_id));
      const paid = rows.filter((r) => r.status === "paid");
      return json({
        cohort: await cohortView(cur),
        stats: { seatsFilled: paid.length, capacity: cur.capacity, revenueCents: paid.reduce((n, r) => n + r.amount_cents, 0), currency: cur.currency },
        signups: rows.flatMap((r) => {
          const u = users.get(r.user_id);
          return u ? [{
            id: r.id, name: u.display_name, username: u.username, email: u.email, npub: u.npub, agentName: u.agent_name, agentNpub: u.agent_npub,
            status: r.status, amountCents: r.status === "paid" ? r.amount_cents : 0, currency: r.currency, signedUpAt: r.created_at, paidAt: r.paid_at,
          }] : [];
        }),
      });
    }
    throw new HttpError(404, "Not found");
  }

  // ---------- pages & static ----------
  const PAGE_ROUTES = /^\/(?:$|courses(?:\/[a-z0-9-]+(?:\/enrol(?:\/complete)?)?)?$|login$|account$|admin(?:\/(?:usage|models))?$|setup\/[0-9a-f-]{36}$)/;
  async function pages(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (!PAGE_ROUTES.test(path)) return null; // static assets never touch NStack
    const s = await currentSession(req);
    const ctx = { user: s ? userView(s.user, s.isAdmin) : null, adminNpubs: config.adminNpubs, relays: config.nostrRelays, nstackUrl: config.nstack?.baseUrl };
    const html = (status: number, title: string, page: string, bodyHtml: string) =>
      new Response(renderPage(title, page, bodyHtml, ctx), { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    const { homePage, catalogPage, coursePage, enrolPage, completePage, loginPage, accountPage, adminPage, modelsPage, notFoundPage } = await import("./views.ts");

    if (path === "/") return html(200, "Work with AI, Stay Sane", "home", homePage());
    if (path === "/courses") {
      return html(200, "Courses", "courses", catalogPage(await cohortViews(await store.listCohorts({ published: true }))));
    }
    let mm = path.match(/^\/courses\/([a-z0-9-]+)$/);
    if (mm) {
      const c = await cohortBySlug(mm[1]);
      if (!c || c.status === "draft") return html(404, "Not found", "404", notFoundPage());
      return html(200, c.title, "course", coursePage(await cohortView(c)));
    }
    mm = path.match(/^\/courses\/([a-z0-9-]+)\/enrol(\/complete)?$/);
    if (mm) {
      const c = await cohortBySlug(mm[1]);
      if (!c || c.status !== "published") return html(404, "Not found", "404", notFoundPage());
      return mm[2]
        ? html(200, `Welcome to ${c.title}`, "complete", completePage(await cohortView(c), url.searchParams.get("session_id")))
        : html(200, `Enrol · ${c.title}`, "enrol", enrolPage(await cohortView(c), ctx.user, await stripeView().then((v) => v.configured), s?.method));
    }
    if (path === "/login") return html(200, "Sign in", "login", loginPage());
    if (path === "/account") return html(200, "Your account", "account", accountPage(ctx.user, s?.method));
    const setupMatch = path.match(/^\/setup\/([0-9a-f-]{36})$/);
    if (setupMatch) return html(200, "Ambulando Cloud setup", "setup", ctx.user ? setupPage(setupMatch[1], url.searchParams.get("return") === "app" ? "app" : "web") : accountPage(null));
    if (path === "/admin/models") return html(200, "Models", "admin", modelsPage(ctx.user, tariffsUrl));
    if (path === "/admin/usage") return html(200, "AI usage", "admin", adminPage(ctx.user, true, creditUrl(config.aiReportUrl)));
    if (path === "/admin") return html(200, "Admin", "admin", adminPage(ctx.user));
    return null;
  }

  async function staticFile(url: URL): Promise<Response> {
    const glyph = PRESET_AVATARS.find(g => presetAvatar(g) === url.pathname);
    if (glyph) return new Response(presetSvg(glyph), { headers: { "content-type": "image/svg+xml", "x-content-type-options": "nosniff", "cache-control": "public, max-age=86400" } });
    const p = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    if (p.includes("..") || p.split("/").some((seg) => seg.startsWith(".") && seg !== "")) return new Response("Not found", { status: 404 });
    const file = Bun.file(config.publicDir + p);
    if (await file.exists() && !(await Bun.file(config.publicDir + p + "/index.html").exists())) {
      const ext = p.slice(p.lastIndexOf("."));
      return new Response(file, { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "x-content-type-options": "nosniff" } });
    }
    return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/health") {
        if (pg) await pg.assertReady(appNpub, ownerNpub);
        return json({ status: "ok", app: "ambulando-web", artifactVersion: "v7", build: WEBSITE_BUILD, store: config.webStore });
      }
      if (url.pathname === "/_app/app.css") return new Response(APP_CSS, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" } });
      if (url.pathname === "/_app/client.js") return new Response(await clientBundle(), { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
      if (url.pathname.startsWith("/api/")) return await api(req, url);
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      const page = await pages(req, url);
      if (page) return page;
      return await staticFile(url);
    } catch (e) {
      if (e instanceof CourseCreditError) return json({ error: e.message, code: "course_credit_unavailable" }, e.status);
      if (e instanceof HttpError || e instanceof CredentialError || e instanceof CommerceError) return json({ error: e.message, code: e.code }, e.status);
      if (e instanceof AiLedgerError) return json({ error: e.message, code: e.code ?? "ai_service_error", ...(e.body?.topup_options_usd_cents ? { topup_options_usd_cents: e.body.topup_options_usd_cents } : {}) }, e.status >= 500 ? 503 : e.status);
      if (e instanceof NstackError) {
        console.error("NStack error", e.status, e.code, e.message);
        return json({ error: "The service is temporarily unavailable. Please try again shortly.", code: "storage_unavailable" }, 503, { "retry-after": "5" });
      }
      // PostgreSQL diagnostics can include private values from failed records.
      if (pg && e instanceof Error && e.name.startsWith("Postgres")) {
        console.error("Website database error");
        return json({ error: "Storage unavailable", code: "storage_unavailable" }, 503);
      }
      console.error("Unhandled error", pg ? "website request failed" : e);
      return json({ error: "Internal server error" }, 500);
    }
  }

  return { fetch, store, config, close: async () => { await pg?.close(); } };
}
