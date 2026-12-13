import { describe, expect, it } from "vitest";
import { betSettledPayload, turnHandedTo } from "./turnAndBetNotify.js";
import { splitByMatch } from "./matchNotify.js";
import { collapseMilestones } from "./tournamentNotify.js";
import type { NotifyPayload } from "./notify.js";

describe("betSettledPayload", () => {
  it("tells the winner what they're owed, in dollars on the web and points in the app", () => {
    const p = betSettledPayload({ amount: 10, outcome: "win", opponent: "Jared" });
    expect(p.title).toBe("You won your bet");
    expect(p.body).toBe("Jared owes you $10.");
    expect(p.native).toEqual({ title: "You won your pick", body: "+10 points from your pick against Jared." });
  });

  it("loser and push wording", () => {
    expect(betSettledPayload({ amount: 5, outcome: "loss", opponent: "Adam" }).body).toBe("You owe Adam $5.");
    expect(betSettledPayload({ amount: 5, outcome: "push", opponent: "Adam" }).native?.title).toBe("Your pick pushed");
  });
});

describe("turnHandedTo", () => {
  const drafting = (team: string) => ({ phase: "drafting", turn: { team } });
  it("fires when the draft starts and when the turn changes teams", () => {
    expect(turnHandedTo({ phase: "staging", turn: null }, drafting("teamA"))).toBe("teamA");
    expect(turnHandedTo(undefined, drafting("teamB"))).toBe("teamB");
    expect(turnHandedTo(drafting("teamA"), drafting("teamB"))).toBe("teamB");
  });
  it("stays quiet for a snake double-pick and once the draft is done", () => {
    expect(turnHandedTo(drafting("teamA"), drafting("teamA"))).toBeNull();
    expect(turnHandedTo(drafting("teamA"), { phase: "review", turn: null })).toBeNull();
  });
});

describe("splitByMatch", () => {
  it("separates the match's own players from the rest of the roster", () => {
    const match = { teamAPlayers: [{ playerId: "a" }], teamBPlayers: [{ playerId: "b" }] };
    expect(splitByMatch(["a", "b", "c", "d"], match)).toEqual({ players: ["a", "b"], others: ["c", "d"] });
  });
});

describe("collapseMilestones", () => {
  const p = (title: string): NotifyPayload => ({ category: "tournament", title, body: "", link: "/" });
  it("the champion stands in for everything else", () => {
    expect(collapseMilestones([p("🏆 Champions"), p("Round complete")]).map((x) => x.title)).toEqual(["🏆 Champions"]);
  });
  it("a round final stands in for a lead change", () => {
    expect(collapseMilestones([p("Lead change"), p("Round complete")]).map((x) => x.title)).toEqual(["Round complete"]);
  });
  it("a lone lead change still goes out", () => {
    expect(collapseMilestones([p("Lead change")])).toHaveLength(1);
  });
});
