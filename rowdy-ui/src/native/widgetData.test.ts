import { describe, expect, it } from "vitest";
import type { MatchDoc, TournamentDoc } from "../types";
import type { PlayerLookup } from "../contexts/TournamentContext";
import { buildBoard, buildMyMatches, buildTeeTimeReminders, myStatusLine, pickMyMatch, teeTimeLabel, widgetPlayers, type MyMatch } from "./widgetData";

const tournament = { id: "t", name: "Cup", timeZone: "America/New_York", teamA: { name: "A" }, teamB: { name: "B" } } as unknown as TournamentDoc;
const players = {
  me: { id: "me", displayName: "Shane Peterson" },
  pal: { id: "pal", displayName: "Bob Smith" },
  x: { id: "x", displayName: "Alex Jones" },
  y: { id: "y", displayName: "Garret Lee" },
} as unknown as PlayerLookup;

function match(overrides: Partial<MatchDoc>): MatchDoc {
  return {
    id: "m1", roundId: "r1", matchNumber: 3, teeTime: "2026-12-12T09:40",
    teamAPlayers: [{ playerId: "x", strokesReceived: [] }, { playerId: "y", strokesReceived: [] }],
    teamBPlayers: [{ playerId: "me", strokesReceived: [] }, { playerId: "pal", strokesReceived: [] }],
    ...overrides,
  };
}

describe("my matches", () => {
  it("finds only my matches, from my side, with names and a venue-time label", () => {
    const result = buildMyMatches(
      { tournament, rounds: [{ id: "r1", day: 2 }], matchesByRound: { r1: [match({}), match({ id: "other", teamBPlayers: [] })] } },
      "me",
      players
    );
    expect(result).toEqual([{
      matchId: "m1", title: "Round 2 · Match 3",
      teeTime: Date.UTC(2026, 11, 12, 14, 40), teeTimeLabel: "9:40 AM",
      myTeam: "teamB", partners: "Shane & Bob", opponents: "Alex & Garret", status: null, closed: false,
    }]);
  });

  it("labels afternoon and noon tee times", () => {
    expect(teeTimeLabel("2026-12-12T13:05", "America/New_York")).toBe("1:05 PM");
    expect(teeTimeLabel("2026-12-12T12:00", "America/New_York")).toBe("12:00 PM");
    expect(teeTimeLabel(undefined, "America/New_York")).toBeNull();
  });

  it("describes status from my side", () => {
    const s = (status: Partial<NonNullable<MatchDoc["status"]>>, winner?: "teamA" | "teamB" | "AS") =>
      myStatusLine(match({ status: { leader: null, margin: 0, thru: 0, dormie: false, closed: false, ...status }, result: winner ? { winner } : undefined }), "teamB");
    expect(s({})).toBeNull();
    expect(s({ thru: 4 })).toBe("All square thru 4");
    expect(s({ leader: "teamB", margin: 2, thru: 12 })).toBe("2 UP thru 12");
    expect(s({ leader: "teamA", margin: -1, thru: 9 })).toBe("1 DN thru 9");
    expect(s({ leader: "teamB", margin: 3, thru: 16, closed: true }, "teamB")).toBe("Won 3&2");
    expect(s({ leader: "teamA", margin: 1, thru: 18, closed: true }, "teamA")).toBe("Lost 1 UP");
    expect(s({ thru: 18, closed: true }, "AS")).toBe("Halved");
  });
});

describe("tee-time reminders", () => {
  const mine = buildMyMatches({ tournament, rounds: [{ id: "r1", day: 2 }], matchesByRound: { r1: [match({})] } }, "me", players);
  const tee = Date.UTC(2026, 11, 12, 14, 40);

  it("fires 30 minutes before an upcoming, unstarted match", () => {
    expect(buildTeeTimeReminders(mine, tee - 60 * 60_000)).toEqual([{
      id: "m1", at: tee - 30 * 60_000,
      title: "You're off in 30 minutes",
      body: "Round 2 · Match 3 · 9:40 AM — Shane & Bob vs Alex & Garret",
      link: "/match/m1",
    }]);
  });

  it("skips reminders already due, started matches, and matches without a tee time", () => {
    expect(buildTeeTimeReminders(mine, tee - 10 * 60_000)).toEqual([]);
    expect(buildTeeTimeReminders([{ ...mine[0], status: "1 UP thru 1" }], 0)).toEqual([]);
    expect(buildTeeTimeReminders([{ ...mine[0], teeTime: null }], 0)).toEqual([]);
  });
});

describe("pickMyMatch", () => {
  const m = (matchId: string, status: string | null, closed: boolean): MyMatch => ({
    matchId, title: "", teeTime: null, teeTimeLabel: null, myTeam: "teamA", partners: "", opponents: "", status, closed,
  });
  it("prefers a live match, then the next unfinished one, then the last one", () => {
    expect(pickMyMatch([m("done", "Won 3&2", true), m("next", null, false), m("live", "1 UP thru 4", false)])?.matchId).toBe("live");
    expect(pickMyMatch([m("done", "Won 3&2", true), m("next", null, false), m("later", null, false)])?.matchId).toBe("next");
    expect(pickMyMatch([m("r1", "Won", true), m("r2", "Lost", true)])?.matchId).toBe("r2");
    expect(pickMyMatch([])).toBeNull();
  });
});

describe("round board", () => {
  it("lists every round with matches, in match order, with status and venue day", () => {
    const board = buildBoard(
      {
        tournament,
        rounds: [{ id: "r1", day: 2, format: "twoManBestBall" }, { id: "empty", day: 3, format: "singles" }],
        matchesByRound: {
          r1: [
            match({ id: "m2", matchNumber: 2, status: { leader: "teamB", margin: -2, thru: 12, dormie: false, closed: false } }),
            match({ id: "m1", matchNumber: 1, teeTime: undefined }),
          ],
        },
      },
      players
    );
    expect(board.rounds).toEqual([{ id: "r1", title: "Round 2 · 2-Man Best Ball" }]);
    expect(board.matches.map((m) => m.matchId)).toEqual(["m1", "m2"]);
    expect(board.matches[0]).toMatchObject({ teeTime: null, teeDay: null, leader: null, margin: 0, thru: 0, closed: false, winner: null });
    expect(board.matches[1]).toMatchObject({
      roundId: "r1", teeTimeLabel: "9:40 AM", teeDay: "Sat", teamA: ["x", "y"], teamB: ["me", "pal"],
      leader: "teamB", margin: 2, thru: 12,
    });
    expect(board.players.map((p) => p.id)).toEqual(["x", "pal", "y", "me"]);
  });

  it("adds a last initial only when first names collide", () => {
    const lookup = {
      a: { id: "a", displayName: "Mike Adams" },
      b: { id: "b", displayName: "Mike Brown" },
      c: { id: "c", displayName: "Cher" },
    } as unknown as PlayerLookup;
    expect(widgetPlayers(["a", "b", "c", "a"], lookup)).toEqual([
      { id: "c", name: "Cher", fullName: "Cher" },
      { id: "a", name: "Mike A.", fullName: "Mike Adams" },
      { id: "b", name: "Mike B.", fullName: "Mike Brown" },
    ]);
  });
});
