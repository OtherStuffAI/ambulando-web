import { npubEncode } from "nostr-tools/nip19";

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

export function initCredit(root: HTMLDetailsElement, refresh: () => void) {
  const owner = root.dataset.npub!, url = root.dataset.url!;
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
      const payload = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));
      status.textContent = "Approve the request in your Nostr extension.";
      const event = await signer.signEvent({
        kind: 27235, content: "", created_at: Math.floor(Date.now()/1000),
        tags: [["u", url], ["method", "POST"], ["payload", payload], ["nonce", hex(crypto.getRandomValues(new Uint8Array(16)))]],
      });
      if (npubEncode(event.pubkey) !== owner) throw new Error();
      const authorization = "Nostr " + btoa(JSON.stringify(event));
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
