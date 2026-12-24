/**
 * Golf outright, head-to-head, and TGL match shaping.
 * LIV events are dropped by slug, title, series, and Polymarket US image.
 */

import { dollarPrice, kalshiOutcomeCode, parseFightEventTicker, parseGolfEventTicker } from "./parse.js";
import { anyPersonHits, foldName, splitVersus } from "./names.js";

export interface GolfSide {
  code: string;
  name: string;
}

export interface GolfMarket {
  ticker: string;
  outcome: string;
  title: string;
  name: string;
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  last: number | null;
  line: number | null;
  priceSource: "dollars";
  book?: unknown;
}

export interface GolfEvent {
  eventTicker: string;
  scheduledDate: string | null;
  tournament: string | null;
  away: GolfSide | null;
  home: GolfSide | null;
  markets: GolfMarket[];
}

export function isLivText(value: string | undefined | null): boolean {
  const text = foldName(value ?? "");
  return text === "liv" || text.startsWith("liv ") || text.includes(" liv ") || /\bliv golf\b/.test(text);
}

export function isLivSport(sport: { sport?: string; image?: string; series?: string }): boolean {
  const code = (sport.sport ?? "").toLowerCase();
  const image = (sport.image ?? "").toLowerCase();
  return code === "liv" || image.includes("/liv.") || image.includes("liv.png") || sport.series === "271" || sport.series === "202";
}

export interface GolfTourHint {
  sport?: string;
  image?: string;
  slug?: string;
  series?: string;
  title?: string;
  tags?: unknown;
}

function tagSlugs(tags: unknown): string[] {
  if (!Array.isArray(tags)) {
    const text = String(tags ?? "").toLowerCase();
    return text ? text.split(/[,\s]+/).filter(Boolean) : [];
  }
  return tags.flatMap((tag) => {
    if (typeof tag === "string") return [tag.toLowerCase()];
    if (tag && typeof tag === "object") {
      const row = tag as { slug?: unknown; label?: unknown; id?: unknown };
      return [row.slug, row.label, row.id].filter((value) => value != null).map((value) => String(value).toLowerCase());
    }
    return [];
  });
}

function hasTag(hint: GolfTourHint, slug: string): boolean {
  return tagSlugs(hint.tags).includes(slug);
}

/** PGA, LPGA, DP World Tour, or TGL. Empty images still count when the slug or golf tag says so. LIV is null. */
export function golfTourOf(sport: GolfTourHint): "pga" | "lpga" | "dp-world-tour" | "tgl" | null {
  if (isLivSport(sport) || isLivText(sport.slug) || isLivText(sport.title) || isLivText(sport.sport) || hasTag(sport, "liv")) return null;
  const code = (sport.sport ?? "").toLowerCase();
  const image = (sport.image ?? "").toLowerCase();
  const slug = (sport.slug ?? "").toLowerCase();
  const series = (sport.series ?? "").toLowerCase();
  if (code === "tgl" || slug.startsWith("tgl-") || series.startsWith("tgl") || hasTag(sport, "tgl")) return "tgl";
  if (code === "lpga" || image.includes("lpga") || slug.startsWith("lpga-") || hasTag(sport, "lpga")) return "lpga";
  if (image.includes("dpwt") || code === "dpwt" || slug.startsWith("dpwt-") || slug.startsWith("dp-world") || hasTag(sport, "dpwt") || hasTag(sport, "dp-world-tour")) {
    return "dp-world-tour";
  }
  if (image.includes("golf") || code === "pga" || slug.startsWith("pga-") || hasTag(sport, "pga") || hasTag(sport, "golf") || hasTag(sport, "20") || hasTag(sport, "100219")) {
    return "pga";
  }
  return null;
}

export function golfEventTour(event: Record<string, unknown>): "pga" | "lpga" | "dp-world-tour" | "tgl" | null {
  return golfTourOf({
    sport: String(event.seriesSlug ?? event.sport ?? ""),
    slug: String(event.slug ?? ""),
    series: String(event.seriesSlug ?? event.series ?? ""),
    title: String(event.title ?? ""),
    tags: event.tags,
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function buildGolfEvents(rows: Record<string, unknown>[]): GolfEvent[] {
  const grouped = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const eventTicker = String(row.event_ticker ?? "");
    if (!eventTicker || isLivText(eventTicker) || isLivText(String(row.title ?? ""))) continue;
    const list = grouped.get(eventTicker) ?? [];
    list.push(row);
    grouped.set(eventTicker, list);
  }
  const events: GolfEvent[] = [];
  for (const [eventTicker, group] of grouped) {
    const dated = parseFightEventTicker(eventTicker);
    const outright = parseGolfEventTicker(eventTicker);
    const markets: GolfMarket[] = group.map((row) => {
      const ticker = String(row.ticker ?? "");
      const title = String(row.title ?? row.yes_sub_title ?? "");
      const name = String(row.yes_sub_title ?? title);
      return {
        ticker,
        outcome: kalshiOutcomeCode(eventTicker, ticker),
        title,
        name,
        yesBid: dollarPrice(row.yes_bid_dollars),
        yesAsk: dollarPrice(row.yes_ask_dollars),
        noBid: dollarPrice(row.no_bid_dollars),
        noAsk: dollarPrice(row.no_ask_dollars),
        last: dollarPrice(row.last_price_dollars),
        line: null,
        priceSource: "dollars" as const,
      };
    });
    const codes = markets.map((market) => market.outcome).filter((code) => /^[A-Z]{2,}$/.test(code));
    let away: GolfSide | null = null;
    let home: GolfSide | null = null;
    if (dated && codes.length >= 2) {
      const split = splitCodes(dated.blob, codes);
      if (split) {
        away = sideFor(markets, split.left);
        home = sideFor(markets, split.right);
      }
    }
    const title = String(group[0]?.title ?? "");
    const tournament = title.includes(":") ? title.split(":")[0]!.trim() : outright?.tournament ?? null;
    events.push({
      eventTicker,
      scheduledDate: dated?.scheduledDate ?? null,
      tournament,
      away,
      home,
      markets,
    });
  }
  events.sort((a, b) => (a.scheduledDate ?? "").localeCompare(b.scheduledDate ?? "") || a.eventTicker.localeCompare(b.eventTicker));
  return events;
}

function sideFor(markets: GolfMarket[], code: string): GolfSide {
  const row = markets.find((market) => market.outcome === code);
  return { code, name: row?.name ?? code };
}

function splitCodes(blob: string, codes: string[]): { left: string; right: string } | null {
  const ordered = [...new Set(codes)].sort((a, b) => b.length - a.length || a.localeCompare(b));
  for (const left of ordered) {
    if (!blob.startsWith(left)) continue;
    const right = blob.slice(left.length);
    if (right && ordered.includes(right)) return { left, right };
  }
  return null;
}

export function golfHits(event: GolfEvent, query: string): boolean {
  if (anyPersonHits([event.tournament, event.away?.name, event.home?.name, event.away?.code, event.home?.code], query)) return true;
  return event.markets.some((market) => anyPersonHits([market.name, market.title, market.outcome], query));
}

export function golfSlugKind(slug: string): string {
  const text = slug.toLowerCase();
  if (text.includes("top5") || text.includes("top-5") || text.includes("top 5")) return "top5";
  if (text.includes("top10") || text.includes("top-10") || text.includes("top 10")) return "top10";
  if (text.includes("top20") || text.includes("top-20") || text.includes("top 20")) return "top20";
  if (text.includes("top40") || text.includes("top-40") || text.includes("top 40")) return "top40";
  if (text.includes("make-the-cut") || text.includes("make-cut") || text.includes("makecut") || text.includes("make the cut")) {
    return "make_cut";
  }
  if (text.includes("round-leader") || text.includes("round1leader") || text.includes("first-round-leader") || text.includes("round leader")) {
    return "round_leader";
  }
  if (text.includes("h2h") || text.includes("head-to-head") || text.includes("head to head")) return "h2h";
  if (text.includes("3-ball") || text.includes("3ball") || text.includes("3 ball")) return "3ball";
  if (text.includes("winner") || text.includes("champion")) return "winner";
  return "other";
}

/** Polymarket US golf kind from slug, title, and the `-w` winner suffix. */
export function usGolfKind(event: { slug?: unknown; title?: unknown }): string {
  const slug = String(event.slug ?? "");
  const title = String(event.title ?? "");
  const fromSlug = golfSlugKind(slug);
  if (fromSlug !== "other") return fromSlug;
  const fromTitle = golfSlugKind(title);
  if (fromTitle !== "other") return fromTitle;
  if (slug.toLowerCase().endsWith("-w")) return "winner";
  return "other";
}

export function gammaGolfCurrent(
  event: { eventDate?: string | null; startTime?: string | null; closed?: boolean; slug?: string; title?: string },
  now: Date,
): boolean {
  if (event.closed === true) return false;
  if (isLivText(event.slug) || isLivText(event.title)) return false;
  const stamp = event.startTime ?? (event.eventDate ? `${event.eventDate}T00:00:00Z` : "");
  if (!stamp) return true;
  const start = new Date(stamp).getTime();
  if (!Number.isFinite(start)) return false;
  return start >= now.getTime() - 5 * 24 * 60 * 60 * 1000;
}

export function usGolfNames(event: Record<string, unknown>): string[] {
  const markets = Array.isArray(event.markets) ? event.markets.map(asRecord) : [];
  return markets.map((market) => String(market.title ?? market.titleShort ?? "")).filter(Boolean);
}

export function tglNames(event: Record<string, unknown>): { left: string; right: string } | null {
  return splitVersus(String(event.title ?? ""));
}
