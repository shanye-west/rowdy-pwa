/**
 * iPhone-app wording for match and Cup alerts (NotifyPayload.native).
 *
 * The web push and the PWA's inbox keep their short generic copy ("Final",
 * "Lead change"). The native app instead names the players and the score, puts
 * the round/match in the subtitle, and stacks each match's alerts together on
 * the Lock Screen. Pure functions so they can be tested without Firestore.
 */
import type { NativeAlertCopy } from "./notify.js";

type TeamKey = "teamA" | "teamB";

/** Whole numbers plain, halves as "½" ("1", "1½", "½"). */
export function fmtPoints(n: number): string {
  const whole = Math.floor(n);
  const half = Math.abs(n - whole - 0.5) < 1e-9;
  if (half) return whole === 0 ? "½" : `${whole}½`;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function pointsPhrase(n: number): string {
  return `${fmtPoints(n)} ${n <= 1 ? "point" : "points"}`;
}

/** "Round 2 · Match 3", "Round 2", "Match 3" or "". */
export function matchLabel(day: unknown, matchNumber: unknown): string {
  return [
    typeof day === "number" ? `Round ${day}` : null,
    typeof matchNumber === "number" ? `Match ${matchNumber}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export interface MatchSides {
  matchId: string;
  label: string;
  teamAName: string;
  teamBName: string;
  /** Short first names, "Shane & Alex"; empty if unknown. */
  teamAPlayers: string;
  teamBPlayers: string;
  teamASize: number;
  teamBSize: number;
  pointsValue: number;
}

function side(s: MatchSides, team: TeamKey) {
  const players = team === "teamA" ? s.teamAPlayers : s.teamBPlayers;
  const name = team === "teamA" ? s.teamAName : s.teamBName;
  const size = team === "teamA" ? s.teamASize : s.teamBSize;
  // With no names, the team name reads as plural ("Aviators win").
  return { who: players || name, team: name, plural: players ? size !== 1 : true };
}

const other = (t: TeamKey): TeamKey => (t === "teamA" ? "teamB" : "teamA");

/** A match just went final. */
export function matchFinalCopy(
  s: MatchSides,
  status: { margin?: number; thru?: number },
  winner: unknown
): NativeAlertCopy {
  const base = { subtitle: s.label || undefined, threadId: `match-${s.matchId}` };
  if (winner === "teamA" || winner === "teamB") {
    const w = side(s, winner);
    const l = side(s, other(winner));
    const margin = Math.abs(status.margin ?? 0);
    const holesLeft = 18 - (status.thru ?? 18);
    const score = holesLeft > 0 ? `${margin}&${holesLeft}` : `${margin} up`;
    return {
      ...base,
      title: `${w.who} ${w.plural ? "win" : "wins"} ${score}`,
      body: `Beat ${l.who}. ${pointsPhrase(s.pointsValue)} to ${w.team}.`,
    };
  }
  const a = side(s, "teamA");
  const b = side(s, "teamB");
  return {
    ...base,
    title: "Match halved",
    body: `${a.who} and ${b.who} finish all square. ${pointsPhrase(s.pointsValue / 2)} each.`,
  };
}

/** The lead in a match just changed hands. */
export function matchLeadCopy(
  s: MatchSides,
  status: { leader?: TeamKey; margin?: number; thru?: number }
): NativeAlertCopy {
  const leader = status.leader ?? "teamA";
  const l = side(s, leader);
  const o = side(s, other(leader));
  return {
    subtitle: s.label || undefined,
    threadId: `match-${s.matchId}`,
    title: `${l.who} ${l.plural ? "take" : "takes"} the lead`,
    body: `${Math.abs(status.margin ?? 0)} up on ${o.who} through ${status.thru ?? 0}.`,
  };
}

/** Score line with the leader first: "7–5". */
function score(a: number, b: number): string {
  return a >= b ? `${fmtPoints(a)}–${fmtPoints(b)}` : `${fmtPoints(b)}–${fmtPoints(a)}`;
}

export interface CupSides {
  tournamentId: string;
  tournamentName: string;
  teamAName: string;
  teamBName: string;
}

const teamOf = (c: CupSides, t: TeamKey) => (t === "teamA" ? c.teamAName : c.teamBName);

export function cupChampionCopy(c: CupSides, champion: TeamKey, a: number, b: number): NativeAlertCopy {
  return {
    title: `🏆 ${teamOf(c, champion)} win the ${c.tournamentName}`,
    body: `Final score ${score(a, b)} over ${teamOf(c, other(champion))}.`,
    threadId: `cup-${c.tournamentId}`,
    timeSensitive: true,
  };
}

export function cupLeadCopy(c: CupSides, leader: TeamKey, a: number, b: number): NativeAlertCopy {
  return {
    title: `${teamOf(c, leader)} take the lead`,
    subtitle: c.tournamentName,
    body: `Up ${score(a, b)} on ${teamOf(c, other(leader))}, counting matches in progress.`,
    threadId: `cup-${c.tournamentId}`,
  };
}

/** A round went final. `cupA/cupB` are the confirmed Cup totals after it. */
export function roundFinalCopy(
  c: CupSides,
  roundLabel: string,
  roundA: number,
  roundB: number,
  cupA: number,
  cupB: number
): NativeAlertCopy {
  const roundLine =
    roundA === roundB
      ? `Split ${score(roundA, roundB)}.`
      : `${teamOf(c, roundA > roundB ? "teamA" : "teamB")} took it ${score(roundA, roundB)}.`;
  const cupLine =
    cupA === cupB
      ? `The Cup is tied ${score(cupA, cupB)}.`
      : `${teamOf(c, cupA > cupB ? "teamA" : "teamB")} lead the Cup ${score(cupA, cupB)}.`;
  return {
    title: `${roundLabel} is final`,
    subtitle: c.tournamentName,
    body: `${roundLine} ${cupLine}`,
    threadId: `cup-${c.tournamentId}`,
  };
}
