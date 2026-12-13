/**
 * Minimal Apple Push Notification service (APNs) client for the native iOS app.
 *
 * The web PWA receives push through FCM (see notify.ts). The native app
 * registers raw APNs device tokens instead, so the Firebase iOS SDK stays out
 * of the app, and Live Activity updates need APNs anyway. A single .p8 auth key
 * (token-based auth) covers both alert pushes and Live Activity pushes, for both
 * the sandbox (Xcode debug builds) and production (TestFlight/App Store)
 * gateways.
 *
 * Config:
 *   - secret APNS_AUTH_KEY: the full contents of the AuthKey_XXXXXXXXXX.p8 file
 *   - env APNS_KEY_ID / APNS_TEAM_ID: the key's 10-char id and the team id
 *     (not secret; set in functions/.env)
 * Any function that sends must declare `secrets: [APNS_AUTH_KEY]`.
 */

import { connect, type ClientHttp2Session } from "node:http2";
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { defineSecret } from "firebase-functions/params";

export const APNS_AUTH_KEY = defineSecret("APNS_AUTH_KEY");

/** Bundle id of the iPhone app; also the APNs topic for alert pushes. */
export const IOS_BUNDLE_ID = "com.rowdycup.app";
export const LIVE_ACTIVITY_TOPIC = `${IOS_BUNDLE_ID}.push-type.liveactivity`;

export type ApnsEnv = "sandbox" | "production";

export function isApnsEnv(value: unknown): value is ApnsEnv {
  return value === "sandbox" || value === "production";
}

const HOSTS: Record<ApnsEnv, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

export interface ApnsRequest {
  token: string;
  env: ApnsEnv;
  pushType: "alert" | "liveactivity";
  topic: string;
  /** 10 = immediate, 5 = power-friendly (Live Activity updates that aren't urgent). */
  priority: 5 | 10;
  payload: Record<string, unknown>;
  /** Unix seconds after which APNs may discard the push; 0 = deliver once or drop. */
  expiration?: number;
  /** Pushes with the same collapse id replace each other on the device. */
  collapseId?: string;
}

export interface ApnsResult {
  token: string;
  status: number;
  reason?: string;
}

/**
 * Pure: whether APNs says this token will never work again. 410 means the app
 * was uninstalled or push was revoked; BadDeviceToken usually means a sandbox
 * token was sent to production (or the reverse), which also never recovers.
 */
export function isDeadToken(result: Pick<ApnsResult, "status" | "reason">): boolean {
  if (result.status === 410) return true;
  return result.status === 400 && (result.reason === "BadDeviceToken" || result.reason === "DeviceTokenNotForTopic");
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

let cachedJwt: { value: string; issuedAt: number; keyId: string } | null = null;
let cachedKey: { pem: string; key: KeyObject } | null = null;

/** Provider token, reused for 50 minutes (Apple accepts 20-60 minute reuse). */
function providerToken(): string {
  const keyId = process.env.APNS_KEY_ID;
  const teamId = process.env.APNS_TEAM_ID;
  const pem = APNS_AUTH_KEY.value();
  if (!keyId || !teamId || !pem) {
    throw new Error("APNs is not configured (APNS_AUTH_KEY secret, APNS_KEY_ID, APNS_TEAM_ID)");
  }
  const now = Math.floor(Date.now() / 1000);
  if (cachedJwt && cachedJwt.keyId === keyId && now - cachedJwt.issuedAt < 50 * 60) return cachedJwt.value;
  if (!cachedKey || cachedKey.pem !== pem) cachedKey = { pem, key: createPrivateKey(pem) };
  const header = base64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = base64url(JSON.stringify({ iss: teamId, iat: now }));
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: cachedKey.key,
    dsaEncoding: "ieee-p1363",
  });
  const value = `${header}.${claims}.${base64url(signature)}`;
  cachedJwt = { value, issuedAt: now, keyId };
  return value;
}

/** One HTTP/2 connection per gateway, kept for the lifetime of the instance. */
const sessions = new Map<ApnsEnv, ClientHttp2Session>();

function session(env: ApnsEnv): ClientHttp2Session {
  const existing = sessions.get(env);
  if (existing && !existing.closed && !existing.destroyed) return existing;
  const created = connect(HOSTS[env]);
  created.on("error", () => sessions.delete(env));
  created.on("close", () => sessions.delete(env));
  created.unref();
  sessions.set(env, created);
  return created;
}

function sendOne(req: ApnsRequest): Promise<ApnsResult> {
  return new Promise((resolve) => {
    let stream;
    try {
      const headers: Record<string, string | number> = {
        ":method": "POST",
        ":path": `/3/device/${req.token}`,
        authorization: `bearer ${providerToken()}`,
        "apns-topic": req.topic,
        "apns-push-type": req.pushType,
        "apns-priority": req.priority,
        "apns-expiration": req.expiration ?? 0,
      };
      if (req.collapseId) headers["apns-collapse-id"] = req.collapseId.slice(0, 64);
      stream = session(req.env).request(headers);
    } catch (err) {
      resolve({ token: req.token, status: 0, reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    let status = 0;
    let body = "";
    stream.setEncoding("utf8");
    stream.setTimeout(10_000, () => stream.close());
    stream.on("response", (headers) => {
      status = Number(headers[":status"] ?? 0);
    });
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => {
      let reason: string | undefined;
      if (body) {
        try {
          reason = (JSON.parse(body) as { reason?: string }).reason;
        } catch {
          reason = body.slice(0, 200);
        }
      }
      resolve({ token: req.token, status, reason });
    });
    stream.on("error", (err: Error) => resolve({ token: req.token, status: 0, reason: err.message }));
    stream.end(JSON.stringify(req.payload));
  });
}

/** Send many pushes concurrently; never throws (failures come back as results). */
export async function sendApns(requests: ApnsRequest[]): Promise<ApnsResult[]> {
  return Promise.all(requests.map(sendOne));
}

const MATCH_CATEGORIES = new Set(["matchResult", "allMatchResults", "matchLeadChange"]);

/**
 * Pure: which set of press-and-hold buttons the iPhone shows for an alert
 * (aps.category, registered in Swift as NotificationActions), and the match it
 * is about. Match alerts: Standings / Mute This Match. Cup alerts: My Match /
 * Standings. Everything else: none.
 */
export function alertActions(category: string, link: string): { apsCategory?: string; matchId?: string } {
  const match = /^\/match\/([A-Za-z0-9_-]{1,128})$/.exec(link);
  if (MATCH_CATEGORIES.has(category) && match) return { apsCategory: "RC_MATCH", matchId: match[1] };
  if (category === "tournament") return { apsCategory: "RC_CUP" };
  return {};
}

/** Pure: the alert payload for an ordinary notification. */
export function alertPayload(input: {
  title: string;
  body: string;
  link: string;
  category: string;
  /** Second bold line under the title (iOS-only). */
  subtitle?: string;
  /** Groups related alerts into one stack on the Lock Screen; defaults to the category. */
  threadId?: string;
  /** Breaks through Focus and stays on the Lock Screen longer (needs the entitlement). */
  timeSensitive?: boolean;
}): Record<string, unknown> {
  const actions = alertActions(input.category, input.link);
  return {
    aps: {
      alert: { title: input.title, ...(input.subtitle ? { subtitle: input.subtitle } : {}), body: input.body },
      sound: "default",
      "thread-id": input.threadId || input.category,
      ...(input.timeSensitive ? { "interruption-level": "time-sensitive" } : {}),
      // Flag unread on the icon while the app is closed (the PWA's service
      // worker does the same); the app sets the exact count when opened.
      // Test pushes aren't in the unread feed, so they leave it alone.
      ...(input.category === "test" ? {} : { badge: 1 }),
      ...(actions.apsCategory ? { category: actions.apsCategory } : {}),
    },
    link: input.link,
    category: input.category,
    ...(actions.matchId ? { matchId: actions.matchId } : {}),
  };
}

/** Content shown on the Lock Screen / Dynamic Island. Mirrors Swift RowdySnapshot. */
export interface LiveActivitySnapshot {
  tournamentId: string;
  tournamentName: string;
  teamA: string;
  teamB: string;
  /** Confirmed points (closed matches). */
  pointsA: number;
  pointsB: number;
  /** Confirmed + projected points from matches in progress. */
  liveA: number;
  liveB: number;
  /** Short status line, e.g. "Round 2 · Live" or "Round 2 · Final". */
  status: string;
  /** Epoch milliseconds. */
  updatedAt: number;
}

/** Pure: an APNs Live Activity payload for start / update / end. */
export function liveActivityPayload(input: {
  event: "start" | "update" | "end";
  snapshot: LiveActivitySnapshot;
  nowSeconds: number;
  /** For end: when iOS should remove the finished activity from the Lock Screen. */
  dismissalSeconds?: number;
  /** For start (required by iOS) or a notable update: a visible alert. */
  alert?: { title: string; body: string };
}): Record<string, unknown> {
  const aps: Record<string, unknown> = {
    timestamp: input.nowSeconds,
    event: input.event,
    "content-state": { snapshot: input.snapshot },
  };
  if (input.event !== "end") aps["stale-date"] = input.nowSeconds + 2 * 60 * 60;
  if (input.event === "end" && input.dismissalSeconds) aps["dismissal-date"] = input.dismissalSeconds;
  if (input.event === "start") {
    aps["attributes-type"] = "RowdyAttributes";
    aps.attributes = { tournamentId: input.snapshot.tournamentId };
  }
  if (input.alert) aps.alert = { title: input.alert.title, body: input.alert.body };
  return { aps };
}
