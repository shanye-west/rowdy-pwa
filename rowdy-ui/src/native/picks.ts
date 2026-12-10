/**
 * "Picks" mode for the native iPhone app.
 *
 * The App Store build presents the sportsbook as a points-only prediction game
 * called "Picks": no dollar signs, no settle-up ledger, no money language. Apple
 * rejects apps that look like real-money gambling without a gambling licence.
 * The PWA is unchanged: the bet data is the same and only the presentation
 * differs, so a 20 stake reads "$20" on the web and "20 pts" in the app.
 */
import { isNative } from "./platform";

/** True in the native app, where bets are shown as points-only Picks. */
export const PICKS_MODE = isNative();

/** Pick between web and app wording. */
export const pw = <T,>(web: T, app: T): T => (PICKS_MODE ? app : web);

/** The feature's name: "Sportsbook" on the web, "Picks" in the app. */
export const BOOK_NAME = pw("Sportsbook", "Picks");

/** A stake or balance: "$20" / "-$5" on the web, "20 pts" / "-5 pts" in the app. */
export function stake(n: number): string {
  const abs = Math.abs(n);
  const body = PICKS_MODE ? `${abs} pt${abs === 1 ? "" : "s"}` : `$${abs}`;
  return n < 0 ? `-${body}` : body;
}

/**
 * Rewrite a stored notification's money wording for the app ("challenged you
 * to a $20 bet" -> "challenged you to a 20-point pick"). The in-app history is
 * shared with the web, so the server writes web wording and the app converts it.
 * Only call it on bet notifications (link /sportsbook), never on chat text.
 */
export function picksText(text: string): string {
  if (!PICKS_MODE) return text;
  return text
    .replace(/\$(\d+(?:\.\d+)?) bet\b/g, "$1-point pick")
    .replace(/\$(\d+(?:\.\d+)?)/g, "$1 pts")
    .replace(/\bbets\b/g, "picks")
    .replace(/\bBets\b/g, "Picks")
    .replace(/\bbet\b/g, "pick")
    .replace(/\bBet\b/g, "Pick");
}

/**
 * A prize amount (skins pot, side-event payout): "$150" / "$62.50" on the web,
 * "150 pts" / "62.5 pts" in the app.
 */
export function prize(amount: number): string {
  if (PICKS_MODE) {
    const n = Number.isInteger(amount) ? String(amount) : String(Math.round(amount * 100) / 100);
    return `${n} pt${amount === 1 ? "" : "s"}`;
  }
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}
