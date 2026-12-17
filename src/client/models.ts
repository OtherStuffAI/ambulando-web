import { authorize } from "./credit.ts";
import { npubEncode } from "nostr-tools/nip19";
import { validateTariff } from "../tariff.ts";

const path = "/api/admin/ai/tariffs";

function summary(t: any) {
  return [t.model, "Tariff " + t.id, "Retail pico-USD per token",
    "Input " + t.input_pico_per_token + " · Cached " + (t.cached_input_pico_per_token ?? "unspecified") +
    " · Output " + t.output_pico_per_token, "Output cap " + t.max_output_tokens + " tokens"].join("\n");
}

export function initModels(root: HTMLElement) {
  const form = root.querySelector("form")!;
  const install = form.querySelector("button")!;
  const activate = root.querySelector<HTMLButtonElement>("[data-activate]")!;
  const active = root.querySelector<HTMLElement>("[data-active]")!;
  const status = root.querySelector<HTMLElement>("[role=status]")!;
  const owner = root.dataset.npub!;
  let installed: ReturnType<typeof validateTariff> | undefined;
  let busy = false;

  async function load() {
    const res = await fetch(path, { cache: "no-store", redirect: "error" });
    if (!res.ok) throw Error();
    const rows = await res.json() as any[];
    active.replaceChildren(...rows.map(t => {
      const card = document.createElement("div");
      card.className = "card";
      card.innerText = summary(t) + "\nReservation " + t.minimum_pico_usd + " pico-USD";
      return card;
    }));
    if (!rows.length) active.textContent = "No active models.";
    install.disabled = false;
    return rows;
  }
  void load().catch(() => { active.textContent = "Cannot read active tariffs. Check admin access and AI service configuration."; });

  form.oninput = () => {
    installed = undefined;
    activate.hidden = true;
    status.textContent = "";
  };
  form.onsubmit = e => { e.preventDefault(); void write(false); };
  activate.onclick = () => void write(true);

  async function write(live: boolean) {
    if (busy || install.disabled || (live && !installed)) return;
    const data = Object.fromEntries(new FormData(form));
    let draft;
    try {
      draft = validateTariff({ ...data, input_pico_per_token: Number(data.input_pico_per_token),
        cached_input_pico_per_token: Number(data.cached_input_pico_per_token),
        output_pico_per_token: Number(data.output_pico_per_token), max_output_tokens: Number(data.max_output_tokens) }, false);
    } catch (e: any) { status.textContent = e.message; return; }
    if (live && JSON.stringify(installed) !== JSON.stringify(draft)) return;
    const review = summary(draft) + "\n" + draft.notes;
    if (!confirm((live ? "Activate now and replace this model’s customer pricing for new calls?" :
      "Install this immutable tariff without changing active pricing?") + "\n\n" + review)) return;
    busy = true;
    for (const control of Array.from(form.elements)) (control as HTMLInputElement).disabled = true;
    activate.disabled = true;
    let sent = false;
    try {
      const signer = (window as any).nostr;
      if (!signer || npubEncode(await signer.getPublicKey()) !== owner) throw Error();
      const suffix = live ? "/activate" : "";
      const body = JSON.stringify(live ? { model: draft.model, tariff_id: draft.id } : draft);
      status.textContent = "Approve in your Nostr extension.";
      const authorization = await authorize(signer, owner, root.dataset.url + suffix, body);
      sent = true;
      const res = await fetch(path + suffix, { method: "POST", body, redirect: "error",
        headers: { authorization, "content-type": "application/json" }, signal: AbortSignal.timeout(20000) });
      if (res.status === 403) { status.textContent = "Access denied. Check website and AI admin permissions."; return; }
      if ([400,409].includes(res.status)) { status.textContent = "Rejected. Check tariff ID conflicts, rates and service model support."; return; }
      if (!res.ok || (await res.json() as any).confirmed !== true) throw Error();
      installed = live ? undefined : draft;
      activate.hidden = live;
      if (!live) {
        status.textContent = "Installation confirmed. No activation requested.\n" + review;
        return;
      }
      active.textContent = "Refreshing…";
      const rows = await load();
      status.textContent = rows.some(t => t.model === draft.model && t.id === draft.id)
        ? "Active tariff verified.\n" + review : "Activation acknowledged but active tariff differs. Check before retrying.";
    } catch {
      status.textContent = sent ? "Result uncertain. Reload and check active tariffs before retrying." :
        "Signing cancelled or unavailable. Connect the matching admin extension.";
      if (sent) {
        installed = undefined;
        activate.hidden = true;
        active.textContent = "Active state unconfirmed. Reload to check.";
      }
    } finally {
      busy = false;
      activate.disabled = false;
      for (const control of Array.from(form.elements)) (control as HTMLInputElement).disabled = false;
    }
  }
}
