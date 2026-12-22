/**
 * Pure builders for the native app's widgets and tee-time reminders.
 * Shapes mirror Swift WidgetData (ios/App/Shared/RowdyShared.swift).
 */
import type { MatchDoc, RoundDoc, TournamentDoc } from "../types";
import type { PlayerLookup } from "../contexts/TournamentContext";
import { formatRoundType, teeTimeToMillis } from "../utils";
import { EVENT_TIME_ZONE } from "../utils/timeZone";
import type { StandingsSnapshot } from "./standings";

type Side = "teamA" | "teamB";

export interface MyMatch {
  matchId: string;
  title: string;
  teeTime: number | null;
  teeTimeLabel: string | null;
  myTeam: Side;
  partners: string;
  opponents: string;
  status: string | null;
  closed: boolean;
}

/** One match on the Round Board widget, sides as stored (teamA = left). */
export interface BoardMatch {
  matchId: string;
  roundId: string;
  matchNumber: number | null;
  teeTime: number | null;
  teeTimeLabel: string | null;
  teeDay: string | null; // "Sat" (venue day)
  teamA: string[]; // playerIds
  teamB: string[];
  leader: Side | null;
  margin: number;
  thru: number;
  dormie: boolean;
  closed: boolean;
  winner: Side | "AS" | null;
}

export interface BoardRound {
  id: string;
  title: string; // "Round 2 · Singles"
}

export interface WidgetPlayer {
  id: string;
  name: string; // "Bob" (last initial added when two share a first name)
  fullName: string;
}

export interface WidgetData {
  tournamentId: string;
  tournamentName: string;
  teamA: string;
  teamB: string;
  colorA: string;
  colorB: string;
  pointsA: number;
  pointsB: number;
  liveA: number;
  liveB: number;
  updatedAt: number;
  myMatches: MyMatch[];
  /** Everything below feeds the Round Board and "Follow" widgets. */
  myPlayerId: string | null;
  rounds: BoardRound[];
  matches: BoardMatch[];
  players: WidgetPlayer[];
}

export interface Board {
  rounds: BoardRound[];
  matches: BoardMatch[];
  players: WidgetPlayer[];
}

export interface TeeTimeReminder {
  id: string;
  at: number;
  title: string;
  body: string;
  link: string;
}

/** Minutes before the tee time that the reminder fires. */
export const REMINDER_LEAD_MINUTES = 30;

const ids = (side: MatchDoc["teamAPlayers"]) => (side ?? []).map((p) => p.playerId).filter(Boolean);

function firstNames(playerIds: string[], players: PlayerLookup): string {
  return playerIds
    .map((id) => (players[id]?.displayName ?? "").trim().split(/\s+/)[0] || "?")
    .join(" & ");
}

/** "2026-12-12T09:40" -> "9:40 AM" (the venue wall clock, as stored). */
export function teeTimeLabel(teeTime: MatchDoc["teeTime"], timeZone: string): string | null {
  if (typeof teeTime === "string") {
    const m = teeTime.match(/T(\d{2}):(\d{2})/);
    if (m) {
      const h = Number(m[1]);
      return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
    }
  }
  const ms = teeTimeToMillis(teeTime, timeZone);
  if (ms === null) return null;
  return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(ms);
}

/** Status from one side's point of view; mirrors Swift MatchText.line. */
export function myStatusLine(match: MatchDoc, myTeam: Side): string | null {
  const s = match.status;
  if (!s) return null;
  const margin = Math.abs(s.margin ?? 0);
  const thru = s.thru ?? 0;
  if (s.closed) {
    const winner = match.result?.winner;
    if (!winner) return "Final";
    if (winner === "AS") return "Halved";
    const result = thru >= 18 ? `${margin} UP` : `${margin}&${18 - thru}`;
    return winner === myTeam ? `Won ${result}` : `Lost ${result}`;
  }
  if (thru <= 0) return null;
  if (!s.leader || margin === 0) return `All square thru ${thru}`;
  return `${margin} ${s.leader === myTeam ? "UP" : "DN"} thru ${thru}`;
}

/** Every match the player is in, ordered by round then match number. */
export function buildMyMatches(
  input: { tournament: TournamentDoc; rounds: Pick<RoundDoc, "id" | "day">[]; matchesByRound: Record<string, MatchDoc[]> },
  playerId: string,
  players: PlayerLookup
): MyMatch[] {
  const timeZone = input.tournament.timeZone || EVENT_TIME_ZONE;
  const out: MyMatch[] = [];
  for (const round of input.rounds) {
    const matches = [...(input.matchesByRound[round.id] ?? [])].sort((a, b) => (a.matchNumber ?? 0) - (b.matchNumber ?? 0));
    for (const match of matches) {
      const a = ids(match.teamAPlayers);
      const b = ids(match.teamBPlayers);
      const myTeam: Side | null = a.includes(playerId) ? "teamA" : b.includes(playerId) ? "teamB" : null;
      if (!myTeam) continue;
      const mine = myTeam === "teamA" ? a : b;
      const theirs = myTeam === "teamA" ? b : a;
      const title = [round.day ? `Round ${round.day}` : null, match.matchNumber ? `Match ${match.matchNumber}` : null]
        .filter(Boolean)
        .join(" · ") || "Your match";
      out.push({
        matchId: match.id,
        title,
        teeTime: teeTimeToMillis(match.teeTime, timeZone),
        teeTimeLabel: teeTimeLabel(match.teeTime, timeZone),
        myTeam,
        partners: firstNames(mine, players),
        opponents: firstNames(theirs, players),
        status: myStatusLine(match, myTeam),
        closed: match.status?.closed === true,
      });
    }
  }
  return out;
}

/** Short display names: first name, plus last initial when two players share it. */
export function widgetPlayers(playerIds: string[], players: PlayerLookup): WidgetPlayer[] {
  const named = [...new Set(playerIds)].map((id) => {
    const fullName = (players[id]?.displayName ?? "").trim();
    const parts = fullName.split(/\s+/).filter(Boolean);
    return { id, fullName: fullName || "?", first: parts[0] ?? "?", initial: parts.length > 1 ? parts[parts.length - 1][0] : "" };
  });
  const counts = new Map<string, number>();
  for (const p of named) counts.set(p.first, (counts.get(p.first) ?? 0) + 1);
  return named
    .map(({ id, fullName, first, initial }) => ({
      id,
      fullName,
      name: (counts.get(first) ?? 0) > 1 && initial ? `${first} ${initial}.` : first,
    }))
    .sort((a, b) => a.fullName.localeCompare(b.fullName));
}

/** Every round and match of the tournament, for the Round Board / Follow widgets. */
export function buildBoard(
  input: {
    tournament: TournamentDoc;
    rounds: Pick<RoundDoc, "id" | "day" | "format">[];
    matchesByRound: Record<string, MatchDoc[]>;
  },
  players: PlayerLookup
): Board {
  const timeZone = input.tournament.timeZone || EVENT_TIME_ZONE;
  const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone });
  const rounds: BoardRound[] = [];
  const matches: BoardMatch[] = [];
  const everyone: string[] = [];
  input.rounds.forEach((round, index) => {
    const list = [...(input.matchesByRound[round.id] ?? [])].sort((a, b) => (a.matchNumber ?? 0) - (b.matchNumber ?? 0));
    if (!list.length) return;
    rounds.push({
      id: round.id,
      title: [`Round ${round.day ?? index + 1}`, round.format ? formatRoundType(round.format) : null].filter(Boolean).join(" · "),
    });
    for (const m of list) {
      const teamA = ids(m.teamAPlayers);
      const teamB = ids(m.teamBPlayers);
      everyone.push(...teamA, ...teamB);
      const teeTime = teeTimeToMillis(m.teeTime, timeZone);
      const s = m.status;
      matches.push({
        matchId: m.id,
        roundId: round.id,
        matchNumber: m.matchNumber ?? null,
        teeTime,
        teeTimeLabel: teeTimeLabel(m.teeTime, timeZone),
        teeDay: teeTime === null ? null : weekday.format(teeTime),
        teamA,
        teamB,
        leader: s?.leader ?? null,
        margin: Math.abs(s?.margin ?? 0),
        thru: s?.thru ?? 0,
        dormie: s?.dormie === true,
        closed: s?.closed === true,
        winner: m.result?.winner ?? null,
      });
    }
  });
  return { rounds, matches, players: widgetPlayers(everyone, players) };
}

export function buildWidgetData(
  tournament: TournamentDoc,
  snapshot: StandingsSnapshot,
  live: { liveA: number; liveB: number },
  myMatches: MyMatch[],
  board: Board = { rounds: [], matches: [], players: [] },
  myPlayerId: string | null = null
): WidgetData {
  const hex = (c: unknown) => (typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c : "");
  return {
    tournamentId: snapshot.tournamentId,
    tournamentName: snapshot.tournamentName,
    teamA: snapshot.teamA || "Team A",
    teamB: snapshot.teamB || "Team B",
    colorA: hex(tournament.teamA?.color),
    colorB: hex(tournament.teamB?.color),
    pointsA: snapshot.pointsA,
    pointsB: snapshot.pointsB,
    liveA: live.liveA,
    liveB: live.liveB,
    updatedAt: snapshot.updatedAt,
    myMatches,
    myPlayerId,
    rounds: board.rounds,
    matches: board.matches,
    players: board.players,
  };
}

/**
 * Pure: the match "My Match" (quick action, notification button) should open.
 * A match in progress first, then the next unfinished one, then the most
 * recent one. Null when the player has no matches.
 */
export function pickMyMatch(matches: MyMatch[]): MyMatch | null {
  return (
    matches.find((m) => !m.closed && m.status !== null) ??
    matches.find((m) => !m.closed) ??
    matches[matches.length - 1] ??
    null
  );
}

/** One reminder per future, unstarted match with a tee time. */
export function buildTeeTimeReminders(
  myMatches: MyMatch[],
  now: number,
  leadMinutes = REMINDER_LEAD_MINUTES
): TeeTimeReminder[] {
  return myMatches
    .filter((m) => m.teeTime !== null && !m.closed && m.status === null)
    .map((m) => ({ m, at: (m.teeTime as number) - leadMinutes * 60_000 }))
    .filter(({ at }) => at > now)
    .map(({ m, at }) => ({
      id: m.matchId,
      at,
      title: `You're off in ${leadMinutes} minutes`,
      body: `${m.title}${m.teeTimeLabel ? ` · ${m.teeTimeLabel}` : ""} — ${m.partners} vs ${m.opponents}`,
      link: `/match/${m.matchId}`,
    }));
}
