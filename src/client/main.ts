import { initModels } from "./models.ts";
import { creditRequest } from "../shared/credit-request.ts";
import { initCredits, adminCredits } from "./credits.ts";
import { initCredit } from "./credit.ts";
import { initUsage } from "./usage.ts";
import { initAiCredit, initSetup } from "./ai.ts";
import { canonicalPreset } from "../preset-avatars.ts";
import { generateSecretKey, getPublicKey } from "applesauce-core/helpers/keys";
import { npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import { ExtensionSigner } from "applesauce-signers";
import { decode } from "nostr-tools/nip19";
import { decryptBackup, keyProof, migrateCredentials, nip49Backup, opaqueLogin, opaqueRegister } from "../shared/credentials.ts";
import {
  DEFAULT_RELAYS, SELF_SCHEME, encryptAgentNsec, decryptAgentNsec, extensionSigner, fetchProfile, generateAgentIdentity, localSigner, parseRelays,
  poolRelayIO, profileDisplayName, profilePicture, publishAgentProfile, publishProfileUpdate, type UserSigner,
} from "../shared/nostr-profile.ts";

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const money = (cents: number, cur: string) => new Intl.NumberFormat("en-AU", { style: "currency", currency: cur.toUpperCase() }).format(cents / 100);
const when = (ms: number) => new Date(ms).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" });

async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? "GET",
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Request failed (${res.status})`), { data, status: res.status });
  return data as T;
}

function showError(form: ParentNode, msg: string | null, sel = ".form-error") {
  const el = $(sel, form);
  if (!el) return;
  el.textContent = msg ?? "";
  el.hidden = !msg;
}
const formData = (f: HTMLFormElement) => Object.fromEntries(new FormData(f).entries()) as Record<string, string>;

const post = (path: string, body: unknown) => api(path, { method: "POST", body });
const put = (path: string, body: unknown) => api(path, { method: "PUT", body });
const freshChallenge = async () => (await api("/api/auth/challenge")).challenge as string;

async function withBusy(btn: HTMLButtonElement | null, fn: () => Promise<void>) {
  if (btn) btn.disabled = true;
  try { await fn(); } finally { if (btn) btn.disabled = false; }
}

// ---------- Nostr profile sync ----------
const relayList = () => { const r = document.body.dataset.relays; return r ? parseRelays(r) : DEFAULT_RELAYS; };
const hexOf = (npub: string) => (decode(npub) as { data: string }).data;

/** Pull kind 0 from relays and cache display name / avatar in the DB. Returns the updated user view or null. */
async function syncProfileFromRelays(user: { displayName?: string; avatarUrl?: string }, pubkey: string) {
  try {
    const { meta } = await fetchProfile(await poolRelayIO(), pubkey, relayList());
    const displayName = profileDisplayName(meta).slice(0, 80);
    const picture = profilePicture(meta);
    const body: Record<string, string> = {};
    if (displayName && displayName !== user.displayName) body.displayName = displayName;
    if (/^https?:\/\//.test(picture) && picture.length <= 500 && picture !== user.avatarUrl) body.avatarUrl = picture;
    if (!Object.keys(body).length) return null;
    return (await api("/api/me", { method: "PATCH", body })).user;
  } catch { return null; }
}

// ---------- Nostr login (NIP-07 via Applesauce ExtensionSigner) ----------
async function nostrLogin(errorEl: HTMLElement | null) {
  const fail = (m: string) => { if (errorEl) { errorEl.textContent = m; errorEl.hidden = false; } };
  if (!(window as any).nostr) return fail("No Nostr browser extension (NIP-07) found. Install one such as Alby or nos2x and try again.");
  try {
    const { challenge, kind } = await api("/api/auth/challenge");
    const signer = new ExtensionSigner();
    const event = await signer.signEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags: [["challenge", challenge]], content: "Sign in to Ambulando" });
    const r = await api("/api/auth/nostr", { method: "POST", body: { event } });
    // Best effort: pull display name and avatar from the user's Nostr profile before landing (never blocks sign-in).
    await Promise.race([syncProfileFromRelays(r.user, event.pubkey), new Promise((res) => setTimeout(res, 5000))]).catch(() => {});
    location.href = document.body.dataset.page === "admin" ? location.pathname : "/account";
  } catch (e: any) { fail(e.message || "Nostr sign-in failed"); }
}
document.querySelectorAll<HTMLButtonElement>("[data-nostr-login]").forEach((b) =>
  b.addEventListener("click", () => nostrLogin($("#nostr-error"))));
document.querySelectorAll("[data-logout]").forEach((b) => b.addEventListener("click", async () => { await api("/api/auth/logout", { method: "POST", body: {} }); location.href = "/"; }));
document.addEventListener("click", (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>("[data-copy]");
  if (t) { navigator.clipboard?.writeText(t.dataset.copy!); const old = t.textContent; t.textContent = "Copied"; setTimeout(() => (t.textContent = old), 1200); }
});

// ---------- Login ----------
// The password stays in the page: OPAQUE proves it, and the NIP-49 backup is decrypted locally.
const loginForm = $<HTMLFormElement>("#login-form");
loginForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  showError(loginForm, null);
  await withBusy($("button[type=submit]", loginForm), async () => {
    try {
      const d = formData(loginForm);
      const identifier = String(d.identifier ?? "").trim().toLowerCase();
      // No password fallback: unmigrated password-only accounts use a signed-in device, Nostr sign-in or recovery.
      const r: any = await opaqueLogin(post, identifier, d.password);
      if (r.backup) {
        try {
          const sk = await decryptBackup(r.backup, d.password, r.user.npub);
          try { await linkAccountKey(sk, r.user.npub); } finally { sk.fill(0); }
        } catch { /* explicit connect/unlock remains available on account page */ }
      }
      location.href = "/account";
    } catch (err: any) { showError(loginForm, err.message); const help = $("#recovery-help"); if (help) help.hidden = false; }
  });
});
$("#recovery-request")?.addEventListener("click", async () => {
  const out = $("#recovery-status")!;
  try { await api("/api/auth/recovery/request", { method: "POST", body: { identifier: String(formData(loginForm!).identifier ?? "") } }); }
  catch (err: any) { out.textContent = err.message; out.hidden = false; }
});

// ---------- Saved-key sign-in (key never leaves the page) ----------
const keyForm = $<HTMLFormElement>("#key-signin-form");
let keyFormSk: Uint8Array | null = null;
window.addEventListener("pagehide", () => { keyFormSk?.fill(0); keyFormSk = null; });
keyForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  showError(keyForm, null);
  await withBusy($("button[type=submit]", keyForm), async () => {
    try {
      const d = decode(String(formData(keyForm).nsec ?? "").trim());
      if (d.type !== "nsec") throw new Error("That is not a private key (nsec).");
      const sk = d.data as Uint8Array;
      const { challenge, kind } = await api("/api/auth/challenge");
      const event = localSigner(sk).signEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags: [["challenge", challenge]], content: "Sign in to Ambulando" });
      const r = await api("/api/auth/nostr", { method: "POST", body: { event: await event } });
      keyForm.reset();
      if (r.user?.username && r.user.credentialScheme !== "opaque") {
        keyFormSk = sk;
        keyForm.hidden = true;
        $("#key-password-form")!.hidden = false;
      } else { sk.fill(0); location.href = "/account"; }
    } catch (err: any) { showError(keyForm, err.message || "Key sign-in failed"); }
  });
});
const keyPassword = $<HTMLFormElement>("#key-password-form");
keyPassword?.addEventListener("submit", async (e) => {
  e.preventDefault();
  showError(keyPassword, null);
  await withBusy($("button[type=submit]", keyPassword), async () => {
    try {
      const d = formData(keyPassword);
      if (d.newPassword !== d.newPasswordConfirm) throw new Error("Passwords do not match");
      if (String(d.newPassword).length < 8) throw new Error("Password must be at least 8 characters");
      const me = (await api("/api/me")).user;
      const backup = await api("/api/me/backup");
      await migrateCredentials(post, put, freshChallenge, me.username, d.newPassword, keyFormSk!, backup.credential?.revision ?? 0);
      keyFormSk?.fill(0); keyFormSk = null;
      location.href = "/account";
    } catch (err: any) { showError(keyPassword, err.message); }
  });
});

/** Link only with a key the user just legitimately unlocked or created. No workspace or funding. */
async function linkAccountKey(sk: Uint8Array, npub: string) {
  if (npubEncode(getPublicKey(sk)) !== npub) throw new Error("Account identity mismatch.");
  const { base_url } = await api("/api/account/credit-config");
  if (base_url) await creditRequest(base_url, "/api/v4/onboarding/account", localSigner(sk), { method: "POST", body: {} });
}

// ---------- Enrol ----------
const enrolForm = $<HTMLFormElement>("#enrol-form");
enrolForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  showError(enrolForm, null);
  await withBusy($("button[type=submit]", enrolForm), async () => {
    let accountCreated = false;
    try {
      const d = formData(enrolForm);
      const slug = enrolForm.dataset.slug!;
      let newKey: Uint8Array | undefined;
      let body: Record<string, unknown>;
      if (enrolForm.dataset.mode !== "member") {
        // Create the password-local account first; the password never leaves this page.
        if (d.password !== d.passwordConfirm) throw new Error("Passwords do not match");
        if (String(d.password ?? "").length < 8) throw new Error("Password must be at least 8 characters");
        const sk = generateSecretKey();
        newKey = sk;
        const identifier = String(d.identifier ?? "").trim().toLowerCase();
        const reg = await opaqueRegister(post, identifier, d.password);
        await post("/api/auth/signup", { displayName: d.displayName, identifier, agentName: d.agentName, ...reg, backup: nip49Backup(sk, d.password), proof: keyProof(sk, await freshChallenge(), "signup") });
        accountCreated = true;
      }
      body = { agentName: d.agentName };
      let r: any;
      try {
        r = await api(`/api/courses/${slug}/enrol`, { method: "POST", body });
        if (newKey) await linkAccountKey(newKey, r.user.npub).catch(() => {});
        if (r.status === "credit_prepare") {
          const signer = newKey ? localSigner(newKey) : await getSigner(r.user.npub, d.creditPassword);
          const { base_url } = await api("/api/account/credit-config");
          if (!base_url) throw new Error("Course credit service is unavailable.");
          const { terms, ...prepare } = r.credit;
          const order = await creditRequest(base_url, "/api/v4/onboarding/account/bundles", signer, { method: "POST", body: prepare });
          r = await api(`/api/enrolments/${r.enrolmentId}/credit-checkout`, { method: "POST", body: { order_id: order.order_id } });
        }
      } finally { newKey?.fill(0); }
      if (r.checkoutUrl) location.href = r.checkoutUrl;
      else location.href = r.redirect ?? `/courses/${slug}/enrol/complete`;
    } catch (err: any) {
      showError(enrolForm, `${err.message}${accountCreated ? " Your account is saved. Reload this page to retry as a signed-in member." : ""}`);
      // The account may exist even if payment couldn't start; send them to retry as a member.
      if (err.data?.code === "stripe_error") showError(enrolForm, `${err.message}. Your account was created — reload this page to try again.`);
    }
  });
});

// ---------- Enrolment complete ----------
const complete = $("#complete");
if (complete) {
  (async () => {
    const sid = complete.dataset.session;
    try {
      const r = sid ? await api(`/api/enrolments/confirm?session_id=${encodeURIComponent(sid)}`) : { status: "paid", user: (await api("/api/me")).user };
      const u = r.user;
      if (r.status === "paid") {
        complete.innerHTML = `<p class="eyebrow">You're in</p><h1>Welcome aboard${u?.displayName ? ", " + esc(u.displayName) : ""}.</h1>
<p class="muted">Payment received. Your seat is confirmed.</p>${r.courseCredit ? `<p class="notice">Course service credit: USD ${(r.courseCredit.terms.allowance_usd_cents / 100).toFixed(2)} · ${esc(r.courseCredit.status)} by NStack. Purchased credit has no expiry; the hosting introduction starts at workspace activation. Refunds and disputes withhold credit proportionally to the course payment.</p>` : ""}
<p class="muted small">Your npub</p><div class="mono copyrow"><code>${esc(u?.npub)}</code><button class="btn btn-outline btn-sm" type="button" data-copy="${esc(u?.npub)}">Copy</button></div>
<p class="muted small">Your Chief of Staff agent</p><p><strong>${esc(u?.agentName)}</strong></p>
<a class="btn btn-primary" href="/account">Go to your account</a>`;
      } else if (r.status === "failed") {
        complete.innerHTML = `<h1>Payment didn't complete</h1><p class="muted">The checkout session expired. No charge was made.</p><a class="btn btn-primary" href="/courses/${complete.dataset.slug}/enrol">Try again</a>`;
      } else {
        complete.innerHTML = `<h1>Payment pending</h1><p class="muted">We haven't received confirmation yet. Refresh in a moment, or check your account.</p><a class="btn btn-outline" href="/account">Go to your account</a>`;
      }
    } catch (err: any) {
      complete.innerHTML = `<h1>We couldn't confirm that</h1><p class="form-error">${esc(err.message)}</p><a class="btn btn-outline" href="/account">Go to your account</a>`;
    }
  })();
}

// ---------- Account ----------
// Bind pagination to the identity that rendered the page, including admin-to-admin switches.
function startReport(root: HTMLElement, npub: string, operator = false) {
  initUsage(root, async path => {
    const response = await fetch(path, { cache: "no-store", headers: { "x-report-viewer": npub } });
    if (response.status === 401 || response.status === 403) {
      root.textContent = "Account changed. Reload this page to view usage.";
    }
    if (!response.ok) throw new Error("Report unavailable");
    return response.json();
  }, operator);
}
window.addEventListener("pageshow", event => {
  if (event.persisted && $("#account-root, #operator-usage, #models")) location.reload();
});

const accountRoot = $("#account-root");
const signerRoot = accountRoot ?? $("#admin-identity") ?? $("#enrol-form[data-npub]");
let unlockedSk: Uint8Array | null = null;
window.addEventListener("pagehide", () => { unlockedSk?.fill(0); unlockedSk = null; });
let backupBundle: any = null;
// Fetch independently of enrolments; signing waits for this request, including
// when setup is opened before the account's other requests finish.
let credentialScheme = "none";
const backupReady = signerRoot ? api("/api/me/backup").then(({ backup, credential }) => { backupBundle = backup; credentialScheme = credential?.scheme ?? "none"; }) : Promise.resolve();
// Keep an early rejection handled until a signing action can show it to the user.
void backupReady.catch(() => {});

async function unlockAccountKey(npub: string, password: string) {
  await backupReady;
  if (!backupBundle) throw new Error("No encrypted key backup is available for this account.");
  const sk = await decryptBackup(backupBundle, password, npub);
  if (credentialScheme === "legacy_password") {
    // A legitimate local unlock of a legacy backup moves the account to OPAQUE + NIP-49; the password stays here.
    try {
      const me = (await api("/api/me")).user;
      if (me?.username) {
        await migrateCredentials(post, put, freshChallenge, me.username, password, sk);
        const fresh = await api("/api/me/backup");
        backupBundle = fresh.backup; credentialScheme = fresh.credential?.scheme ?? credentialScheme;
      }
    } catch { /* retried on the next unlock */ }
  }
  unlockedSk?.fill(0);
  unlockedSk = sk;
  document.dispatchEvent(new Event("account-key-unlocked"));
}

/** Only the explicitly selected login method may provide this account's signer. */
async function getSigner(npub: string, password?: string): Promise<UserSigner> {
  const pubkey = hexOf(npub);
  if (signerRoot?.dataset.authMethod === "nostr") {
    const nostr = (window as any).nostr;
    if (!nostr) throw new Error("Your sign-in extension is unavailable. Sign in again with your extension or password.");
    const signer = extensionSigner(nostr, pubkey);
    await signer.getPublicKey();
    return signer;
  }
  await backupReady;
  if (!unlockedSk && password) await unlockAccountKey(npub, password);
  if (!unlockedSk) throw new Error(backupBundle ? "Enter your password to unlock your key." : "No Nostr extension or unlocked key is available to sign with.");
  if (getPublicKey(unlockedSk) !== pubkey) throw new Error("The unlocked key does not match your signed-in account.");
  return localSigner(unlockedSk);
}

/** Only known built-ins become absolute; other relative/data images stay local. */
function publicAvatar(value: string): string | undefined {
  const preset = canonicalPreset(value);
  if (preset) return new URL(preset, location.origin).href;
  return /^https?:\/\//.test(value) ? value : undefined;
}

const setAvatar = (url: string) => {
  const el = $("#profile-avatar");
  if (!el || !url) return;
  if (el instanceof HTMLImageElement) el.src = url;
  else { const img = document.createElement("img"); img.id = "profile-avatar"; img.className = "profile-avatar"; img.width = img.height = 64; img.src = url; img.alt = ""; el.replaceWith(img); }
};

const profile = $<HTMLFormElement>("#profile-form");
if (profile && accountRoot) {
  const npub = accountRoot.dataset.npub!;
  const needsPassword = () => accountRoot.dataset.authMethod !== "nostr" && !unlockedSk;
  profile.addEventListener("submit", async (e) => {
    e.preventDefault();
    showError(profile, null); showError(profile, null, ".form-ok");
    await withBusy($("button[type=submit]", profile), async () => {
      try {
        const d = formData(profile);
        const avatarUrl = publicAvatar(d.avatarUrl.trim()) || d.avatarUrl.trim();
        await api("/api/me", { method: "PATCH", body: { displayName: d.displayName, ...(avatarUrl ? { avatarUrl } : {}) } });
        if (avatarUrl) setAvatar(avatarUrl);
        let msg = "Saved";
        if (profile.querySelector<HTMLInputElement>("[name=publish]")!.checked) {
          try {
            const signer = await getSigner(npub, d.password);
            const r = await publishProfileUpdate(await poolRelayIO(), signer, { displayName: d.displayName, picture: avatarUrl || undefined }, relayList());
            msg = r.accepted ? `Saved and published to ${r.accepted} relay${r.accepted === 1 ? "" : "s"}` : "Saved, but no relay accepted the Nostr update";
          } catch (err: any) { msg = `Saved here. Not published to Nostr: ${err.message}`; $("#profile-unlock")!.hidden = !needsPassword(); }
        }
        showError(profile, msg, ".form-ok");
      } catch (err: any) { showError(profile, err.message); }
    });
  });
  if (needsPassword()) $("#profile-unlock")!.hidden = false;

  (async () => {
    // Sign-in sync: relay profile fills the cached display name/avatar.
    const me = (await api("/api/me")).user;
    const updated = await syncProfileFromRelays(me, hexOf(npub));
    if (updated) {
      (profile.elements.namedItem("displayName") as HTMLInputElement).value = updated.displayName;
      if (updated.avatarUrl) { (profile.elements.namedItem("avatarUrl") as HTMLInputElement).value = updated.avatarUrl; setAvatar(updated.avatarUrl); }
      const sync = $("#profile-sync"); if (sync) sync.textContent = "Synced from your Nostr profile.";
    }
  })().catch(() => {});

  (async () => {
    const box = $("#my-courses")!;
    const { enrolments } = await api("/api/me/enrolments");
    box.innerHTML = enrolments.length
      ? `<div class="table-wrap"><table><thead><tr><th>Course</th><th>Starts</th><th>Status</th><th>Paid</th></tr></thead><tbody>${enrolments.map((x: any) =>
        `<tr><td><a href="/courses/${esc(x.slug)}">${esc(x.title)}</a><div class="muted small">${esc(x.schedule)}</div>${x.courseCredit ? `<p>USD ${(x.courseCredit.terms.allowance_usd_cents / 100).toFixed(2)} service credit · ${esc(x.courseCredit.status)}</p>` : ""}</td><td>${esc(x.startDate)}</td><td><span class="status status-${esc(x.status)}">${esc(x.status)}</span></td><td>${x.status === "paid" ? money(x.amountCents, x.currency) : "—"}</td></tr>`).join("")}</tbody></table></div>`
      : `You haven't enrolled yet. <a href="/courses">Browse courses</a>.`;
    await backupReady;
    const backup = backupBundle;
    if (backup) {
      backupBundle = backup;
      $("#backup-box")!.hidden = false;
      const unlock = $<HTMLFormElement>("#unlock-form")!;
      unlock.addEventListener("submit", async (e) => {
        e.preventDefault();
        showError(unlock, null);
        try {
          await unlockAccountKey(npub, formData(unlock).password);
          const nsec = nsecEncode(unlockedSk!);
          $("#nsec")!.textContent = nsec;
          $("#nsec-out")!.hidden = false;
          $("#copy-nsec")!.onclick = () => navigator.clipboard?.writeText(nsec);
        } catch { showError(unlock, "Wrong password, or the backup could not be decrypted."); }
      });
    }
  })();
  initChiefOfStaff(accountRoot, npub, needsPassword);
  initCredits($("#credits-root")!, sharedCreditRequest, needsPassword);
  startReport($("#ai-usage")!, npub);
  initAiCredit($("#ai-root")!, api);
}
const setupRoot = $("#setup-root");
if (setupRoot) initSetup(setupRoot, api);

async function sharedCreditRequest(path: string, init: { method?: string; body?: unknown } = {}, password?: string) {
  if (!signerRoot) throw new Error("Sign in required.");
  const base = document.body.dataset.nstackUrl;
  if (!base) throw new Error("Shared credit unavailable: NStack is not configured.");
  const signer = await getSigner(signerRoot.dataset.npub!, password);
  const result = await creditRequest(base, path, signer, init);
  if (path === "/api/v4/onboarding/account/summary" && result.owner_npub !== signerRoot.dataset.npub) throw new Error("Shared account owner mismatch.");
  return result;
}

// ---------- Chief of Staff wizard ----------
function initChiefOfStaff(root: HTMLElement, npub: string, needsPassword: () => boolean) {
  const wizard = $("#cos-wizard", root)!;
  const errEl = $("#cos-error", root)!;
  const next = $<HTMLButtonElement>("#cos-next", root)!;
  const back = $<HTMLButtonElement>("#cos-back", root)!;
  const val = (id: string) => ($<HTMLInputElement>(id, root)!).value.trim();
  const fail = (m: string | null) => { errEl.textContent = m ?? ""; errEl.hidden = !m; };
  let step = 1;
  let hasAgentKey = !$("#cos-regen-row", root)!.hidden;
  let avatar = ($<HTMLImageElement>("#cos-preview", root)!).getAttribute("src") ?? "";

  const show = (n: number) => {
    step = n; fail(null);
    wizard.querySelectorAll<HTMLElement>("[data-pane]").forEach((p) => (p.hidden = Number(p.dataset.pane) !== n));
    wizard.querySelectorAll<HTMLElement>(".steps li").forEach((li) => { const k = Number(li.dataset.step); li.classList.toggle("on", k === n); li.classList.toggle("done", k < n); });
    back.hidden = n === 1 || n === 4;
    next.hidden = n === 4;
    next.textContent = n === 3 ? (hasAgentKey && !$<HTMLInputElement>("#cos-regen", root)!.checked ? "Save Chief of Staff" : "Generate, encrypt & save") : "Continue";
    if (n === 3) ($("#cos-password-row", root)!).hidden = !needsPassword() || !!unlockedSk;
  };
  $("#cos-start", root)!.addEventListener("click", () => { wizard.hidden = false; show(1); wizard.scrollIntoView({ behavior: "smooth", block: "nearest" }); });
  back.addEventListener("click", () => show(step - 1));
  $("#cos-regen", root)?.addEventListener("change", () => show(3));

  const setPreview = (url: string) => {
    avatar = url;
    const img = $<HTMLImageElement>("#cos-preview", root)!;
    if (url) { img.src = url; img.hidden = false; } else img.hidden = true;
  };
  wizard.querySelectorAll<HTMLElement>("[data-preset]").forEach((b) => b.addEventListener("click", () => { $<HTMLInputElement>("#cos-avatar-url", root)!.value = ""; setPreview(b.dataset.preset!); }));
  $("#cos-avatar-url", root)!.addEventListener("input", (e) => { const v = (e.target as HTMLInputElement).value.trim(); if (/^https?:\/\//.test(v) || !v) setPreview(v); });
  $("#cos-avatar-file", root)!.addEventListener("change", async (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (!f) return;
    try { setPreview(await fileToAvatar(f)); fail(null); } catch (err: any) { fail(err.message); }
  });

  next.addEventListener("click", async () => {
    fail(null);
    if (step === 1) { if (!val("#cos-name")) return fail("Give your Chief of Staff a name."); return show(2); }
    if (step === 2) return show(3);
    await withBusy(next, async () => {
      try { await finish(); } catch (err: any) { fail(err.message || "Something went wrong"); }
    });
  });

  async function finish() {
    const payload: Record<string, unknown> = { agent_name: val("#cos-name"), agent_role: val("#cos-role"), agent_avatar: avatar };
    const regen = $<HTMLInputElement>("#cos-regen", root);
    const wantKey = !hasAgentKey || regen?.checked;
    let note = "";
    if (wantKey) {
      const signer = await getSigner(npub, $<HTMLInputElement>("#cos-password", root)!.value);
      const agent = generateAgentIdentity();
      try {
        const enc = await encryptAgentNsec(signer, agent.nsec);
        // Prove we can read it back before the plaintext key is discarded (local key only; extensions would prompt again).
        if (unlockedSk && (await decryptAgentNsec(signer, enc.encrypted_agent_nsec)) !== agent.nsec) throw new Error("Encryption self-check failed. Nothing was saved.");
        Object.assign(payload, { agent_npub: agent.npub, encrypted_agent_nsec: enc.encrypted_agent_nsec, agent_encryption_scheme: SELF_SCHEME });
        const saved = (await api("/api/account/chief-of-staff", { method: "POST", body: payload })).chiefOfStaff;
        if ($<HTMLInputElement>("#cos-publish", root)!.checked) {
          try {
            const r = await publishAgentProfile(await poolRelayIO(), agent, { name: saved.agent_name, picture: publicAvatar(saved.agent_avatar), about: saved.agent_role || undefined }, relayList());
            note = r.accepted ? `Profile published to ${r.accepted} relay${r.accepted === 1 ? "" : "s"}.` : "No relay accepted the agent profile.";
          } catch (e: any) { note = `Agent profile not published: ${e.message}`; }
        }
        return done(saved, note);
      } finally { agent.sk.fill(0); }
    }
    done((await api("/api/account/chief-of-staff", { method: "POST", body: payload })).chiefOfStaff, note);
  }

  function done(c: any, note: string) {
    hasAgentKey = !!c.agent_npub;
    $("#cos-regen-row", root)!.hidden = !hasAgentKey;
    $<HTMLInputElement>("#cos-regen", root)!.checked = false;
    const avatarHtml = c.agent_avatar ? `<img class="cos-avatar" src="${esc(c.agent_avatar)}" alt="" width="72" height="72">` : `<span class="cos-avatar cos-avatar-empty" aria-hidden="true">${esc(c.agent_name.slice(0, 1).toUpperCase())}</span>`;
    const card = `<div class="cos-card">${avatarHtml}<div class="cos-meta"><h3>${esc(c.agent_name)}</h3>${c.agent_role ? `<p class="muted small">${esc(c.agent_role)}</p>` : ""}
<div class="mono copyrow"><code>${esc(c.agent_npub)}</code><button class="btn btn-outline btn-sm" type="button" data-copy="${esc(c.agent_npub)}">Copy</button></div><span class="pill pill-lock">Encrypted to your Nostr key (NIP-44)</span></div></div>`;
    $("#cos-summary", root)!.innerHTML = card;
    $("#cos-done", root)!.innerHTML = `${card}${note ? `<p class="muted small">${esc(note)}</p>` : ""}<div class="cos-actions"><button class="btn btn-outline" type="button" id="cos-edit">Edit</button></div>`;
    $("#cos-edit", root)!.addEventListener("click", () => show(1));
    show(4);
  }

  $("#cos-reveal", root)?.addEventListener("click", async () => {
    const out = $("#cos-reveal-out", root)!;
    try {
      const { chiefOfStaff: c } = await api("/api/account/chief-of-staff");
      const nsec = await decryptAgentNsec(await getSigner(npub), c.encrypted_agent_nsec);
      $("#cos-nsec", root)!.textContent = nsec; out.hidden = false;
      $("#cos-copy-nsec", root)!.onclick = () => navigator.clipboard?.writeText(nsec);
    } catch (err: any) { out.hidden = true; wizard.hidden = false; show(1); fail(err.message); }
  });
}

/** Centre-crop to a 256px square and encode small enough for the server (<~90KB). */
async function fileToAvatar(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error("Use a PNG, JPEG or WebP image.");
  const bmp = await createImageBitmap(file);
  const size = 256, side = Math.min(bmp.width, bmp.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  canvas.getContext("2d")!.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  for (const q of [0.85, 0.7, 0.5]) {
    const url = canvas.toDataURL("image/jpeg", q);
    if (url.length <= 110_000) return url;
  }
  throw new Error("That image is too detailed to store. Try a smaller one.");
}

// ---------- Admin ----------
const adminRoot = $("#admin-root");
const credit = document.querySelector<HTMLDetailsElement>("#personal-credit");
if (credit) initCredit(credit, () => startReport($("#personal-report")!, credit.dataset.npub!));

const modelsRoot = $("#models");
if (modelsRoot) initModels(modelsRoot);
const operatorUsage = $("#operator-usage");
if (operatorUsage) startReport(operatorUsage, operatorUsage.dataset.npub!, true);
if (adminRoot) initAdmin(adminRoot);

function initAdmin(root: HTMLElement) {
  const tabs = document.querySelectorAll<HTMLButtonElement>(".tab");
  const select = (name: string) => {
    tabs.forEach((t) => t.setAttribute("aria-selected", String(t.dataset.tab === name)));
    if (name === "stripe") stripeView(); else if (name === "balances") void adminCredits(root, sharedCreditRequest, api); else cohortList();
  };
  tabs.forEach((t) => t.addEventListener("click", () => select(t.dataset.tab!)));
  select("cohorts");

  async function cohortList() {
    const { cohorts } = await api("/api/admin/cohorts");
    root.innerHTML = `<div class="toolbar"><h2>Cohorts</h2><button class="btn btn-primary" id="new-cohort">+ Create cohort</button></div>
${cohorts.length ? `<div class="table-wrap"><table><thead><tr><th>Cohort</th><th>Status</th><th>Starts</th><th>Price</th><th>Seats</th><th>Revenue</th><th></th></tr></thead><tbody>${cohorts.map((c: any) =>
      `<tr><td><strong>${esc(c.title)}</strong><div class="muted small">/courses/${esc(c.slug)}</div></td><td><span class="status status-${esc(c.status)}">${esc(c.status)}</span></td><td>${esc(c.startDate)}</td><td>${money(c.priceCents, c.currency)}</td><td>${c.enrolled} / ${c.capacity}</td><td>${money(c.revenueCents, c.currency)}</td><td><button class="btn btn-outline btn-sm" data-signups="${c.id}">Signups</button> <button class="btn btn-outline btn-sm" data-edit="${c.id}">Edit</button></td></tr>`).join("")}</tbody></table></div>`
      : `<div class="card"><h3>No cohorts yet</h3><p class="muted">Create your first training cohort.</p></div>`}`;
    $("#new-cohort")!.onclick = () => cohortForm();
    root.querySelectorAll<HTMLElement>("[data-edit]").forEach((b) => (b.onclick = () => cohortForm(cohorts.find((c: any) => c.id == b.dataset.edit))));
    root.querySelectorAll<HTMLElement>("[data-signups]").forEach((b) => (b.onclick = () => signups(Number(b.dataset.signups))));
  }

  async function cohortForm(c?: any) {
    const v = (k: string, d = "") => esc(c?.[k] ?? d);
    root.innerHTML = `<div class="toolbar"><h2>${c ? "Edit cohort" : "Create cohort"}</h2><button class="btn btn-outline" id="back">← Back</button></div>
<form id="cohort-form" class="card form"><div class="cols cols-2"><label>Title<input name="title" required value="${v("title")}"></label><label>Slug<input name="slug" placeholder="auto from title" value="${v("slug")}"></label></div>
<label>Tagline<input name="tagline" value="${v("tagline")}"></label>
<label>Description<textarea name="description" rows="6">${v("description")}</textarea></label>
<div class="cols cols-2"><label>Highlights (one per line)<textarea name="highlights">${esc((c?.highlights ?? []).join("\n"))}</textarea></label><label>Curriculum modules (one per line: Title — summary)<textarea name="modules">${esc((c?.modules ?? []).map((m: any) => m.summary ? `${m.title} — ${m.summary}` : m.title).join("\n"))}</textarea></label></div>
<div class="cols"><label>Start date<input type="date" name="startDate" value="${v("startDate")}"></label><label>End date<input type="date" name="endDate" value="${v("endDate")}"></label><label>Status<select name="status">${["draft", "published", "archived"].map((s) => `<option ${c?.status === s ? "selected" : ""}>${s}</option>`).join("")}</select></label></div>
<div class="cols cols-2"><label>Schedule / cadence<input name="schedule" placeholder="4 weeks · Live Tuesdays" value="${v("schedule")}"></label><label>Location / format<input name="location" placeholder="Online + Ambulando Cohort Workspace" value="${v("location")}"></label></div>
<div class="cols"><label>Price<input type="number" step="0.01" min="0" name="priceDollars" required value="${c ? (c.priceCents / 100).toFixed(2) : "200.00"}"></label><label>Currency<select name="currency">${["aud", "usd", "eur", "gbp", "nzd", "cad"].map((s) => `<option value="${s}" ${(c?.currency ?? "usd") === s ? "selected" : ""}>${s.toUpperCase()}</option>`).join("")}</select></label><label>Capacity (seats)<input type="number" min="1" name="capacity" required value="${v("capacity", "20")}"></label></div>
${c?.courseCredit ? `<p class="notice">Historical service-credit terms: ${esc(c.courseCredit.version)}. Existing terms are preserved; no new allowance is attached by this editor.</p>` : `<p class="hint">Training/event purchase only. Cloud and Overflow Credits are separate; no bundled service-credit allowance.</p>`}
${c ? `<p class="muted small">${c.enrolled} seat(s) paid so far.</p>` : ""}
<div class="form-error" role="alert" hidden></div><div class="form-ok" role="status" hidden></div><div><button class="btn btn-primary" type="submit">${c ? "Save changes" : "Create cohort"}</button></div></form>`;
    $("#back")!.onclick = cohortList;
    const f = $<HTMLFormElement>("#cohort-form")!;
    f.addEventListener("submit", async (e) => {
      e.preventDefault(); showError(f, null);
      await withBusy($("button[type=submit]", f), async () => {
        try {
          const d = formData(f);
          const body = { ...d, priceDollars: Number(d.priceDollars), capacity: Number(d.capacity), priceCents: Math.round(Number(d.priceDollars) * 100) };
          await api(c ? `/api/admin/cohorts/${c.id}` : "/api/admin/cohorts", { method: c ? "PUT" : "POST", body });
          cohortList();
        } catch (err: any) { showError(f, err.message); }
      });
    });
  }

  async function signups(id: number) {
    const r = await api(`/api/admin/cohorts/${id}/signups`);
    const { cohort, stats } = r;
    root.innerHTML = `<div class="toolbar"><div><h2>${esc(cohort.title)}</h2><span class="status status-${esc(cohort.status)}">${esc(cohort.status)}</span></div><button class="btn btn-outline" id="back">← Back</button></div>
<div class="stats"><div class="stat"><b>${stats.seatsFilled} / ${stats.capacity}</b><span>Seats filled</span></div><div class="stat"><b>${money(stats.revenueCents, stats.currency)}</b><span>Revenue</span></div><div class="stat"><b>${r.signups.length}</b><span>Total signups (all statuses)</span></div></div>
${r.signups.length ? `<div class="table-wrap"><table><thead><tr><th>Participant</th><th>Username / email</th><th>npub</th><th>Chief of Staff agent</th><th>Payment</th><th>Paid</th><th>Signed up</th></tr></thead><tbody>${r.signups.map((s: any) =>
      `<tr><td>${esc(s.name)}</td><td>${esc(s.username ?? s.email ?? "—")}</td><td><code>${esc(s.npub.slice(0, 14))}…${esc(s.npub.slice(-6))}</code> <button class="btn btn-outline btn-sm" data-copy="${esc(s.npub)}">Copy</button></td><td>${esc(s.agentName || "—")}${s.agentNpub ? `<div class="muted small"><code>${esc(s.agentNpub.slice(0, 14))}…${esc(s.agentNpub.slice(-6))}</code></div>` : ""}</td><td><span class="status status-${esc(s.status)}">${esc(s.status)}</span></td><td>${s.status === "paid" ? money(s.amountCents, s.currency) : "—"}</td><td>${when(s.signedUpAt)}</td></tr>`).join("")}</tbody></table></div>`
      : `<div class="card"><p class="muted">No signups yet.</p></div>`}`;
    $("#back")!.onclick = cohortList;
  }

  async function stripeView() {
    const { stripe: s, webhookUrl } = await api("/api/admin/stripe");
    root.innerHTML = `<div class="toolbar"><h2>Stripe settings</h2><span class="status ${s.configured ? "status-paid" : "status-pending"}">${s.configured ? `Configured · ${s.mode} mode` : "Not configured"}</span></div>
<form id="stripe-form" class="card form" style="max-width:720px" autocomplete="off">
<label>Publishable key<input name="publishableKey" placeholder="pk_test_…" value="${esc(s.publishableKey ?? "")}"></label>
<label>Secret key ${s.secretKeyHint ? `<span class="muted small">Saved: ${esc(s.secretKeyHint)} — leave blank to keep</span>` : ""}<input name="secretKey" type="password" placeholder="${s.secretKeyHint ? esc(s.secretKeyHint) : "sk_test_…"}" autocomplete="new-password"></label>
<label>Webhook signing secret (optional) ${s.webhookSecretHint ? `<span class="muted small">Saved: ${esc(s.webhookSecretHint)} — leave blank to keep</span>` : ""}<input name="webhookSecret" type="password" placeholder="${s.webhookSecretHint ? esc(s.webhookSecretHint) : "whsec_…"}" autocomplete="new-password"></label>
<p class="hint">Webhook endpoint: <code>${esc(webhookUrl)}</code> (event: <code>checkout.session.completed</code>). Payments are confirmed on return from Stripe even without the webhook. The secret key is stored encrypted and never shown again.</p>
<div class="form-error" role="alert" hidden></div><div class="form-ok" role="status" hidden></div>
<div style="display:flex;gap:12px"><button class="btn btn-primary" type="submit">Save</button><button class="btn btn-outline" type="button" id="test-stripe" ${s.secretKeyConfigured ? "" : "disabled"}>Test connection</button></div></form>`;
    const f = $<HTMLFormElement>("#stripe-form")!;
    f.addEventListener("submit", async (e) => {
      e.preventDefault(); showError(f, null); showError(f, null, ".form-ok");
      await withBusy($("button[type=submit]", f), async () => {
        try { await api("/api/admin/stripe", { method: "PUT", body: formData(f) }); await stripeView(); const ok = $(".form-ok")!; ok.textContent = "Saved"; ok.hidden = false; }
        catch (err: any) { showError(f, err.message); }
      });
    });
    $("#test-stripe")!.onclick = async () => {
      showError(f, null); showError(f, null, ".form-ok");
      try {
        const r = await api("/api/admin/stripe/test", { method: "POST", body: {} });
        if (r.ok) showError(f, `Connected to Stripe (${r.mode} mode).`, ".form-ok"); else showError(f, `Stripe check failed: ${r.error}`);
      } catch (err: any) { showError(f, err.message); }
    };
  }
}
