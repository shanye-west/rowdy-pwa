import { describe, expect, it } from "vitest";
import { alertActions, alertPayload, isDeadToken, liveActivityPayload, type LiveActivitySnapshot } from "./apns.js";
import { holeResults, isMutedOnDevice, liveCupScore, matchActivityState, matchStatusChanged, nextHoleInfo, shouldAutoStart, shouldAutoStartMatch } from "./nativePush.js";
import { hashSecret, secretMatches } from "../callables/nativeDeviceOps.js";

const snapshot: LiveActivitySnapshot = {
  tournamentId: "t1",
  tournamentName: "Christmas Classic",
  teamA: "Bunker Buddies",
  teamB: "HoHoHosel Rockets",
  pointsA: 3,
  pointsB: 2.5,
  liveA: 5,
  liveB: 4.5,
  status: "Round 2 · Live",
  updatedAt: 1_800_000_000_000,
};

describe("APNs dead tokens", () => {
  it("prunes uninstalled and wrong-environment tokens only", () => {
    expect(isDeadToken({ status: 410, reason: "Unregistered" })).toBe(true);
    expect(isDeadToken({ status: 400, reason: "BadDeviceToken" })).toBe(true);
    expect(isDeadToken({ status: 400, reason: "DeviceTokenNotForTopic" })).toBe(true);
    expect(isDeadToken({ status: 400, reason: "PayloadTooLarge" })).toBe(false);
    expect(isDeadToken({ status: 429, reason: "TooManyRequests" })).toBe(false);
    expect(isDeadToken({ status: 0, reason: "socket hang up" })).toBe(false);
  });
});

describe("APNs payloads", () => {
  it("alert carries the deep link outside aps", () => {
    expect(alertPayload({ title: "T", body: "B", link: "/chat", category: "chat" })).toEqual({
      aps: { alert: { title: "T", body: "B" }, sound: "default", "thread-id": "chat", badge: 1 },
      link: "/chat",
      category: "chat",
    });
  });

  it("alert can carry a subtitle, its own thread and time-sensitive delivery", () => {
    const p = alertPayload({
      title: "T", body: "B", link: "/", category: "matchResult",
      subtitle: "S", threadId: "match-m1", timeSensitive: true,
    });
    expect(p.aps).toMatchObject({
      alert: { title: "T", subtitle: "S", body: "B" },
      "thread-id": "match-m1",
      "interruption-level": "time-sensitive",
    });
  });

  it("match and Cup alerts get press-and-hold buttons; others don't", () => {
    const match = alertPayload({ title: "T", body: "B", link: "/match/m1", category: "matchLeadChange" });
    expect((match.aps as Record<string, unknown>).category).toBe("RC_MATCH");
    expect(match.matchId).toBe("m1");
    expect(alertActions("matchResult", "/match/m-2_x")).toEqual({ apsCategory: "RC_MATCH", matchId: "m-2_x" });
    expect(alertActions("tournament", "/round/r1")).toEqual({ apsCategory: "RC_CUP" });
    expect(alertActions("sportsbook", "/sportsbook")).toEqual({});
    expect(alertActions("matchResult", "/match/a/b")).toEqual({});
    const bet = alertPayload({ title: "T", body: "B", link: "/sportsbook", category: "sportsbook" });
    expect((bet.aps as Record<string, unknown>).category).toBeUndefined();
    expect(bet.matchId).toBeUndefined();
  });

  it("a phone that muted a match gets no more alerts about it", () => {
    expect(isMutedOnDevice({ mutedMatches: { m1: true } }, "m1")).toBe(true);
    expect(isMutedOnDevice({ mutedMatches: { m1: true } }, "m2")).toBe(false);
    expect(isMutedOnDevice({}, "m1")).toBe(false);
    expect(isMutedOnDevice({ mutedMatches: { m1: true } }, undefined)).toBe(false);
  });

  it("test pushes don't touch the badge", () => {
    const p = alertPayload({ title: "T", body: "B", link: "/", category: "test" });
    expect((p.aps as Record<string, unknown>).badge).toBeUndefined();
  });

  it("start includes attributes and an alert; content-state wraps the snapshot", () => {
    const p = liveActivityPayload({ event: "start", snapshot, nowSeconds: 100, alert: { title: "a", body: "b" } });
    expect(p.aps).toMatchObject({
      timestamp: 100,
      event: "start",
      "attributes-type": "RowdyAttributes",
      attributes: { tournamentId: "t1" },
      "content-state": { snapshot },
      "stale-date": 100 + 7200,
      alert: { title: "a", body: "b" },
    });
  });

  it("end has a dismissal date and no stale date", () => {
    const p = liveActivityPayload({ event: "end", snapshot, nowSeconds: 100, dismissalSeconds: 900 });
    const aps = p.aps as Record<string, unknown>;
    expect(aps["dismissal-date"]).toBe(900);
    expect(aps["stale-date"]).toBeUndefined();
    expect(aps.attributes).toBeUndefined();
  });
});

describe("Live Activity auto-start", () => {
  const device = { liveActivitiesEnabled: true, pushToStartToken: "abc", env: "production" };
  it("starts once per round for opted-in phones without a running activity", () => {
    expect(shouldAutoStart(device, "r1", false)).toBe(true);
    expect(shouldAutoStart({ ...device, liveActivityRounds: { r1: true } }, "r1", false)).toBe(false);
    expect(shouldAutoStart({ ...device, liveActivityRounds: { r1: true } }, "r2", false)).toBe(true);
    expect(shouldAutoStart(device, "r1", true)).toBe(false);
    expect(shouldAutoStart({ ...device, liveActivitiesEnabled: false }, "r1", false)).toBe(false);
    expect(shouldAutoStart({ ...device, pushToStartToken: null }, "r1", false)).toBe(false);
    expect(shouldAutoStart({ ...device, env: "bogus" }, "r1", false)).toBe(false);
  });
});

describe("device secret", () => {
  it("matches only the original secret", () => {
    const secret = "a".repeat(64);
    const stored = hashSecret(secret);
    expect(secretMatches(secret, stored)).toBe(true);
    expect(secretMatches("b".repeat(64), stored)).toBe(false);
    expect(secretMatches(secret, undefined)).toBe(false);
    expect(secretMatches(secret, "short")).toBe(false);
  });
});

describe("my-match Live Activity", () => {
  it("maps server status to activity state", () => {
    expect(matchActivityState({ leader: "teamB", margin: -2, thru: 12, dormie: false, closed: false }, undefined, 5)).toEqual({
      leader: "teamB", margin: 2, thru: 12, dormie: false, closed: false, winner: null, updatedAt: 5,
    });
    expect(matchActivityState({ leader: null, margin: 0, thru: 18, closed: true }, "AS", 5)).toMatchObject({
      leader: null, closed: true, winner: "AS",
    });
    expect(matchActivityState(undefined, "bogus", 5)).toMatchObject({ leader: null, margin: 0, thru: 0, winner: null });
  });

  it("only reacts to status changes, not holes-only writes", () => {
    const s = { leader: "teamA", margin: 1, thru: 5, dormie: false, closed: false };
    expect(matchStatusChanged(s, { ...s })).toBe(false);
    expect(matchStatusChanged(s, { ...s, thru: 6 })).toBe(true);
    expect(matchStatusChanged(undefined, { thru: 0 })).toBe(false);
    expect(matchStatusChanged(undefined, { thru: 1, leader: "teamA", margin: 1 })).toBe(true);
  });

  it("auto-starts once per match on opted-in phones", () => {
    const d = { liveActivitiesEnabled: true, matchPushToStartToken: "abc", env: "sandbox" };
    expect(shouldAutoStartMatch(d, "m1", false)).toBe(true);
    expect(shouldAutoStartMatch(d, "m1", true)).toBe(false);
    expect(shouldAutoStartMatch({ ...d, liveActivityMatches: { m1: true } }, "m1", false)).toBe(false);
    expect(shouldAutoStartMatch({ ...d, matchPushToStartToken: null }, "m1", false)).toBe(false);
    expect(shouldAutoStartMatch({ ...d, liveActivitiesEnabled: false }, "m1", false)).toBe(false);
  });
});

describe("my-match Live Activity extras", () => {
  it("turns the running margin into per-hole results", () => {
    expect(holeResults([1, 1, 0, -1, -1, 0])).toBe("AHBBHA");
    expect(holeResults(undefined)).toBe("");
    expect(holeResults([])).toBe("");
  });
  it("gives the next hole and its par until the match is over", () => {
    const holes = Array.from({ length: 18 }, (_, i) => ({ number: i + 1, par: i === 9 ? 5 : 4 }));
    expect(nextHoleInfo(9, false, holes)).toEqual({ nextHole: 10, nextPar: 5 });
    expect(nextHoleInfo(0, false, holes)).toEqual({ nextHole: 1, nextPar: 4 });
    expect(nextHoleInfo(6, false, undefined, 13)).toEqual({ nextHole: 1, nextPar: null });
    expect(nextHoleInfo(14, true, holes)).toEqual({ nextHole: null, nextPar: null });
    expect(nextHoleInfo(18, false, holes)).toEqual({ nextHole: null, nextPar: null });
    expect(nextHoleInfo(3, false, undefined)).toEqual({ nextHole: 4, nextPar: null });
  });
  it("sums the live Cup score like the Home standings", () => {
    const other = [{ teamAConfirmed: 2, teamBConfirmed: 0 }, { teamAPending: 0.5, teamBPending: 1.5 }];
    const current = [
      { status: { closed: true, thru: 16 }, result: { winner: "teamB" } },
      { status: { closed: false, thru: 4 }, result: { winner: "AS" } },
      { status: { closed: false, thru: 0 }, result: { winner: "AS" } }, // not started: no points
    ];
    expect(liveCupScore(other, current, 1)).toEqual({ cupA: 3, cupB: 3 });
  });
});
