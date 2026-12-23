import { describe, expect, it } from "vitest";
import { playPosition, summarize } from "./matchScoring.js";

/** Singles match from [hole, teamA gross, teamB gross] rows; null = not entered. */
function match(rows: [number, number | null, number | null][]) {
  const holes: Record<string, any> = {};
  for (let h = 1; h <= 18; h++) holes[h] = { input: { teamAPlayerGross: null, teamBPlayerGross: null } };
  for (const [h, a, b] of rows) holes[h] = { input: { teamAPlayerGross: a, teamBPlayerGross: b } };
  return { holes } as any;
}
const halve = (h: number): [number, number, number] => [h, 4, 4];
const aWins = (h: number): [number, number, number] => [h, 3, 4];

describe("summarize with a round that starts on 13", () => {
  it("maps holes to playing order", () => {
    expect([13, 18, 1, 12].map((h) => playPosition(h, 13))).toEqual([1, 6, 7, 18]);
  });

  it("stays open after hole 18, with 12 to play", () => {
    const s = summarize("singles", match([aWins(13), aWins(14), aWins(15), halve(16), halve(17), halve(18)]), 13);
    expect(s).toMatchObject({ closed: false, dormie: false, thru: 6, margin: 3, leader: "teamA" });
  });

  it("closes early in playing order and ignores later holes", () => {
    const rows = [13, 14, 15, 16, 17, 18, 1, 2, 3].map(halve);
    const lead = [4, 5, 6, 7].map(aWins); // 4 up thru 13
    const mid = [8, 9].map(halve); // 4 up thru 15, 3 to play: 4&3
    const s = summarize("singles", match([...rows, ...lead, ...mid, [10, 9, 3]]), 13);
    expect(s).toMatchObject({ closed: true, thru: 15, margin: 4, winner: "teamA" });
  });

  it("halves only once hole 12 is in", () => {
    const all = Array.from({ length: 18 }, (_, i) => halve(i + 1));
    expect(summarize("singles", match(all.filter(([h]) => h !== 12)), 13).closed).toBe(false);
    expect(summarize("singles", match(all), 13)).toMatchObject({ closed: true, thru: 18, winner: "AS" });
  });

  it("builds marginHistory in playing order", () => {
    expect(summarize("singles", match([halve(1), aWins(13), aWins(18)]), 13).marginHistory).toEqual([1, 2, 2]);
  });

  it("leaves a normal round unchanged", () => {
    expect(summarize("singles", match([aWins(16), halve(17), halve(18)])).closed).toBe(true);
  });
});
