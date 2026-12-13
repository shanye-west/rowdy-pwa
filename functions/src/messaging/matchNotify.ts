/**
 * Match notifications: fires a web push + in-app notification when a match's
 * standing changes in a way players care about — the lead flips, or the match
 * closes with a result.
 *
 * Wired in index.ts as an onDocumentWritten("matches/{matchId}") trigger. It is
 * separate from the perf-sensitive computeMatchOnWrite (which writes status/
 * result) and only READS match writes; the lone write it makes is a small
 * idempotency marker in matchNotifyState/{matchId} — deliberately NOT on the
 * match doc, so it never re-triggers the scoring/stats trigger chain.
 *
 * Double-fire semantics: a hole entry first writes `holes` (status still stale →
 * before.status == after.status → no-op here), then computeMatchOnWrite writes
 * fresh `status` → the before/after status diff fires this exactly once. We
 * therefore compare status only, never holes.
 *
 * Recipients are the whole tournament roster ("all matches" scope); each
 * player's per-category preference is applied downstream in notify().
 */

import { getFirestore, FieldValue } from "firebase-admin/firestore";
import type { Change, FirestoreEvent } from "firebase-functions/v2/firestore";
import type { DocumentSnapshot } from "firebase-admin/firestore";
import { notify } from "./notify.js";
import { playerIdsOf, pushMatchLiveActivities, shortNames } from "./nativePush.js";
import { matchFinalCopy, matchLabel, matchLeadCopy, type MatchSides } from "./nativeCopy.js";
import { loadTournamentMeta } from "../helpers/roster.js";
import type { MatchStatus } from "../types.js";

function db() {
  return getFirestore();
}

export type MatchWriteEvent = FirestoreEvent<Change<DocumentSnapshot> | undefined, { matchId: string }>;

function teamLabel(team: "teamA" | "teamB", teamAName: string, teamBName: string): string {
  return team === "teamA" ? teamAName : teamBName;
}

/** Final-result line, e.g. "Aviators won 3&2", "Aviators won 2 up", "Match halved". */
function resultBody(status: Partial<MatchStatus>, winner: unknown, teamAName: string, teamBName: string): string {
  if (winner === "teamA" || winner === "teamB") {
    const name = teamLabel(winner, teamAName, teamBName);
    const margin = Math.abs(status.margin ?? 0);
    const holesLeft = 18 - (status.thru ?? 18);
    return holesLeft > 0 ? `${name} won ${margin}&${holesLeft}` : `${name} won ${margin} up`;
  }
  return "Match halved";
}

/** Pure: roster split into this match's players and everyone else. */
export function splitByMatch(roster: string[], match: Record<string, unknown>): { players: string[]; others: string[] } {
  const inMatch = new Set([...playerIdsOf(match.teamAPlayers), ...playerIdsOf(match.teamBPlayers)]);
  return {
    players: roster.filter((id) => inMatch.has(id)),
    others: roster.filter((id) => !inMatch.has(id)),
  };
}

/** Names, round and point value for the iPhone app's wording. Best-effort. */
async function loadMatchSides(
  matchId: string,
  match: Record<string, unknown>,
  teamAName: string,
  teamBName: string
): Promise<MatchSides> {
  const teamA = playerIdsOf(match.teamAPlayers);
  const teamB = playerIdsOf(match.teamBPlayers);
  const sides: MatchSides = {
    matchId,
    label: matchLabel(undefined, match.matchNumber),
    teamAName,
    teamBName,
    teamAPlayers: "",
    teamBPlayers: "",
    teamASize: teamA.length,
    teamBSize: teamB.length,
    pointsValue: 1,
  };
  try {
    const roundId = typeof match.roundId === "string" ? match.roundId : "";
    const ids = [...teamA, ...teamB];
    const [roundSnap, playerSnaps] = await Promise.all([
      roundId ? db().collection("rounds").doc(roundId).get() : null,
      ids.length ? db().getAll(...ids.map((id) => db().collection("players").doc(id))) : [],
    ]);
    const round = roundSnap?.data();
    const names = new Map(playerSnaps.map((p) => [p.id, String(p.data()?.displayName ?? "")]));
    sides.label = matchLabel(round?.day, match.matchNumber);
    if (typeof round?.pointsValue === "number" && round.pointsValue > 0) sides.pointsValue = round.pointsValue;
    if (teamA.length) sides.teamAPlayers = shortNames(teamA, names);
    if (teamB.length) sides.teamBPlayers = shortNames(teamB, names);
  } catch (err) {
    console.warn("loadMatchSides failed; using team names", err);
  }
  return sides;
}

export async function handleMatchNotify(event: MatchWriteEvent): Promise<void> {
  const after = event.data?.after?.data();
  if (!after) return;
  const before = event.data?.before?.data();

  const beforeStatus = (before?.status ?? {}) as Partial<MatchStatus>;
  const afterStatus = (after.status ?? {}) as Partial<MatchStatus>;

  // Native iOS: the players' own "my match" Live Activity (every status change).
  await pushMatchLiveActivities({ matchId: event.params.matchId, match: after, beforeStatus: before?.status });

  // Edge-triggered on the status-write only.
  const justClosed = afterStatus.closed === true && beforeStatus.closed !== true;
  const leaderFlipped = !!afterStatus.leader && afterStatus.leader !== beforeStatus.leader;
  // On the closing write the result is the meaningful event — don't also send a
  // lead-change for the same write.
  if (!justClosed && !leaderFlipped) return;

  // Idempotency: dedupe redelivered events (triggers are at-least-once). Keyed off
  // the event kind + the standing it represents, stored off the match doc.
  const sig = justClosed
    ? `closed:${afterStatus.leader ?? "AS"}:${afterStatus.margin ?? 0}:${afterStatus.thru ?? 0}`
    : `lead:${afterStatus.leader}:${afterStatus.thru ?? 0}`;
  const stateRef = db().collection("matchNotifyState").doc(event.params.matchId);
  if ((await stateRef.get()).data()?.sig === sig) return;

  const tournamentId = after.tournamentId;
  if (!tournamentId || typeof tournamentId !== "string") return;
  const meta = await loadTournamentMeta(tournamentId);
  if (meta.playerIds.length === 0) return;

  const link = `/match/${event.params.matchId}`;
  const sides = await loadMatchSides(event.params.matchId, after, meta.teamAName, meta.teamBName);
  if (justClosed) {
    const final = {
      title: "Final",
      body: resultBody(afterStatus, after.result?.winner, meta.teamAName, meta.teamBName),
      link,
      native: matchFinalCopy(sides, afterStatus, after.result?.winner),
    };
    // Your own match is "Match results" (on by default); everyone else's is the
    // opt-in "All match results", so a round isn't a dozen buzzes.
    const { players, others } = splitByMatch(meta.playerIds, after);
    await notify(players, { category: "matchResult", ...final });
    await notify(others, { category: "allMatchResults", ...final });
  } else {
    const name = teamLabel(afterStatus.leader as "teamA" | "teamB", meta.teamAName, meta.teamBName);
    await notify(meta.playerIds, {
      category: "matchLeadChange",
      title: "Lead change",
      body: `${name} now lead ${Math.abs(afterStatus.margin ?? 0)} up thru ${afterStatus.thru ?? 0}`,
      link,
      native: matchLeadCopy(sides, afterStatus as { leader?: "teamA" | "teamB"; margin?: number; thru?: number }),
    });
  }

  await stateRef.set({ sig, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
}
