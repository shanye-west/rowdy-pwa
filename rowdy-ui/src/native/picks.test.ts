import { describe, expect, it, vi } from "vitest";

vi.mock("./platform", () => ({ isNative: () => true }));

describe("picks mode (native)", async () => {
  const { stake, picksText, prize, BOOK_NAME } = await import("./picks");

  it("formats stakes as points", () => {
    expect(stake(20)).toBe("20 pts");
    expect(stake(1)).toBe("1 pt");
    expect(stake(-5)).toBe("-5 pts");
    expect(BOOK_NAME).toBe("Picks");
  });

  it("rewrites bet notification wording", () => {
    expect(picksText("Shane challenged you to a $20 bet")).toBe("Shane challenged you to a 20-point pick");
    expect(picksText("Alex took your $10 bet — it's locked in")).toBe("Alex took your 10-point pick — it's locked in");
    expect(picksText("New bet challenge")).toBe("New pick challenge");
    expect(picksText("Bet locked in")).toBe("Pick locked in");
    expect(picksText("Alex: nice birdie")).toBe("Alex: nice birdie");
  });

  it("formats prizes as points", () => {
    expect(prize(150)).toBe("150 pts");
    expect(prize(62.5)).toBe("62.5 pts");
    expect(prize(1)).toBe("1 pt");
  });
});
