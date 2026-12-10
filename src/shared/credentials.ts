// Password-local account credentials shared by the browser and tests.
// The password never leaves this module's caller: OPAQUE (RFC 9807 protocol via @serenity-kit/opaque, pinned)
// proves knowledge of it, and NIP-49 (nostr-tools) encrypts the identity backup locally.
import * as opaque from "@serenity-kit/opaque";
import { decrypt as nip49Decrypt, encrypt as nip49Encrypt } from "nostr-tools/nip49";
import { bech32 } from "@scure/base";
import { decode, npubEncode } from "nostr-tools/nip19";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { decryptNsec, type BackupBundle } from "./backup.ts";

/** Argon2id key stretching recorded per credential so every client derives the same record. */
export const DEFAULT_KSF = "memory-constrained" as const;
export type Ksf = typeof DEFAULT_KSF | "rfc-recommended";
export const KSF_VALUES: readonly Ksf[] = ["memory-constrained", "rfc-recommended"];
export const NIP49_LOGN = 16;
export const PROOF_KIND = 22242;

export interface Nip49Backup { version: 2; scheme: "nip49"; npub: string; ncryptsec: string }
export type AnyBackup = Nip49Backup | BackupBundle;

export const isNip49Backup = (b: any): b is Nip49Backup => b?.version === 2 && b?.scheme === "nip49";

/** Structural validation only; the server cannot decrypt. Mirrors NStack hosted-identity-backup-v1 checks. */
export function validNcryptsec(s: unknown): s is string {
  if (typeof s !== "string" || s.length !== 162 || !/^ncryptsec1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/.test(s)) return false;
  try {
    const { prefix, words } = bech32.decode(s as `ncryptsec1${string}`, 5000);
    const b = bech32.fromWords(words);
    // version 0x02 | log_n | salt(16) | nonce(24) | key_security_byte | ciphertext(48)
    return prefix === "ncryptsec" && b.length === 91 && b[0] === 0x02 && b[1] >= 16 && b[1] <= 22 && b[42] <= 2;
  } catch { return false; }
}

export function nip49Backup(sk: Uint8Array, password: string, logn = NIP49_LOGN): Nip49Backup {
  return { version: 2, scheme: "nip49", npub: npubEncode(getPublicKey(sk)), ncryptsec: nip49Encrypt(sk, password, logn, 0x02) };
}

/** Decrypt either backup format locally and verify it holds the expected identity. Caller zeroes the result. */
export async function decryptBackup(bundle: AnyBackup, password: string, expectedNpub: string): Promise<Uint8Array> {
  let sk: Uint8Array;
  if (isNip49Backup(bundle)) sk = nip49Decrypt(bundle.ncryptsec, password);
  else {
    const d = decode(await decryptNsec(bundle, password));
    if (d.type !== "nsec") throw new Error("Backup does not contain a valid key");
    sk = d.data as Uint8Array;
  }
  if (npubEncode(getPublicKey(sk)) !== expectedNpub) { sk.fill(0); throw new Error("The backed-up key does not match this account."); }
  return sk;
}

/** Fresh proof of key possession bound to a single-use server challenge and an explicit purpose. */
export function keyProof(sk: Uint8Array, challenge: string, purpose: string) {
  return finalizeEvent({ kind: PROOF_KIND, created_at: Math.floor(Date.now() / 1000), tags: [["challenge", challenge], ["purpose", purpose]], content: `Ambulando ${purpose}` }, sk);
}

type Post = (path: string, body: unknown) => Promise<any>;

/** Client side of OPAQUE registration; returns the record to store (no password material). */
export async function opaqueRegister(post: Post, identifier: string, password: string, ksf: Ksf = DEFAULT_KSF) {
  await opaque.ready;
  const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
  const { registrationResponse } = await post("/api/auth/opaque/register/start", { identifier, registrationRequest });
  const { registrationRecord, serverStaticPublicKey } = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse, password, keyStretching: ksf });
  return { registrationRecord, serverStaticPublicKey, ksf };
}

/** Migrate an unlocked legacy account: OPAQUE registration + NIP-49 backup + fresh key proof, under the current session. */
export async function migrateCredentials(post: Post, put: Post, getChallenge: () => Promise<string>, identifier: string, password: string, sk: Uint8Array, expectedRevision = 0) {
  const reg = await opaqueRegister(post, identifier, password);
  return put("/api/me/credentials", { ...reg, backup: nip49Backup(sk, password), proof: keyProof(sk, await getChallenge(), "credentials"), expectedRevision });
}

/** Client side of OPAQUE login. Resolves with the server response (user + encrypted backup) or throws a uniform error. */
export async function opaqueLogin(post: Post, identifier: string, password: string) {
  await opaque.ready;
  const { clientLoginState, startLoginRequest } = opaque.client.startLogin({ password });
  const start = await post("/api/auth/opaque/login/start", { identifier, startLoginRequest });
  const ksf: Ksf = KSF_VALUES.includes(start.ksf) ? start.ksf : DEFAULT_KSF;
  const fin = opaque.client.finishLogin({ clientLoginState, loginResponse: start.loginResponse, password, keyStretching: ksf });
  if (!fin) {
    // Tell the server this attempt failed so its rate limit counts it; the response is uniform.
    await post("/api/auth/opaque/login/finish", { loginId: start.loginId, finishLoginRequest: "" }).catch(() => {});
    throw Object.assign(new Error("Incorrect username or password"), { legacyFallback: start.legacyFallback === true });
  }
  return post("/api/auth/opaque/login/finish", { loginId: start.loginId, finishLoginRequest: fin.finishLoginRequest });
}
