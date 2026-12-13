/**
 * Two notifications that used to be missing:
 *
 *  - Pick/bet settled: both sides hear the outcome the moment a bet settles,
 *    whichever of the settlement paths wrote it (one trigger on bets/{betId}
 *    instead of a call in each settle function).
 *  - Draft turn: a team's captain and co-captain hear when it's their pick in
 *    the round pairings draft or the team draft, so nobody has to sit and
 *    watch the board.
 *
 * Both are idempotent: a small marker in notifyMarkers/{key} keeps an
 * at-least-once trigger from sending the same alert twice (a bet is announced
 * once ever; a draft turn once per triggering event).
 */
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import type { Change, FirestoreEvent } from "firebase-functions/v2/firestore";
import type { DocumentSnapshot } from "firebase-admin/firestore";
import { notify, type NotifyPayload } from "./notify.js";

function db() {
  return getFirestore();
}

type WriteEvent<P extends Record<string, string>> = FirestoreEvent<Change<DocumentSnapshot> | undefined, P>;
type TeamKey = "teamA" | "teamB";

/** True the first time this key is claimed; false if it was already sent. */
async function claim(key: string): Promise<boolean> {
  try {
    await db().collection("notifyMarkers").doc(key).create({ at: FieldValue.serverTimestamp() });
    return true;
  } catch {
    return false; // already exists: this alert went out on an earlier delivery
  }
}

async function displayNames(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const snaps = await db().getAll(...ids.map((id) => db().collection("players").doc(id)));
  return new Map(snaps.map((s) => [s.id, String(s.data()?.displayName ?? "").trim() || "Your opponent"]));
}

// ---------------------------------------------------------------------------
// Bets
// ---------------------------------------------------------------------------

export interface SettledBet {
  amount: number;
  outcome: "win" | "loss" | "push";
  opponent: string;
}

/** Pure: what one side of a settled bet is told (web wording + app "Picks" wording). */
export function betSettledPayload(b: SettledBet): Omit<NotifyPayload, "category"> {
  const link = "/sportsbook";
  if (b.outcome === "push") {
    return {
      title: "Your bet pushed",
      body: `Your $${b.amount} bet with ${b.opponent} was a push. No money moves.`,
      link,
      native: { title: "Your pick pushed", body: `Your ${b.amount}-point pick with ${b.opponent} was a push.` },
    };
  }
  const won = b.outcome === "win";
  return {
    title: won ? "You won your bet" : "You lost your bet",
    body: won ? `${b.opponent} owes you $${b.amount}.` : `You owe ${b.opponent} $${b.amount}.`,
    link,
    native: {
      title: won ? "You won your pick" : "You lost your pick",
      body: won
        ? `+${b.amount} points from your pick against ${b.opponent}.`
        : `Your ${b.amount}-point pick against ${b.opponent} didn't come through.`,
    },
  };
}

export async function handleBetSettledNotify(event: WriteEvent<{ betId: string }>): Promise<void> {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  if (!after || after.status !== "settled" || before?.status === "settled") return;
  const result = after.result as { outcome?: string; winnerId?: string } | undefined;
  const proposerId = typeof after.proposerId === "string" ? after.proposerId : "";
  const acceptorId = typeof after.acceptorId === "string" ? after.acceptorId : "";
  const amount = typeof after.amount === "number" ? after.amount : 0;
  if (!result || !proposerId || !acceptorId) return;
  if (!(await claim(`bet-${event.params.betId}`))) return;

  const names = await displayNames([proposerId, acceptorId]);
  const push = result.outcome === "push" || !result.winnerId;
  for (const [me, them] of [
    [proposerId, acceptorId],
    [acceptorId, proposerId],
  ] as const) {
    const outcome = push ? "push" : result.winnerId === me ? "win" : "loss";
    await notify([me], {
      category: "sportsbook",
      ...betSettledPayload({ amount, outcome, opponent: names.get(them) ?? "Your opponent" }),
    });
  }
}

// ---------------------------------------------------------------------------
// Draft turns
// ---------------------------------------------------------------------------

/** Pure: whether this write handed the turn to a (different) team. */
export function turnHandedTo(
  before: { phase?: unknown; turn?: { team?: unknown } | null } | undefined,
  after: { phase?: unknown; turn?: { team?: unknown } | null }
): TeamKey | null {
  const team = after.turn?.team;
  if (after.phase !== "drafting" || (team !== "teamA" && team !== "teamB")) return null;
  // Snake drafts give a team back-to-back picks: one alert covers both.
  if (before?.phase === "drafting" && before.turn?.team === team) return null;
  return team;
}

async function captainsOf(tournamentId: string, team: TeamKey): Promise<string[]> {
  const t = (await db().collection("tournaments").doc(tournamentId).get()).data();
  const side = t?.[team] as { captainId?: unknown; coCaptainId?: unknown } | undefined;
  return [side?.captainId, side?.coCaptainId].filter((id): id is string => typeof id === "string" && !!id);
}

export async function handlePairingDraftTurnNotify(event: WriteEvent<{ roundId: string }>): Promise<void> {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  if (!after) return;
  const team = turnHandedTo(before, after);
  const tournamentId = typeof after.tournamentId === "string" ? after.tournamentId : "";
  if (!team || !tournamentId) return;
  const turn = after.turn as { matchIndex: number; awaiting: "nomination" | "response" };
  const roundId = event.params.roundId;
  // A redelivered trigger reuses its event id; an undo-then-redo is a new event.
  if (!(await claim(`draft-${event.id}`))) return;

  const captains = await captainsOf(tournamentId, team);
  if (captains.length === 0) return;
  const day = (await db().collection("rounds").doc(roundId).get()).data()?.day;
  const round = typeof day === "number" ? `Round ${day}` : "Round";
  const match = `Match ${turn.matchIndex + 1}`;
  const body =
    turn.awaiting === "nomination"
      ? `${round} pairings: send out your side for ${match}.`
      : `${round} pairings: pick who plays their side in ${match}.`;
  await notify(captains, {
    category: "draft",
    title: "You're on the clock",
    body,
    link: `/round/${roundId}/pairings`,
    native: { title: "You're on the clock", subtitle: `${round} pairings`, body, threadId: `draft-${roundId}`, timeSensitive: true },
  });
}

export async function handleTeamDraftTurnNotify(event: WriteEvent<{ tournamentId: string }>): Promise<void> {
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();
  if (!after) return;
  const team = turnHandedTo(before, after);
  if (!team) return;
  const tournamentId = event.params.tournamentId;
  const pickIndex = (after.turn as { pickIndex: number }).pickIndex;
  if (!(await claim(`draft-${event.id}`))) return;

  const captains = await captainsOf(tournamentId, team);
  if (captains.length === 0) return;
  const body = `It's your pick in the team draft (pick ${pickIndex + 1}).`;
  await notify(captains, {
    category: "draft",
    title: "You're on the clock",
    body,
    link: "/team-draft",
    native: { title: "You're on the clock", subtitle: "Team draft", body, threadId: `teamdraft-${tournamentId}`, timeSensitive: true },
  });
}
