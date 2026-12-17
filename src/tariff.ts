// Mirror usage.rs for early feedback. The AI ledger independently checks activation.
export const windows = new Map([
  ["gpt-oss-120b", 131072], ["glm-5-3", 1048576], ["kimi-k3-1-pro", 1048576],
  ["deepseek-v4-1-flash", 1048576], ["deepseek-v4-1-flash-1214", 1048576],
]);

export function validateTariff(value: any, activate: boolean) {
  const model = value.model;
  const context = windows.get(model);
  const id = activate ? value.tariff_id : value.id;
  if (!context || typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(id)) throw Error("Check model and tariff ID.");
  if (activate) return { model, tariff_id: id };
  const { input_pico_per_token: input, cached_input_pico_per_token: cached,
    output_pico_per_token: output, max_output_tokens: cap, notes } = value;
  if (![input, cached, output, cap].every(n => Number.isSafeInteger(n) && n > 0) || cap > context)
    throw Error("Use positive whole numbers and keep output within the context window.");
  const hold = BigInt(context) * BigInt(Math.max(input, cached)) + BigInt(cap) * BigInt(output);
  if (hold > 9223372036854775807n) throw Error("Reservation exceeds the ledger limit.");
  if (typeof notes !== "string" || !/^[ -~]{1,500}$/.test(notes) || !notes.trim()) throw Error("Provide a short ASCII pricing source.");
  return { id, model, input_pico_per_token: input, cached_input_pico_per_token: cached,
    output_pico_per_token: output, max_output_tokens: cap, notes };
}
