/**
 * Golf, boxing, and MMA market fixtures. No live calls.
 */
import test, { after, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { apiCache } from "../client.js";
import { installFixtureFetch } from "../fixture-fetch.js";
import { resetMarketClient } from "./http.js";
import { LEAGUES, resolveLeague } from "./aliases.js";
import { buildFightEvents, isGammaFightSlug } from "./combat.js";
import { buildGolfEvents, golfEventTour, golfTourOf, isLivSport } from "./golf.js";
import { personHits } from "./names.js";
import { parseFightEventTicker, parseGolfEventTicker } from "./parse.js";
import { getKalshiMarkets, getMarketOdds, getPolymarketMarkets } from "./service.js";
import { getGameOdds } from "../tools/scoreboard.js";
import { transformGameOdds } from "../transforms.js";
import { normalizeMarket } from "../odds.js";

const FIXTURES = join(process.cwd(), "test", "fixtures", "markets");
const read = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));

test("golf, boxing, and MMA leagues are configured and LIV is not", () => {
  assert.equal(LEAGUES.pga?.kalshi.winner, "KXPGATOUR");
  assert.equal(LEAGUES.pga?.kalshi.top5, "KXPGATOP5");
  assert.equal(LEAGUES.pga?.kalshi.make_cut, "KXPGAMAKECUT");
  assert.equal(LEAGUES.lpga?.gammaSeriesId, "12419");
  assert.equal(LEAGUES["dp-world-tour"]?.gammaSeriesId, "12420");
  assert.equal(resolveLeague("dpwt")?.league, "dp-world-tour");
  assert.equal(LEAGUES.boxing?.kalshi.method_of_victory, "KXBOXINGMOV");
  assert.equal(LEAGUES.ufc?.kalshi.winner, "KXUFCFIGHT");
  assert.equal(LEAGUES.pfl?.kalshi.winner, "KXMMAFIGHT");
  assert.equal(LEAGUES.pfl?.gammaSeriesId, "");
  assert.equal(resolveLeague("liv"), undefined);
  assert.equal(Object.values(LEAGUES).some((league) => league.kalshi.winner === "KXLIVTOUR"), false);
});

test("fighter and golfer names match across accents and surnames", () => {
  assert.equal(personHits("Cédric Doumbé", "Doumbe"), true);
  assert.equal(personHits("Jake Paul", "Paul"), true);
  assert.equal(personHits("Charles Oliveira", "Oliveira"), true);
  assert.equal(personHits("Jordan Spieth", "Spieth"), true);
  assert.equal(personHits("Angela Hill", "Dyer"), false);
});

test("Kalshi golf outrights and TGL matches parse without team codes", () => {
  assert.deepEqual(parseGolfEventTicker("KXPGATOUR-MAST27"), { series: "KXPGATOUR", tournament: "MAST27" });
  const golf = buildGolfEvents(read("kalshi-pga-winner.json").markets);
  assert.equal(golf[0]?.eventTicker, "KXPGATOUR-MAST27");
  assert.equal(golf[0]?.markets.some((market) => market.name === "Jordan Spieth"), true);
  const tgl = buildGolfEvents(read("kalshi-tgl-match.json").markets);
  const ny = tgl.find((event) => event.eventTicker === "KXTGLMATCH-27FEB09NYJL");
  assert.equal(ny?.scheduledDate, "2027-02-09");
  assert.equal(ny?.away?.name, "New York Golf Club");
  assert.equal(ny?.home?.name, "Jupiter Links Golf Club");
});

test("Kalshi fights split concatenated fighter codes and keep a draw outcome", () => {
  assert.equal(parseFightEventTicker("KXBOXING-26DEC24PAULDOUMBE")?.scheduledDate, "2026-12-24");
  const fights = buildFightEvents(read("kalshi-boxing-winner.json").markets);
  assert.equal(fights.length, 3);
  const paul = fights.find((event) => event.eventTicker.endsWith("PAULDOUMBE"));
  assert.equal(paul?.away?.name, "Jake Paul");
  assert.equal(paul?.home?.name, "Cedric Doumbe");
  const sameDay = fights.filter((event) => event.scheduledDate === "2026-12-24");
  assert.equal(sameDay.length, 2);
  const mov = buildFightEvents(read("kalshi-boxing-mov.json").markets, ["CAMERO", "MAYER"]);
  assert.equal(mov[0]?.draw, true);
  assert.equal(mov[0]?.markets.some((market) => market.outcome === "DRAW"), true);
  assert.equal(isGammaFightSlug("boxing", "boxing-paul-doumbe-2026-12-24"), true);
});

test("LIV sports and copy are excluded from golf tour matching", () => {
  assert.equal(isLivSport({ sport: "liv", image: "https://example.com/liv.png", series: "271" }), true);
  assert.equal(golfTourOf({ sport: "masters", image: "https://polymarket-upload.s3.us-east-2.amazonaws.com/league-images/golf.png" }), "pga");
  assert.equal(golfTourOf({ sport: "tgl", image: "https://polymarket-upload.s3.us-east-2.amazonaws.com/league-images/golf-v2.png" }), "tgl");
  assert.equal(golfTourOf({ sport: "liv", image: "https://polymarket-upload.s3.us-east-2.amazonaws.com/league-images/liv.png" }), null);
  assert.equal(golfTourOf({ sport: "masttour", image: "", slug: "pga-masttour-2027-04-08-w" }), "pga");
  assert.equal(golfTourOf({ sport: "pga", image: "" }), "pga");
  assert.equal(golfTourOf({ sport: "masttour", image: "", tags: [{ id: "20", slug: "golf" }, { id: "1950", slug: "masttour" }] }), "pga");
  assert.equal(golfEventTour({ slug: "liv-riyadh-2026-02-06-w", title: "LIV Golf Riyadh Winner", tags: [{ slug: "golf" }, { slug: "liv" }] }), null);
  assert.equal(golfEventTour({ slug: "tgl-jup-la-2026-12-27", tags: [{ slug: "golf" }, { slug: "tgl" }] }), "tgl");
});

test("UFC athlete odds normalize like team moneylines", () => {
  const item = JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "ufc", "odds-401936140.json"), "utf8")).items[0];
  const market = normalizeMarket(item);
  assert.equal(market.homeMoneyLine, -218);
  assert.equal(market.awayMoneyLine, 180);
  assert.ok((market.homeNoVigProb ?? 0) > 0.6);
  const compact = transformGameOdds(
    { count: 1, items: [item] },
    { args: { eventId: "401936140" }, context: JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "ufc", "event.json"), "utf8")) },
  ) as { odds: Array<{ homeMoneyLine: number }>; homeTeam: { id: string } };
  assert.equal(compact.odds[0]?.homeMoneyLine, -218);
});

describe("field market tools", { concurrency: false }, () => {
  let restore: (() => void) | undefined;
  before(() => {
    restore = installFixtureFetch();
  });
  after(() => restore?.());
  beforeEach(() => {
    apiCache.clear();
    resetMarketClient();
  });

  test("Kalshi lists PGA winners, boxing cards, and UFC props", async () => {
    const golf = await getKalshiMarkets({ league: "pga", team: "Spieth" });
    const golfEvents = golf.events as Array<{ eventTicker: string; markets: Array<{ name?: string; yesBid: number }> }>;
    assert.equal(golfEvents[0]?.eventTicker, "KXPGATOUR-MAST27");
    assert.equal(golfEvents[0]?.markets.length, 1);
    assert.equal(golfEvents[0]?.markets[0]?.name, "Jordan Spieth");
    assert.equal(golfEvents[0]?.markets[0]?.yesBid, 0.01);

    const boxing = await getKalshiMarkets({ league: "boxing", date: "20261224" });
    const fights = boxing.events as Array<{ scheduledDate: string; fighters: Array<{ name: string }> }>;
    assert.equal(fights.length, 2);
    assert.equal(fights.every((fight) => fight.scheduledDate === "2026-12-24"), true);

    const mov = await getKalshiMarkets({ league: "boxing", market: "method_of_victory", team: "Mayer" });
    const movEvents = mov.events as Array<{ draw: boolean; markets: Array<{ outcome: string }> }>;
    assert.equal(movEvents[0]?.draw, true);
    assert.equal(movEvents[0]?.markets.some((market) => market.outcome === "DRAW"), true);

    const ufc = await getKalshiMarkets({ league: "ufc", team: "Oliveira" });
    assert.equal((ufc.events as unknown[]).length, 1);
  });

  test("Polymarket golf skips LIV and boxing matches fighter names across US slug dates", async () => {
    const golf = await getPolymarketMarkets({ league: "pga", team: "Aberg", venue: "polymarket" });
    const venues = golf.venues as Array<{ status: string; events?: Array<{ slug: string; markets: Array<{ groupItemTitle?: string }> }> }>;
    assert.equal(venues[0]?.status, "ok");
    assert.equal(venues[0]?.events?.[0]?.slug, "2027-masters-tournament-winner");
    assert.equal(JSON.stringify(golf).toLowerCase().includes("liv"), false);

    const usGolf = await getPolymarketMarkets({ league: "pga", venue: "polymarket_us" });
    const usGolfVenue = (usGolf.venues as Array<{ status: string; events?: Array<{ slug?: string }> }>)[0];
    assert.equal(usGolfVenue?.status, "ok");
    assert.equal(usGolfVenue?.events?.some((event) => event.slug === "pga-masttour-2027-04-08-w"), true);
    assert.equal(JSON.stringify(usGolf).toLowerCase().includes("liv"), false);

    const tgl = await getPolymarketMarkets({ league: "tgl", team: "Jupiter", venue: "polymarket" });
    const tglVenue = (tgl.venues as Array<{ status: string; events?: Array<{ slug?: string; away?: { name?: string }; home?: { name?: string } }> }>)[0];
    assert.equal(tglVenue?.status, "ok");
    assert.equal(tglVenue?.events?.[0]?.slug, "tgl-jup-la-2026-12-27");
    assert.match(`${tglVenue?.events?.[0]?.away?.name} ${tglVenue?.events?.[0]?.home?.name}`, /Jupiter Links Golf Club/);

    const boxing = await getPolymarketMarkets({ league: "boxing", date: "20261224", team: "Paul", venue: "both" });
    const both = boxing.venues as Array<{ venue: string; status: string; matchedBy?: string; events?: Array<{ slug?: string; title?: string }> }>;
    const global = both.find((venue) => venue.venue === "polymarket");
    const us = both.find((venue) => venue.venue === "polymarket_us");
    assert.equal(global?.status, "ok");
    assert.equal(global?.events?.some((event) => event.slug === "boxing-paul-doumbe-2026-12-24"), true);
    assert.equal(global?.matchedBy, "eventDate");
    assert.equal(us?.status, "ok");
    assert.equal(us?.events?.some((event) => String(event.slug).includes("jakpau-ceddou")), true);
  });

  test("get_market_odds matches UFC from the ESPN card and boxing by fighter name", async () => {
    const ufc = await getMarketOdds({ sport: "mma", league: "ufc", team: "Oliveira", date: "20261212" });
    assert.equal(ufc.eventId, "401936200");
    const game = ufc.game as { away: { displayName: string }; home: { displayName: string } };
    assert.match(`${game.away.displayName} ${game.home.displayName}`, /Oliveira/);
    const venues = ufc.venues as Array<{ venue: string; status: string }>;
    assert.equal(venues.find((venue) => venue.venue === "kalshi")?.status, "ok");
    assert.equal(venues.find((venue) => venue.venue === "polymarket")?.status, "ok");
    assert.equal(venues.find((venue) => venue.venue === "polymarket_us")?.status, "ok");

    const boxing = await getMarketOdds({ sport: "boxing", league: "boxing", team: "Doumbe", date: "20261224" });
    const boxingGame = boxing.game as { away: { name: string }; home: { name: string } };
    assert.notEqual(boxingGame.away.name, "Doumbe");
    assert.notEqual(boxingGame.home.name, "Doumbe");
    assert.match(`${boxingGame.away.name} ${boxingGame.home.name}`, /Doumb/);
    const boxingVenues = boxing.venues as Array<{ venue: string; status: string; matchedBy?: string }>;
    assert.equal(boxingVenues.find((venue) => venue.venue === "kalshi")?.status, "ok");
    assert.equal(boxingVenues.find((venue) => venue.venue === "polymarket")?.status, "ok");
    assert.equal(boxingVenues.find((venue) => venue.venue === "polymarket_us")?.status, "ok");
    const boxingPoly = boxingVenues.find((venue) => venue.venue === "polymarket");
    assert.equal(boxingPoly?.matchedBy?.includes("startTime; startTime"), false);
  });

  test("get_game_odds returns every UFC fight on a card with athlete moneylines", async () => {
    const raw = await getGameOdds.handler({ sport: "mma", league: "ufc", eventId: "600061401" });
    const event = JSON.parse(readFileSync(join(process.cwd(), "test", "fixtures", "ufc", "event.json"), "utf8"));
    const compact = transformGameOdds(raw, { args: { eventId: "600061401" }, context: event }) as {
      fights: Array<{ eventId: string; homeTeam: { name?: string; abbrev: string | null }; awayTeam: { name?: string }; odds: Array<{ homeMoneyLine: number; awayMoneyLine: number }> }>;
    };
    assert.equal(compact.fights.length, 3);
    const conceicao = compact.fights.find((fight) => fight.eventId === "401936140");
    assert.equal(conceicao?.odds[0]?.homeMoneyLine, -218);
    assert.equal(conceicao?.odds[0]?.awayMoneyLine, 180);
    assert.equal(conceicao?.homeTeam.name, "Roque Conceição");
    assert.equal(conceicao?.awayTeam.name, "Nilson Rojas");
    assert.equal(conceicao?.homeTeam.abbrev, "Conceição");
  });
});
