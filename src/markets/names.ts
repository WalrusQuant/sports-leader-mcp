/**
 * Fighter, golfer, and club name matching. Combat sports and golf do not share
 * team abbreviations across ESPN, Kalshi, and Polymarket, so identity is the
 * person or club name.
 */

export function foldName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ł/g, "l")
    .replace(/[''`´]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const DRAW_LABELS = new Set(["draw", "no contest", "draw no contest", "draw/no contest", "nc"]);

export function isDrawLabel(value: string): boolean {
  const folded = foldName(value).replace(/\//g, " ");
  return DRAW_LABELS.has(folded) || folded === "draw no contest" || /\bdraw\b/.test(folded) && /\bno contest\b/.test(folded);
}

/** Last token, used when a one-word query is a surname. */
export function lastName(value: string): string {
  const parts = foldName(value).split(" ").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/**
 * True when `query` names this person or club.
 * Exact folded names match. A surname matches when it is at least 3 letters
 * and is a whole token. A phrase matches on a word boundary.
 */
export function personHits(name: string, query: string): boolean {
  const n = foldName(name);
  const q = foldName(query);
  if (!n || !q) return false;
  if (n === q) return true;
  const nParts = n.split(" ");
  const qParts = q.split(" ");
  if (qParts.length === 1) {
    if (q.length < 3) return nParts.includes(q);
    return nParts.includes(q);
  }
  if (n.startsWith(`${q} `) || n.endsWith(` ${q}`) || n.includes(` ${q} `)) return true;
  return qParts.every((part) => nParts.includes(part));
}

export function anyPersonHits(names: Array<string | undefined | null>, query: string): boolean {
  return names.some((name) => (name ? personHits(name, query) : false));
}

/** Split "A vs B" / "A vs. B" titles into two sides. */
export function splitVersus(title: string): { left: string; right: string } | null {
  const match = title.split(/\s+vs\.?\s+/i);
  if (match.length !== 2) return null;
  const left = match[0]?.replace(/^(?:boxing|tgl|ufc|mma):\s*/i, "").trim() ?? "";
  const right = match[1]?.replace(/\s+\(.*\)$/, "").trim() ?? "";
  if (!left || !right) return null;
  return { left, right };
}
