/** Shared by discovery and Set-of-Mark resolution so their hints remain compatible. */
export function inferIconKind(svgMarkup: string | null, text: string): string {
  if (svgMarkup !== null) {
    const svg = svgMarkup.toLowerCase();
    if (svg.includes("m8 3v10") || (svg.includes("3v10") && svg.includes("8h10"))) return "plus";
    if (svg.includes("m5 3l6 5-6 5") || svg.includes("chevron")) return "chevron";
    if (svg.includes("2.5-.5") || svg.includes("7.5")) return "edit";
    if (svg.includes("v2.5h4") || svg.includes("9.5h4.8")) return "delete";
    return "svg_icon";
  }
  if (/^[+＋]$/u.test(text)) return "plus";
  if (/^[›»▶▸▾⌄❯>]$/u.test(text)) return "chevron";
  if (/^[✎✏]️?$/u.test(text)) return "edit";
  if (/^🗑️?$/u.test(text)) return "delete";
  return /[\p{L}\p{N}]/u.test(text) ? "none" : "symbol_icon";
}
