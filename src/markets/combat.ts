/**
 * Boxing and MMA market shaping. Fights are matched on fighter names.
 * Draw and no-contest stay as their own outcomes.
 */

import { dollarPrice, easternDate, kalshiOutcomeCode, lineFromTitle, parseFightEventTicker } from "./parse.js";
import { anyPersonHits, foldName, isDrawLabel, splitVersus } from "./names.js";

export interface FightSide {
  code: string;
  name: string;
}

export interface FightMarket {
  ticker: string;
  outcome: string;
  title: string;
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  last: number | null;
  line: number | null;
  priceSource: "dollars";
  book?: unknown;
}

export interface FightEvent {
  eventTicker: string;
  scheduledDate: string | null;
  away: FightSide | null;
  home: FightSide | null;
  fighters: FightSide[];
  draw: boolean;
  markets: FightMarket[];
}

const PROP_SUFFIX = /^(DRAW|NC|YES|NO|Y|N|DIST|SUB|DEC|KOTKODQ|KO|TKO)$/i;
const WINNER_FIGHT_SERIES = new Set(["KXBOXING", "KXUFCFIGHT", "KXMMAFIGHT"]);

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function fighterCode(suffix: string, series?: string): string | null {
  const raw = suffix.trim().toUpperCase();
  if (!raw || PROP_SUFFIX.test(raw) || /^\d+$/.test(raw)) return null;
  const head = raw.split("-")[0] ?? raw;
  if (PROP_SUFFIX.test(head) || /^\d+$/.test(head)) return null;
  const vic = head.match(/^([A-Z]+?)R\d/);
  if (vic?.[1]) return vic[1];
  // Winner codes can end in KO/TKO/SUB/DEC (KAMOKO). Strip those only on prop series.
  if (series && !WINNER_FIGHT_SERIES.has(series)) {
    const method = head.match(/^([A-Z]+?)(SUB|DEC|KOTKODQ|KO|TKO)$/);
    if (method?.[1] && method[1].length >= 2) return method[1];
  }
  if (/^[A-Z]{2,}$/.test(head)) return head;
  return null;
}

function fighterName(row: Record<string, unknown>): string | null {
  const sub = typeof row.yes_sub_title === "string" ? row.yes_sub_title.trim() : "";
  const title = typeof row.title === "string" ? row.title.trim() : "";
  const text = sub || title;
  if (!text || isDrawLabel(text)) return null;
  const cut = text
    .replace(/\?$/, "")
    .replace(/\s+wins by\b.*$/i, "")
    .replace(/\s+wins$/i, "")
    .replace(/\s+by\s+(KO|TKO|DQ|submission|decision).*$/i, "")
    .replace(/\s+to win in rounds?\b.*$/i, "")
    .trim();
  if (!cut || /^fight\b/i.test(cut) || /^over\b/i.test(cut)) return null;
  return cut;
}

function splitBlob(blob: string, codes: string[]): { left: string; right: string } | null {
  const ordered = [...new Set(codes.map((code) => code.toUpperCase()))].sort((a, b) => b.length - a.length || a.localeCompare(b));
  for (const left of ordered) {
    if (!blob.startsWith(left)) continue;
    const right = blob.slice(left.length);
    if (right && ordered.includes(right) && right !== left) return { left, right };
  }
  return null;
}

export function buildFightEvents(rows: Record<string, unknown>[], seedCodes: string[] = []): FightEvent[] {
  const grouped = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const eventTicker = String(row.event_ticker ?? "");
    if (!eventTicker) continue;
    const list = grouped.get(eventTicker) ?? [];
    list.push(row);
    grouped.set(eventTicker, list);
  }
  const events: FightEvent[] = [];
  for (const [eventTicker, group] of grouped) {
    const parsed = parseFightEventTicker(eventTicker);
    const codes = new Set(seedCodes.map((code) => code.toUpperCase()));
    const names = new Map<string, string>();
    let draw = false;
    const markets: FightMarket[] = group.map((row) => {
      const ticker = String(row.ticker ?? "");
      const outcome = kalshiOutcomeCode(eventTicker, ticker);
      const title = String(row.title ?? row.yes_sub_title ?? "");
      if (isDrawLabel(outcome) || isDrawLabel(String(row.yes_sub_title ?? "")) || isDrawLabel(title)) draw = true;
      const code = fighterCode(outcome, parsed?.series);
      if (code) {
        codes.add(code);
        const name = fighterName(row);
        if (name) names.set(code, name);
      }
      return {
        ticker,
        outcome,
        title,
        yesBid: dollarPrice(row.yes_bid_dollars),
        yesAsk: dollarPrice(row.yes_ask_dollars),
        noBid: dollarPrice(row.no_bid_dollars),
        noAsk: dollarPrice(row.no_ask_dollars),
        last: dollarPrice(row.last_price_dollars),
        line: lineFromTitle(title) ?? roundLine(title, outcome),
        priceSource: "dollars" as const,
      };
    });
    const split = parsed ? splitBlob(parsed.blob, [...codes]) : null;
    const side = (code: string | undefined): FightSide | null =>
      code ? { code, name: names.get(code) ?? code } : null;
    const away = side(split?.left);
    const home = side(split?.right);
    const fighters = [away, home].filter((item): item is FightSide => item !== null);
    events.push({
      eventTicker,
      scheduledDate: parsed?.scheduledDate ?? null,
      away,
      home,
      fighters,
      draw,
      markets,
    });
  }
  events.sort((a, b) => (a.scheduledDate ?? "").localeCompare(b.scheduledDate ?? "") || a.eventTicker.localeCompare(b.eventTicker));
  return events;
}

function roundLine(title: string, outcome: string): number | null {
  const fromOutcome = outcome.match(/^(\d+(?:\.\d+)?)$/);
  if (fromOutcome?.[1]) return Number(fromOutcome[1]);
  const before = title.match(/before round\s+(\d+(?:\.\d+)?)/i);
  if (before?.[1]) return Number(before[1]);
  return null;
}

export function fightHits(
  event: {
    fighters?: FightSide[];
    away?: FightSide | null;
    home?: FightSide | null;
    title?: string;
    markets?: Array<{ title?: string; outcome?: string }>;
  },
  query: string,
): boolean {
  const names = [
    ...(event.fighters ?? []).flatMap((side) => [side.name, side.code]),
    event.away?.name,
    event.away?.code,
    event.home?.name,
    event.home?.code,
    event.title,
    ...(event.markets ?? []).flatMap((market) => [market.title, market.outcome]),
  ];
  return anyPersonHits(names, query);
}

export function fightPairMatch(
  left: Array<string | undefined | null>,
  right: Array<string | undefined | null>,
  a: string,
  b: string,
): "same" | "swapped" | null {
  const same = anyPersonHits(left, a) && anyPersonHits(right, b);
  const swapped = anyPersonHits(left, b) && anyPersonHits(right, a);
  if (same) return "same";
  if (swapped) return "swapped";
  return null;
}

export function namesFromGammaTeams(teams: Array<{ name?: string; alias?: string; abbreviation?: string; ordering?: string }> | undefined): {
  away: string;
  home: string;
} | null {
  const list = teams ?? [];
  const away = list.find((team) => team.ordering === "away") ?? list[0];
  const home = list.find((team) => team.ordering === "home") ?? list[1];
  const awayName = away?.name || away?.alias || "";
  const homeName = home?.name || home?.alias || "";
  if (!awayName || !homeName) return null;
  return { away: awayName, home: homeName };
}

export function namesFromTitle(title: string): { left: string; right: string } | null {
  return splitVersus(title.replace(/^(?:boxing|tgl|ufc|mma):\s*/i, "").replace(/^ufc\s+\d+:\s*/i, ""));
}

export function isGammaFightSlug(sport: string, slug: string | undefined): boolean {
  if (!slug) return false;
  return new RegExp(`^${sport.toLowerCase()}-[a-z0-9]+-[a-z0-9]+-\\d{4}-\\d{2}-\\d{2}$`).test(slug);
}

export function isUsFightEvent(event: Record<string, unknown>): boolean {
  const slug = String(event.slug ?? "");
  if (/champ|nextopp|futures/i.test(slug)) return false;
  const markets = Array.isArray(event.markets) ? event.markets.map(asRecord) : [];
  return markets.some((market) => {
    const marketSlug = String(market.slug ?? "");
    const type = String(market.sportsMarketType ?? market.marketType ?? "");
    return marketSlug.startsWith("aec-") || type === "moneyline" || type.endsWith("_match_winner") || type === "boxing_match_winner";
  });
}

export function usFightNames(event: Record<string, unknown>): string[] {
  const title = String(event.title ?? "");
  const split = namesFromTitle(title);
  if (split) return [split.left, split.right];
  const markets = Array.isArray(event.markets) ? event.markets.map(asRecord) : [];
  const outcomes = markets[0]?.outcomes;
  if (typeof outcomes === "string") {
    try {
      const parsed = JSON.parse(outcomes) as unknown;
      if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    } catch {
      return [];
    }
  }
  return [];
}

export function slugDate(slug: string | undefined | null): string | null {
  const match = String(slug ?? "").match(/(\d{4}-\d{2}-\d{2})$/);
  return match?.[1] ?? null;
}

export function usEventDate(event: Record<string, unknown>): string | null {
  const start = typeof event.startDate === "string" ? event.startDate : "";
  if (start) return start.slice(0, 10);
  return slugDate(String(event.slug ?? ""));
}

/** Eastern calendar date of the fight start, or the slug date when no start time exists. */
export function gammaFightOnDate(
  event: { eventDate?: string | null; startTime?: string | null; slug?: string },
  date: string,
): boolean {
  if (event.startTime) return easternDate(event.startTime) === date;
  if (event.eventDate) return event.eventDate === date;
  return slugDate(event.slug) === date;
}

export function usFightOnDate(event: Record<string, unknown>, date: string): boolean {
  const start = typeof event.startDate === "string" ? event.startDate : "";
  if (start) return easternDate(start) === date;
  const markets = Array.isArray(event.markets) ? event.markets.map(asRecord) : [];
  const gameStart = markets.map((market) => market.gameStartTime).find((value) => typeof value === "string" && value);
  if (typeof gameStart === "string" && gameStart) return easternDate(gameStart) === date;
  return slugDate(String(event.slug ?? "")) === date;
}

export function datesNear(a: string | null | undefined, b: string | null | undefined, days = 1): boolean {
  if (!a || !b) return false;
  const da = Date.parse(`${a}T00:00:00Z`);
  const db = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(da) || !Number.isFinite(db)) return a === b;
  return Math.abs(da - db) <= days * 24 * 60 * 60 * 1000;
}

export function foldedIncludes(haystack: string, needle: string): boolean {
  return foldName(haystack).includes(foldName(needle));
}
