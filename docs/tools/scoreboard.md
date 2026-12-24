# Scoreboard and game tools

All tools return compact JSON by default and accept optional `raw: true`. `get_scoreboard`, `get_game_summary`, `get_game_odds`, `get_slate`, and `get_game_preview` publish an MCP `outputSchema`.

## `get_scoreboard`

Entry point for games. Returns event IDs, dates, status, teams, final/current scores, period scores, records, and venue. When ESPN lists odds for an event, it also includes an `odds` block (`markets` + `consensus`) using the normalized fields described under `get_game_odds`.

Parameters: `sport`, `league`, optional `date` (`YYYYMMDD`), `dateRange` (`YYYYMMDD-YYYYMMDD`), `week`, `seasonType`, `groups`, `offset`, and `raw`.

Men's and women's college basketball default `groups` to `50` (every Division I game) and request `limit=400`. The bare scoreboard is a short featured list: on 2026-11-15 it returned 6 of 44 Division I men's games and omitted Wisconsin (team id 275), and 12 of 72 women's games. A grouped scoreboard also stops at 100 events unless `limit` is set (155 men's games on 2026-02-07). Pass `groups` to request one conference. A `week` query stays on ESPN's own page, because an opening week is about 470 games and the compact scoreboard for that many games exceeds the token budget. College football already returns every FBS game with no group. Other leagues are unchanged.

`dateRange` is not sent as `dates=YYYYMMDD-YYYYMMDD`. ESPN returns HTTP 400 for that form on every league scoreboard. Days that are still on ESPN are requested one at a time (four at a time, at most 14 of those days), deduped by id, and sorted by start time. A range that ends before it starts is an error before any request.

Days older than the games file and older than today and the previous 2 US-Eastern days are one query against the public `games` Parquet for `mlb`, `nba`, `nfl`, `nhl`, `college-football` (`cfb`), and `mens-college-basketball` (`cbb`). Freshness is the earlier of that file's `updated_at` and the manifest `generated_at`. `game_id` is the ESPN event id, so the same game has the same id on either source. Period scores, records, odds, and broadcasts are omitted. `source` is `data`, `espn`, or `mixed`. `days` lists every requested date with its source and its full game count. A season-length range is allowed when the export covers it. If the compact JSON would exceed the token budget, the tool returns a `page` (`offset`, `returned`, `total`, `note`) and `offset` fetches the next slice. `days` is not shortened with the page.

Today, the previous 2 Eastern days, future days, a week query, a season the manifest does not have, and every other league stay on ESPN. A `groups` value other than omitted (or `50` for men's college basketball, which is the Division I set the file contains) stays on ESPN, because the file has no conference column. Women's college basketball is not in the export. If the manifest or the file cannot be read, the day falls back to ESPN when the ESPN days are 14 or fewer. A longer range errors instead of requesting every day. Men's and women's college basketball ESPN days still use the Division I query (`groups=50`, `limit=400`, or the `groups` you passed). A `week` query, including NFL and college football, stays one ESPN request and does not add the Division I group. A response that is only live or future ESPN days does not add `source`.

Individual sports (golf, tennis, racing) put the player on `competitor.athlete` rather than `competitor.team`. Compact output adds `athlete` (`id`, `name`) and `order` when that name is present. Team sports are unchanged.

Compact shape:

```json
{
  "date": "20260821",
  "events": [{
    "id": "401873285",
    "date": "2026-08-21T02:00Z",
    "name": "SF @ LAC",
    "status": { "state": "post", "detail": "Final" },
    "competitors": [{
      "homeAway": "home",
      "team": { "id": "24", "abbrev": "LAC", "name": "Chargers" },
      "score": "17",
      "linescores": ["0", "3", "6", "8"]
    }]
  }]
}
```

## `get_game_summary`

The richest compact single-game call. Returns:

- Game ID, date, status, competitors, scores, and period scores
- Team statistics and player box-score categories
- Leaders grouped by team and category
- All scoring plays plus the 20 most recent plays
- Up to 25 sampled win-probability points
- Venue/game information, broadcasts, and standings context when ESPN supplies them

Parameters: `sport`, `league`, `eventId`, and optional `raw`.

Use `get_game_plays` for every play and `get_game_probabilities` for the full probability timeline.

When ESPN lists odds (pickcenter), the summary also includes an `odds` block with the normalized fields described under `get_game_odds`. After the text block, the result carries `resource_link` items for `espn://{sport}/{league}/game/{eventId}/plays`, `/probabilities`, `/odds`, and `espn://{sport}/{league}/injuries`; reading one returns the same compact JSON as the matching tool. Links are omitted in `raw` mode and on truncation envelopes.

## `get_game_plays`

Returns compact play records with `id`, sequence, period, game clock, wall clock, type, text, scoring flag, running score, team ID, and participant IDs when supplied.

Parameters: `sport`, `league`, `eventId`, optional `limit` (default `400`), and `raw`.

## `get_game_odds`

Returns event identity plus one record per provider. Each record keeps the original fields (provider, details, spread, overUnder, prices, home/away, open/current) and adds normalized numbers for comparison with prediction-market prices.

Parameters: `sport`, `league`, `eventId`, optional `providerId`, and `raw`. Compact mode makes one extra small, cached core-API event call to get the start time and team abbreviations. A UFC card id is not itself a competition, so the tool loads each fight competition and reads DraftKings `homeAthleteOdds` and `awayAthleteOdds`. Fighter names come from the scoreboard competition, because the core event only links athlete ids. A fight competition id is resolved back to its card.

Compact shape (abridged):

```json
{
  "eventId": "401872980",
  "startUtc": "2026-10-09T00:15Z",
  "homeTeam": { "id": "6", "abbrev": "DAL" },
  "awayTeam": { "id": "27", "abbrev": "TB" },
  "consensus": { "providerCount": 1, "providers": ["Draft Kings"], "homeNoVigProb": 0.7958, "awayNoVigProb": 0.2042, "drawNoVigProb": null, "homeSpread": -9.5, "total": 47.5, "method": "...", "reason": null },
  "spreadConvention": "homeSpread is the home team's spread: negative means the home team is favored ...",
  "odds": [{
    "provider": "Draft Kings", "details": "DAL -9.5", "spread": -9.5, "overUnder": 47.5,
    "home": { "favorite": true, "moneyLine": -485 }, "away": { "favorite": false, "moneyLine": 370 },
    "providerId": "100", "threeWay": false,
    "homeMoneyLine": -485, "awayMoneyLine": 370, "drawMoneyLine": null,
    "homeImpliedProb": 0.8291, "awayImpliedProb": 0.2128,
    "homeNoVigProb": 0.7958, "awayNoVigProb": 0.2042, "overround": 0.0418,
    "noVigReason": null, "homeSpread": -9.5, "total": 47.5
  }]
}
```

Soccer markets are three-way: `drawMoneyLine`, `drawImpliedProb`, and `drawNoVigProb` are filled in, and the no-vig split covers all three outcomes. When a price is missing, the no-vig fields are `null` and `noVigReason` explains why.

Provider IDs are available at `sports://reference/betting-providers`.

## `get_game_probabilities`

Returns the full compact probability series as `{ playId, homeWinPct, awayWinPct }` records.

Parameters: `sport`, `league`, `eventId`, optional `limit` (default `200`), and `raw`.

Hockey and soccer are not published on this Core endpoint, and a game that has not started often is not either. Those return HTTP 400. The tool then returns `count: 0`, `probabilities: []`, and `unavailable` with ESPN's message instead of a tool error. A bad event id is still an error (HTTP 404).

## `get_slate`

One call per game day. Returns every game with `eventId`, `startUtc`, `name`, `status`, `neutralSite`, `home`/`away` (`id`, `abbrev`, `name`, `record`, `score` — `null` before start — `keyInjuries`, `otherInjuryCount`), and `odds` (consensus `homeNoVigProb`/`awayNoVigProb`/`drawNoVigProb`, first provider's moneylines, `homeSpread`, `total`, `reason` when there are no odds).

Parameters: `sport`, `league`, optional `date` (`YYYYMMDD`, ESPN's US-Eastern game day; omit for the current slate), optional `dateRange` (`YYYYMMDD-YYYYMMDD`), optional `groups` (same Division I default as `get_scoreboard`), optional `offset` (the next page when the note says the slate was shortened), optional `includeInjuries` (default `true`), and `raw`.

A `dateRange` uses the same split as `get_scoreboard`: the games export for older days, ESPN for today, the previous 2 US-Eastern days, the future, and anything the export cannot serve (at most 14 of those ESPN days). The injury report is still one current league report, not one report per day, and it is applied only to ESPN games. A slate that is entirely from the export does not fetch it. On those games `keyInjuries` is null and the odds fields are null, with `reason` saying the export has no odds.

`keyInjuries` lists players marked `Out` or `Doubtful` (up to 12 per team). It is `null` when the injury report is unavailable, and `injuriesNote` explains why. ESPN returns empty injury reports for some leagues (for example EPL and NCAAF); `injuriesNote` flags that too. Upstream cost is two cached calls: the scoreboard and the league injury report.

`get_slate` adds a `resource_link` to `espn://{sport}/{league}/injuries`. The slate itself is also readable as `espn://{sport}/{league}/slate/{date}`.

## `get_game_preview`

One game in one call. Returns the event (`id`, `startUtc`, `venue`, `indoor`, `home` and `away` with `id` and `abbr`), injuries, probables, lineups, weather, and Kalshi and Polymarket US winner prices. There are no sportsbook lines.

Parameters: `sport`, `league`, and either `eventId` or `team`. `date` is `YYYYMMDD`. With `team` and no date, the day is today in America/Chicago. The team has to match one game. `include` is any of `injuries`, `probables`, `lineups`, `weather`, and `markets` (default all). `raw` is accepted.

Injuries, weather, and the venue name come from the ESPN summary (`injuries`, `gameInfo.weather`, `gameInfo.venue`). An indoor venue is `{ "indoor": true }`. The summary venue often omits `indoor`; the scoreboard venue flag is used then. Current summaries publish `temperature`, `conditionId`, `gust`, and `precipitation`. `condition` is the AccuWeather label for that id. The table covers icon codes 1–44. Code 8 is `Dreary (Overcast)`. Code 37 is `Hazy Moonlight`. Codes 36 and 38 are `Intermittent Clouds` and `Mostly Cloudy`. Codes 9, 10, 27, and 28 are unused and stay unlabeled. Labels are title case, with "with" and "Thunderstorms" spelled out. `windMph` is sustained wind only (`windSpeed`, a string such as `NW 12 mph`, or a nested wind speed) and is null when ESPN does not send one. `gustMph` is the gust, including 0. A gust is never copied into `windMph`.

Probable pitchers (MLB) and goalies (NHL) are `competitors[].probables` on the scoreboard. Other leagues return `probables: null`. NBA, MLB, and NHL lineups are the latest Parquet rows for that game, the same query path as [`get_lineups`](data.md#get_lineups). NHL rows in that file come from the official NHL API: starting goalies are the ESPN probables before the game and the NHL box score after it, and lines and pairs come from the official shift charts. The file does not use Daily Faceoff. Other leagues return `lineups: null`.

Winner prices reuse `get_market_odds`. Kalshi is `{ ticker, team, bid, ask, last }` for each side. Polymarket US is `{ slug, team, mid }` for each side. A missing venue on an otherwise priced game is `"no market found"` for that venue. When neither venue has a price, `markets` itself is `"no market found"`. Postponed games keep the original date in the Kalshi ticker.

`errors` names a block whose fetch failed. The other blocks stay. `sources` lists the feeds that answered.
