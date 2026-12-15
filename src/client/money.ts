export const escapeText = (value: unknown) =>
  String(value ?? "Unavailable")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const unit = 1_000_000_000_000n;
export function usd(value: string | null | undefined, prefix = "$") {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) return "Unavailable";
  const raw = BigInt(value);
  const amount = raw < 0n ? -raw : raw;
  const fraction = (amount % unit)
    .toString()
    .padStart(12, "0")
    .replace(/0+$/, "")
    .padEnd(2, "0");
  return (raw < 0n ? "−" : "") + prefix + amount / unit + "." + fraction;
}

export function paidVariance(retail: string | null, cost: string | null) {
  return retail == null || cost == null
    ? null
    : String(BigInt(retail) - 2n * BigInt(cost));
}

// All arithmetic stays in integer pico-USD. Paid calls retain their settled tariff.
export function standardPrice(cost: string | null | undefined, paid = "0") {
  if (cost == null || !/^\d+$/.test(cost) || !/^\d+$/.test(paid)) return null;
  return String(BigInt(paid) + 2n * BigInt(cost));
}
