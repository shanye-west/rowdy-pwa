/**
 * Native iOS push: alert notifications and server-driven Live Activities.
 *
 * Collections (no security rule, so clients can neither read nor write them;
 * only the callables in callables/nativeDeviceOps.ts and this module touch them):
 *
 *   nativeDevices/{deviceId}       one per installed iPhone app
 *     playerId, secretHash, env, apnsToken, pushToStartToken,
 *     liveActivitiesEnabled, liveActivityRounds{roundId: true}, updatedAt
 *   liveActivities/{activityId}    one per running Live Activity
 *     deviceId, tournamentId, token, env, updatedAt
 *   nativePushOutbox/{id}          alert pushes waiting for deliverNativePush
 *
 * Alerts go through the outbox because notify() is called from many functions
 * and only deliverNativePush has the APNs secret bound. Live Activity pushes are
 * sent directly from notifyTournamentEvents, which binds the secret itself.
 */

import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import type { FirestoreEvent, QueryDocumentSnapshot } from "firebase-functions/v2/firestore";
import {
  IOS_BUNDLE_ID,
  LIVE_ACTIVITY_TOPIC,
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
    title: payload.title,
    body: payload.body,
    link: payload.link,
    category: payload.category,
    createdAt: FieldValue.serverTimestamp(),
    // Safety net if delivery never runs: TTL can reap leftovers (console TTL policy).
    expireAt: Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000),
  });
}

interface DeviceDoc {
  playerId?: string;
  env?: unknown;
  apnsToken?: unknown;
  pushToStartToken?: unknown;
  liveActivitiesEnabled?: boolean;
  liveActivityRounds?: Record<string, boolean>;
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
    const targets = devices
      .map((d) => ({ ref: d.ref, data: d.data() as DeviceDoc }))
      .filter((d) => typeof d.data.apnsToken === "string" && d.data.apnsToken && isApnsEnv(d.data.env));
    if (targets.length === 0) return;
    const payload = alertPayload({
      title: String(job.title ?? ""),
      body: String(job.body ?? ""),
      link: String(job.link ?? "/"),
      category: String(job.category ?? "general"),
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
    const activities = running.docs.filter((d) => typeof d.data().token === "string" && isApnsEnv(d.data().env));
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
    const devicesWithActivity = new Set(running.docs.map((d) => d.data().deviceId));
    const devices = await db().collection(NATIVE_DEVICES).where("liveActivitiesEnabled", "==", true).get();
    const targets = devices.docs.filter((d) =>
      shouldAutoStart(d.data() as DeviceDoc, update.roundId, devicesWithActivity.has(d.id))
    );
    if (targets.length === 0) return;
    const payload = liveActivityPayload({
      event: "start",
      snapshot: update.snapshot,
      nowSeconds: now,
      alert: { title: update.snapshot.tournamentName, body: `${update.snapshot.status} — follow it from your Lock Screen` },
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
