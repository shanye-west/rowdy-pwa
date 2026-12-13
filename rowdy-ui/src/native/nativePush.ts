/**
 * Native iOS push (APNs) and Live Activity registration.
 *
 * messaging.ts delegates here when running inside the iPhone app, so the
 * existing push toggle, bell, enable prompt, and settings page work unchanged.
 * The Swift side (RowdyPush.swift) owns the device id/secret and tokens; this
 * module binds them to the signed-in player through registerNativeDevice.
 */
import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase";
import { RowdyNative } from "./standings";

const PUSH_ON_KEY = "rowdy:native-push-on";

type DevicePayload = {
  deviceId: string;
  deviceSecret: string;
  env: "sandbox" | "production";
  apnsToken: string | null;
  pushToStartToken: string | null;
  matchPushToStartToken: string | null;
  liveActivitiesEnabled: boolean;
  appVersion: string;
};

const registerNativeDevice = httpsCallable<DevicePayload, { success: boolean }>(functions, "registerNativeDevice");
const unregisterNativeDevice = httpsCallable<{ deviceId: string; deviceSecret: string }, { success: boolean }>(
  functions,
  "unregisterNativeDevice"
);

export function isNativePushOn(): boolean {
  try {
    return localStorage.getItem(PUSH_ON_KEY) === "1";
  } catch {
    return false;
  }
}

function setNativePushOn(on: boolean) {
  try {
    if (on) localStorage.setItem(PUSH_ON_KEY, "1");
    else localStorage.removeItem(PUSH_ON_KEY);
  } catch {
    /* storage unavailable */
  }
}

const LAST_SYNC_KEY = "rowdy:native-device-sync";
const SYNC_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Send this phone's current tokens and preferences to the server. Safe to call
 * on every launch/resume; requires a signed-in player.
 */
export async function syncNativeDevice(opts: { force?: boolean } = {}): Promise<string> {
  const state = await RowdyNative.getPush();
  // Like any iPhone app, alerts are on exactly when iOS allows them: the on/off
  // switch lives in iPhone Settings, and the in-app categories pick which ones.
  const pushOn = state.permission === "granted";
  setNativePushOn(pushOn);
  const liveOn = state.liveActivitiesEnabled && state.liveActivitiesAllowed;
  const payload: DevicePayload = {
    deviceId: state.deviceId,
    deviceSecret: state.deviceSecret,
    env: state.env,
    apnsToken: pushOn ? state.apnsToken : null,
    pushToStartToken: liveOn ? state.pushToStartToken : null,
    matchPushToStartToken: liveOn ? state.matchPushToStartToken : null,
    liveActivitiesEnabled: liveOn,
    appVersion: state.appVersion,
  };
  // Only call the server when something changed, plus a periodic heartbeat.
  const signature = JSON.stringify(payload);
  try {
    const last = JSON.parse(localStorage.getItem(LAST_SYNC_KEY) || "null") as { signature: string; at: number } | null;
    if (!opts.force && last?.signature === signature && Date.now() - last.at < SYNC_EVERY_MS) {
      return "ok (unchanged)";
    }
  } catch { /* corrupt cache: just sync */ }
  await registerNativeDevice(payload);
  try {
    localStorage.setItem(LAST_SYNC_KEY, JSON.stringify({ signature, at: Date.now() }));
  } catch { /* storage unavailable */ }
  return `ok (push ${pushOn ? (state.apnsToken ? "on" : "on, waiting for token") : "off"}, live activities ${liveOn ? "on" : "off"})`;
}

export async function enableNativePush(): Promise<"ok" | "denied"> {
  const { granted } = await RowdyNative.requestPush();
  if (!granted) return "denied";
  setNativePushOn(true);
  await syncNativeDevice({ force: true });
  return "ok";
}

export async function disableNativePush(): Promise<void> {
  setNativePushOn(false);
  try {
    await syncNativeDevice({ force: true });
  } catch {
    /* best-effort; the server prunes on the next sync */
  }
}

/** Rowdy Cup's notification page in iPhone Settings. */
export async function openNotificationSettings(): Promise<void> {
  await RowdyNative.openNotificationSettings();
}

export async function setLiveActivitiesEnabled(enabled: boolean): Promise<void> {
  await RowdyNative.setLiveActivities({ enabled });
  await syncNativeDevice({ force: true });
}

/** Call BEFORE signing out (the callable needs the session). */
export async function unregisterThisDevice(): Promise<void> {
  try {
    const { deviceId, deviceSecret } = await RowdyNative.getPush();
    await unregisterNativeDevice({ deviceId, deviceSecret });
    localStorage.removeItem(LAST_SYNC_KEY);
  } catch {
    /* best-effort */
  }
}

// --- Tee-time reminders (local notifications; see NativeProvider) ---------

const REMINDERS_KEY = "rowdy:teetime-reminders";
/** Fired when a native preference changes so NativeProvider re-applies it. */
export const NATIVE_PREFS_EVENT = "rowdy:native-prefs";

export function teeTimeRemindersEnabled(): boolean {
  try {
    return localStorage.getItem(REMINDERS_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setTeeTimeRemindersEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(REMINDERS_KEY, enabled ? "1" : "0");
  } catch {
    /* storage unavailable */
  }
  window.dispatchEvent(new Event(NATIVE_PREFS_EVENT));
}
