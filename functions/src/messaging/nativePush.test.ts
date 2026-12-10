import { describe, expect, it } from "vitest";
import { alertPayload, isDeadToken, liveActivityPayload, type LiveActivitySnapshot } from "./apns.js";
import { shouldAutoStart } from "./nativePush.js";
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
