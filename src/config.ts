import { validateCreditOffers, type CourseCreditOffer } from "./course-credit.ts";
import { decodePointer } from "applesauce-core/helpers";
import { parseRelays } from "./shared/nostr-profile.ts";

export const PETE_NPUB = "npub1jss47s4fvv6usl7tn6yp5zamv2u60923ncgfea0e6thkza5p7c3q0afmzy";

export interface NstackSettings {
  baseUrl: string;
  ownerNpub: string;
  appNpub?: string;
  /** Held in memory only; never logged or sent to browsers. */
  appSecret: string;
  appSlug?: string;
  fetch?: typeof fetch;
  /** Set false to skip provision+migrate at startup (tests that pre-install the schema). */
  ensureSchema?: boolean;
}

export interface Config {
  courseCreditEnabled: boolean;
  /** Retired by default: new accounts register with OPAQUE and never send a password. Legacy suites may enable it. */
  legacyPasswordSignup: boolean;
  /** Existing password-hash accounts that have not migrated. Pending decision; default keeps current behaviour. */
  legacyPasswordLogin: boolean;
  /** Ambulando AI service (Rust ledger) origin for allocations; unset disables managed-AI commerce. */
  aiReportUrl?: string;
  aiReportSecret?: string;
  aiServiceUrl?: string;
  /** Live Stripe charges for subscriptions/top-ups require explicit activation; test mode works without it. */
  commerceLiveEnabled: boolean;
  courseCreditOffers: CourseCreditOffer[];
  webStore: "postgres" | "nstack";
  webDatabaseUrl?: string;
  /** Shared-service signing identity and legacy website storage. */
  nstack?: NstackSettings;
  adminNpubs: string[];
  /** hex pubkeys derived from adminNpubs */
  adminPubkeys: Set<string>;
  publicDir: string;
  /** Passphrase that seals Stripe secrets at rest in website settings. Required: losing it makes saved Stripe keys unreadable. */
  secretKey?: string;
  baseUrl?: string;
  /** Relays the browser uses to read/publish Nostr kind 0 profiles. */
  nostrRelays: string[];
}

export function npubToHex(npub: string): string | null {
  try {
    const d = decodePointer(npub.trim());
    return d.type === "npub" ? (d.data as string) : null;
  } catch {
    return null;
  }
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const adminNpubs = overrides.adminNpubs
    ?? (process.env.ADMIN_NPUBS ?? PETE_NPUB).split(",").map((s) => s.trim()).filter(Boolean);
  const adminPubkeys = new Set(adminNpubs.map(npubToHex).filter((x): x is string => !!x));
  const env = process.env;
  const nstack = overrides.nstack ?? (env.NSTACK_APP_NSEC ? {
    baseUrl: env.NSTACK_URL ?? "https://nstack.otherstuff.ai",
    ownerNpub: env.NSTACK_OWNER_NPUB ?? PETE_NPUB,
    appNpub: env.NSTACK_APP_NPUB || undefined,
    appSecret: env.NSTACK_APP_NSEC,
    appSlug: env.NSTACK_APP_SLUG ?? "ambulando_web",
  } : undefined);
  const webDatabaseUrl = overrides.webDatabaseUrl ?? env.AMBULANDO_WEB_DATABASE_URL;
  const webStore = overrides.webStore ?? env.AMBULANDO_WEB_STORE ?? (webDatabaseUrl ? undefined : "nstack");
  if (webStore !== "postgres" && webStore !== "nstack") throw new Error("Set AMBULANDO_WEB_STORE to postgres or nstack");
  if (webStore === "postgres" && !webDatabaseUrl) throw new Error("AMBULANDO_WEB_DATABASE_URL is required for postgres");
  return {
    webStore, webDatabaseUrl,
    courseCreditEnabled: overrides.courseCreditEnabled ?? env.COURSE_CREDIT_ENABLED === "true",
    legacyPasswordSignup: overrides.legacyPasswordSignup ?? env.LEGACY_PASSWORD_SIGNUP === "true",
    legacyPasswordLogin: overrides.legacyPasswordLogin ?? env.LEGACY_PASSWORD_LOGIN !== "false",
    aiReportUrl: overrides.aiReportUrl ?? env.AI_REPORT_URL,
    aiReportSecret: overrides.aiReportSecret ?? env.AI_REPORT_NSEC,
    aiServiceUrl: overrides.aiServiceUrl ?? (env.AI_SERVICE_URL || undefined),
    commerceLiveEnabled: overrides.commerceLiveEnabled ?? env.COMMERCE_LIVE_ENABLED === "true",
    courseCreditOffers: validateCreditOffers(overrides.courseCreditOffers ?? JSON.parse(env.COURSE_CREDIT_OFFERS ?? "[]")),
    nstack,
    adminNpubs,
    adminPubkeys,
    publicDir: overrides.publicDir ?? new URL("../public", import.meta.url).pathname,
    secretKey: overrides.secretKey ?? env.APP_SECRET_KEY,
    baseUrl: overrides.baseUrl ?? env.BASE_URL,
    nostrRelays: overrides.nostrRelays ?? parseRelays(env.NOSTR_RELAYS),
  };
}
