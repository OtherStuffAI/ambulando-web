import { signedBy } from "./self-credit.ts";
import { validateTariff } from "./tariff.ts";

export async function models(req: Request, base: string, pubkey: string, activate: boolean) {
  const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
  const error = (status: number) => reply({ error: "Tariff request unavailable" }, status);
  if (!base) return error(503);
  if (new URL(req.url).search) return error(400);
  const options = { redirect: "error", signal: AbortSignal.timeout(15000) } as const;
  if (req.method === "GET") {
    try {
      const res = await fetch(new URL("/v1/tariffs", base), options);
      if (!res.ok) return error(503);
      const data = await res.json() as any;
      if (data.version !== 1 || data.currency !== "USD" || data.unit !== "pico_usd_per_token" ||
          !Array.isArray(data.tariffs)) return error(503);
      return reply(data.tariffs.map(({ model, id, input_pico_per_token, cached_input_pico_per_token,
        output_pico_per_token, max_output_tokens, minimum }: any) => ({
        model, id, input_pico_per_token, cached_input_pico_per_token, output_pico_per_token,
        max_output_tokens, minimum_pico_usd: minimum.pico_usd,
      })));
    } catch { return error(503); }
  }
  const url = base + (activate ? "/activate" : "");
  if (!req.body || req.headers.get("content-type") !== "application/json") return error(400);
  let raw = "", tariff;
  try {
    for await (const chunk of req.body) {
      if (raw.length + chunk.length > 2048) return error(400);
      raw += Buffer.from(chunk).toString("latin1");
    }
    tariff = validateTariff(JSON.parse(raw), activate);
    if (JSON.stringify(tariff) !== raw) return error(400);
  } catch { return error(400); }
  const authorization = req.headers.get("authorization") ?? "";
  if (!signedBy(authorization, pubkey, url, raw)) return error(403);
  try {
    const res = await fetch(url, { ...options, method: "POST", body: raw,
      headers: { authorization, "content-type": "application/json" } });
    if (!res.ok) return error([400,403,409].includes(res.status) ? res.status : 503);
    const receipt = await res.json() as any;
    if (activate ? receipt.model !== tariff.model || receipt.tariff_id !== tariff.tariff_id
      : receipt.id !== tariff.id || receipt.created !== true) return error(503);
    return reply({ confirmed: true });
  } catch { return error(503); }
}
