/**
 * Golf, TGL, boxing, and MMA listings. These leagues match on names.
 * Boxing and PFL have no ESPN fight feed, so get_market_odds lists by date
 * and fighter instead of an ESPN event id.
 */

import { BASE } from "../endpoints.js";
import { UpstreamError, fetchJson } from "../client.js";
import { fetchScoreboard } from "../tools/scoreboard.js";
import {
  type LeagueMarketConfig,
  kalshiSeriesFor,
  leagueKind,
} from "./aliases.js";
import { marketFetch } from "./http.js";
import {
  clobTopOfBook,
  decodeGammaStringList,
  dollarPrice,
  easternDate,
  gammaEventIsCurrent,
  gammaEventOnDate,
  isoDate,
  kalshiTopOfBook,
  oddsVenues,
  polymarketVenues,
  utcDate,
  type OddsVenueChoice,
  type PolymarketVenueChoice,
} from "./parse.js";
import { anyPersonHits, personHits } from "./names.js";
import {
  buildFightEvents,
  datesNear,
  fightHits,
  fightPairMatch,
  gammaFightOnDate,
  isGammaFightSlug,
  isUsFightEvent,
  namesFromGammaTeams,
  namesFromTitle,
  usEventDate,
  usFightNames,
  usFightOnDate,
  type FightEvent,
} from "./combat.js";
import {
  buildGolfEvents,
  gammaGolfCurrent,
  golfEventTour,
  golfHits,
  golfSlugKind,
  golfTourOf,
  isLivText,
  tglNames,
  usGolfKind,
  usGolfNames,
  type GolfEvent,
} from "./golf.js";

const KALSHI_ORIGIN = "https://api.elections.kalshi.com/trade-api/v2";
const GAMMA_ORIGIN = "https://gamma-api.polymarket.com";
const CLOB_ORIGIN = "https://clob.polymarket.com";
const US_ORIGIN = "https://gateway.polymarket.us/v1";

export const FIELD_PRICES_NOTE =
  "Venues are listed separately and are never averaged. Kalshi prices are the *_dollars fields (0 to 1). " +
  "Polymarket global prices are gamma_outcome_prices unless includeBook requested the CLOB book (clob_book). " +
  "Polymarket US prices are the keyless best bid/offer. A missing venue is status \"no market found\".";

type VenueResult = Record<string, unknown>;

interface GammaTeam {
  abbreviation?: string;
  alias?: string;
  name?: string;
  ordering?: string;
}

interface GammaEvent {
  slug?: string;
  title?: string;
  eventDate?: string | null;
  startTime?: string | null;
  usId?: string | null;
  closed?: boolean;
  teams?: GammaTeam[] | null;
  markets?: unknown[];
}

interface EspnFight {
  eventId: string;
  cardId: string;
  name: string;
  startUtc: string;
  easternDate: string;
  away: { id: string | null; name: string };
  home: { id: string | null; name: string };
}

function errorText(err: unknown): string {
  if (err instanceof UpstreamError) return `Upstream error ${err.status} from ${err.url}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

function unavailable(venue: string, err: unknown): VenueResult {
  return { venue, status: "error", matchedBy: null, error: errorText(err) };
}

function noneFound(venue: string): VenueResult {
  return { venue, status: "no market found", matchedBy: null };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asList(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.map(asRecord);
  const record = asRecord(value);
  if (Array.isArray(record.events)) return record.events.map(asRecord);
  if (Array.isArray(record.markets)) return record.markets.map(asRecord);
  if (Array.isArray(record.sports)) return record.sports.map(asRecord);
  if (Object.keys(record).length) return [record];
  return [];
}

async function fetchKalshiMarkets(series: string): Promise<Record<string, unknown>[]> {
  const markets: Record<string, unknown>[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const url = new URL(`${KALSHI_ORIGIN}/markets`);
    url.searchParams.set("series_ticker", series);
    url.searchParams.set("status", "open");
    url.searchParams.set("limit", "200");
    if (cursor) url.searchParams.set("cursor", cursor);
    const data = asRecord(await marketFetch(url.toString()));
    const batch = Array.isArray(data.markets) ? data.markets.map(asRecord) : [];
    markets.push(...batch);
    cursor = typeof data.cursor === "string" ? data.cursor : "";
    if (!cursor || batch.length === 0) break;
  }
  return markets;
}

async function attachBooks(markets: Array<{ ticker: string; book?: unknown }>): Promise<void> {
  await Promise.all(
    markets.map(async (market) => {
      try {
        const book = await marketFetch(`${KALSHI_ORIGIN}/markets/${encodeURIComponent(market.ticker)}/orderbook`);
        market.book = kalshiTopOfBook(book);
      } catch (err) {
        market.book = { priceSource: "orderbook", error: errorText(err) };
      }
    }),
  );
}

function kalshiMarketKey(league: LeagueMarketConfig, requested?: string): string {
  const kind = leagueKind(league);
  const value = (requested ?? "winner").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!requested || value === "winner" || value === "moneyline" || value === "ml") return "winner";
  if (kind === "golf") {
    if (value === "h2h") return "h2h";
    if (value === "3ball" || value === "3_ball") return "3ball";
    if (value === "top5" || value === "top_5") return "top5";
    if (value === "top10" || value === "top_10") return "top10";
    if (value === "top20" || value === "top_20") return "top20";
    if (value === "top40" || value === "top_40") return "top40";
    if (value === "make_cut" || value === "cut") return "make_cut";
    if (value === "round_leader" || value === "round_leaders") return "round_leader";
  }
  if (kind === "fight") {
    if (value === "method_of_victory" || value === "mov") return "method_of_victory";
    if (value === "method_of_finish" || value === "mof") return "method_of_finish";
    if (value === "go_the_distance" || value === "distance") return "go_the_distance";
    if (value === "rounds" || value === "total" || value === "totals") return "rounds";
    if (value === "round_of_victory" || value === "vicround") return "round_of_victory";
  }
  if (kind === "tgl") return "winner";
  return value;
}

export async function getFieldKalshiMarkets(args: {
  league: LeagueMarketConfig;
  date?: string;
  team?: string;
  market?: string;
  includeBook?: boolean;
}): Promise<Record<string, unknown>> {
  const market = kalshiMarketKey(args.league, args.market);
  const fetchedAt = new Date().toISOString();
  const seriesList = kalshiSeriesFor(args.league, market);
  if (!seriesList.length) {
    return {
      league: args.league.league,
      market,
      fetchedAt,
      averaged: false,
      note: `No Kalshi ${market} series is configured for ${args.league.league}.`,
      pricesNote: FIELD_PRICES_NOTE,
      events: [],
    };
  }
  const rows = (await Promise.all(seriesList.map((series) => fetchKalshiMarkets(series)))).flat();
  const kind = leagueKind(args.league);
  const date = args.date ? isoDate(args.date) : undefined;
  if (kind === "fight") {
    let seed: string[] = [];
    if (market !== "winner" && args.league.kalshi.winner) {
      try {
        seed = buildFightEvents(await fetchKalshiMarkets(args.league.kalshi.winner)).flatMap((event) =>
          event.fighters.map((side) => side.code),
        );
      } catch {
        seed = [];
      }
    }
    const events = buildFightEvents(rows, seed).filter((event) => {
      if (date && event.scheduledDate !== date) return false;
      if (args.team && !fightHits(event, args.team)) return false;
      return true;
    });
    if (args.includeBook) await attachBooks(events.flatMap((event) => event.markets));
    return { league: args.league.league, market, fetchedAt, averaged: false, pricesNote: FIELD_PRICES_NOTE, events };
  }
  const events = buildGolfEvents(rows).flatMap((event) => {
    if (date && event.scheduledDate && event.scheduledDate !== date) return [];
    if (!args.team) return [event];
    if (!golfHits(event, args.team)) return [];
    if (personHits(event.tournament ?? "", args.team)) return [event];
    const markets = event.markets.filter((market) => anyPersonHits([market.name, market.title, market.outcome], args.team ?? ""));
    return markets.length ? [{ ...event, markets }] : [];
  });
  if (args.includeBook) await attachBooks(events.flatMap((event) => event.markets));
  return { league: args.league.league, market, fetchedAt, averaged: false, pricesNote: FIELD_PRICES_NOTE, events };
}

async function fetchGammaEvents(seriesId: string, tagId?: string): Promise<GammaEvent[]> {
  if (!seriesId && !tagId) return [];
  const events: GammaEvent[] = [];
  for (let page = 0; page < 4; page++) {
    const url = new URL(`${GAMMA_ORIGIN}/events`);
    if (seriesId) url.searchParams.set("series_id", seriesId);
    else if (tagId) url.searchParams.set("tag_id", tagId);
    url.searchParams.set("active", "true");
    url.searchParams.set("closed", "false");
    url.searchParams.set("limit", "100");
    url.searchParams.set("include_markets", "false");
    url.searchParams.set("offset", String(page * 100));
    const batch = asList(await marketFetch(url.toString())) as GammaEvent[];
    events.push(...batch);
    if (batch.length < 100) break;
  }
  return events;
}

async function fetchGammaLeagueEvents(league: LeagueMarketConfig): Promise<GammaEvent[]> {
  if (league.gammaSeriesId) return fetchGammaEvents(league.gammaSeriesId);
  if (!league.gammaTagId) return [];
  const events = await fetchGammaEvents("", league.gammaTagId);
  if (leagueKind(league) !== "tgl") return events;
  return events.filter((event) => String(event.slug ?? "").toLowerCase().startsWith("tgl-") && !isLivText(event.slug) && !isLivText(event.title));
}

async function gammaEventDetail(slug: string): Promise<GammaEvent> {
  return asRecord(await marketFetch(`${GAMMA_ORIGIN}/events/slug/${encodeURIComponent(slug)}`)) as GammaEvent;
}

function compactGammaMarket(market: Record<string, unknown>, bookByToken: Map<string, ReturnType<typeof clobTopOfBook>>): Record<string, unknown> {
  const names = decodeGammaStringList(market.outcomes);
  const tokenIds = decodeGammaStringList(market.clobTokenIds);
  const prices = decodeGammaStringList(market.outcomePrices);
  const outcomes = names.map((name, index) => {
    const tokenId = tokenIds[index] ?? null;
    const book = tokenId ? bookByToken.get(tokenId) : undefined;
    if (book) {
      return { name, tokenId, gammaPrice: dollarPrice(prices[index]), bid: book.bid, ask: book.ask, mid: book.mid, priceSource: "clob_book" as const };
    }
    return { name, tokenId, price: dollarPrice(prices[index]), priceSource: "gamma_outcome_prices" as const };
  });
  return {
    slug: market.slug ?? null,
    question: market.question ?? null,
    sportsMarketType: market.sportsMarketType ?? null,
    groupItemTitle: market.groupItemTitle ?? null,
    line: typeof market.line === "number" ? market.line : null,
    outcomes,
    priceSource: bookByToken.size ? "clob_book" : "gamma_outcome_prices",
  };
}

async function booksFor(tokenIds: string[]): Promise<Map<string, ReturnType<typeof clobTopOfBook>>> {
  const map = new Map<string, ReturnType<typeof clobTopOfBook>>();
  const unique = [...new Set(tokenIds.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    const data = await marketFetch(`${CLOB_ORIGIN}/books`, {
      method: "POST",
      body: JSON.stringify(chunk.map((token_id) => ({ token_id }))),
    });
    const rows = Array.isArray(data) ? data : [];
    for (const row of rows) {
      const id = String(asRecord(row).asset_id ?? "");
      if (id) map.set(id, clobTopOfBook(row));
    }
  }
  return map;
}

function gammaMarketWanted(league: LeagueMarketConfig, market: Record<string, unknown>, wanted: string): boolean {
  if (market.closed === true) return false;
  const type = String(market.sportsMarketType ?? "");
  const kind = leagueKind(league);
  if (kind === "golf") return true;
  if (wanted === "winner" || wanted === "moneyline") return type === "moneyline" || type === "";
  if (wanted === "rounds" || wanted === "total") return type === "totals";
  if (wanted === "method_of_victory") return type === "ufc_method_of_victory";
  if (wanted === "method_of_finish") return type === "ufc_method_of_finish";
  if (wanted === "go_the_distance") return type === "ufc_go_the_distance";
  if (wanted === "round_of_victory") return type === "ufc_round_of_victory";
  return type === wanted;
}

async function marketsForGamma(event: GammaEvent, league: LeagueMarketConfig, wanted: string, includeBook: boolean): Promise<Record<string, unknown>[]> {
  const slug = event.slug;
  if (!slug) return [];
  const detail = event.markets?.length ? event : await gammaEventDetail(slug);
  const markets = (Array.isArray(detail.markets) ? detail.markets.map(asRecord) : []).filter((market) =>
    gammaMarketWanted(league, market, wanted),
  );
  let books = new Map<string, ReturnType<typeof clobTopOfBook>>();
  if (includeBook) books = await booksFor(markets.flatMap((market) => decodeGammaStringList(market.clobTokenIds)));
  return markets.map((market) => compactGammaMarket(market, books));
}

function publicGammaFight(event: GammaEvent, markets: Record<string, unknown>[]): Record<string, unknown> {
  const names = namesFromGammaTeams(event.teams ?? undefined) ?? namesFromTitle(event.title ?? "");
  return {
    venue: "polymarket",
    slug: event.slug ?? null,
    title: event.title ?? null,
    eventDate: event.eventDate ?? null,
    startTime: event.startTime ?? null,
    usId: event.usId ?? null,
    away: names ? { code: null, name: "away" in names ? names.away : names.left } : null,
    home: names ? { code: null, name: "home" in names ? names.home : names.right } : null,
    markets,
  };
}

function filterGammaField(events: GammaEvent[], league: LeagueMarketConfig, date: string | undefined, market: string, now: Date): GammaEvent[] {
  const kind = leagueKind(league);
  return events.filter((event) => {
    if (isLivText(event.slug) || isLivText(event.title)) return false;
    if (event.closed === true) return false;
    if (kind === "golf") {
      if (golfSlugKind(event.slug ?? "") !== market && !(market === "winner" && golfSlugKind(event.slug ?? "") === "winner")) return false;
      if (date) return gammaEventOnDate(event, date) || (event.eventDate ?? "").startsWith(date.slice(0, 7));
      return gammaGolfCurrent(event, now);
    }
    if (kind === "tgl") {
      if (!String(event.slug ?? "").toLowerCase().startsWith("tgl-")) return false;
      if (date) return gammaEventOnDate(event, date) || datesNear(event.eventDate, date) || (event.startTime ? utcDate(event.startTime) === date : false);
      return gammaGolfCurrent(event, now);
    }
    if (kind === "fight") {
      if (!isGammaFightSlug(league.gammaSport, event.slug)) return false;
      if (date) return gammaFightOnDate(event, date);
      return gammaEventIsCurrent(event, now);
    }
    return false;
  });
}

function gammaHitsTeam(event: GammaEvent, query: string): boolean {
  const names = [
    event.title,
    ...(event.teams ?? []).flatMap((team) => [team.name, team.alias, team.abbreviation]),
  ];
  return anyPersonHits(names, query);
}

async function fetchUsEvents(seriesId: string, tagSlug?: string): Promise<Record<string, unknown>[]> {
  const events: Record<string, unknown>[] = [];
  for (let page = 0; page < 6; page++) {
    const url = new URL(`${US_ORIGIN}/events`);
    if (seriesId) url.searchParams.set("series_id", seriesId);
    if (tagSlug) url.searchParams.set("tag_slug", tagSlug);
    url.searchParams.set("closed", "false");
    url.searchParams.set("limit", "100");
    url.searchParams.set("offset", String(page * 100));
    const batch = asList(await marketFetch(url.toString()));
    events.push(...batch);
    if (batch.length < 100) break;
  }
  return events;
}

async function usSports(): Promise<Record<string, unknown>[]> {
  return asList(await marketFetch(`${US_ORIGIN}/sports`));
}

function money(value: unknown): number | null {
  const record = asRecord(value);
  return dollarPrice(record.value ?? value);
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

async function usBbo(slug: string): Promise<Record<string, unknown>> {
  return asRecord(asRecord(await marketFetch(`${US_ORIGIN}/markets/${encodeURIComponent(slug)}/bbo`)).marketData);
}

function usQuote(slug: string, quote: Record<string, unknown>, longName: string | null, shortName: string | null, matchedBy: string): Record<string, unknown> {
  const bid = money(quote.bestBid);
  const ask = money(quote.bestAsk);
  const mid = bid != null && ask != null ? round4((bid + ask) / 2) : null;
  return {
    venue: "polymarket_us",
    slug,
    usId: slug.replace(/^aec-/, ""),
    priceSource: "bbo",
    matchedBy,
    long: { side: null, code: null, name: longName, bid, ask, last: money(quote.lastTradePx), current: money(quote.currentPx), mid, label: "mid", quote: money(quote.longQuote), priceSource: "bbo" },
    short: {
      side: null,
      code: null,
      name: shortName,
      bid: ask != null ? round4(1 - ask) : null,
      ask: bid != null ? round4(1 - bid) : null,
      mid: mid != null ? round4(1 - mid) : null,
      label: "mid",
      quote: money(quote.shortQuote),
      priceSource: "bbo",
    },
  };
}

function usMarketSlug(event: Record<string, unknown>): string | null {
  const markets = Array.isArray(event.markets) ? event.markets.map(asRecord) : [];
  const hit = markets.find((market) => String(market.slug ?? "").startsWith("aec-") || String(market.slug ?? "").startsWith("tec-"));
  return hit ? String(hit.slug) : null;
}

function uniqueMatchedBy(values: Array<string | undefined | null>): string {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].join("; ");
}

async function listUsGolf(league: LeagueMarketConfig): Promise<Record<string, unknown>[]> {
  const sports = await usSports();
  const wanted = league.league;
  const series = sports.filter((sport) => golfTourOf({
    sport: String(sport.sport ?? ""),
    image: String(sport.image ?? ""),
    series: String(sport.series ?? ""),
  }) === wanted);
  const events: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const take = (event: Record<string, unknown>) => {
    const slug = String(event.slug ?? "");
    if (slug && seen.has(slug)) return;
    if (slug) seen.add(slug);
    events.push(event);
  };
  for (const sport of series) {
    const id = String(sport.series ?? "");
    if (!id) continue;
    try {
      for (const event of await fetchUsEvents(id)) take(event);
    } catch (err) {
      if (!(err instanceof UpstreamError && err.status === 404)) throw err;
    }
  }
  // Some PGA series, including the 2027 Masters (`masttour`), ship with an empty image.
  // The golf tag lists those `pga-` events. LIV is dropped by tour classification.
  for (const event of await fetchUsEvents("", "golf")) {
    if (golfEventTour(event) === wanted) take(event);
  }
  return events;
}

export function golfOutcomePrice(market: Record<string, unknown>): number | null {
  const sides = Array.isArray(market.marketSides) ? market.marketSides.map(asRecord) : [];
  const yesSide = sides.find((side) => String(side.description ?? "").toLowerCase() === "yes")
    ?? sides.find((side) => side.long === true);
  if (yesSide) return money(yesSide.price ?? yesSide.quote);
  const outcomes = decodeGammaStringList(market.outcomes);
  const prices = decodeGammaStringList(market.outcomePrices);
  const yes = outcomes.findIndex((name) => name.toLowerCase() === "yes");
  const no = outcomes.findIndex((name) => name.toLowerCase() === "no");
  // US outcomePrices stay Yes-then-No even when outcomes is ["No", "Yes"].
  if (yes >= 0 && no >= 0 && outcomes[0]?.toLowerCase() === "no") return dollarPrice(prices[0]);
  if (yes >= 0) return dollarPrice(prices[yes]);
  return dollarPrice(prices[0]);
}

export async function getFieldPolymarketMarkets(args: {
  league: LeagueMarketConfig;
  date?: string;
  team?: string;
  marketType?: string;
  venue?: PolymarketVenueChoice;
  includeBook?: boolean;
}): Promise<Record<string, unknown>> {
  const kind = leagueKind(args.league);
  const market = kalshiMarketKey(args.league, args.marketType);
  const wanted = polymarketVenues(args.venue ?? "both");
  const fetchedAt = new Date().toISOString();
  const date = args.date ? isoDate(args.date) : undefined;
  const now = new Date();
  const venues: VenueResult[] = [];

  if (wanted.includes("polymarket")) {
    venues.push(await safe(async () => {
      if (!args.league.gammaSeriesId && !args.league.gammaTagId) return noneFound("polymarket");
      let events = filterGammaField(await fetchGammaLeagueEvents(args.league), args.league, date, market, now);
      if (args.team && kind !== "golf") events = events.filter((event) => gammaHitsTeam(event, args.team ?? ""));
      const built = [];
      for (const event of events) {
        const markets = await marketsForGamma(event, args.league, market, args.includeBook === true);
        const filtered = args.team && kind === "golf"
          ? markets.filter((row) => anyPersonHits([String(row.groupItemTitle ?? ""), String(row.question ?? "")], args.team ?? ""))
          : markets;
        if (args.team && kind === "golf" && !filtered.length && !foldTitle(event, args.team)) continue;
        built.push({ ...publicGammaFight(event, filtered.length ? filtered : markets), matchedBy: date ? "eventDate" : "startTime" });
      }
      if (!built.length) return noneFound("polymarket");
      return { venue: "polymarket", status: "ok", matchedBy: uniqueMatchedBy(built.map((event) => String(event.matchedBy ?? ""))), events: built };
    }, "polymarket"));
  }

  if (wanted.includes("polymarket_us")) {
    venues.push(await safe(async () => {
      if (kind === "golf") {
        let events = await listUsGolf(args.league);
        events = events.filter((event) => event.closed !== true && !isLivText(String(event.slug ?? "")) && !isLivText(String(event.title ?? "")));
        events = events.filter((event) => {
          const kindWanted = usGolfKind(event);
          if (market === "winner") return kindWanted === "winner" || kindWanted === "other";
          return kindWanted === market;
        });
        if (date) events = events.filter((event) => usEventDate(event) === date || String(event.slug ?? "").includes(date) || datesNear(usEventDate(event), date, 7));
        if (args.team) events = events.filter((event) => anyPersonHits([String(event.title ?? ""), ...usGolfNames(event)], args.team ?? ""));
        const built = [];
        for (const event of events) {
          const eventHit = Boolean(args.team && anyPersonHits([String(event.title ?? ""), String(event.slug ?? "")], args.team));
          const markets = (Array.isArray(event.markets) ? event.markets.map(asRecord) : []).filter((marketRow) => {
            if (!args.team || eventHit) return true;
            return anyPersonHits([String(marketRow.title ?? ""), String(marketRow.titleShort ?? ""), String(marketRow.question ?? "")], args.team ?? "");
          });
          const quoted = [];
          for (const marketRow of markets) {
            const slug = String(marketRow.slug ?? "");
            if (args.includeBook && slug) {
              try {
                quoted.push(usQuote(slug, await usBbo(slug), String(marketRow.title ?? ""), null, "series listing"));
                continue;
              } catch (err) {
                if (!(err instanceof UpstreamError && err.status === 404)) throw err;
              }
            }
            quoted.push({
              slug,
              name: marketRow.title ?? marketRow.titleShort ?? null,
              price: golfOutcomePrice(marketRow),
              priceSource: "outcomePrices",
            });
          }
          built.push({ venue: "polymarket_us", slug: event.slug ?? null, title: event.title ?? null, markets: quoted, matchedBy: "golf series" });
        }
        if (!built.length) return noneFound("polymarket_us");
        return { venue: "polymarket_us", status: "ok", matchedBy: "golf series", events: built };
      }

      const seriesId = args.league.usSeriesId;
      if (!seriesId) return noneFound("polymarket_us");
      let events = (await fetchUsEvents(seriesId)).filter((event) => event.closed !== true);
      if (kind === "fight") events = events.filter(isUsFightEvent);
      if (kind === "tgl") events = events.filter((event) => String(event.slug ?? "").startsWith("tgl-"));
      if (date) {
        events = events.filter((event) => {
          if (kind === "fight") return usFightOnDate(event, date);
          const start = typeof event.startDate === "string" ? event.startDate : "";
          if (start) return easternDate(start) === date;
          return usEventDate(event) === date || String(event.slug ?? "").includes(date);
        });
      }
      if (args.team) {
        events = events.filter((event) => anyPersonHits([String(event.title ?? ""), ...usFightNames(event), ...(tglNames(event) ? [tglNames(event)!.left, tglNames(event)!.right] : [])], args.team ?? ""));
      }
      const built = [];
      for (const event of events) {
        const slug = usMarketSlug(event);
        if (!slug) continue;
        try {
          const names = usFightNames(event);
          const clubs = tglNames(event);
          built.push(usQuote(slug, await usBbo(slug), names[0] ?? clubs?.left ?? null, names[1] ?? clubs?.right ?? null, "fighter names"));
        } catch (err) {
          if (err instanceof UpstreamError && err.status === 404) continue;
          throw err;
        }
      }
      if (!built.length) return noneFound("polymarket_us");
      return { venue: "polymarket_us", status: "ok", matchedBy: "fighter names", slug: built[0]?.slug ?? null, priceSource: "bbo", events: built };
    }, "polymarket_us"));
  }

  return {
    league: args.league.league,
    marketType: market === "winner" ? "moneyline" : market,
    fetchedAt,
    averaged: false,
    pricesNote: FIELD_PRICES_NOTE,
    venues,
  };
}

function foldTitle(event: GammaEvent, query: string): boolean {
  return personHits(event.title ?? "", query) || personHits(event.slug ?? "", query);
}

async function safe(fn: () => Promise<VenueResult>, venue: string): Promise<VenueResult> {
  try {
    return await fn();
  } catch (err) {
    return unavailable(venue, err);
  }
}

function athleteName(competitor: Record<string, unknown>): { id: string | null; name: string } {
  const athlete = asRecord(competitor.athlete);
  const name = String(athlete.displayName ?? athlete.fullName ?? athlete.shortName ?? "");
  return { id: competitor.id != null ? String(competitor.id) : null, name };
}

function fightFromCompetition(cardId: string, cardName: string, competition: Record<string, unknown>): EspnFight | null {
  const competitors = Array.isArray(competition.competitors) ? competition.competitors.map(asRecord) : [];
  const ordered = [...competitors].sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
  const homeRow = competitors.find((row) => row.homeAway === "home") ?? ordered[0];
  const awayRow = competitors.find((row) => row.homeAway === "away") ?? ordered[1];
  if (!homeRow || !awayRow) return null;
  const home = athleteName(homeRow);
  const away = athleteName(awayRow);
  const startUtc = String(competition.date ?? "");
  if (!home.name || !away.name || !startUtc || competition.id == null) return null;
  return {
    eventId: String(competition.id),
    cardId,
    name: `${away.name} vs ${home.name}`,
    startUtc,
    easternDate: easternDate(startUtc),
    away,
    home,
  };
}

async function loadUfcFight(args: { eventId?: string; team?: string; date?: string }): Promise<{ fight: EspnFight; matchedBy: string }> {
  const date = args.date ? isoDate(args.date).replaceAll("-", "") : undefined;
  const board = asRecord(await fetchScoreboard("mma", "ufc", { dates: date }));
  const cards = Array.isArray(board.events) ? board.events.map(asRecord) : [];
  const fights: EspnFight[] = [];
  for (const card of cards) {
    const competitions = Array.isArray(card.competitions) ? card.competitions.map(asRecord) : [];
    for (const competition of competitions) {
      const fight = fightFromCompetition(String(card.id ?? ""), String(card.name ?? ""), competition);
      if (fight) fights.push(fight);
    }
  }
  let matchedBy = "first scoreboard fight";
  let chosen = fights;
  if (args.eventId) {
    const byFight = fights.filter((fight) => fight.eventId === args.eventId);
    const byCard = fights.filter((fight) => fight.cardId === args.eventId);
    chosen = byFight.length ? byFight : byCard;
    matchedBy = byFight.length ? "eventId" : "cardId";
  } else if (args.team) {
    chosen = fights.filter((fight) => personHits(fight.away.name, args.team ?? "") || personHits(fight.home.name, args.team ?? ""));
    matchedBy = "fighter";
  }
  if (args.team && chosen.length > 1 && matchedBy === "cardId") {
    chosen = chosen.filter((fight) => personHits(fight.away.name, args.team ?? "") || personHits(fight.home.name, args.team ?? ""));
  }
  if (!args.eventId && args.team && chosen.length > 1) {
    throw new Error(`${args.team} matches ${chosen.length} UFC fights (${chosen.map((fight) => fight.eventId).join(", ")}). Pass eventId.`);
  }
  if (matchedBy === "cardId" && chosen.length > 1 && !args.team) {
    throw new Error(`UFC card ${args.eventId} has ${chosen.length} fights (${chosen.map((fight) => fight.eventId).join(", ")}). Pass a fight eventId or a fighter name.`);
  }
  const fight = chosen[0];
  if (!fight) {
    throw new Error(args.eventId ? `No UFC fight ${args.eventId} on the scoreboard.` : `No UFC fight matched.`);
  }
  return { fight, matchedBy };
}

function matchFightEvent(events: FightEvent[], away: string, home: string, date: string | null): { event: FightEvent; matchedBy: string } | null {
  const hits = events.flatMap((event) => {
    const order = fightPairMatch([event.away?.name, event.away?.code], [event.home?.name, event.home?.code], away, home);
    if (!order) return [];
    const aligned = order === "same" || !event.away || !event.home ? event : { ...event, away: event.home, home: event.away };
    const exact = Boolean(date && event.scheduledDate === date);
    return [{ event: aligned, matchedBy: exact ? "fighters+scheduledDate" : "fighters", exact }];
  });
  if (!hits.length) return null;
  return hits.find((hit) => hit.exact) ?? hits[0] ?? null;
}

export async function getFieldMarketOdds(args: {
  league: LeagueMarketConfig;
  sport: string;
  eventId?: string;
  team?: string;
  date?: string;
  venue?: OddsVenueChoice;
}): Promise<Record<string, unknown>> {
  const kind = leagueKind(args.league);
  if (args.sport !== args.league.sport) {
    throw new Error(`League ${args.league.league} is a ${args.league.sport} league.`);
  }
  const wanted = oddsVenues(args.venue ?? "all");
  const fetchedAt = new Date().toISOString();
  const date = args.date ? isoDate(args.date) : undefined;

  if (kind === "fight" && args.league.league === "ufc") {
    const { fight, matchedBy } = await loadUfcFight(args);
    const venues = await matchFightVenues(args.league, fight.away.name, fight.home.name, fight.easternDate, wanted);
    return {
      sport: args.league.sport,
      league: args.league.league,
      eventId: fight.eventId,
      fetchedAt,
      matchedBy,
      averaged: false,
      pricesNote: FIELD_PRICES_NOTE,
      game: {
        name: fight.name,
        startUtc: fight.startUtc,
        easternDate: fight.easternDate,
        away: { id: fight.away.id, abbrev: lastToken(fight.away.name), location: "", name: fight.away.name, displayName: fight.away.name },
        home: { id: fight.home.id, abbrev: lastToken(fight.home.name), location: "", name: fight.home.name, displayName: fight.home.name },
      },
      venues,
    };
  }

  if (!args.team && !args.eventId) {
    throw new Error(`Pass a fighter, golfer, or club name for ${args.league.league}. ESPN does not list these events for matching.`);
  }
  const query = args.team ?? args.eventId ?? "";
  const venues: VenueResult[] = [];
  if (wanted.includes("kalshi")) {
    venues.push(await safe(async () => {
      const listed = await getFieldKalshiMarkets({ league: args.league, date: args.date, team: query, market: "winner" });
      const events = Array.isArray(listed.events) ? listed.events : [];
      if (!events.length) return noneFound("kalshi");
      return { venue: "kalshi", status: "ok", matchedBy: "name", events };
    }, "kalshi"));
  }
  if (wanted.includes("polymarket") || wanted.includes("polymarket_us")) {
    const listed = await getFieldPolymarketMarkets({
      league: args.league,
      date: args.date,
      team: query,
      marketType: "winner",
      venue: wanted.includes("polymarket") && wanted.includes("polymarket_us") ? "both" : wanted.includes("polymarket") ? "polymarket" : "polymarket_us",
    });
    const listedVenues = Array.isArray(listed.venues) ? listed.venues as VenueResult[] : [];
    venues.push(...listedVenues);
  }
  return {
    sport: args.league.sport,
    league: args.league.league,
    eventId: args.eventId ?? null,
    fetchedAt,
    matchedBy: "name",
    averaged: false,
    pricesNote: FIELD_PRICES_NOTE,
    game: fieldGame(query, venues, date, kind),
    venues,
  };
}

function sideFromName(name: string): Record<string, unknown> {
  return { id: null, abbrev: lastToken(name), location: "", name, displayName: name };
}

function blankSide(): Record<string, unknown> {
  return { id: null, abbrev: "", location: "", name: "", displayName: "" };
}

/** Boxing and golf searches are not a home/away pair. Use matched fighter or club names when a venue found them. */
function fieldGame(query: string, venues: VenueResult[], date: string | undefined, kind: string): Record<string, unknown> {
  let away = blankSide();
  let home = blankSide();
  let name = query;
  if (kind === "fight" || kind === "tgl") {
    for (const venue of venues) {
      const events = Array.isArray(venue.events) ? venue.events.map(asRecord) : [];
      for (const event of events) {
        const left = asRecord(event.away);
        const right = asRecord(event.home);
        const leftName = String(left.name ?? asRecord(event.long).name ?? "");
        const rightName = String(right.name ?? asRecord(event.short).name ?? "");
        if (leftName && rightName && leftName !== rightName) {
          away = sideFromName(leftName);
          home = sideFromName(rightName);
          name = `${leftName} vs ${rightName}`;
          break;
        }
      }
      if (away.name && home.name) break;
    }
  }
  return {
    name,
    startUtc: date ? `${date}T00:00:00Z` : "",
    easternDate: date ?? "",
    away,
    home,
  };
}

async function matchFightVenues(
  league: LeagueMarketConfig,
  away: string,
  home: string,
  date: string,
  wanted: Array<"kalshi" | "polymarket" | "polymarket_us">,
): Promise<VenueResult[]> {
  const venues: VenueResult[] = [];
  if (wanted.includes("kalshi")) {
    venues.push(await safe(async () => {
      const rows = await fetchKalshiMarkets(league.kalshi.winner);
      const hit = matchFightEvent(buildFightEvents(rows), away, home, date);
      if (!hit) return noneFound("kalshi");
      return { venue: "kalshi", status: "ok", matchedBy: hit.matchedBy, events: [hit.event] };
    }, "kalshi"));
  }
  if (wanted.includes("polymarket")) {
    venues.push(await safe(async () => {
      if (!league.gammaSeriesId) return noneFound("polymarket");
      const events = (await fetchGammaLeagueEvents(league)).filter((event) => isGammaFightSlug(league.gammaSport, event.slug));
      const hits = events.filter((event) => {
        const names = namesFromGammaTeams(event.teams ?? undefined) ?? namesFromTitle(event.title ?? "");
        if (!names) return false;
        const left = "away" in names ? names.away : names.left;
        const right = "home" in names ? names.home : names.right;
        return fightPairMatch([left], [right], away, home) !== null;
      });
      const dated = hits.filter((event) => gammaEventOnDate(event, date) || datesNear(event.eventDate, date) || (event.startTime ? easternDate(event.startTime) === date || utcDate(event.startTime) === date : false));
      const chosen = dated.length ? dated : hits;
      if (!chosen.length) return noneFound("polymarket");
      const built = [];
      for (const event of chosen.slice(0, 1)) {
        const detail = event.slug ? await gammaEventDetail(event.slug) : event;
        const markets = (Array.isArray(detail.markets) ? detail.markets.map(asRecord) : [])
          .filter((market) => market.closed !== true)
          .map((market) => compactGammaMarket(market, new Map()));
        built.push({ ...publicGammaFight({ ...event, teams: detail.teams ?? event.teams }, markets), matchedBy: "fighters" });
      }
      return { venue: "polymarket", status: "ok", matchedBy: "fighters", events: built };
    }, "polymarket"));
  }
  if (wanted.includes("polymarket_us")) {
    venues.push(await safe(async () => {
      if (!league.usSeriesId) return noneFound("polymarket_us");
      const events = (await fetchUsEvents(league.usSeriesId)).filter(isUsFightEvent);
      const hits = events.filter((event) => {
        const names = usFightNames(event);
        if (names.length < 2) return false;
        return fightPairMatch([names[0]], [names[1]], away, home) !== null;
      });
      const dated = hits.filter((event) => {
        const start = typeof event.startDate === "string" ? event.startDate : "";
        return datesNear(usEventDate(event), date) || (start ? easternDate(start) === date || utcDate(start) === date : false);
      });
      const chosen = dated[0] ?? hits[0];
      if (!chosen) return noneFound("polymarket_us");
      const slug = usMarketSlug(chosen);
      if (!slug) return noneFound("polymarket_us");
      const names = usFightNames(chosen);
      const quote = usQuote(slug, await usBbo(slug), names[0] ?? null, names[1] ?? null, "fighters");
      return { venue: "polymarket_us", status: "ok", matchedBy: "fighters", slug, priceSource: "bbo", events: [quote] };
    }, "polymarket_us"));
  }
  return venues;
}

function lastToken(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts[parts.length - 1] ?? name;
}

export function fieldLeague(league: LeagueMarketConfig): boolean {
  return leagueKind(league) !== "team";
}
