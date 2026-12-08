import { describe, it, expect } from "vitest";
import { teeTimeToMillis, resolveTimeZone, isValidTimeZone, EVENT_TIME_ZONE } from "./teeTime.js";

describe("teeTimeToMillis venue timezone", () => {
  it("defaults to US Eastern", () => {
    // 11:00 EST (UTC-5) = 16:00Z
    expect(teeTimeToMillis("2026-12-22T11:00")).toBe(Date.parse("2026-12-22T16:00:00Z"));
  });

  it("interprets the wall clock in the tournament's zone", () => {
    // 11:00 PST (UTC-8) = 19:00Z
    expect(teeTimeToMillis("2026-12-22T11:00", "America/Los_Angeles")).toBe(Date.parse("2026-12-22T19:00:00Z"));
    // 11:09 PST
    expect(teeTimeToMillis("2026-12-22T11:09", "America/Los_Angeles")).toBe(Date.parse("2026-12-22T19:09:00Z"));
  });

  it("handles DST in summer", () => {
    // 12:06 EDT (UTC-4) = 16:06Z
    expect(teeTimeToMillis("2026-08-06T12:06", "America/New_York")).toBe(Date.parse("2026-08-06T16:06:00Z"));
  });

  it("ignores the zone for strings that carry their own offset", () => {
    expect(teeTimeToMillis("2026-12-22T19:00:00Z", "America/New_York")).toBe(Date.parse("2026-12-22T19:00:00Z"));
  });
});

describe("resolveTimeZone", () => {
  it("accepts valid IANA zones and falls back otherwise", () => {
    expect(isValidTimeZone("America/Los_Angeles")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(resolveTimeZone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(resolveTimeZone(undefined)).toBe(EVENT_TIME_ZONE);
    expect(resolveTimeZone("garbage")).toBe(EVENT_TIME_ZONE);
  });
});
