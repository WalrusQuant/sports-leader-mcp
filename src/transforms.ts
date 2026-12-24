/**
 * Curated transforms that compact raw ESPN API responses into dense shapes
 * suitable for agent context windows. Each transform is a pure function:
 * raw ESPN JSON in, compact object out.
 *
 * Design notes:
 * - The dominant waste across ESPN endpoints is the `links` array (6-16 entries
 *   per entity, each ~8 keys) and `logos`/`images` (16+ size variants). Stripping
 *   these alone cuts 60-90% of bytes.
 * - ESPN uses a "parallel array" pattern for stats: header labels + positional
 *   value arrays. `zipStats` converts these to keyed objects.
 * - Every transform must handle missing fields gracefully (ESPN responses vary
 *   by sport/league/season state).
 */

import { LEAGUE_CATALOG } from "./catalog.js";
import {
  NO_VIG_METHOD,
  SPREAD_CONVENTION,
  consensus,
  normalizeMarket,
  type NormalizeOptions,
} from "./odds.js";

/**
 * Optional transform context. Transforms stay callable with just the raw data
 * (pure function); the server passes tool args and any supplementary context.
 */
export interface Ctx {
  args?: Record<string, unknown>;
  context?: unknown;
}

function oddsOptions(ctx: Ctx | undefined): NormalizeOptions {
  return { threeWay: ctx?.args?.sport === "soccer" };
}

/** Normalize an ESPN odds array (site or core shape) into markets + consensus. */
function compactOddsBlock(items: unknown, ctx: Ctx | undefined) {
  const markets = arr<AnyObj>(items).map((item) => normalizeMarket(item, oddsOptions(ctx)));
  if (!markets.length) return undefined;
  return { markets, consensus: consensus(markets) };
}

// ─── Types ────────────────────────────────────────────────────────────────────

// ESPN responses are untyped JSON of varying shape. We traverse them with an
// internal `any`-typed alias (ESPN's field shapes vary by sport/season state,
// so a precise type would be a fiction). Public transform signatures stay
// `unknown` → `unknown` so callers stay honest.
/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyObj = Record<string, any>;

// ─── Shared helpers ───────────────────────────────────────────────────────────

/** Keys that are pure references/UI chrome — URLs, images, tracking IDs. */
const REF_KEYS = new Set([
  "links", "link", "logo", "logos", "headshot", "headshots", "images",
  "posterImages", "ref", "$ref", "href", "related", "thumbnail", "preview",
  "media", "video", "broadcasts", // handled separately where useful
]);

/** Low-value identity/audit fields that carry no agent-useful info. */
const BOILER_KEYS = new Set([
  "uid", "guid", "slug", "shortDisplayName", "shortName", "color",
  "alternateColor", "nowId", "contentKey", "dataSourceIdentifier",
  "isExternal", "isPremium", "language", "isActive", "isAllStar",
]);

/**
 * Recursively strip reference and boilerplate keys from an arbitrary object.
 * This is the workhorse — a single pass removes 60-90% of bytes on most
 * ESPN responses. Returns a deep copy (never mutates input).
 */
export function stripRefs<T>(obj: T): T {
  return walk(obj) as T;

  function walk(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: AnyObj = {};
      for (const [k, val] of Object.entries(v as AnyObj)) {
        if (REF_KEYS.has(k) || BOILER_KEYS.has(k)) continue;
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  }
}

/** Compact a team object to its identity fields. */
function compactTeam(team: AnyObj | undefined): { id: string; abbrev: string; name: string; displayName?: string } | undefined {
  if (!team) return undefined;
  return {
    id: String(team.id ?? ""),
    abbrev: String(team.abbreviation ?? ""),
    name: String(team.name ?? team.displayName ?? ""),
    displayName: team.displayName ? String(team.displayName) : undefined,
  };
}

/** Zip ESPN's parallel-array stats (labels + positional values) into a keyed object. */
function zipStats(labels: any[] | undefined, values: any[] | undefined): Record<string, string> {
  if (!labels || !values) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i < labels.length && i < values.length; i++) {
    const label = String(labels[i] ?? `col${i}`);
    out[label] = String(values[i] ?? "");
  }
  return out;
}

/** Extract the two useful fields from ESPN's nested status object. */
function compactStatus(status: AnyObj | undefined): { state: string; detail: string } {
  const t = (status?.type as AnyObj) ?? {};
  return {
    state: String(t.state ?? ""),
    detail: String(t.shortDetail ?? t.detail ?? ""),
  };
}

/** Safely coerce to array. */
function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? v : [];
}

/** Safely get a nested object. */
function d(v: unknown): AnyObj {
  return (v !== null && typeof v === "object") ? (v as AnyObj) : {};
}

/** Truncate a string to maxLen chars, appending an ellipsis if cut. */
function truncate(s: string | undefined, maxLen: number): string | undefined {
  if (s === undefined) return undefined;
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

/**
 * Strip undefined values from an object so they don't appear as `null` in JSON.
 * Used after mapping transforms that conditionally omit fields.
 */
function prune(o: AnyObj): AnyObj {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)),
  );
}

function idFromRef(value: unknown, segment: string): string | undefined {
  const ref = String(d(value).$ref ?? d(value).ref ?? "");
  const match = ref.match(new RegExp(`/${segment}/([^/?]+)`));
  return match?.[1];
}

// ─── Token budget backstop ────────────────────────────────────────────────────

function readPositiveInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Read on each call so a test can lower the budget without reloading the module. */
export function tokenBudget(): number {
  return readPositiveInt(process.env.SPORTS_LEADER_MAX_TOKENS, 50_000);
}

export function jsonTokens(value: unknown): number {
  const json = JSON.stringify(value);
  if (!json) return 0;
  return Math.ceil(json.length / 4);
}

export interface PageInfo {
  offset: number;
  returned: number;
  total: number;
  note: string;
}

function pageNote(offset: number, returned: number, total: number): string {
  const omitted = Math.max(0, total - offset - returned);
  if (returned === 0) {
    return offset >= total
      ? `offset ${offset} is past the last of ${total} games.`
      : `No games fit in the token budget (offset ${offset} of ${total}).`;
  }
  const start = offset + 1;
  const end = offset + returned;
  if (omitted === 0) return `Showing games ${start}–${end} of ${total}.`;
  return `Showing games ${start}–${end} of ${total}. ${omitted} more ${omitted === 1 ? "game was" : "games were"} left out to stay within the token budget. Pass offset=${end} for the next page.`;
}

/**
 * Keep a prefix of `items` whose projected JSON fits the token budget.
 * `project` is called with the candidate slice and the page note that slice
 * would carry, so the note itself is inside the budget.
 */
export function fitSlice<T>(
  items: T[],
  offset: number,
  project: (slice: T[], page: PageInfo | undefined) => unknown,
): { slice: T[]; page?: PageInfo } {
  const total = items.length;
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const rest = items.slice(start);
  const measure = (count: number) => {
    const omitted = rest.length - count;
    const page = omitted > 0 || start > 0
      ? { offset: start, returned: count, total, note: pageNote(start, count, total) }
      : undefined;
    return { page, tokens: jsonTokens(project(rest.slice(0, count), page)) };
  };
  if (rest.length === 0) {
    if (start === 0) return { slice: [] };
    const page = { offset: start, returned: 0, total, note: pageNote(start, 0, total) };
    return { slice: [], page };
  }
  if (measure(rest.length).tokens <= tokenBudget()) {
    return { slice: rest, page: start > 0 ? { offset: start, returned: rest.length, total, note: pageNote(start, rest.length, total) } : undefined };
  }
  let lo = 0;
  let hi = rest.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (measure(mid).tokens <= tokenBudget()) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const page = { offset: start, returned: best, total, note: pageNote(start, best, total) };
  return { slice: rest.slice(0, best), page };
}

function offsetFrom(ctx: Ctx | undefined): number {
  const value = ctx?.args?.offset;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Universal safety net. If a JSON-serialized result exceeds the token budget,
 * return a truncated string with a notice instead of blowing the context window.
 * Under-budget data passes through unchanged.
 */
export function applyBudget(data: unknown): unknown {
  // Measure the compact JSON the tool actually returns (toTextResult does
  // not pretty-print). Indenting here overstated the size and truncated
  // college-basketball standings that fit in the budget.
  const json = JSON.stringify(data);
  if (json === undefined) return data;
  const estTokens = Math.ceil(json.length / 4);
  if (estTokens <= tokenBudget()) return data;

  // Never cut serialized JSON mid-token. An over-budget response is replaced
  // by a small, valid JSON envelope that an MCP client can always parse.
  return {
    truncated: true,
    estimatedTokens: estTokens,
    budgetTokens: tokenBudget(),
    message:
      "Response exceeded the configured token budget. Use a narrower query or " +
      "the dedicated compact tool output (raw=false).",
    dataSummary: summarizeShape(data),
  };
}

function summarizeShape(data: unknown): AnyObj {
  if (Array.isArray(data)) return { type: "array", itemCount: data.length };
  if (data !== null && typeof data === "object") {
    return { type: "object", keys: Object.keys(data as AnyObj).slice(0, 30) };
  }
  return { type: typeof data };
}

// ─── Per-tool transforms ──────────────────────────────────────────────────────

/**
 * Scoreboard: events[] → dense game list.
 * Strips links (5/event), logos, boilerplate. Keeps scores, status, venue.
 */
function scoreboardEvent(ev: AnyObj, ctx: Ctx | undefined, oddsSeen: { any: boolean }): AnyObj {
  const comp = d(arr<AnyObj>(ev.competitions)[0]);
  const venue = d(comp.venue);
  const competitors = arr<AnyObj>(comp.competitors).map((c) => {
    const team = compactTeam(d(c.team)) ?? {};
    const linescores = arr<AnyObj>(c.linescores).map((ls) =>
      String(ls.displayValue ?? ls.value ?? ""),
    );
    const records = arr<AnyObj>(c.records);
    const athlete = d(c.athlete);
    const athleteName = athlete.displayName ?? athlete.fullName;
    return {
      homeAway: String(c.homeAway ?? ""),
      winner: c.winner ?? undefined,
      team,
      // Individual sports (golf, tennis, racing) carry the player in c.athlete, not c.team.
      ...(athleteName ? { athlete: { id: String(athlete.id ?? c.id ?? ""), name: String(athleteName) } } : {}),
      ...(c.order != null && athleteName ? { order: Number(c.order) } : {}),
      score: String(c.score ?? ""),
      ...(linescores.length ? { linescores } : {}),
      ...(records.length ? { record: String(records[0]?.displayValue ?? "") } : {}),
    };
  });
  const odds = compactOddsBlock(comp.odds, ctx);
  if (odds) oddsSeen.any = true;
  return {
    id: String(ev.id ?? ""),
    date: String(ev.date ?? ""),
    name: String(ev.shortName ?? ev.name ?? ""),
    ...(ev.coverage === "data" || ev.coverage === "espn" ? { source: ev.coverage } : {}),
    status: compactStatus(d(ev.status)),
    venue: venue.fullName ? { name: String(venue.fullName), city: d(venue.address).city } : undefined,
    competitors,
    ...(odds ? { odds } : {}),
  };
}

function scoreboardBody(root: AnyObj, events: AnyObj[], ctx: Ctx | undefined, page: PageInfo | undefined): AnyObj {
  const oddsSeen = { any: false };
  const out: AnyObj = {
    date: root.day,
    ...(typeof root.source === "string" ? { source: root.source } : {}),
    ...(typeof root.sourceNote === "string" ? { sourceNote: root.sourceNote } : {}),
    ...(Array.isArray(root.days) ? { days: root.days } : {}),
    events: events.map((ev) => scoreboardEvent(ev, ctx, oddsSeen)),
    ...(page ? { page } : {}),
  };
  if (oddsSeen.any) {
    out.spreadConvention = SPREAD_CONVENTION;
    out.noVigMethod = NO_VIG_METHOD;
  }
  return out;
}

export function transformScoreboard(data: unknown, ctx?: Ctx): unknown {
  const root = d(data);
  const events = arr<AnyObj>(root.events);
  const offset = offsetFrom(ctx);
  if (offset === 0) {
    const full = scoreboardBody(root, events, ctx, undefined);
    if (jsonTokens(full) <= tokenBudget()) return full;
  }
  const fitted = fitSlice(events, offset, (slice, page) => scoreboardBody(root, slice, ctx, page));
  return scoreboardBody(root, fitted.slice, ctx, fitted.page);
}

/**
 * Game summary: a bounded but complete game view. Keeps identity/final score,
 * team and player box scores, leaders, scoring/recent plays, win probability,
 * venue/attendance, broadcasts, and compact standings context.
 */
export function transformGameSummary(data: unknown, ctx?: Ctx): unknown {
  const root = d(data);
  const header = d(root.header);
  const competition = d(arr<AnyObj>(header.competitions)[0]);
  const competitors = arr<AnyObj>(competition.competitors).map((c) => prune({
    homeAway: String(c.homeAway ?? ""),
    winner: c.winner,
    team: compactTeam(d(c.team)),
    score: String(c.score ?? ""),
    linescores: arr<AnyObj>(c.linescores).map((ls) => String(ls.displayValue ?? ls.value ?? "")),
    record: arr<AnyObj>(c.records)[0]?.displayValue ?? arr<AnyObj>(c.records)[0]?.summary,
  }));

  const game = prune({
    id: String(header.id ?? competition.id ?? ""),
    date: competition.date ? String(competition.date) : undefined,
    status: compactStatus(d(competition.status)),
    competitors,
  });

  // Boxscore: compact team stats
  const boxscore = d(root.boxscore);
  const boxscoreTeams = arr<AnyObj>(boxscore.teams).map((bt) => {
    const team = compactTeam(d(bt.team)) ?? {};
    const stats = arr<AnyObj>(bt.statistics).map((s) => ({
      label: String(s.label ?? s.name ?? ""),
      displayValue: String(s.displayValue ?? ""),
    }));
    return { team, stats };
  });

  const boxscorePlayers = arr<AnyObj>(boxscore.players).map((group) => ({
    team: compactTeam(d(group.team)),
    categories: arr<AnyObj>(group.statistics).map((category) => {
      const labels = arr<any>(category.labels);
      return {
        name: String(category.name ?? category.text ?? ""),
        athletes: arr<AnyObj>(category.athletes).map((row) => {
          const athlete = d(row.athlete);
          return prune({
            id: String(athlete.id ?? ""),
            name: String(athlete.displayName ?? athlete.fullName ?? ""),
            jersey: athlete.jersey ? String(athlete.jersey) : undefined,
            stats: zipStats(labels, arr<any>(row.stats)),
          });
        }),
        totals: zipStats(labels, arr<any>(category.totals)),
      };
    }),
  }));

  // ESPN summary leaders are grouped by team, then category.
  const leaders = arr<AnyObj>(root.leaders).map((teamGroup) => ({
    team: compactTeam(d(teamGroup.team)),
    categories: arr<AnyObj>(teamGroup.leaders).map((cat) => ({
      name: String(cat.name ?? ""),
      displayName: String(cat.displayName ?? cat.name ?? ""),
      leaders: arr<AnyObj>(cat.leaders).map((leader) => ({
        athleteId: String(d(leader.athlete).id ?? ""),
        athlete: String(d(leader.athlete).displayName ?? d(leader.athlete).fullName ?? ""),
        value: String(leader.displayValue ?? leader.value ?? ""),
      })),
    })),
  }));

  const plays = arr<AnyObj>(root.plays);
  const compactPlay = (play: AnyObj) => prune({
    id: String(play.id ?? ""),
    period: d(play.period).number,
    clock: d(play.clock).displayValue ?? play.clock,
    text: String(play.text ?? ""),
    scoringPlay: play.scoringPlay ?? false,
    homeScore: play.homeScore !== undefined ? String(play.homeScore) : undefined,
    awayScore: play.awayScore !== undefined ? String(play.awayScore) : undefined,
    teamId: d(play.team).id ? String(d(play.team).id) : undefined,
  });
  const scoringPlays = plays.filter((p) => p.scoringPlay).map(compactPlay);
  const recentPlays = plays.slice(-20).map(compactPlay);

  const winProbability = arr<AnyObj>(root.winprobability).map((point) => prune({
    playId: String(point.playId ?? ""),
    homeWinPercentage: point.homeWinPercentage,
    awayWinPercentage: point.awayWinPercentage,
  }));
  const probabilitySamples = winProbability.length <= 25
    ? winProbability
    : winProbability.filter((_, index) => index === 0 || index === winProbability.length - 1 || index % Math.ceil(winProbability.length / 23) === 0);

  const gameInfo = stripRefs(d(root.gameInfo));
  const broadcasts = stripRefs(d(root.broadcasts));
  const standings = stripRefs(d(root.standings));
  const odds = compactOddsBlock(root.pickcenter, ctx);

  return {
    game,
    ...(boxscoreTeams.length || boxscorePlayers.length
      ? { boxscore: { teams: boxscoreTeams, players: boxscorePlayers } }
      : {}),
    ...(leaders.length ? { leaders } : {}),
    ...(plays.length ? { plays: { count: plays.length, scoring: scoringPlays, recent: recentPlays } } : {}),
    ...(winProbability.length ? { winProbability: { count: winProbability.length, samples: probabilitySamples } } : {}),
    ...(Object.keys(gameInfo).length ? { gameInfo } : {}),
    ...(Object.keys(broadcasts).length ? { broadcasts } : {}),
    ...(Object.keys(standings).length ? { standings } : {}),
    ...(odds ? { odds: { ...odds, spreadConvention: SPREAD_CONVENTION, noVigMethod: NO_VIG_METHOD } } : {}),
  };
}

/**
 * Game plays: items[] → compact play list.
 * Strips $ref, media, alternativeText.
 */
export function transformGamePlays(data: unknown): unknown {
  const root = d(data);
  const items = arr<AnyObj>(root.items);
  return {
    count: root.count,
    pageCount: root.pageCount,
    plays: items.map((item) => {
      const period = d(item.period);
      return {
        id: String(item.id ?? ""),
        sequence: item.sequenceNumber ?? item.sequence,
        period: period.number ?? undefined,
        clock: item.clock?.displayValue ?? item.clock ?? undefined,
        wallClock: item.wallclock ?? item.wallClock ?? undefined,
        type: d(item.type).text ?? d(item.type).name ?? undefined,
        text: String(item.text ?? ""),
        scoringPlay: item.scoringPlay ?? false,
        ...(item.scoreValue !== undefined ? { scoreValue: item.scoreValue } : {}),
        ...(item.homeScore !== undefined ? { homeScore: String(item.homeScore) } : {}),
        ...(item.awayScore !== undefined ? { awayScore: String(item.awayScore) } : {}),
        ...(item.team?.id ? { teamId: String(item.team.id) } : {}),
        ...(Array.isArray(item.participants)
          ? { participantIds: item.participants.map((p: AnyObj) => String(d(p.athlete).id ?? p.id ?? "")).filter(Boolean) }
          : {}),
      };
    }),
  };
}

/**
 * Game probabilities: items[] → flat probability series.
 */
export function transformGameProbabilities(data: unknown): unknown {
  const root = d(data);
  const items = arr<AnyObj>(root.items);
  return {
    count: root.count ?? items.length,
    ...(root.unavailable ? { unavailable: String(root.unavailable) } : {}),
    probabilities: items.map((item) => ({
      playId: String(item.playId ?? ""),
      homeWinPct: item.homeWinPercentage ?? undefined,
      awayWinPct: item.awayWinPercentage ?? undefined,
    })),
  };
}

/** Betting odds: one concise record per provider, including open/current lines. */
export function transformGameOdds(data: unknown, ctx?: Ctx): unknown {
  const root = d(data);
  const items = arr<AnyObj>(root.items);
  const markets = items.map((item) => normalizeMarket(item, oddsOptions(ctx)));
  const event = eventContext(ctx?.context);
  const teamIdFromOdds = (side: "home" | "away") => {
    for (const item of items) {
      const team = side === "home" ? d(item.homeTeamOdds) : d(item.awayTeamOdds);
      const athlete = side === "home" ? d(item.homeAthleteOdds) : d(item.awayAthleteOdds);
      const id = idFromRef(team.team, "teams") ?? idFromRef(athlete.athlete, "athletes");
      if (id) return id;
    }
    return null;
  };
  const homeTeam = {
    id: event.home?.id ?? teamIdFromOdds("home"),
    abbrev: event.home?.abbrev ?? null,
    ...(event.home?.name ? { name: event.home.name } : {}),
  };
  const awayTeam = {
    id: event.away?.id ?? teamIdFromOdds("away"),
    abbrev: event.away?.abbrev ?? null,
    ...(event.away?.name ? { name: event.away.name } : {}),
  };
  if (Array.isArray(root.fights)) {
    return {
      eventId: ctx?.args?.eventId !== undefined ? String(ctx.args.eventId) : event.id,
      startUtc: event.startUtc,
      name: root.name ? String(root.name) : undefined,
      homeTeam: { id: null, abbrev: null },
      awayTeam: { id: null, abbrev: null },
      consensus: consensus([]),
      spreadConvention: SPREAD_CONVENTION,
      noVigMethod: NO_VIG_METHOD,
      count: root.fights.length,
      odds: [],
      fights: root.fights.map((fight: AnyObj) => transformGameOdds(fight.odds ?? { items: [] }, {
        args: { eventId: fight.competitionId },
        context: fight.context,
      })),
    };
  }
  return {
    eventId: ctx?.args?.eventId !== undefined ? String(ctx.args.eventId) : event.id,
    startUtc: event.startUtc,
    homeTeam,
    awayTeam,
    consensus: consensus(markets),
    spreadConvention: SPREAD_CONVENTION,
    noVigMethod: NO_VIG_METHOD,
    count: root.count,
    odds: items.map((item, i) => {
      const home = Object.keys(d(item.homeTeamOdds)).length ? d(item.homeTeamOdds) : d(item.homeAthleteOdds);
      const away = Object.keys(d(item.awayTeamOdds)).length ? d(item.awayTeamOdds) : d(item.awayAthleteOdds);
      const { provider: _provider, ...market } = markets[i];
      return prune({
        provider: String(d(item.provider).name ?? d(item.provider).id ?? ""),
        details: item.details ? String(item.details) : undefined,
        spread: item.spread,
        overUnder: item.overUnder,
        overOdds: item.overOdds,
        underOdds: item.underOdds,
        home: prune({ favorite: home.favorite, moneyLine: home.moneyLine, spreadOdds: home.spreadOdds }),
        away: prune({ favorite: away.favorite, moneyLine: away.moneyLine, spreadOdds: away.spreadOdds }),
        open: prune({
          total: d(d(item.open).total).alternateDisplayValue ?? d(d(item.open).total).american,
          homeSpread: d(d(home.open).pointSpread).alternateDisplayValue,
          homeMoneyLine: d(d(home.open).moneyLine).alternateDisplayValue,
          awaySpread: d(d(away.open).pointSpread).alternateDisplayValue,
          awayMoneyLine: d(d(away.open).moneyLine).alternateDisplayValue,
        }),
        current: prune({
          total: d(d(item.current).total).alternateDisplayValue ?? d(d(item.current).total).american,
          homeSpread: d(d(home.current).pointSpread).alternateDisplayValue,
          homeMoneyLine: d(d(home.current).moneyLine).alternateDisplayValue,
          awaySpread: d(d(away.current).pointSpread).alternateDisplayValue,
          awayMoneyLine: d(d(away.current).moneyLine).alternateDisplayValue,
        }),
        ...market,
      });
    }),
  };
}

interface EventCtx {
  id: string | null;
  startUtc: string | null;
  home?: { id: string; abbrev: string | null; name?: string };
  away?: { id: string; abbrev: string | null; name?: string };
}

/**
 * Read event identity from a core-API event document
 * (`/events/{id}`). ESPN's shortName is "AWAY @ HOME" or "AWAY VS HOME"
 * (neutral site), which is where team abbreviations come from.
 */
export function eventContext(raw: unknown): EventCtx {
  const ev = d(raw);
  const comp = d(arr<AnyObj>(ev.competitions)[0]);
  const competitors = arr<AnyObj>(comp.competitors);
  const parts = String(ev.shortName ?? "").split(/\s+(?:@|vs\.?|VS\.?|at)\s+/);
  const abbrevFor = (homeAway: string): string | null => {
    if (parts.length !== 2) return null;
    const v = (homeAway === "home" ? parts[1] : parts[0]).trim();
    return /^[A-Za-z0-9&.\-]{1,8}$/.test(v) ? v : null;
  };
  const ordered = [...competitors].sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
  const side = (homeAway: "home" | "away") => {
    const c =
      competitors.find((x) => x.homeAway === homeAway) ??
      (homeAway === "home" ? ordered[0] : ordered[1]);
    if (!c) return undefined;
    const id = String(c.id ?? idFromRef(c.team, "teams") ?? idFromRef(c.athlete, "athletes") ?? "");
    const athlete = d(c.athlete);
    const athleteName = String(athlete.displayName ?? athlete.fullName ?? athlete.shortName ?? "");
    const teamAbbrev = d(c.team).abbreviation ? String(d(c.team).abbreviation) : null;
    const abbrev = teamAbbrev ?? abbrevFor(homeAway) ?? (athleteName ? athleteName.split(/\s+/).pop() ?? null : null);
    if (!id) return undefined;
    return athleteName && !teamAbbrev ? { id, abbrev, name: athleteName } : { id, abbrev };
  };
  return {
    id: ev.id !== undefined ? String(ev.id) : null,
    startUtc: comp.date ? String(comp.date) : ev.date ? String(ev.date) : null,
    home: side("home"),
    away: side("away"),
  };
}



/** Search: remove image variants and return IDs/slugs needed by later tools. */
export function transformSearch(data: unknown): unknown {
  const root = d(data);
  const groups = arr<AnyObj>(root.results);
  return {
    totalFound: root.totalFound,
    groups: groups.map((group) => ({
      type: String(group.type ?? ""),
      totalFound: group.totalFound,
      results: arr<AnyObj>(group.contents).map((item) => {
        const uid = String(item.uid ?? "");
        const uidId = uid.match(/~(?:a|t):(\d+)/)?.[1];
        return prune({
          id: uidId ?? (item.id ? String(item.id) : undefined),
          type: String(item.type ?? group.type ?? ""),
          name: String(item.displayName ?? item.name ?? ""),
          description: item.description ? String(item.description) : undefined,
          subtitle: item.subtitle ? String(item.subtitle) : undefined,
          sport: item.sport ? String(item.sport) : undefined,
          league: item.defaultLeagueSlug ? String(item.defaultLeagueSlug) : undefined,
          url: d(item.link).web ? String(d(item.link).web) : undefined,
        });
      }),
    })),
  };
}

/** Curated discovery list. The upstream ontology contains unresolved $refs. */
export function transformSportsAndLeagues(_data: unknown): unknown {
  return {
    count: LEAGUE_CATALOG.length,
    leagues: LEAGUE_CATALOG,
    note: "Curated public-endpoint slug pairs. Use raw=true only to inspect ESPN's unresolved ontology references.",
  };
}

/** League leaders: normalize categories and extract athlete IDs from Core refs. */
export function transformLeagueLeaders(data: unknown): unknown {
  const root = d(data);
  const seasonMatch = String(root.$ref ?? "").match(/\/seasons\/(\d+)\//);
  return {
    ...(seasonMatch ? { season: Number(seasonMatch[1]) } : {}),
    scope: prune({ id: root.id ? String(root.id) : undefined, name: root.name, type: root.type }),
    categories: arr<AnyObj>(root.categories).map((category) => ({
      name: String(category.name ?? ""),
      displayName: String(category.displayName ?? category.name ?? ""),
      leaders: arr<AnyObj>(category.leaders).map((leader, index) => prune({
        rank: index + 1,
        athleteId: d(leader.athlete).id ? String(d(leader.athlete).id) : idFromRef(leader.athlete, "athletes"),
        athlete: d(leader.athlete).displayName ?? d(leader.athlete).fullName,
        value: leader.displayValue ?? leader.value,
        active: leader.active,
      })),
    })),
  };
}

/**
 * Teams list: strip to identity fields. Drops 16 logos + 6 links per team.
 */
export function transformTeams(data: unknown): unknown {
  const root = d(data);
  const sports = arr<AnyObj>(root.sports);
  const league = d(d(sports[0]).leagues)[0] ?? {};
  const teams = arr<AnyObj>(d(league).teams ?? d(league).entries);
  return {
    teams: teams
      .map((wrapper) => d(wrapper.team ?? wrapper))
      .map((team) => {
        const venue = d(team.venue);
        return {
          id: String(team.id ?? ""),
          abbrev: String(team.abbreviation ?? ""),
          name: String(team.name ?? team.displayName ?? ""),
          displayName: team.displayName ? String(team.displayName) : undefined,
          location: team.location ? String(team.location) : undefined,
          ...(venue.fullName ? { venue: String(venue.fullName) } : {}),
        };
      })
      .map(prune),
  };
}

/**
 * Team detail: pass through stripRefs for the profile, but compact roster.
 */
export function transformTeam(data: unknown, ctx?: Ctx): unknown {
  const view = ctx?.args?.view;
  if (view === "news") return transformNews(data);
  if (view === "leaders") return transformLeagueLeaders(data);
  if (view === "schedule") return transformTeamSchedule(data);
  if (view === "depthcharts") return transformDepthChart(data);
  if (view === "history") return transformTeamHistory(data);
  const root = stripRefs(d(data));
  // If roster present, compact each athlete
  const roster = arr<AnyObj>((root as AnyObj).athletes);
  if (roster.length) {
    (root as AnyObj).athletes = roster.map((a) => ({
      id: String(a.id ?? ""),
      name: String(a.fullName ?? a.displayName ?? ""),
      position: d(a.position).abbreviation ?? undefined,
      jersey: a.jersey ?? undefined,
      headshot: undefined, // stripped by stripRefs already
    }));
  }
  return root;
}

/** Team schedule: one row per game. The raw document is hundreds of kilobytes. */
export function transformTeamSchedule(data: unknown): unknown {
  const root = d(data);
  const events = arr<AnyObj>(root.events).map((ev) => {
    const comp = d(arr<AnyObj>(ev.competitions)[0]);
    const competitors = arr<AnyObj>(comp.competitors).length
      ? arr<AnyObj>(comp.competitors)
      : arr<AnyObj>(ev.competitors);
    const statusSource = d(comp.status).type ? comp.status : ev.status;
    return prune({
      id: String(ev.id ?? comp.id ?? ""),
      date: ev.date ? String(ev.date) : comp.date ? String(comp.date) : undefined,
      name: String(ev.shortName ?? ev.name ?? comp.shortName ?? ""),
      status: compactStatus(d(statusSource)),
      competitors: competitors.map((c) => prune({
        homeAway: c.homeAway ? String(c.homeAway) : undefined,
        team: compactTeam(d(c.team)),
        score: c.score !== undefined && c.score !== "" ? String(c.score) : undefined,
      })),
    });
  });
  const season = d(root.requestedSeason).year ? root.requestedSeason : root.season;
  return prune({
    season: season ? { year: d(season).year, name: d(season).displayName ?? d(season).name } : undefined,
    team: compactTeam(d(root.team)),
    eventCount: events.length,
    events,
  });
}

/** Depth chart: formation → position → ordered athletes. Drops per-player link arrays. */
export function transformDepthChart(data: unknown): unknown {
  const root = d(data);
  const formations = Object.values(d(root.depthchart))
    .filter((f) => f && typeof f === "object")
    .map((formation) => {
      const f = d(formation);
      return {
        name: String(f.name ?? ""),
        positions: Object.entries(d(f.positions)).map(([key, val]) => {
          const position = d(val);
          return {
            position: String(position.abbreviation ?? position.name ?? key),
            athletes: arr<AnyObj>(position.athletes).map((a) => prune({
              id: a.id !== undefined ? String(a.id) : undefined,
              name: String(a.displayName ?? a.fullName ?? ""),
            })),
          };
        }),
      };
    });
  return {
    ...prune({
      season: root.season ? { year: d(root.season).year, name: d(root.season).name } : undefined,
      team: compactTeam(d(root.team)),
      ...(formations.length
        ? {}
        : { note: "ESPN published no depth chart for this team (common for college and some leagues)." }),
    }),
    formations,
  };
}

/**
 * `/teams/{id}/history` is an empty document. The handler supplies the core
 * franchise identity and the current record from team detail instead.
 */
export function transformTeamHistory(data: unknown): unknown {
  const root = d(data);
  const franchise = d(root.franchise);
  return prune({
    note: root.note ? String(root.note) : undefined,
    franchise: franchise.id
      ? prune({
          id: String(franchise.id),
          abbrev: franchise.abbreviation ? String(franchise.abbreviation) : undefined,
          name: franchise.name ? String(franchise.name) : undefined,
          displayName: franchise.displayName ? String(franchise.displayName) : undefined,
          location: franchise.location ? String(franchise.location) : undefined,
        })
      : undefined,
    team: compactTeam(d(root.team)),
    record: Object.keys(d(root.record)).length ? stripRefs(root.record) : undefined,
  });
}

/**
 * Standings: zip the 23-element stats[] arrays into keyed objects.
 */
export function transformStandings(data: unknown): unknown {
  const root = d(data);
  const conferences = arr<AnyObj>(root.children);
  return {
    season: root.season,
    standings: conferences.map((conf) => {
      const entries = arr<AnyObj>(d(d(conf.standings).entries));
      return {
        conference: String(conf.name ?? ""),
        entries: entries.map((entry) => {
          const team = compactTeam(d(entry.team)) ?? {};
          const statsArr = arr<AnyObj>(entry.stats);
          const stats: Record<string, string> = {};
          // College standings repeat the same stat names once per split
          // (overall, home, road, conference). The first block is the overall
          // record; later copies must not overwrite it.
          for (const s of statsArr) {
            const name = String(s.name ?? s.abbreviation ?? "");
            if (!name || name in stats) continue;
            stats[name] = String(s.displayValue ?? s.value ?? "");
          }
          return { team, stats };
        }),
      };
    }),
  };
}

// Max length for free-text injury/news notes. ESPN's rotowire commentary can
// run to multi-paragraph essays; the agent doesn't need the full prose to
// report "Player X — Knee, Questionable, expected back Week 5".
const NOTE_MAX_LEN = 140;

// Statuses that indicate an actual injury (vs. "Active" entries which are just
// rotowire news blurbs). NFL returns ~800 "injury" entries but ~83% are Active
// players with news notes — filtering them yields the real injury report.
const NON_INJURY_STATUSES = new Set(["Active", "Normal Service"]);

/**
 * League-wide injuries (the 4.5M-token catastrophe).
 * Strips athlete.links (12 entries each), headshots, logos, duplicate enums.
 * Filters out "Active" news entries (not actual injuries). Keeps player, team,
 * status, injury detail, return date, and a capped note.
 */
export function transformInjuries(data: unknown): unknown {
  const root = d(data);
  const teams = arr<AnyObj>(root.injuries);
  return {
    timestamp: root.timestamp,
    season: root.season,
    injuries: teams
      .map((bucket) => {
        const teamName = String(bucket.displayName ?? "");
        const teamId = bucket.id !== undefined ? String(bucket.id) : undefined;
        const teamInjuries = arr<AnyObj>(bucket.injuries)
          .filter((inj) => !NON_INJURY_STATUSES.has(String(inj.status ?? "")))
          .map((inj) => {
            const athlete = d(inj.athlete);
            const details = d(inj.details);
            const team = d(athlete.team);
            return prune({
              player: String(athlete.displayName ?? ""),
              athleteId: athlete.id !== undefined ? String(athlete.id) : undefined,
              position: d(athlete.position).abbreviation ?? undefined,
              team: team.abbreviation ? String(team.abbreviation) : teamName,
              status: String(inj.status ?? ""),
              injury: details.detail ? String(details.detail) : undefined,
              returnDate: details.returnDate ? String(details.returnDate) : undefined,
              date: inj.date ? String(inj.date) : undefined,
              note: truncate(inj.shortComment ? String(inj.shortComment) : undefined, NOTE_MAX_LEN),
            });
          });
        return prune({ team: teamName, teamId, injuries: teamInjuries });
      })
      // drop teams with no real injuries
      .filter((t) => Array.isArray(t.injuries) && t.injuries.length > 0),
  };
}

/**
 * Team injuries: same shape as league injuries but single-team scope.
 * Also filters out "Active" news entries.
 */
export function transformTeamInjuries(data: unknown): unknown {
  const root = d(data);
  // Single-team injury endpoint returns similar structure
  const items = arr<AnyObj>(root.injuries ?? [root])
    .filter((inj) => inj && (inj.athlete || inj.status))
    .filter((inj) => !NON_INJURY_STATUSES.has(String(inj.status ?? "")));
  return prune({
    timestamp: root.timestamp,
    teamId: root.teamId,
    team: root.team,
    injuries: items.map((inj) => {
      const athlete = d(inj.athlete);
      const details = d(inj.details);
      return prune({
        player: String(athlete.displayName ?? ""),
        position: d(athlete.position).abbreviation ?? undefined,
        status: String(inj.status ?? ""),
        injury: details.detail ? String(details.detail) : undefined,
        returnDate: details.returnDate ? String(details.returnDate) : undefined,
        date: inj.date ? String(inj.date) : undefined,
        note: truncate(inj.shortComment ? String(inj.shortComment) : undefined, NOTE_MAX_LEN),
      });
    }),
  });
}

/**
 * Athlete stats: zip parallel-array labels with positional stat values.
 */
export function transformAthleteStats(data: unknown): unknown {
  const root = d(data);
  const categories = arr<AnyObj>(root.categories);
  return {
    categories: categories.map((cat) => {
      const labels = arr<any>(cat.labels);
      const rows = arr<AnyObj>(cat.statistics);
      return {
        name: String(cat.name ?? cat.displayName ?? ""),
        labels,
        seasons: rows.map((row) => {
          const season = d(row.season);
          const team = compactTeam(d(row.team));
          return {
            season: season.displayName ?? season.year ?? undefined,
            team,
            position: row.position ?? undefined,
            stats: zipStats(labels, arr<any>(row.stats)),
          };
        }),
      };
    }),
  };
}

function statText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** A second YDS inside one category becomes YDS_2 instead of overwriting the first. */
function unusedStatKey(used: Record<string, unknown>, label: string): string {
  if (!(label in used)) return label;
  let n = 2;
  while (`${label}_${n}` in used) n += 1;
  return `${label}_${n}`;
}

interface GamelogCategoryPlan {
  key: string;
  displayName?: string;
  labels: string[];
  start: number;
  count: number;
}

/**
 * ESPN's top-level `categories` partition the flat label list (rushing, then
 * receiving). Month splits under seasonTypes are not stat categories.
 * Returns undefined when the counts do not partition `labels`.
 */
function gamelogCategoryPlan(root: AnyObj, labels: string[], names: string[]): GamelogCategoryPlan[] | undefined {
  const categories = arr<AnyObj>(root.categories);
  const counts = categories.map((category) => (typeof category.count === "number" ? category.count : Number.NaN));
  const counted = counts.every((count) => Number.isInteger(count) && count >= 0);
  const sum = counts.reduce((total, count) => total + count, 0);
  if (!(categories.length > 0 && counted && (labels.length === 0 || sum === labels.length))) return undefined;
  const used: Record<string, true> = {};
  let offset = 0;
  return categories.map((category, index) => {
    const count = counts[index] ?? 0;
    const name = statText(category.name) ?? statText(category.displayName) ?? `category${index + 1}`;
    const key = unusedStatKey(used, name);
    used[key] = true;
    const slice: string[] = [];
    const bucket: Record<string, true> = {};
    for (let i = 0; i < count; i += 1) {
      const label = labels[offset + i] || names[offset + i] || `col${i + 1}`;
      const statKey = unusedStatKey(bucket, label);
      bucket[statKey] = true;
      slice.push(statKey);
    }
    const plan: GamelogCategoryPlan = {
      key,
      displayName: statText(category.displayName),
      labels: slice,
      start: offset,
      count,
    };
    offset += count;
    return plan;
  });
}

/**
 * One game's parallel stat array.
 * Nested by category when ESPN's counts partition the row, so rushing.YDS and
 * receiving.YDS both stay. Otherwise a repeated label keeps the unique `names`
 * entry (or a _2 suffix) instead of being dropped.
 */
function gamelogStats(
  plan: GamelogCategoryPlan[] | undefined,
  labels: string[],
  names: string[],
  values: unknown[],
): Record<string, string | Record<string, string>> {
  const sum = plan?.reduce((total, category) => total + category.count, 0) ?? -1;
  if (plan && plan.length > 0 && sum === values.length && (labels.length === 0 || labels.length === values.length)) {
    const nested: Record<string, Record<string, string>> = {};
    for (const category of plan) {
      const bucket: Record<string, string> = {};
      for (let i = 0; i < category.count; i += 1) {
        bucket[category.labels[i] ?? `col${i + 1}`] = String(values[category.start + i] ?? "");
      }
      nested[category.key] = bucket;
    }
    return nested;
  }
  const flat: Record<string, string> = {};
  for (let i = 0; i < values.length; i += 1) {
    const label = labels[i];
    const name = names[i];
    let key = label || name || `col${i + 1}`;
    if (key in flat) key = name && !(name in flat) ? name : unusedStatKey(flat, key);
    flat[key] = String(values[i] ?? "");
  }
  return flat;
}

/**
 * ESPN gamelog seasonTypes are labeled "2026-27 Preseason", "2026 Regular Season",
 * "2025-26 Postseason". recentGames drops "preseason" unless asked to keep it.
 */
export function gamelogSeasonType(displayName: unknown): string | undefined {
  if (typeof displayName !== "string") return undefined;
  const raw = displayName.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw.includes("preseason") || raw.includes("pre-season")) return "preseason";
  if (raw.includes("postseason") || raw.includes("playoff")) return "postseason";
  if (raw.includes("regular")) return "regular";
  if (raw.includes("all-star") || raw.includes("all star") || raw.includes("allstar")) return "allstar";
  const slug = raw
    .replace(/^\d{4}(?:\s*[-/]\s*(?:\d{2}|\d{4}))?\s*/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, "-");
  return slug || undefined;
}

function gamelogStamp(date: string | undefined): number {
  const parsed = date ? Date.parse(date) : Number.NaN;
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/**
 * Athlete gamelog (the 392k-token monster).
 * Joins events[gameId] metadata with seasonTypes stats on eventId.
 * Stat rows are grouped by ESPN category when the flat label list repeats.
 * Each game is tagged with seasonType and the list is newest first.
 */
export function transformGamelog(data: unknown): unknown {
  const root = d(data);
  const labels = arr<any>(root.labels);
  const labelStrings = labels.map((label) => String(label ?? ""));
  const nameStrings = arr<any>(root.names).map((name) => String(name ?? ""));
  const plan = gamelogCategoryPlan(root, labelStrings, nameStrings);
  // Longest row wins when one event is listed under more than one split.
  const statsByEventId = new Map<string, { stats: any[]; seasonType?: string }>();
  for (const st of arr<AnyObj>(root.seasonTypes)) {
    const seasonType = gamelogSeasonType(st.displayName);
    for (const cat of arr<AnyObj>(st.categories)) {
      for (const ev of arr<AnyObj>(cat.events)) {
        const eid = String(ev.eventId ?? "");
        const stats = arr<any>(ev.stats);
        if (!eid || stats.length === 0) continue;
        const previous = statsByEventId.get(eid);
        if (!previous || stats.length > previous.stats.length) {
          statsByEventId.set(eid, { stats, ...(seasonType ? { seasonType } : {}) });
        }
      }
    }
  }
  // events is a dict keyed by gameId
  const events = d(root.events);
  const games = Object.entries(events)
    .map(([gameId, evRaw]) => {
      const ev = d(evRaw);
      const opponent = d(ev.opponent);
      const team = d(ev.team);
      const eventId = String(ev.id ?? gameId);
      const joined = statsByEventId.get(eventId);
      const stats = joined?.stats ?? [];
      return {
        eventId,
        date: ev.gameDate ? String(ev.gameDate) : undefined,
        ...(joined?.seasonType ? { seasonType: joined.seasonType } : {}),
        opponent: opponent.abbreviation ? String(opponent.abbreviation) : String(opponent.displayName ?? ""),
        homeAway: team.id && ev.homeTeamId && String(team.id) === String(ev.homeTeamId) ? "H" : "A",
        result: ev.gameResult ? String(ev.gameResult) : undefined,
        score: ev.score ? String(ev.score) : undefined,
        stats: gamelogStats(plan, labelStrings, nameStrings, stats),
      };
    })
    .filter((g) => g.date !== undefined)
    .sort((a, b) => {
      const byDate = gamelogStamp(b.date) - gamelogStamp(a.date);
      if (byDate !== 0) return byDate;
      return String(b.eventId).localeCompare(String(a.eventId));
    });

  return {
    labels,
    ...(plan
      ? {
          categories: plan.map((category) => ({
            name: category.key,
            ...(category.displayName ? { displayName: category.displayName } : {}),
            labels: category.labels,
          })),
        }
      : {}),
    games,
  };
}

/**
 * Athlete splits. Structure: splitCategories[].splits[].stats (positional array
 * indexed by the top-level `labels`/`names`). Zips stats into keyed objects.
 */
export function transformAthleteSplits(data: unknown): unknown {
  const root = d(data);
  const labels = arr<any>(root.labels);
  const names = arr<any>(root.names);
  const splitCats = arr<AnyObj>(root.splitCategories);
  if (!splitCats.length) {
    // Fallback: stripRefs for safety if the structure differs
    return stripRefs(root);
  }
  return {
    labels,
    categories: splitCats.map((cat) => ({
      name: String(cat.displayName ?? cat.name ?? ""),
      splits: arr<AnyObj>(cat.splits).map((sp) => ({
        label: String(sp.displayName ?? ""),
        stats: zipStats(names.length ? names : labels, arr<any>(sp.stats)),
      })),
    })),
  };
}

/**
 * News: strip video (32-key objects), images, categories, links.
 */
export function transformNews(data: unknown): unknown {
  const root = d(data);
  const headlines = arr<AnyObj>(root.headlines);
  return {
    resultsCount: root.resultsCount,
    headlines: headlines.map((h) => {
      const links = d(h.links);
      const webLink = d(links.web);
      return {
        id: String(h.id ?? ""),
        type: h.type ? String(h.type) : undefined,
        headline: String(h.headline ?? ""),
        description: h.description ? String(h.description) : undefined,
        published: h.published ? String(h.published) : undefined,
        source: h.source ? String(h.source) : undefined,
        keywords: arr<any>(h.keywords).length
          ? arr<any>(h.keywords)
          : arr<AnyObj>(h.categories)
              .filter((c) => c.type === "team" || c.type === "league" || c.type === "athlete")
              .map((c) => String(c.description ?? ""))
              .filter(Boolean)
              .slice(0, 12),
        link: webLink.href ? String(webLink.href) : undefined,
      };
    }).map(prune),
  };
}

// ─── Slate ────────────────────────────────────────────────────────────────────

/** Injury statuses that get_slate surfaces as "key" (case-insensitive). */
export const KEY_INJURY_STATUSES = ["Out", "Doubtful"];
const KEY_INJURY_SET = new Set(KEY_INJURY_STATUSES.map((s) => s.toLowerCase()));
/** Cap per team so a long injured list can't blow the token budget. */
export const SLATE_MAX_KEY_INJURIES_PER_TEAM = 12;

export interface SlateRaw {
  scoreboard: unknown;
  injuries?: unknown;
  injuriesError?: string;
}

interface KeyInjury {
  athleteId?: string;
  player: string;
  position?: string;
  status: string;
  injury?: string;
  returnDate?: string;
}

function keyInjuriesByTeam(raw: unknown): Map<string, { key: KeyInjury[]; otherCount: number }> {
  const byTeam = new Map<string, { key: KeyInjury[]; otherCount: number }>();
  for (const bucket of arr<AnyObj>(d(raw).injuries)) {
    const teamId = bucket.id !== undefined ? String(bucket.id) : "";
    if (!teamId) continue;
    const entry = { key: [] as KeyInjury[], otherCount: 0 };
    for (const inj of arr<AnyObj>(bucket.injuries)) {
      const status = String(inj.status ?? "");
      if (NON_INJURY_STATUSES.has(status)) continue;
      if (!KEY_INJURY_SET.has(status.toLowerCase())) {
        entry.otherCount++;
        continue;
      }
      const athlete = d(inj.athlete);
      const details = d(inj.details);
      entry.key.push(prune({
        athleteId: athlete.id !== undefined ? String(athlete.id) : undefined,
        player: String(athlete.displayName ?? ""),
        position: d(athlete.position).abbreviation ?? undefined,
        status,
        injury: details.detail ? String(details.detail) : details.type ? String(details.type) : undefined,
        returnDate: details.returnDate ? String(details.returnDate) : undefined,
      }) as KeyInjury);
    }
    byTeam.set(teamId, entry);
  }
  return byTeam;
}

/**
 * Slate: one row per game for a date with identity, status/score, consensus
 * no-vig probabilities, and key (Out/Doubtful) injuries for both teams.
 * Built from exactly two upstream documents: the scoreboard and the
 * league-wide injury report (both cached).
 */
export function transformSlate(data: unknown, ctx?: Ctx): unknown {
  const raw = d(data) as SlateRaw;
  const sb = d(raw.scoreboard);
  const injuriesAvailable = raw.injuries !== undefined && !raw.injuriesError;
  const injuries = injuriesAvailable ? keyInjuriesByTeam(raw.injuries) : new Map();

  const side = (c: AnyObj | undefined, state: string, fromData: boolean) => {
    const comp = d(c);
    const team = d(comp.team);
    const id = String(team.id ?? comp.id ?? "");
    const inj = injuries.get(id);
    const key = inj?.key ?? [];
    const showInjuries = injuriesAvailable && !fromData;
    return {
      ...prune({
        id,
        abbrev: String(team.abbreviation ?? ""),
        name: String(team.displayName ?? team.name ?? ""),
        record: arr<AnyObj>(comp.records)[0]?.summary ?? arr<AnyObj>(comp.records)[0]?.displayValue,
        winner: comp.winner,
      }),
      // ESPN reports "0" before kickoff; null makes "not started" unambiguous.
      score: state !== "pre" && comp.score !== undefined && comp.score !== "" ? String(comp.score) : null,
      // null = injury report unavailable, or the game came from the historical export.
      keyInjuries: showInjuries ? key.slice(0, SLATE_MAX_KEY_INJURIES_PER_TEAM) : null,
      ...(showInjuries && key.length > SLATE_MAX_KEY_INJURIES_PER_TEAM
        ? { keyInjuriesOmitted: key.length - SLATE_MAX_KEY_INJURIES_PER_TEAM }
        : {}),
      ...(showInjuries ? { otherInjuryCount: inj?.otherCount ?? 0 } : {}),
    };
  };

  const games = arr<AnyObj>(sb.events).map((ev) => {
    const comp = d(arr<AnyObj>(ev.competitions)[0]);
    const competitors = arr<AnyObj>(comp.competitors);
    const odds = compactOddsBlock(comp.odds, ctx);
    const c = odds?.consensus;
    const status = compactStatus(d(ev.status));
    const fromData = ev.coverage === "data";
    return {
      eventId: String(ev.id ?? ""),
      ...(ev.coverage === "data" || ev.coverage === "espn" ? { source: ev.coverage } : {}),
      startUtc: ev.date ? String(ev.date) : comp.date ? String(comp.date) : null,
      name: String(ev.shortName ?? ev.name ?? ""),
      status,
      neutralSite: comp.neutralSite === true,
      home: side(competitors.find((x) => x.homeAway === "home"), status.state, fromData),
      away: side(competitors.find((x) => x.homeAway === "away"), status.state, fromData),
      odds: {
        providers: c?.providers ?? [],
        homeNoVigProb: c?.homeNoVigProb ?? null,
        awayNoVigProb: c?.awayNoVigProb ?? null,
        drawNoVigProb: c?.drawNoVigProb ?? null,
        homeMoneyLine: odds?.markets[0]?.homeMoneyLine ?? null,
        awayMoneyLine: odds?.markets[0]?.awayMoneyLine ?? null,
        drawMoneyLine: odds?.markets[0]?.drawMoneyLine ?? null,
        homeSpread: c?.homeSpread ?? null,
        total: c?.total ?? null,
        reason: fromData
          ? "odds are not in the historical games export"
          : c ? c.reason : "no odds on the scoreboard for this game (common for completed or far-future games)",
      },
    };
  });

  const args = ctx?.args ?? {};
  const injuriesNote = raw.injuriesError
    ? `Injury report unavailable: ${raw.injuriesError}`
    : injuriesAvailable && injuries.size === 0
      ? "ESPN returned an empty injury report for this league; an empty keyInjuries list does not confirm a healthy roster."
      : undefined;
  const body = (slice: AnyObj[], page: PageInfo | undefined) => prune({
    sport: args.sport !== undefined ? String(args.sport) : undefined,
    league: args.league !== undefined ? String(args.league) : (arr<AnyObj>(sb.leagues)[0]?.slug ?? undefined),
    date: args.date !== undefined ? String(args.date) : d(sb.day).date ?? (typeof sb.day === "string" ? sb.day : undefined),
    gameCount: slice.length,
    spreadConvention: SPREAD_CONVENTION,
    noVigMethod: NO_VIG_METHOD,
    keyInjuryStatuses: KEY_INJURY_STATUSES,
    injuriesAvailable,
    injuriesNote,
    source: typeof sb.source === "string" ? sb.source : undefined,
    sourceNote: typeof sb.sourceNote === "string" ? sb.sourceNote : undefined,
    days: Array.isArray(sb.days) ? sb.days : undefined,
    ...(page ? { page } : {}),
    games: slice,
  });
  const offset = offsetFrom(ctx);
  if (offset === 0) {
    const full = body(games, undefined);
    if (jsonTokens(full) <= tokenBudget()) return full;
  }
  const fitted = fitSlice(games, offset, body);
  return body(fitted.slice, fitted.page);
}

function yearOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  if (value && typeof value === "object" && "year" in (value as AnyObj)) return yearOf((value as AnyObj).year);
  if (value && typeof value === "object" && "number" in (value as AnyObj)) return yearOf((value as AnyObj).number);
  return undefined;
}

/** College polls (AP, coaches, CFP). Pro leagues 404; the handler returns `unavailable`. */
export function transformRankings(data: unknown): unknown {
  const root = d(data);
  const polls = arr<AnyObj>(root.rankings).map((poll) => ({
    name: String(poll.name ?? ""),
    shortName: poll.shortName ? String(poll.shortName) : undefined,
    ranks: arr<AnyObj>(poll.ranks).flatMap((row) => {
      const rank = Number(row.current);
      if (!Number.isFinite(rank)) return [];
      const num = (value: unknown) => {
        if (value === undefined || value === null || value === "") return undefined;
        const n = Number(value);
        return Number.isFinite(n) ? n : undefined;
      };
      return [prune({
        rank,
        previous: num(row.previous),
        points: num(row.points),
        firstPlaceVotes: num(row.firstPlaceVotes),
        trend: row.trend !== undefined ? String(row.trend) : undefined,
        record: row.recordSummary ? String(row.recordSummary) : undefined,
        team: compactTeam(d(row.team)),
      })];
    }),
  }));
  return prune({
    season: yearOf(root.latestSeason) ?? yearOf(root.requestedSeason) ?? yearOf(root.season),
    week: yearOf(root.latestWeek) ?? yearOf(root.week),
    unavailable: root.unavailable ? String(root.unavailable) : undefined,
    polls,
  });
}

function powerRank(stats: Record<string, string>): number {
  for (const key of ["fpirank", "bpirank"]) {
    if (stats[key] !== undefined) {
      const n = parseFloat(stats[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return Number.POSITIVE_INFINITY;
}

/** BPI (basketball) and FPI (football). Team id is taken from the Core $ref. */
export function transformPowerIndex(data: unknown): unknown {
  const root = d(data);
  const teams = arr<AnyObj>(root.items).map((item) => {
    const stats: Record<string, string> = {};
    for (const bucket of [item.stats, item.predictives, item.efficiencies]) {
      for (const stat of arr<AnyObj>(bucket)) {
        const name = String(stat.name ?? "");
        if (!name || name in stats) continue;
        stats[name] = String(stat.displayValue ?? stat.value ?? "");
      }
    }
    return {
      teamId: idFromRef(item.team, "teams") ?? "",
      stats,
    };
  }).sort((a, b) => powerRank(a.stats) - powerRank(b.stats));
  return prune({
    season: yearOf(root.season),
    unavailable: root.unavailable ? String(root.unavailable) : undefined,
    teams,
  });
}

const FUTURES_OUTCOME_CAP = 40;

/** Championship and award futures. Names are not inline; ids come from $ref. */
export function transformFutures(data: unknown): unknown {
  const root = d(data);
  const markets = arr<AnyObj>(root.items).flatMap((market) =>
    arr<AnyObj>(market.futures).map((book) => {
      const outcomes = arr<AnyObj>(book.books);
      return {
        id: String(market.id ?? ""),
        name: String(market.displayName ?? market.name ?? ""),
        provider: d(book.provider).name ? String(d(book.provider).name) : undefined,
        outcomeCount: outcomes.length,
        outcomes: outcomes.slice(0, FUTURES_OUTCOME_CAP).map((row) => prune({
          teamId: idFromRef(row.team, "teams"),
          athleteId: idFromRef(row.athlete, "athletes"),
          odds: String(row.value ?? ""),
        })),
      };
    }),
  );
  return prune({
    season: yearOf(root.season),
    unavailable: root.unavailable ? String(root.unavailable) : undefined,
    note: !root.unavailable && markets.length === 0
      ? "ESPN published no futures for this season."
      : undefined,
    markets,
  });
}

/** Team season stat line. Keeps the total split only; per-situation splits are omitted. */
export function transformTeamStats(data: unknown): unknown {
  const root = d(data);
  const results = d(root.results);
  const totals = d(results.stats);
  const categories = arr<AnyObj>(totals.categories).map((category) => {
    const stats: Record<string, string> = {};
    for (const stat of arr<AnyObj>(category.stats)) {
      const key = String(stat.abbreviation ?? stat.name ?? "");
      if (!key) continue;
      stats[key] = String(stat.displayValue ?? stat.value ?? "");
    }
    return {
      name: String(category.name ?? ""),
      displayName: category.displayName ? String(category.displayName) : undefined,
      stats,
    };
  });
  const season = d(root.season).year ? root.season : root.requestedSeason;
  return prune({
    season: season
      ? prune({
          year: d(season).year !== undefined ? Number(d(season).year) : undefined,
          name: d(season).displayName ? String(d(season).displayName) : undefined,
          type: d(season).name ? String(d(season).name) : undefined,
        })
      : undefined,
    team: compactTeam(d(root.team)),
    categories,
  });
}
