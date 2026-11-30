/** Only these six product-owned SVGs may be used as built-in avatars. */
export const PRESET_AVATARS = ["◐", "◑", "◒", "◓", "✦", "❖"];
export function presetAvatar(glyph: string) {
  const index = PRESET_AVATARS.indexOf(glyph);
  if (index < 0) throw new Error("Unknown avatar preset");
  return `/assets/avatars/preset-${index + 1}.svg`;
}
export function presetSvg(glyph: string) {
  if (!PRESET_AVATARS.includes(glyph)) throw new Error("Unknown avatar preset");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5b4a9e"/><stop offset="1" stop-color="#e67e50"/></linearGradient></defs><rect width="96" height="96" rx="48" fill="url(#g)"/><text x="48" y="64" font-size="46" text-anchor="middle" fill="#fff" font-family="sans-serif">${glyph}</text></svg>`;
  return svg;
}
/** Accept exact older built-in encodings, never arbitrary SVG data. */
export function canonicalPreset(value: string): string | undefined {
  for (const glyph of PRESET_AVATARS) {
    const path = presetAvatar(glyph);
    if (value === path || value === "data:image/svg+xml;base64," + btoa(String.fromCharCode(...new TextEncoder().encode(presetSvg(glyph))))) return path;
  }
}
