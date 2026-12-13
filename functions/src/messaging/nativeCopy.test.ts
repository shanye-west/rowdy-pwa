import { describe, expect, it } from "vitest";
import {
  cupChampionCopy,
  cupLeadCopy,
  fmtPoints,
  matchFinalCopy,
  matchLabel,
  matchLeadCopy,
  roundFinalCopy,
  type MatchSides,
} from "./nativeCopy.js";

const sides: MatchSides = {
  matchId: "m1",
  label: "Round 2 · Match 3",
  teamAName: "Bunker Buddies",
  teamBName: "Rockets",
  teamAPlayers: "Shane & Alex",
  teamBPlayers: "Jared & Adam",
  teamASize: 2,
  teamBSize: 2,
  pointsValue: 1,
};
const cup = { tournamentId: "t1", tournamentName: "Christmas Classic", teamAName: "Bunker Buddies", teamBName: "Rockets" };

describe("native alert copy", () => {
  it("formats points with halves", () => {
    expect([fmtPoints(0.5), fmtPoints(1), fmtPoints(7.5), fmtPoints(12)]).toEqual(["½", "1", "7½", "12"]);
  });

  it("labels the match", () => {
    expect(matchLabel(2, 3)).toBe("Round 2 · Match 3");
    expect(matchLabel(undefined, 3)).toBe("Match 3");
  });

  it("final with holes left names the players and the point", () => {
    expect(matchFinalCopy(sides, { margin: -3, thru: 16 }, "teamB")).toEqual({
      title: "Jared & Adam win 3&2",
      subtitle: "Round 2 · Match 3",
      body: "Beat Shane & Alex. 1 point to Rockets.",
      threadId: "match-m1",
    });
  });

  it("singles use singular verbs and an 18th-hole result says 'up'", () => {
    const singles = { ...sides, teamAPlayers: "Shane", teamASize: 1, teamBPlayers: "Jared", teamBSize: 1 };
    expect(matchFinalCopy(singles, { margin: 1, thru: 18 }, "teamA").title).toBe("Shane wins 1 up");
    expect(matchLeadCopy(singles, { leader: "teamB", margin: -1, thru: 4 }).title).toBe("Jared takes the lead");
  });

  it("halved splits the point", () => {
    expect(matchFinalCopy(sides, { margin: 0, thru: 18 }, "AS").body).toBe(
      "Shane & Alex and Jared & Adam finish all square. ½ point each."
    );
  });

  it("falls back to team names when players are unknown", () => {
    const noNames = { ...sides, teamAPlayers: "", teamBPlayers: "" };
    expect(matchLeadCopy(noNames, { leader: "teamA", margin: 2, thru: 9 })).toMatchObject({
      title: "Bunker Buddies take the lead",
      body: "2 up on Rockets through 9.",
    });
  });

  it("Cup alerts share one thread; only the champion is time-sensitive", () => {
    expect(cupChampionCopy(cup, "teamA", 12.5, 9.5)).toEqual({
      title: "🏆 Bunker Buddies win the Christmas Classic",
      body: "Final score 12½–9½ over Rockets.",
      threadId: "cup-t1",
      timeSensitive: true,
    });
    const lead = cupLeadCopy(cup, "teamB", 5, 7);
    expect(lead.body).toBe("Up 7–5 on Bunker Buddies, counting matches in progress.");
    expect(lead.timeSensitive).toBeUndefined();
  });

  it("round final gives the round and the Cup", () => {
    expect(roundFinalCopy(cup, "Round 2", 4, 2, 9, 7).body).toBe(
      "Bunker Buddies took it 4–2. Bunker Buddies lead the Cup 9–7."
    );
    expect(roundFinalCopy(cup, "Round 1", 3, 3, 3, 3).body).toBe("Split 3–3. The Cup is tied 3–3.");
  });
});
