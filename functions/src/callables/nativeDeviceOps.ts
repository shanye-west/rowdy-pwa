/**
 * Device registry for the native iOS app (see messaging/nativePush.ts).
 *
 * The app generates a random deviceId + deviceSecret on first launch and keeps
 * them on the phone. While signed in, the web layer calls registerNativeDevice
 * (authenticated) to bind the device to the player and store its APNs tokens.
 * Tokens that iOS hands the app later, possibly while the app is in the
 * background and no JavaScript is running (Live Activity push tokens
 * especially), are reported natively by reportNativeTokens. That endpoint has
 * no Firebase auth; it is authorized by the device secret, which the server
 * only stores hashed.
 */

import { onCall, HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { createHash, timingSafeEqual } from "node:crypto";
import { requirePlayer } from "../helpers/adminAuth.js";
import { checkRateLimit } from "../rateLimit.js";
import { isApnsEnv } from "../messaging/apns.js";
import { LIVE_ACTIVITIES, NATIVE_DEVICES } from "../messaging/nativePush.js";

function db() {
  return getFirestore();
}

const ID_RE = /^[A-Za-z0-9-]{16,64}$/;
const HEX_RE = /^[0-9a-f]{16,512}$/i;

function str(data: unknown, key: string): unknown {
  return (data as Record<string, unknown> | null)?.[key];
}

function requireId(data: unknown, key: string): string {
  const value = str(data, key);
  if (typeof value !== "string" || !ID_RE.test(value)) throw new HttpsError("invalid-argument", `Invalid ${key}`);
  return value;
}

function requireSecret(data: unknown): string {
  const value = str(data, "deviceSecret");
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new HttpsError("invalid-argument", "Invalid deviceSecret");
  }
  return value;
}

/** Optional hex token: undefined = leave unchanged, null = clear. */
function optionalToken(data: unknown, key: string): string | null | undefined {
  const value = str(data, key);
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !HEX_RE.test(value)) throw new HttpsError("invalid-argument", `Invalid ${key}`);
  return value.toLowerCase();
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** Pure: constant-time comparison of a presented secret against the stored hash. */
export function secretMatches(secret: string, storedHash: unknown): boolean {
  if (typeof storedHash !== "string" || storedHash.length !== 64) return false;
  return timingSafeEqual(Buffer.from(hashSecret(secret), "hex"), Buffer.from(storedHash, "hex"));
}

/**
 * Bind this phone to the signed-in player and store its push tokens. A device
 * that already exists can only be re-registered with its own secret, so knowing
 * someone's deviceId isn't enough to redirect their notifications.
 */
export const registerNativeDevice = onCall(async (request: CallableRequest) => {
  const { playerId } = await requirePlayer(request, "registerNativeDevice", { maxCalls: 30, windowSeconds: 60 });
  const deviceId = requireId(request.data, "deviceId");
  const secret = requireSecret(request.data);
  const env = str(request.data, "env");
  if (!isApnsEnv(env)) throw new HttpsError("invalid-argument", "Invalid env");
  const apnsToken = optionalToken(request.data, "apnsToken");
  const pushToStartToken = optionalToken(request.data, "pushToStartToken");
  const matchPushToStartToken = optionalToken(request.data, "matchPushToStartToken");
  const liveActivitiesEnabled = str(request.data, "liveActivitiesEnabled") === true;
  const appVersion = str(request.data, "appVersion");

  const ref = db().collection(NATIVE_DEVICES).doc(deviceId);
  const existing = await ref.get();
  if (existing.exists && !secretMatches(secret, existing.data()?.secretHash)) {
    throw new HttpsError("permission-denied", "Device secret mismatch");
  }
  // Signing in as someone else on the same phone: the old player's running
  // activities belong to the device, not the player, so they can stay.
  await ref.set(
    {
      deviceId,
      playerId,
      secretHash: hashSecret(secret),
      env,
      liveActivitiesEnabled,
      ...(apnsToken !== undefined ? { apnsToken } : {}),
      ...(pushToStartToken !== undefined ? { pushToStartToken } : {}),
      ...(matchPushToStartToken !== undefined ? { matchPushToStartToken } : {}),
      appVersion: typeof appVersion === "string" ? appVersion.slice(0, 64) : null,
      updatedAt: FieldValue.serverTimestamp(),
      ...(existing.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
    },
    { merge: true }
  );
  return { success: true };
});

/** Sign-out: stop all pushes to this phone and forget its activities. */
export const unregisterNativeDevice = onCall(async (request: CallableRequest) => {
  await requirePlayer(request, "unregisterNativeDevice", { maxCalls: 30, windowSeconds: 60 });
  const deviceId = requireId(request.data, "deviceId");
  const secret = requireSecret(request.data);
  const ref = db().collection(NATIVE_DEVICES).doc(deviceId);
  const existing = await ref.get();
  if (!existing.exists) return { success: true };
  if (!secretMatches(secret, existing.data()?.secretHash)) {
    throw new HttpsError("permission-denied", "Device secret mismatch");
  }
  const activities = await db().collection(LIVE_ACTIVITIES).where("deviceId", "==", deviceId).get();
  const batch = db().batch();
  activities.docs.forEach((d) => batch.delete(d.ref));
  batch.delete(ref);
  await batch.commit();
  return { success: true };
});

/**
 * Called by the app's Swift code (no Firebase auth) whenever iOS issues a new
 * token: the APNs device token, the push-to-start token, or a running Live
 * Activity's update token. Also reports a Live Activity that ended so the
 * server stops pushing to it. Unknown devices are ignored: the JS layer must
 * register the device first.
 */
export const reportNativeTokens = onCall(async (request: CallableRequest) => {
  const deviceId = requireId(request.data, "deviceId");
  const secret = requireSecret(request.data);
  const limit = checkRateLimit(`device:${deviceId}`, "reportNativeTokens", { maxCalls: 60, windowSeconds: 60 });
  if (!limit.allowed) throw new HttpsError("resource-exhausted", "Rate limit exceeded");

  const ref = db().collection(NATIVE_DEVICES).doc(deviceId);
  const device = await ref.get();
  if (!device.exists) return { success: false, registered: false };
  if (!secretMatches(secret, device.data()?.secretHash)) {
    throw new HttpsError("permission-denied", "Device secret mismatch");
  }
  const env = device.data()?.env;

  const updates: Record<string, unknown> = {};
  const apnsToken = optionalToken(request.data, "apnsToken");
  const pushToStartToken = optionalToken(request.data, "pushToStartToken");
  if (apnsToken !== undefined) updates.apnsToken = apnsToken;
  if (pushToStartToken !== undefined) updates.pushToStartToken = pushToStartToken;
  const matchPushToStartToken = optionalToken(request.data, "matchPushToStartToken");
  if (matchPushToStartToken !== undefined) updates.matchPushToStartToken = matchPushToStartToken;
  // "Mute This Match" from a notification: no more alerts about it on this phone.
  const muteMatchId = str(request.data, "muteMatchId");
  if (muteMatchId !== undefined) {
    if (typeof muteMatchId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(muteMatchId)) {
      throw new HttpsError("invalid-argument", "Invalid muteMatchId");
    }
    updates[`mutedMatches.${muteMatchId}`] = true;
  }
  if (Object.keys(updates).length > 0) {
    await ref.update({ ...updates, updatedAt: FieldValue.serverTimestamp() });
  }

  const activity = str(request.data, "activity") as Record<string, unknown> | undefined;
  if (activity && typeof activity === "object") {
    const activityId = requireId(activity, "activityId");
    const activityRef = db().collection(LIVE_ACTIVITIES).doc(activityId);
    const existing = await activityRef.get();
    if (existing.exists && existing.data()?.deviceId !== deviceId) {
      throw new HttpsError("permission-denied", "Activity belongs to another device");
    }
    if (activity.ended === true) {
      await activityRef.delete();
    } else {
      const token = optionalToken(activity, "token");
      const tournamentId = activity.tournamentId;
      const kind = activity.kind === "match" ? "match" : "cup";
      const matchId = activity.matchId;
      const validId = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 128 && !v.includes("/");
      if (!token || !validId(tournamentId) || (kind === "match" && !validId(matchId))) {
        throw new HttpsError("invalid-argument", "Invalid activity");
      }
      await activityRef.set({
        activityId,
        deviceId,
        kind,
        tournamentId,
        ...(kind === "match" ? { matchId } : {}),
        token,
        env,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  }
  return { success: true, registered: true };
});
