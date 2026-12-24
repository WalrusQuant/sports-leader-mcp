/**
 * Zod output schemas for the most-used tools, exposed as MCP `outputSchema`.
 *
 * Design notes:
 * - Objects are `.loose()` so the JSON Schema clients see allows
 *   additional properties. This server only ever *adds* fields to compact
 *   output, so a client validating against today's schema keeps working.
 * - Every schema is wrapped by `withEnvelope`: top-level fields become optional
 *   and the server's two non-compact shapes are allowed —
 *     1. the token-budget truncation envelope `{ truncated: true, ... }`, and
 *     2. `raw=true` mode, where structuredContent is `{ raw: true, response }`
 *        (the text content still carries the untouched ESPN JSON).
 *   Nested shapes stay strictly typed.
 */
import { z } from "zod";

const obj = <T extends z.ZodRawShape>(shape: T) => z.object(shape).loose();
const str = z.string();
const optStr = z.string().optional();
const nullableNum = z.number().nullable();

function withEnvelope<T extends z.ZodRawShape>(shape: T) {
  const optionalShape = Object.fromEntries(
    Object.entries(shape).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()]),
  ) as unknown as { [K in keyof T]: z.ZodOptional<T[K]> };
  return z
    .object({
      ...optionalShape,
      // token-budget envelope
      truncated: z.literal(true).optional(),
      estimatedTokens: z.number().optional(),
      budgetTokens: z.number().optional(),
      message: z.string().optional(),
      dataSummary: z.record(z.string(), z.unknown()).optional(),
      // raw=true mode
      raw: z.literal(true).optional(),
      response: z.unknown().optional(),
    })
    .loose();
}

// ─── Shared pieces ────────────────────────────────────────────────────────────

export const compactTeamSchema = obj({
  id: str,
  abbrev: str,
  name: str,
  displayName: optStr,
});

export const statusSchema = obj({
  state: str.describe("pre | in | post"),
  detail: str,
});

export const normalizedMarketSchema = obj({
  provider: str,
  providerId: z.string().nullable(),
  threeWay: z.boolean().describe("True when a draw is a possible outcome (soccer)."),
  homeMoneyLine: nullableNum.describe("American odds, e.g. -225 or 185."),
  awayMoneyLine: nullableNum,
  drawMoneyLine: nullableNum,
  homeImpliedProb: nullableNum.describe("Break-even probability including vig."),
  awayImpliedProb: nullableNum,
  drawImpliedProb: nullableNum,
  homeNoVigProb: nullableNum.describe("Vig-free probability; home+away(+draw) sums to 1."),
  awayNoVigProb: nullableNum,
  drawNoVigProb: nullableNum,
  overround: nullableNum.describe("Bookmaker margin: sum of implied probabilities minus 1."),
  noVigReason: z.string().nullable().describe("Why no-vig is null, when it is."),
  homeSpread: nullableNum.describe("Home team spread; negative = home favored."),
  total: nullableNum,
});

export const consensusSchema = obj({
  providerCount: z.number(),
  providers: z.array(str),
  homeNoVigProb: nullableNum,
  awayNoVigProb: nullableNum,
  drawNoVigProb: nullableNum,
  homeSpread: nullableNum,
  total: nullableNum,
  method: str,
  reason: z.string().nullable(),
});

const oddsBlockSchema = obj({
  markets: z.array(normalizedMarketSchema),
  consensus: consensusSchema,
});

// ─── get_scoreboard ───────────────────────────────────────────────────────────

const coverageDaySchema = obj({
  date: str,
  source: z.enum(["data", "espn"]),
  games: z.number(),
});

const pageSchema = obj({
  offset: z.number(),
  returned: z.number(),
  total: z.number(),
  note: str,
});

export const scoreboardOutput = withEnvelope({
  date: z.unknown(),
  source: z.enum(["data", "espn", "mixed"]).optional(),
  sourceNote: optStr,
  days: z.array(coverageDaySchema).optional(),
  page: pageSchema.optional(),
  spreadConvention: optStr,
  noVigMethod: optStr,
  events: z.array(
    obj({
      id: str,
      date: str.describe("Start time, ISO-8601 UTC."),
      name: str,
      source: z.enum(["data", "espn"]).optional(),
      status: statusSchema,
      venue: obj({ name: str, city: z.unknown().optional() }).optional(),
      competitors: z.array(
        obj({
          homeAway: str,
          winner: z.boolean().optional(),
          team: obj({ id: optStr, abbrev: optStr, name: optStr, displayName: optStr }),
          athlete: obj({ id: optStr, name: optStr }).optional(),
          order: z.number().optional(),
          score: str,
          linescores: z.array(str).optional(),
          record: optStr,
        }),
      ),
      odds: oddsBlockSchema.optional(),
    }),
  ),
});

// ─── get_game_summary ─────────────────────────────────────────────────────────

const looseRecord = z.record(z.string(), z.unknown());

export const gameSummaryOutput = withEnvelope({
  game: obj({
    id: str,
    date: optStr,
    status: statusSchema,
    competitors: z.array(
      obj({
        homeAway: str,
        winner: z.boolean().optional(),
        team: compactTeamSchema.optional(),
        score: str,
        linescores: z.array(str).optional(),
        record: optStr,
      }),
    ),
  }),
  boxscore: obj({ teams: z.array(looseRecord), players: z.array(looseRecord) }).optional(),
  leaders: z.array(looseRecord).optional(),
  plays: obj({ count: z.number(), scoring: z.array(looseRecord), recent: z.array(looseRecord) }).optional(),
  winProbability: obj({ count: z.number(), samples: z.array(looseRecord) }).optional(),
  gameInfo: looseRecord.optional(),
  broadcasts: z.unknown().optional(),
  standings: looseRecord.optional(),
  odds: obj({
    markets: z.array(normalizedMarketSchema),
    consensus: consensusSchema,
    spreadConvention: str,
    noVigMethod: str,
  }).optional(),
});

// ─── get_game_odds ────────────────────────────────────────────────────────────

const teamRefSchema = obj({
  id: z.string().nullable(),
  abbrev: z.string().nullable(),
  name: optStr,
});

export const gameOddsOutput = withEnvelope({
  eventId: z.string().nullable(),
  startUtc: z.string().nullable().describe("ISO-8601 UTC start time (null if event lookup failed)."),
  homeTeam: teamRefSchema,
  awayTeam: teamRefSchema,
  consensus: consensusSchema,
  spreadConvention: str,
  noVigMethod: str,
  count: z.number().optional(),
  name: optStr,
  fights: z.array(z.unknown()).optional(),
  odds: z.array(
    normalizedMarketSchema
      .omit({ provider: true })
      .extend({
        provider: str,
        details: optStr,
        spread: z.number().optional().describe("ESPN's raw spread field (home-relative)."),
        overUnder: z.number().optional(),
        overOdds: z.number().optional(),
        underOdds: z.number().optional(),
        home: looseRecord,
        away: looseRecord,
        open: looseRecord,
        current: looseRecord,
      })
      .loose(),
  ),
});

// ─── get_injuries ─────────────────────────────────────────────────────────────

export const injuriesOutput = withEnvelope({
  timestamp: z.unknown(),
  season: z.unknown(),
  injuries: z.array(
    obj({
      team: str,
      teamId: optStr,
      injuries: z.array(
        obj({
          player: str,
          athleteId: optStr,
          position: optStr,
          team: str,
          status: str,
          injury: optStr,
          returnDate: optStr,
          date: optStr,
          note: optStr,
        }),
      ),
    }),
  ),
});

// ─── get_athlete_gamelog ──────────────────────────────────────────────────────

/** Flat when every label is unique. Nested by category when a label repeats. */
const gamelogStatValue = z.union([str, z.record(z.string(), str)]);

export const gamelogOutput = withEnvelope({
  labels: z.array(z.unknown()),
  // Present when ESPN's category counts partition `labels` (football). Omitted
  // for a single-category log (MLB, NBA, NHL), which keeps a flat stats map.
  categories: z.array(
    obj({
      name: str,
      displayName: optStr,
      labels: z.array(str),
    }),
  ),
  games: z.array(
    obj({
      eventId: str,
      date: optStr,
      seasonType: optStr,
      opponent: str,
      homeAway: z.enum(["H", "A"]),
      result: optStr,
      score: optStr,
      stats: z.record(z.string(), gamelogStatValue),
    }),
  ),
});

const reportInjury = obj({
  status: str,
  summary: optStr,
  type: optStr,
  detail: optStr,
  side: optStr,
  location: optStr,
  returnDate: optStr,
  date: optStr,
});

const reportGame = obj({
  eventId: str,
  date: optStr,
  seasonType: optStr,
  opponent: str,
  homeAway: z.enum(["H", "A"]),
  result: optStr,
  score: optStr,
  stats: z.record(z.string(), gamelogStatValue),
});

export const playerReportOutput = withEnvelope({
  resolved: z.boolean(),
  reason: z.enum(["ambiguous", "not_found"]).optional(),
  query: optStr,
  sport: optStr,
  league: optStr,
  candidates: z
    .array(
      obj({
        id: str,
        name: str,
        team: optStr,
        league: optStr,
        sport: optStr,
        position: optStr,
      }),
    )
    .optional(),
  athlete: obj({
    id: str,
    name: optStr,
    team: optStr,
    position: optStr,
    injury: reportInjury.optional(),
  }).optional(),
  season: obj({
    year: z.number().optional(),
    categories: z.array(
      obj({
        name: str,
        position: optStr,
        team: obj({ id: optStr, abbrev: optStr, name: optStr, displayName: optStr }).optional(),
        stats: z.record(z.string(), str),
      }),
    ),
  }).optional(),
  recent: z.array(reportGame).optional(),
  // Named splits when ESPN publishes splitCategories. Some athletes get the
  // ref-stripped document instead, so this stays an open object.
  splits: z.record(z.string(), z.unknown()).optional(),
  errors: z.record(z.string(), str).optional(),
  sources: z.array(obj({ block: str, path: str })).optional(),
});

const trendNumber = z.number();

export const playerTrendsOutput = withEnvelope({
  resolved: z.boolean(),
  reason: z.enum(["ambiguous", "not_found", "wrong_group"]).optional(),
  dataset: str,
  league: str,
  statGroup: optStr,
  by: z.enum(["home_away", "opponent", "month", "rest"]),
  seasons: z.array(z.number()).optional(),
  updated_at: str,
  player: obj({
    query: optStr,
    id: z.union([z.string(), z.number()]).optional(),
    name: optStr,
  }),
  candidates: z
    .array(obj({ id: z.union([z.string(), z.number()]), name: optStr }))
    .optional(),
  groups: z.array(
    obj({
      key: str,
      games: trendNumber,
      avg: z.record(z.string(), trendNumber),
      total: z.record(z.string(), trendNumber),
    }),
  ),
  columns: z.array(str).optional(),
});

// ─── get_slate ────────────────────────────────────────────────────────────────

const keyInjurySchema = obj({
  athleteId: optStr,
  player: str,
  position: optStr,
  status: str,
  injury: optStr,
  returnDate: optStr,
});

const slateSideSchema = obj({
  id: str,
  abbrev: str,
  name: str,
  record: optStr,
  winner: z.boolean().optional(),
  score: z.string().nullable(),
  keyInjuries: z.array(keyInjurySchema).nullable().describe("null = injury report unavailable."),
  keyInjuriesOmitted: z.number().optional(),
  otherInjuryCount: z.number().optional().describe("Injured players with other statuses (Questionable, IL, IR, ...)."),
});

const teamIdentity = obj({ id: optStr, abbrev: optStr, name: optStr, displayName: optStr });

export const rankingsOutput = withEnvelope({
  season: z.number().optional(),
  week: z.number().optional(),
  unavailable: optStr,
  polls: z.array(
    obj({
      name: str,
      shortName: optStr,
      ranks: z.array(
        obj({
          rank: z.number(),
          previous: z.number().optional(),
          points: z.number().optional(),
          firstPlaceVotes: z.number().optional(),
          trend: optStr,
          record: optStr,
          team: teamIdentity.optional(),
        }),
      ),
    }),
  ),
});

export const powerIndexOutput = withEnvelope({
  season: z.number().optional(),
  unavailable: optStr,
  teams: z.array(
    obj({
      teamId: str,
      stats: z.record(z.string(), str),
    }),
  ),
});

export const teamStatsOutput = withEnvelope({
  season: obj({ year: z.number().optional(), name: optStr, type: optStr }).optional(),
  team: teamIdentity.optional(),
  categories: z.array(
    obj({
      name: str,
      displayName: optStr,
      stats: z.record(z.string(), str),
    }),
  ),
});

export const futuresOutput = withEnvelope({
  season: z.number().optional(),
  unavailable: optStr,
  note: optStr,
  markets: z.array(
    obj({
      id: str,
      name: str,
      provider: optStr,
      outcomeCount: z.number(),
      outcomes: z.array(
        obj({
          teamId: optStr,
          athleteId: optStr,
          odds: str,
        }),
      ),
    }),
  ),
});

const marketVenue = z.enum(["kalshi", "polymarket", "polymarket_us"]);
const venueStatus = z.enum(["ok", "no market found", "error"]);

const predictionVenue = obj({
  venue: marketVenue,
  status: venueStatus,
  matchedBy: z.string().nullable(),
  error: optStr,
  slug: z.string().nullable().optional(),
  usId: z.string().nullable().optional(),
  priceSource: optStr,
  events: z.array(obj({})).optional(),
});

export const kalshiMarketsOutput = withEnvelope({
  league: str,
  market: str,
  fetchedAt: str,
  averaged: z.literal(false),
  pricesNote: optStr,
  note: optStr,
  events: z.array(
    obj({
      eventTicker: str,
      scheduledDate: z.string().nullable(),
      markets: z.array(obj({ ticker: str, priceSource: str })),
    }),
  ),
});

export const polymarketMarketsOutput = withEnvelope({
  league: str,
  marketType: str,
  fetchedAt: str,
  averaged: z.literal(false),
  pricesNote: optStr,
  venues: z.array(predictionVenue),
});

export const marketOddsOutput = withEnvelope({
  sport: str,
  league: str,
  eventId: z.string().nullable(),
  fetchedAt: str,
  matchedBy: z.string().nullable(),
  averaged: z.literal(false),
  pricesNote: optStr,
  game: obj({
    name: str,
    startUtc: str,
    easternDate: str,
    away: obj({ abbrev: str }),
    home: obj({ abbrev: str }),
  }).nullable(),
  venues: z.array(predictionVenue),
});

export const slateOutput = withEnvelope({
  sport: optStr,
  league: optStr,
  date: optStr,
  gameCount: z.number(),
  source: z.enum(["data", "espn", "mixed"]).optional(),
  sourceNote: optStr,
  days: z.array(coverageDaySchema).optional(),
  page: pageSchema.optional(),
  spreadConvention: str,
  noVigMethod: str,
  keyInjuryStatuses: z.array(str),
  injuriesAvailable: z.boolean(),
  injuriesNote: optStr,
  games: z.array(
    obj({
      eventId: str,
      source: z.enum(["data", "espn"]).optional(),
      startUtc: z.string().nullable(),
      name: str,
      status: statusSchema,
      neutralSite: z.boolean(),
      home: slateSideSchema,
      away: slateSideSchema,
      odds: obj({
        providers: z.array(str),
        homeNoVigProb: nullableNum,
        awayNoVigProb: nullableNum,
        drawNoVigProb: nullableNum,
        homeMoneyLine: nullableNum,
        awayMoneyLine: nullableNum,
        drawMoneyLine: nullableNum,
        homeSpread: nullableNum,
        total: nullableNum,
        reason: z.string().nullable(),
      }),
    }),
  ),
});

const previewSide = obj({
  id: str,
  abbr: str,
});

const probableSide = obj({
  player: str,
  role: str,
  status: str,
});

const lineupPlayer = obj({
  player: str,
  position: optStr,
  slot: optStr,
  role: optStr,
  status: optStr,
});

const kalshiWinner = obj({
  ticker: str,
  team: str,
  bid: nullableNum,
  ask: nullableNum,
  last: nullableNum,
});

const polymarketWinner = obj({
  slug: str,
  team: str,
  mid: nullableNum,
  label: z.literal("mid").optional(),
});

const previewWeather = z.union([
  z.null(),
  obj({ indoor: z.literal(true) }),
  obj({
    tempF: nullableNum,
    condition: z.string().nullable(),
    windMph: nullableNum.describe("Sustained wind in mph. Null when ESPN omits it. Never a gust."),
    gustMph: nullableNum.describe("Wind gust in mph. Null when ESPN omits it."),
    precipPct: nullableNum,
  }),
]);

/** get_game_preview. Markets is the string when neither venue has a winner price. */
export const previewOutput = withEnvelope({
  event: obj({
    id: str,
    startUtc: str,
    venue: z.string().nullable(),
    indoor: z.boolean().nullable(),
    home: previewSide,
    away: previewSide,
  }),
  injuries: obj({
    home: z.array(obj({ player: str, status: str, detail: z.string().nullable() })),
    away: z.array(obj({ player: str, status: str, detail: z.string().nullable() })),
  }),
  probables: z.union([
    z.null(),
    obj({
      home: z.union([z.null(), probableSide]),
      away: z.union([z.null(), probableSide]),
    }),
  ]),
  lineups: z.union([
    z.null(),
    obj({
      home: z.array(lineupPlayer),
      away: z.array(lineupPlayer),
      asOf: z.string().nullable(),
    }),
  ]),
  weather: previewWeather,
  markets: z.union([
    z.literal("no market found"),
    obj({
      kalshi: z.union([z.array(kalshiWinner), z.literal("no market found")]),
      polymarketUS: z.union([z.array(polymarketWinner), z.literal("no market found")]),
    }),
  ]),
  errors: z.record(z.string(), str),
  sources: z.array(str),
});
