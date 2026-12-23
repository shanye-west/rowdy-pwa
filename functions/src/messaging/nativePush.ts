/**
 * Native iOS push: alert notifications and server-driven Live Activities.
 *
 * Collections (no security rule, so clients can neither read nor write them;
 * only the callables in callables/nativeDeviceOps.ts and this module touch them):
 *
 *   nativeDevices/{deviceId}       one per installed iPhone app
 *     playerId, secretHash, env, apnsToken, pushToStartToken,
 *     liveActivitiesEnabled, liveActivityRounds{roundId: true},
 *     mutedMatches{matchId: true}, updatedAt
 *   liveActivities/{activityId}    one per running Live Activity
 *     deviceId, tournamentId, token, env, updatedAt
 *   nativePushOutbox/{id}          alert pushes waiting for deliverNativePush
 *
 * Alerts go through the outbox because notify() is called from many functions
 * and only deliverNativePush has the APNs secret bound. Live Activity pushes are
 * sent directly from notifyTournamentEvents, which binds the secret itself.
 */

import { normalizeStartHole } from "../scoring/matchScoring.js";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import type { FirestoreEvent, QueryDocumentSnapshot } from "firebase-functions/v2/firestore";
import {
  IOS_BUNDLE_ID,
  LIVE_ACTIVITY_TOPIC,
  alertActions,
  alertPayload,
  isApnsEnv,
  isDeadToken,
  liveActivityPayload,
  sendApns,
  type ApnsRequest,
  type LiveActivitySnapshot,
} from "./apns.js";
import type { NotifyPayload } from "./notify.js";

function db() {
  return getFirestore();
}

export const NATIVE_DEVICES = "nativeDevices";
export const LIVE_ACTIVITIES = "liveActivities";
const OUTBOX = "nativePushOutbox";

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

/** Queue an alert for every native device of these (already pref-filtered) players. */
export async function queueNativeAlert(playerIds: string[], payload: NotifyPayload): Promise<void> {
  if (playerIds.length === 0) return;
  await db().collection(OUTBOX).add({
    playerIds,
    title: payload.native?.title ?? payload.title,
    body: payload.native?.body ?? payload.body,
    link: payload.link,
    category: payload.category,
    ...(payload.native?.subtitle ? { subtitle: payload.native.subtitle } : {}),
    ...(payload.native?.threadId ? { threadId: payload.native.threadId } : {}),
    ...(payload.native?.timeSensitive ? { timeSensitive: true } : {}),
    createdAt: FieldValue.serverTimestamp(),
    // Safety net if delivery never runs: TTL can reap leftovers (console TTL policy).
    expireAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000),
  });
}

interface DeviceDoc {
  playerId?: string;
  matchPushToStartToken?: unknown;
  liveActivityMatches?: Record<string, boolean>;
  env?: unknown;
  apnsToken?: unknown;
  pushToStartToken?: unknown;
  liveActivitiesEnabled?: boolean;
  liveActivityRounds?: Record<string, boolean>;
  /** Matches muted from a notification's "Mute This Match" button on this phone. */
  mutedMatches?: Record<string, boolean>;
}

/** Pure: whether this phone muted the match an alert is about. */
export function isMutedOnDevice(device: Pick<DeviceDoc, "mutedMatches">, matchId: string | undefined): boolean {
  return !!matchId && device.mutedMatches?.[matchId] === true;
}

async function loadDevicesForPlayers(playerIds: string[]) {
  const docs: QueryDocumentSnapshot[] = [];
  for (let i = 0; i < playerIds.length; i += 30) {
    const chunk = playerIds.slice(i, i + 30);
    const snap = await db().collection(NATIVE_DEVICES).where("playerId", "in", chunk).get();
    docs.push(...snap.docs);
  }
  return docs;
}

/** deliverNativePush handler: send one outbox entry, prune dead tokens, delete it. */
export async function handleNativePushOutbox(
  event: FirestoreEvent<QueryDocumentSnapshot | undefined, { id: string }>
): Promise<void> {
  const snap = event.data;
  if (!snap) return;
  const job = snap.data();
  const playerIds = Array.isArray(job.playerIds)
    ? [...new Set(job.playerIds.filter((id: unknown): id is string => typeof id === "string" && !!id))]
    : [];
  try {
    const devices = await loadDevicesForPlayers(playerIds);
    const { matchId } = alertActions(String(job.category ?? "general"), String(job.link ?? "/"));
    const targets = devices
      .map((d) => ({ ref: d.ref, data: d.data() as DeviceDoc }))
      .filter((d) => typeof d.data.apnsToken === "string" && d.data.apnsToken && isApnsEnv(d.data.env))
      .filter((d) => !isMutedOnDevice(d.data, matchId));
    if (targets.length === 0) return;
    const payload = alertPayload({
      title: String(job.title ?? ""),
      body: String(job.body ?? ""),
      link: String(job.link ?? "/"),
      category: String(job.category ?? "general"),
      subtitle: typeof job.subtitle === "string" ? job.subtitle : undefined,
      threadId: typeof job.threadId === "string" ? job.threadId : undefined,
      timeSensitive: job.timeSensitive === true,
    });
    const requests: ApnsRequest[] = targets.map((t) => ({
      token: t.data.apnsToken as string,
      env: t.data.env as "sandbox" | "production",
      pushType: "alert",
      topic: IOS_BUNDLE_ID,
      priority: 10,
      payload,
    }));
    const results = await sendApns(requests);
    const batch = db().batch();
    let pruned = 0;
    results.forEach((result, i) => {
      if (isDeadToken(result)) {
        batch.update(targets[i].ref, { apnsToken: null, updatedAt: FieldValue.serverTimestamp() });
        pruned++;
      } else if (result.status !== 200) {
        logger.warn("APNs alert rejected", { status: result.status, reason: result.reason });
      }
    });
    if (pruned > 0) await batch.commit();
  } finally {
    await snap.ref.delete();
  }
}

// ---------------------------------------------------------------------------
// Live Activities
// ---------------------------------------------------------------------------

export interface LiveActivityUpdate {
  tournamentId: string;
  roundId: string;
  snapshot: LiveActivitySnapshot;
  /** This round has at least one started match (so auto-start makes sense). */
  roundStarted: boolean;
  /** Every match in this round is closed. */
  roundComplete: boolean;
  /** A champion has been decided. */
  championDecided: boolean;
  /** Optional alert to light up the activity (lead change, final). */
  alert?: { title: string; body: string };
}

/** Pure: whether a device should be sent a push-to-start for this round. */
export function shouldAutoStart(
  device: DeviceDoc,
  roundId: string,
  hasRunningActivity: boolean
): boolean {
  return (
    device.liveActivitiesEnabled === true &&
    typeof device.pushToStartToken === "string" &&
    !!device.pushToStartToken &&
    isApnsEnv(device.env) &&
    device.liveActivityRounds?.[roundId] !== true &&
    !hasRunningActivity
  );
}

/**
 * Push the latest standings to every running Live Activity for the tournament,
 * end them when the round or Cup is over, and auto-start one on opted-in phones
 * when a round begins. Best-effort; never throws.
 */
export async function pushLiveActivities(update: LiveActivityUpdate): Promise<void> {
  try {
    const now = Math.floor(Date.now() / 1000);
    const running = await db().collection(LIVE_ACTIVITIES).where("tournamentId", "==", update.tournamentId).get();
    const finishing = update.roundComplete || update.championDecided;

    // 1. Update or end every running activity.
    // Docs without a kind predate the per-match activity and are Cup activities.
    const cupDocs = running.docs.filter((d) => d.data().kind !== "match");
    const activities = cupDocs.filter((d) => typeof d.data().token === "string" && isApnsEnv(d.data().env));
    if (activities.length > 0) {
      const payload = liveActivityPayload({
        event: finishing ? "end" : "update",
        snapshot: update.snapshot,
        nowSeconds: now,
        dismissalSeconds: finishing ? now + (update.championDecided ? 8 : 2) * 60 * 60 : undefined,
        alert: update.alert,
      });
      const results = await sendApns(
        activities.map((d) => ({
          token: d.data().token as string,
          env: d.data().env,
          pushType: "liveactivity" as const,
          topic: LIVE_ACTIVITY_TOPIC,
          // Plain score ticks use the low-power lane; alerts and endings go now.
          priority: finishing || update.alert ? 10 : 5,
          payload,
          collapseId: `rowdy-${update.tournamentId}`,
        }))
      );
      const batch = db().batch();
      let writes = 0;
      results.forEach((result, i) => {
        if (finishing || isDeadToken(result)) {
          batch.delete(activities[i].ref);
          writes++;
        } else if (result.status !== 200) {
          logger.warn("APNs Live Activity update rejected", { status: result.status, reason: result.reason });
        }
      });
      if (writes > 0) await batch.commit();
    }

    // 2. Auto-start on opted-in phones that don't have one yet for this round.
    if (finishing || !update.roundStarted) return;
    const devicesWithActivity = new Set(cupDocs.map((d) => d.data().deviceId));
    const devices = await db().collection(NATIVE_DEVICES).where("liveActivitiesEnabled", "==", true).get();
    const targets = devices.docs.filter((d) =>
      shouldAutoStart(d.data() as DeviceDoc, update.roundId, devicesWithActivity.has(d.id))
    );
    if (targets.length === 0) return;
    const payload = liveActivityPayload({
      event: "start",
      snapshot: update.snapshot,
      nowSeconds: now,
      alert: { title: update.snapshot.tournamentName, body: `${update.snapshot.status.split(" · ")[0]} is underway` },
    });
    const results = await sendApns(
      targets.map((d) => ({
        token: d.data().pushToStartToken as string,
        env: d.data().env,
        pushType: "liveactivity" as const,
        topic: LIVE_ACTIVITY_TOPIC,
        priority: 10 as const,
        payload,
      }))
    );
    const batch = db().batch();
    results.forEach((result, i) => {
      const ref = targets[i].ref;
      if (isDeadToken(result)) {
        batch.update(ref, { pushToStartToken: null, updatedAt: FieldValue.serverTimestamp() });
      } else if (result.status === 200) {
        // Once per round per phone: dismissing it mid-round means "leave me alone".
        batch.update(ref, { [`liveActivityRounds.${update.roundId}`]: true });
      } else {
        logger.warn("APNs Live Activity start rejected", { status: result.status, reason: result.reason });
      }
    });
    await batch.commit();
  } catch (err) {
    logger.error("pushLiveActivities failed", {
      tournamentId: update.tournamentId,
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    });
  }
}

// ---------------------------------------------------------------------------
// "My match" Live Activities
// ---------------------------------------------------------------------------

/** Mirrors Swift RowdyMatchAttributes.ContentState; keep the keys in sync. */
export interface MatchActivityState {
  leader: "teamA" | "teamB" | null;
  margin: number;
  thru: number;
  dormie: boolean;
  closed: boolean;
  winner: "teamA" | "teamB" | "AS" | null;
  /** Epoch milliseconds. */
  updatedAt: number;
  // ---- Optional extras (1.1+). Older app builds ignore unknown keys; newer
  // builds treat every one of these as optional. ----
  /** One char per played hole, from team A's side: "A" won, "B" won, "H" halved. */
  holes?: string;
  /** The next hole to play (1–18), or null when finished / unknown. */
  nextHole?: number | null;
  /** Par of nextHole, or null when unknown. */
  nextPar?: number | null;
  /** Live Cup score (confirmed + in-progress), same as the Home standings. */
  cupA?: number;
  cupB?: number;
}

/** Mirrors Swift RowdyMatchAttributes (static for the life of the activity). */
export interface MatchActivityAttributes {
  matchId: string;
  tournamentId: string;
  /** e.g. "Round 2 · Match 3" */
  title: string;
  myTeam: "teamA" | "teamB";
  teamAName: string;
  teamBName: string;
  /** e.g. "Shane & Bob" */
  teamAPlayers: string;
  teamBPlayers: string;
  /** "#rrggbb", or "" for the default. */
  colorA: string;
  colorB: string;
}

type MatchStatusLike = {
  leader?: unknown;
  margin?: unknown;
  thru?: unknown;
  dormie?: unknown;
  closed?: unknown;
};

/** Pure: Live Activity content from a match's server-computed status. */
export function matchActivityState(
  status: MatchStatusLike | undefined,
  winner: unknown,
  updatedAt: number
): MatchActivityState {
  const leader = status?.leader === "teamA" || status?.leader === "teamB" ? status.leader : null;
  return {
    leader,
    margin: Math.abs(Number(status?.margin) || 0),
    thru: Number(status?.thru) || 0,
    dormie: status?.dormie === true,
    closed: status?.closed === true,
    winner: winner === "teamA" || winner === "teamB" || winner === "AS" ? winner : null,
    updatedAt,
  };
}

/** Pure: per-hole results from the running margin (positive = team A up). */
export function holeResults(marginHistory: unknown): string {
  if (!Array.isArray(marginHistory)) return "";
  let prev = 0;
  let out = "";
  for (const raw of marginHistory.slice(0, 18)) {
    const m = Number(raw);
    if (!Number.isFinite(m)) break;
    out += m > prev ? "A" : m < prev ? "B" : "H";
    prev = m;
  }
  return out;
}

/** Pure: next hole + its par, or nulls once the match is over. */
export function nextHoleInfo(
  thru: number,
  closed: boolean,
  courseHoles: unknown,
  startHole = 1
): { nextHole: number | null; nextPar: number | null } {
  if (closed || thru >= 18) return { nextHole: null, nextPar: null };
  const nextHole = ((startHole - 1 + Math.max(0, thru)) % 18) + 1;
  const hole = Array.isArray(courseHoles)
    ? (courseHoles as { number?: unknown; par?: unknown }[]).find((h) => Number(h?.number) === nextHole) ??
      (courseHoles as { par?: unknown }[])[nextHole - 1]
    : undefined;
  const par = Number(hole?.par);
  return { nextHole, nextPar: Number.isFinite(par) && par > 0 ? par : null };
}

type PointTotalsLike = { teamAConfirmed?: number; teamBConfirmed?: number; teamAPending?: number; teamBPending?: number };
type MatchPointsLike = { status?: { closed?: unknown; thru?: unknown }; result?: { winner?: unknown } };

/**
 * Pure: live Cup score (confirmed + pending), mirroring computeRoundTotals.
 * Other rounds use their stored pointTotals; the current round is recomputed
 * from its matches, because computeRoundTotals runs off the same score write in
 * parallel and its stored totals may not include this match yet.
 */
export function liveCupScore(
  otherRounds: PointTotalsLike[],
  currentRoundMatches: MatchPointsLike[],
  currentRoundPointsValue: number
): { cupA: number; cupB: number } {
  let a = 0, b = 0;
  for (const pt of otherRounds) {
    a += (pt.teamAConfirmed ?? 0) + (pt.teamAPending ?? 0);
    b += (pt.teamBConfirmed ?? 0) + (pt.teamBPending ?? 0);
  }
  const pv = currentRoundPointsValue;
  for (const m of currentRoundMatches) {
    const counts = m.status?.closed === true || (Number(m.status?.thru) || 0) > 0;
    if (!counts) continue;
    const w = m.result?.winner;
    a += w === "teamA" ? pv : w === "AS" ? pv / 2 : 0;
    b += w === "teamB" ? pv : w === "AS" ? pv / 2 : 0;
  }
  return { cupA: a, cupB: b };
}

/** Best-effort extras for the activity; any failure just leaves them out. */
async function matchActivityExtras(
  matchId: string,
  match: Record<string, unknown>,
  state: MatchActivityState
): Promise<Partial<MatchActivityState>> {
  const status = match.status as { marginHistory?: unknown } | undefined;
  const extras: Partial<MatchActivityState> = { holes: holeResults(status?.marginHistory) };
  try {
    const roundId = typeof match.roundId === "string" ? match.roundId : "";
    const tournamentId = typeof match.tournamentId === "string" ? match.tournamentId : "";
    if (!roundId) return extras;
    const round = (await db().collection("rounds").doc(roundId).get()).data() ?? {};
    const courseId = typeof round.courseId === "string" ? round.courseId : "";
    const [course, roundsSnap, matchesSnap] = await Promise.all([
      courseId ? db().collection("courses").doc(courseId).get() : null,
      tournamentId ? db().collection("rounds").where("tournamentId", "==", tournamentId).get() : null,
      db().collection("matches").where("roundId", "==", roundId).get(),
    ]);
    Object.assign(extras, nextHoleInfo(state.thru, state.closed, course?.data()?.holes, normalizeStartHole(round.startHole)));
    if (roundsSnap) {
      const others = roundsSnap.docs.filter((d) => d.id !== roundId).map((d) => (d.data().pointTotals ?? {}) as PointTotalsLike);
      // Use the triggering write for this match; the query may predate it.
      const current = matchesSnap.docs.map((d) => (d.id === matchId ? match : d.data()) as MatchPointsLike);
      if (!matchesSnap.docs.some((d) => d.id === matchId)) current.push(match as MatchPointsLike);
      Object.assign(extras, liveCupScore(others, current, Number(round.pointsValue) || 1));
    }
  } catch (err) {
    logger.warn("match activity extras failed", { matchId, error: err instanceof Error ? err.message : String(err) });
  }
  return extras;
}

/** Pure: did anything the activity shows change? (Holes-only writes don't.) */
export function matchStatusChanged(before: MatchStatusLike | undefined, after: MatchStatusLike | undefined): boolean {
  const key = (s: MatchStatusLike | undefined) =>
    JSON.stringify([s?.leader ?? null, s?.margin ?? 0, s?.thru ?? 0, s?.dormie === true, s?.closed === true]);
  return key(before) !== key(after);
}

/** Pure: whether a device should get a push-to-start for this match. */
export function shouldAutoStartMatch(device: DeviceDoc, matchId: string, hasRunningActivity: boolean): boolean {
  return (
    device.liveActivitiesEnabled === true &&
    typeof device.matchPushToStartToken === "string" &&
    !!device.matchPushToStartToken &&
    isApnsEnv(device.env) &&
    device.liveActivityMatches?.[matchId] !== true &&
    !hasRunningActivity
  );
}

export function playerIdsOf(side: unknown): string[] {
  return Array.isArray(side)
    ? side.map((p) => (p as { playerId?: unknown })?.playerId).filter((id): id is string => typeof id === "string" && !!id)
    : [];
}

/** "Shane Peterson" -> "Shane"; joined with " & ". */
export function shortNames(ids: string[], names: Map<string, string>): string {
  return ids.map((id) => (names.get(id) ?? "").trim().split(/\s+/)[0] || "?").join(" & ");
}

/**
 * Keep the players' own match on their Lock Screen: start it when the match
 * gets its first score, update it on every status change, end it when the
 * match closes. Called from notifyMatchEvents. Best-effort; never throws.
 */
export async function pushMatchLiveActivities(input: {
  matchId: string;
  match: Record<string, unknown>;
  beforeStatus: MatchStatusLike | undefined;
}): Promise<void> {
  try {
    const { matchId, match } = input;
    const status = match.status as MatchStatusLike | undefined;
    if (!matchStatusChanged(input.beforeStatus, status)) return;
    const winner = (match.result as { winner?: unknown } | undefined)?.winner;
    const state: MatchActivityState = matchActivityState(status, winner, Date.now());
    const now = Math.floor(Date.now() / 1000);
    const leaderChanged = (input.beforeStatus?.leader ?? null) !== state.leader;

    // Extras need a few reads, so fetch them only once something will be sent.
    let extrasLoaded = false;
    const withExtras = async () => {
      if (!extrasLoaded) {
        Object.assign(state, await matchActivityExtras(matchId, match, state));
        extrasLoaded = true;
      }
    };

    // 1. Update or end running activities for this match.
    const running = await db().collection(LIVE_ACTIVITIES).where("matchId", "==", matchId).get();
    const live = running.docs.filter((d) => typeof d.data().token === "string" && isApnsEnv(d.data().env));
    if (live.length > 0) {
      await withExtras();
      const aps: Record<string, unknown> = {
        timestamp: now,
        event: state.closed ? "end" : "update",
        "content-state": state,
      };
      if (state.closed) aps["dismissal-date"] = now + 60 * 60;
      else aps["stale-date"] = now + 2 * 60 * 60;
      const results = await sendApns(
        live.map((d) => ({
          token: d.data().token as string,
          env: d.data().env,
          pushType: "liveactivity" as const,
          topic: LIVE_ACTIVITY_TOPIC,
          priority: state.closed || leaderChanged ? 10 : 5,
          payload: { aps },
          collapseId: `rowdy-match-${matchId}`,
        }))
      );
      const batch = db().batch();
      let writes = 0;
      results.forEach((result, i) => {
        if (state.closed || isDeadToken(result)) {
          batch.delete(live[i].ref);
          writes++;
        } else if (result.status !== 200) {
          logger.warn("APNs match activity update rejected", { status: result.status, reason: result.reason });
        }
      });
      if (writes > 0) await batch.commit();
    }

    // 2. Auto-start on the match's own players' phones once it's underway.
    if (state.closed || state.thru <= 0) return;
    const teamA = playerIdsOf(match.teamAPlayers);
    const teamB = playerIdsOf(match.teamBPlayers);
    const playerIds = [...new Set([...teamA, ...teamB])];
    if (playerIds.length === 0) return;
    const withActivity = new Set(running.docs.map((d) => d.data().deviceId));
    const devices = (await loadDevicesForPlayers(playerIds)).filter((d) =>
      shouldAutoStartMatch(d.data() as DeviceDoc, matchId, withActivity.has(d.id))
    );
    if (devices.length === 0) return;
    await withExtras();

    // Static attributes: names, colors, title.
    const tournamentId = typeof match.tournamentId === "string" ? match.tournamentId : "";
    const roundId = typeof match.roundId === "string" ? match.roundId : "";
    const [tSnap, rSnap, playerSnaps] = await Promise.all([
      tournamentId ? db().collection("tournaments").doc(tournamentId).get() : null,
      roundId ? db().collection("rounds").doc(roundId).get() : null,
      db().getAll(...playerIds.map((id) => db().collection("players").doc(id))),
    ]);
    const t = tSnap?.data() ?? {};
    const names = new Map(playerSnaps.map((p) => [p.id, String(p.data()?.displayName ?? "")]));
    const day = rSnap?.data()?.day;
    const title = [typeof day === "number" ? `Round ${day}` : null, typeof match.matchNumber === "number" ? `Match ${match.matchNumber}` : null]
      .filter(Boolean)
      .join(" · ") || "Your match";
    const team = (x: unknown, fallback: string) => {
      const name = (x as { name?: unknown } | undefined)?.name;
      return typeof name === "string" && name.trim() ? name : fallback;
    };
    const color = (x: unknown) => {
      const c = (x as { color?: unknown } | undefined)?.color;
      return typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c : "";
    };
    const base = {
      matchId,
      tournamentId,
      title,
      teamAName: team(t.teamA, "Team A"),
      teamBName: team(t.teamB, "Team B"),
      teamAPlayers: shortNames(teamA, names),
      teamBPlayers: shortNames(teamB, names),
      colorA: color(t.teamA),
      colorB: color(t.teamB),
    };

    const results = await sendApns(
      devices.map((d) => {
        const myTeam: "teamA" | "teamB" = teamA.includes(d.data().playerId) ? "teamA" : "teamB";
        const attributes: MatchActivityAttributes = { ...base, myTeam };
        return {
          token: d.data().matchPushToStartToken as string,
          env: d.data().env,
          pushType: "liveactivity" as const,
          topic: LIVE_ACTIVITY_TOPIC,
          priority: 10 as const,
          payload: {
            aps: {
              timestamp: now,
              event: "start",
              "attributes-type": "RowdyMatchAttributes",
              attributes,
              "content-state": state,
              "stale-date": now + 2 * 60 * 60,
              alert: { title: base.title, body: "Your match is underway" },
            },
          },
        };
      })
    );
    const batch = db().batch();
    results.forEach((result, i) => {
      const ref = devices[i].ref;
      if (isDeadToken(result)) {
        batch.update(ref, { matchPushToStartToken: null, updatedAt: FieldValue.serverTimestamp() });
      } else if (result.status === 200) {
        // Once per match per phone: a dismissed activity stays dismissed.
        batch.update(ref, { [`liveActivityMatches.${matchId}`]: true });
      } else {
        logger.warn("APNs match activity start rejected", { status: result.status, reason: result.reason });
      }
    });
    await batch.commit();
  } catch (err) {
    logger.error("pushMatchLiveActivities failed", {
      matchId: input.matchId,
      error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    });
  }
}
