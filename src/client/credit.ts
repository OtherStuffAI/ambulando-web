import { usd } from "./money.ts";
import { npubEncode } from "nostr-tools/nip19";

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

export function initCredit(root: HTMLDetailsElement, refresh: () => void) {
  const owner = root.dataset.npub!, url = root.dataset.url!;
  historical(root, owner, url.replace(/self-credit$/, "historical"));
  const key = "ai-self-credit:" + owner;
  const button = root.querySelector("button")!;
  const status = root.querySelector<HTMLElement>('[role="status"]')!;
  root.addEventListener("toggle", () => { if (root.open) refresh(); });
  function update() {
    try {
      const pending = localStorage.getItem(key);
      button.textContent = pending ? "Retry USD 1,000 self-grant" : "Grant myself USD 1,000";
      button.disabled = !url;
      if (!url) status.textContent = "Self-grants unavailable.";
      else if (pending && !status.textContent) status.textContent = "Unconfirmed request. Retry the same request to check or complete it.";
    } catch {
      button.disabled = true;
      status.textContent = "Browser storage is required for safe retries.";
    }
  }
  update();
  button.onclick = async () => {
    if (button.disabled) return;
    button.disabled = true;
    let sent = false;
    try {
      const pending = localStorage.getItem(key);
      if (!confirm((pending ? "Retry the same request to grant" : "Grant") +
          " USD 1,000 in non-cash AI credit to my personal account only?\n" + owner)) return;
      const signer = (window as any).nostr;
      if (!signer || npubEncode(await signer.getPublicKey()) !== owner) {
        status.textContent = "Connect the Nostr extension for this admin account.";
        return;
      }
      const request_id = pending ?? crypto.randomUUID();
      const body = JSON.stringify({ request_id });
      status.textContent = "Approve the request in your Nostr extension.";
      const authorization = await authorize(signer, owner, url, body);
      if (localStorage.getItem(key) !== pending) {
        status.textContent = "Request changed in another tab. Reload to check your balance.";
        return;
      }
      localStorage.setItem(key, request_id);
      sent = true;
      status.textContent = "Checking credit…";
      const response = await fetch("/api/admin/ai/self-credit", {
        method: "POST", body, headers: { authorization, "content-type": "application/json" },
        redirect: "error", signal: AbortSignal.timeout(20000),
      });
      if (response.status === 403) {
        status.textContent = "Access denied. Check your Nostr login and self-grant permissions.";
        return;
      }
      if (!response.ok) throw new Error();
      const receipt = await response.json();
      if (receipt.owner !== owner || receipt.request_id !== request_id ||
          receipt.amount !== "1000000000000000" || typeof receipt.replayed !== "boolean") throw new Error();
      if (localStorage.getItem(key) === request_id) localStorage.removeItem(key);
      status.textContent = receipt.replayed ? "USD 1,000 already credited. No additional credit issued." : "USD 1,000 credited.";
      refresh();
    } catch {
      status.textContent = sent ? "Credit unconfirmed. Retry the same request." : "Request cancelled or unavailable.";
    } finally { update(); }
  };
}

export async function authorize(signer: any, owner: string, url: string, body: string) {
  const payload = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));
  const event = await signer.signEvent({
    kind: 27235, content: "", created_at: Math.floor(Date.now()/1000),
    tags: [["u", url], ["method", "POST"], ["payload", payload], ["nonce", hex(crypto.getRandomValues(new Uint8Array(16)))]],
  });
  if (npubEncode(event.pubkey) !== owner) throw new Error();
  return "Nostr " + btoa(JSON.stringify(event));
}

function historical(root: HTMLElement, owner: string, url: string) {
  const preview = root.querySelector<HTMLButtonElement>("[data-preview]")!;
  const apply = root.querySelector<HTMLButtonElement>("[data-apply]")!;
  const output = root.querySelector<HTMLElement>("[data-estimate]")!;
  preview.disabled = !url;
  async function request(batch: string) {
    preview.disabled = apply.disabled = true;
    apply.hidden = true;
    output.textContent = "Approve the signed request in your Nostr extension.";
    try {
      const signer = (window as any).nostr;
      if (!signer || npubEncode(await signer.getPublicKey()) !== owner) throw new Error();
      const body = JSON.stringify({ batch });
      const authorization = await authorize(signer, owner, url, body);
      const response = await fetch("/api/admin/ai/historical", {
        method: "POST", body, headers: { authorization, "content-type": "application/json" },
        redirect: "error", signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error();
      const r = await response.json();
      if (r.owner !== owner || r.applied !== (batch !== "preview")) throw new Error();
      if (r.applied) {
        location.reload();
        return;
      }
      const summary = `${r.count} calls before ${r.cutoff}. Receipt cost ${usd(r.cost)}. Debit ${usd(r.debit)} at 2×. Available ${usd(r.available)}. Excluded waivers with missing or unusable cost ${r.missing}, uncertain evidence ${r.ambiguous}.`;
      output.textContent = summary;
      if (!r.count) return;
      if (BigInt(r.available) < BigInt(r.debit)) {
        output.textContent += " Insufficient credit.";
        return;
      }
      apply.hidden = false;
      apply.onclick = () => {
        if (confirm(summary + "\nDebit my personal AI credit now?\n" + owner)) void request(r.batch);
      };
    } catch {
      output.textContent = batch === "preview" ? "Preview unavailable. Check your signer and permissions." :
        "Debit unconfirmed. Reload and check history and a fresh preview before proceeding.";
    } finally {
      preview.disabled = apply.disabled = false;
    }
  }
  preview.onclick = () => void request("preview");
}
