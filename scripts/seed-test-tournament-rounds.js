#!/usr/bin/env node
/**
 * Seed 4 rounds into the tester-account tournament (tournaments/2026TestTournament),
 * which only the test@rowdycup.com account (players/pTestUser.testTournamentId)
 * sees as its main tournament.
 *
 *   R1 twoManScramble  — every match complete           (yesterday)
 *   R2 twoManShamble   — every match in progress        (today)
 *   R3 twoManBestBall  — not started                    (tomorrow)
 *   R4 singles         — not started                    (day after)
 *
 * Roster is pTestUser + pTestBot1–7 only: notifications go to the tournament's
 * own roster, so real players are never pinged. Series "test" keeps stats out
 * of the real series.
 *
 * Strokes come from the server's own computeTeamsWithStrokes (functions/lib —
 * run `npm run build` in functions/ first). Matches are written in two passes
 * so seedMatchBoilerplate (onCreate) can't clobber computed status: create the
 * empty match, wait, then PATCH only `holes` with an updateMask, exactly like
 * a scorer entering scores.
 *
 * Usage (from repo root):
 *   node scripts/seed-test-tournament-rounds.js            # dry run
 *   node scripts/seed-test-tournament-rounds.js --commit   # write to PROD
 */

const https = require("https");
const os = require("os");
const path = require("path");
const { computeTeamsWithStrokes } = require(path.join(__dirname, "../functions/lib/helpers/strokeCalculation.js"));

const PROJECT = "rowdy-pwa";
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const COMMIT = process.argv.includes("--commit");
const TID = "2026TestTournament";

// ---------------------------------------------------------------------------
// auth + REST
// ---------------------------------------------------------------------------
function httpJson(url, method, body, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers: headers || {} }, (res) => {
      let d = "";
      res.on("data", (x) => (d += x));
      res.on("end", () => {
        if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode} ${method} ${url}\n${d.slice(0, 600)}`));
        resolve(d ? JSON.parse(d) : {});
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
async function mintToken() {
  const c = require(os.homedir() + "/.config/configstore/firebase-tools.json");
  const body = new URLSearchParams({
    client_id: "563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com",
    client_secret: "j9iVZfS8kkCEFUPaAeJV0sAi",
    refresh_token: c.tokens.refresh_token,
    grant_type: "refresh_token",
  }).toString();
  const j = await httpJson("https://oauth2.googleapis.com/token", "POST", body, { "Content-Type": "application/x-www-form-urlencoded" });
  if (!j.access_token) throw new Error("token mint failed");
  return j.access_token;
}
function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } };
  const fields = {};
  for (const k of Object.keys(v)) fields[k] = toValue(v[k]);
  return { mapValue: { fields } };
}
function fromValue(val) {
  if (!val || "nullValue" in val) return null;
  if ("booleanValue" in val) return val.booleanValue;
  if ("integerValue" in val) return parseInt(val.integerValue, 10);
  if ("doubleValue" in val) return val.doubleValue;
  if ("stringValue" in val) return val.stringValue;
  if ("timestampValue" in val) return val.timestampValue;
  if ("arrayValue" in val) return (val.arrayValue.values || []).map(fromValue);
  if ("mapValue" in val) {
    const o = {};
    for (const k of Object.keys(val.mapValue.fields || {})) o[k] = fromValue(val.mapValue.fields[k]);
    return o;
  }
  return null;
}
const auth = (t) => ({ "Content-Type": "application/json", Authorization: "Bearer " + t });
async function getDoc(token, p) {
  const d = await httpJson(`${BASE}/${p}`, "GET", null, auth(token));
  return fromValue({ mapValue: { fields: d.fields || {} } });
}
/** Create only — fails if the doc already exists (never overwrites). */
async function createDoc(token, coll, id, obj) {
  const fields = {};
  for (const k of Object.keys(obj)) fields[k] = toValue(obj[k]);
  await httpJson(`${BASE}/${coll}?documentId=${encodeURIComponent(id)}`, "POST", JSON.stringify({ fields }), auth(token));
}
/** Masked partial update — only the listed top-level fields are touched. */
async function patchFields(token, p, obj) {
  const fields = {};
  for (const k of Object.keys(obj)) fields[k] = toValue(obj[k]);
  const mask = Object.keys(obj).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
  await httpJson(`${BASE}/${p}?${mask}&currentDocument.exists=true`, "PATCH", JSON.stringify({ fields }), auth(token));
}

// ---------------------------------------------------------------------------
// deterministic scores
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rng, mean, sd) {
  const u = Math.max(1e-9, rng()), v = rng();
  return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function grossFor(rng, par, hcp) {
  let delta = Math.round(gauss(rng, hcp / 18 - 0.15, 1.05));
  delta = Math.max(-2, Math.min(4, delta));
  if (par === 3 && delta < -1) delta = -1;
  return Math.max(1, par + delta);
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------
const DAY = { r1: "2026-12-10", r2: "2026-12-11", r3: "2026-12-12", r4: "2026-12-13" };
const ROUNDS = [
  { key: "R1", id: `${TID}-R1-scramble`, day: 1, format: "twoManScramble", courseId: "redhawk-Blue", trackDrives: true, date: DAY.r1 },
  { key: "R2", id: `${TID}-R2-shamble`, day: 2, format: "twoManShamble", courseId: "journeyAtPechanga-Black", trackDrives: true, date: DAY.r2 },
  { key: "R3", id: `${TID}-R3-bestBall`, day: 3, format: "twoManBestBall", courseId: "circlingRaven-Blue", trackDrives: false, date: DAY.r3 },
  { key: "R4", id: `${TID}-R4-singles`, day: 4, format: "singles", courseId: "TCI-OaksCreek-Black", trackDrives: false, date: DAY.r4 },
];
// fill = holes scored (18 = complete, 0 = not started)
const MATCHES = [
  { r: 0, n: 1, a: ["pTestUser", "pTestBot1"], b: ["pTestBot4", "pTestBot5"], fill: 18, tee: "09:00" },
  { r: 0, n: 2, a: ["pTestBot2", "pTestBot3"], b: ["pTestBot6", "pTestBot7"], fill: 18, tee: "09:10" },
  { r: 1, n: 1, a: ["pTestUser", "pTestBot2"], b: ["pTestBot4", "pTestBot6"], fill: 8, tee: "11:00" },
  { r: 1, n: 2, a: ["pTestBot1", "pTestBot3"], b: ["pTestBot5", "pTestBot7"], fill: 5, tee: "11:10" },
  { r: 2, n: 1, a: ["pTestUser", "pTestBot3"], b: ["pTestBot5", "pTestBot6"], fill: 0, tee: "09:00" },
  { r: 2, n: 2, a: ["pTestBot1", "pTestBot2"], b: ["pTestBot4", "pTestBot7"], fill: 0, tee: "09:10" },
  { r: 3, n: 1, a: ["pTestUser"], b: ["pTestBot5"], fill: 0, tee: "08:30" },
  { r: 3, n: 2, a: ["pTestBot1"], b: ["pTestBot4"], fill: 0, tee: "08:40" },
  { r: 3, n: 3, a: ["pTestBot2"], b: ["pTestBot6"], fill: 0, tee: "08:50" },
  { r: 3, n: 4, a: ["pTestBot3"], b: ["pTestBot7"], fill: 0, tee: "09:00" },
];

function holesFor(format, course, aIds, bIds, ch, fill, rng) {
  const g = (ids) => ids.map((pid) => course.holes.map((h) => grossFor(rng, h.par, ch[pid])));
  const A = g(aIds), B = g(bIds);
  const holes = {};
  for (let i = 0; i < 18; i++) {
    const on = i < fill;
    const v = (x) => (on ? x : null);
    let input;
    if (format === "singles") {
      input = { teamAPlayerGross: v(A[0][i]), teamBPlayerGross: v(B[0][i]) };
    } else if (format === "twoManBestBall") {
      input = { teamAPlayersGross: [v(A[0][i]), v(A[1][i])], teamBPlayersGross: [v(B[0][i]), v(B[1][i])] };
    } else if (format === "twoManShamble") {
      input = {
        teamAPlayersGross: [v(A[0][i]), v(A[1][i])], teamBPlayersGross: [v(B[0][i]), v(B[1][i])],
        teamADrive: v(i % 2), teamBDrive: v((i + 1) % 2),
      };
    } else {
      // scramble: team score ≈ a bit better than the pair's best; alternate drives (9 each ≥ 6-drive rule)
      input = {
        teamAGross: v(Math.max(2, Math.min(A[0][i], A[1][i]) - (rng() < 0.3 ? 1 : 0))),
        teamBGross: v(Math.max(2, Math.min(B[0][i], B[1][i]) - (rng() < 0.3 ? 1 : 0))),
        teamADrive: v(i % 2), teamBDrive: v((i + 1) % 2),
      };
    }
    holes[String(i + 1)] = { input };
  }
  return holes;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const token = await mintToken();
  const t = await getDoc(token, `tournaments/${TID}`);
  if (!t.test) throw new Error(`${TID} is not a test tournament — refusing`);
  const hcp = { ...(t.teamA.handicapByPlayer || {}), ...(t.teamB.handicapByPlayer || {}) };
  const players = {};
  for (const pid of Object.keys(hcp)) players[pid] = await getDoc(token, `players/${pid}`);

  const courses = {};
  for (const r of ROUNDS) {
    const c = await getDoc(token, `courses/${r.courseId}`);
    if (!Array.isArray(c.holes) || c.holes.length !== 18) throw new Error(`course ${r.courseId} missing 18 holes`);
    courses[r.courseId] = c;
  }

  const built = MATCHES.map((m) => {
    const r = ROUNDS[m.r];
    const course = courses[r.courseId];
    const resolve = (ids) => ids.map((pid) => ({ playerId: pid, handicapIndex: hcp[pid] }));
    const s = computeTeamsWithStrokes(resolve(m.a), resolve(m.b), course);
    const ids = [...m.a, ...m.b];
    const ch = {}; ids.forEach((pid, i) => (ch[pid] = s.courseHandicaps[i]));
    const id = `${TID}-${r.key}M${m.n}`;
    return {
      m, r, id,
      doc: {
        id, tournamentId: TID, roundId: r.id, matchNumber: m.n,
        teeTime: `${r.date}T${m.tee}`,
        teamAPlayers: s.teamAPlayersWithStrokes, teamBPlayers: s.teamBPlayersWithStrokes,
        courseHandicaps: s.courseHandicaps,
        authorizedUids: ids.map((pid) => players[pid]?.authUid).filter(Boolean),
        _testSeed: true,
      },
      holes: m.fill > 0 ? holesFor(r.format, course, m.a, m.b, ch, m.fill, mulberry32(4242 + m.r * 10 + m.n)) : null,
    };
  });

  const totalPoints = MATCHES.length; // pointsValue 1 per match
  console.log(`\n=== ${TID}: ${t.name} ===`);
  for (const r of ROUNDS) {
    console.log(`\n${r.key} day ${r.day} ${r.format} @ ${r.courseId} (${r.date})`);
    for (const b of built.filter((x) => x.r === r)) {
      const st = b.m.fill === 18 ? "COMPLETE" : b.m.fill === 0 ? "not started" : `thru ${b.m.fill}`;
      console.log(`  M${b.m.n} ${b.m.tee}  ${b.m.a.join("+")} vs ${b.m.b.join("+")}  CH ${b.doc.courseHandicaps.join("/")}  auth=${b.doc.authorizedUids.length}  ${st}`);
    }
  }
  console.log(`\ntotalPointsAvailable → ${totalPoints}`);
  if (!COMMIT) { console.log("\nDRY RUN — re-run with --commit to write to prod.\n"); return; }

  console.log("\nCreating rounds…");
  for (const r of ROUNDS) {
    await createDoc(token, "rounds", r.id, {
      id: r.id, tournamentId: TID, day: r.day, format: r.format, courseId: r.courseId,
      pointsValue: 1, skinsGrossPot: 0, skinsNetPot: 0, trackDrives: r.trackDrives,
      locked: false, matchIds: [], _testSeed: true,
    });
  }
  await patchFields(token, `tournaments/${TID}`, { totalPointsAvailable: totalPoints });
  await sleep(4000); // let seedRoundDefaults / linkRoundToTournament settle

  console.log("Creating matches (empty)…");
  for (const b of built) { await createDoc(token, "matches", b.id, b.doc); await sleep(150); }
  await sleep(8000); // let seedMatchBoilerplate finish before any scores land

  console.log("Entering scores…");
  for (const b of built) {
    if (!b.holes) continue;
    await patchFields(token, `matches/${b.id}`, { holes: b.holes });
    await sleep(300);
  }
  console.log("\n✅ Done. Triggers compute status/results/stats over the next few seconds.");
})().catch((e) => { console.error("\n❌", e.message); process.exit(1); });
