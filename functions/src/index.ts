/**
 * Firebase Cloud Functions for Rowdy Cup PWA
 * 
 * This file orchestrates all cloud functions, importing shared logic from modules.
 * 
 * Structure:
 * - helpers/matchHelpers.ts - Match setup utilities
 * - scoring/matchScoring.ts - Match scoring calculations
 * - types.ts - Shared TypeScript types
 * 
 * Updated: 2025-12-01 - Added holePerformance array to playerMatchFacts
 */

import { onDocumentCreated, onDocumentWritten } from "firebase-functions/v2/firestore";
import * as logger from "firebase-functions/logger";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";

// Import shared modules
import type { RoundFormat, PlayerHoleScore, HoleSkinData, PlayerSkinsTotal, SkinsResultDoc, SkinsStaticCache, BetDoc, BetResult, BetStatus } from "./types.js";
import { DEFAULT_COURSE_PAR, JEKYLL_AND_HYDE_THRESHOLD } from "./constants.js";
import { calculateSkinsStrokes } from "./ghin.js";
import { parForPlayerHolesPlayed, parForTeamHolesPlayed } from "./helpers/parPlayed.js";
import { regenerateRoundRecapIfLocked } from "./callables/statsOps.js";
import { ensureTournamentTeamColors } from "./utils/teamColors.js";
import { 
  playersPerSide, 
  ensureSideSize, 
  normalizeHoles, 
  defaultStatus 
} from "./helpers/matchHelpers.js";
import {
  holesInPlayOrder,
  normalizeStartHole,
  playPosition,
  summarize,
  buildStatusAndResult,
  decideHole,
  holesRange,
  clamp01,
  isValidGross
} from "./scoring/matchScoring.js";
import { settleMatchBet, settleOverUnderBet, settleRoundBet } from "./scoring/betSettlement.js";
import { handleMatchNotify } from "./messaging/matchNotify.js";
import { handleTournamentNotify } from "./messaging/tournamentNotify.js";
import { handleBetSettledNotify, handlePairingDraftTurnNotify, handleTeamDraftTurnNotify } from "./messaging/turnAndBetNotify.js";
import { handleNativePushOutbox } from "./messaging/nativePush.js";
import { APNS_AUTH_KEY } from "./messaging/apns.js";

initializeApp();
const db = getFirestore();

/**
 * Wraps a background trigger handler so any thrown error is logged with the
 * event params (matchId, factId, …) before the failure propagates. Background
 * triggers have no caller to surface errors to — without this, a failed fetch
 * or batch.commit() leaves no diagnostic trail in Cloud Logging.
 */
function withTriggerLogging<E extends { params: unknown }>(
  name: string,
  handler: (event: E) => Promise<unknown>
): (event: E) => Promise<void> {
  return async (event) => {
    try {
      await handler(event);
    } catch (err) {
      logger.error(`${name} trigger failed`, {
        params: event.params,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      });
      throw err;
    }
  };
}

// ============================================================================
// DOCUMENT SEED TRIGGERS
// These functions initialize default values when documents are created
// ============================================================================

export const seedMatchBoilerplate = onDocumentCreated("matches/{matchId}", async (event) => {
  const matchRef = event.data?.ref;
  const match = event.data?.data() || {};
  if (!matchRef) return;
  const roundId: string | undefined = match.roundId;
  if (!roundId) return;

  const roundSnap = await db.collection("rounds").doc(roundId).get();
  if (!roundSnap.exists) return;
  const round = roundSnap.data()!;
  const format = (round.format as RoundFormat) || "twoManBestBall";
  const tournamentId = match.tournamentId ?? round.tournamentId ?? "";

  const count = playersPerSide(format);
  const teamA = ensureSideSize(match.teamAPlayers, count);
  const teamB = ensureSideSize(match.teamBPlayers, count);
  const holes = normalizeHoles(match.holes, format);

  await matchRef.set({
    tournamentId, roundId,
    matchNumber: match.matchNumber ?? 0, // For ordering matches on Round page
    teamAPlayers: teamA, teamBPlayers: teamB,
    status: match.status ?? defaultStatus(),
    holes,
    _seededAt: FieldValue.serverTimestamp(),
  }, { merge: true });

  const roundRef = db.collection("rounds").doc(roundId);
  await db.runTransaction(async (tx) => {
    const s = await tx.get(roundRef);
    if (!s.exists) return;
    const r = s.data()!;
    const list: string[] = Array.isArray(r.matchIds) ? r.matchIds : [];
    if (!list.includes(event.params.matchId)) {
      tx.update(roundRef, { matchIds: [...list, event.params.matchId] });
    }
  });
});

export const seedRoundDefaults = onDocumentCreated("rounds/{roundId}", async (event) => {
  const ref = event.data?.ref;
  const data = event.data?.data();
  if (!ref || !data) return;

  const toMerge: any = {};
  if (!Array.isArray(data.matchIds)) toMerge.matchIds = [];
  if (data.day === undefined) toMerge.day = 0;
  if (data.format === undefined) toMerge.format = null;
  if (data.courseId === undefined) toMerge.courseId = null;
  if (data.locked === undefined) toMerge.locked = false;
  if (data.pointsValue === undefined) toMerge.pointsValue = 1;
  if (data.trackDrives === undefined) toMerge.trackDrives = false;
  
  if (Object.keys(toMerge).length > 0) {
    toMerge._seededAt = FieldValue.serverTimestamp();
    await ref.set(toMerge, { merge: true });
  }
});

/**
 * Locking a round is the signal that its recap should exist. Facts are already
 * written by then (they land when each match closes), so no fact write would
 * fire afterwards — the lock flip itself has to drive generation.
 *
 * No `retry`: regenerateRoundRecapIfLocked absorbs its own errors, so a retry
 * could never fire. A dropped recap self-heals on the next fact write, or via
 * computeRoundRecap({ force: true }).
 */
export const generateRoundRecapOnLock = onDocumentWritten({ document: "rounds/{roundId}" }, withTriggerLogging("generateRoundRecapOnLock", async (event) => {
  const after = event.data?.after?.data();
  if (after?.locked !== true) return;
  // Only on the false -> true transition; rounds are rewritten constantly by
  // computeRoundTotals' pointTotals denormalization.
  if (event.data?.before?.data()?.locked === true) return;

  await regenerateRoundRecapIfLocked(event.params.roundId);
}));

export const linkRoundToTournament = onDocumentWritten("rounds/{roundId}", async (event) => {
  const after = event.data?.after.data();
  if (!after) return;
  const tId = after.tournamentId;
  if (!tId) return;
  // The tournament link only needs (re)establishing when tournamentId is first
  // set or changes. Skip the transaction on every other round write (e.g. the
  // pointTotals updates from computeRoundTotals, lock toggles, seed merges).
  const before = event.data?.before?.data();
  if (before && before.tournamentId === tId) return;
  const tRef = db.collection("tournaments").doc(tId);
  await db.runTransaction(async (tx) => {
    const tSnap = await tx.get(tRef);
    if (!tSnap.exists) return;
    const t = tSnap.data()!;
    const rIds: string[] = Array.isArray(t.roundIds) ? t.roundIds : [];
    if (!rIds.includes(event.params.roundId)) {
      tx.update(tRef, { roundIds: [...rIds, event.params.roundId] });
    }
  });
});

export const seedTournamentDefaults = onDocumentCreated("tournaments/{tournamentId}", async (event) => {
  const ref = event.data?.ref;
  const data = event.data?.data();
  if (!ref || !data) return;

  const toMerge: any = {};

  if (data.year === undefined) toMerge.year = new Date().getFullYear();
  if (data.name === undefined) toMerge.name = "";
  if (data.series === undefined) toMerge.series = "";
  if (data.active === undefined) toMerge.active = false;
  if (!Array.isArray(data.roundIds)) toMerge.roundIds = [];
  if (data.tournamentLogo === undefined) toMerge.tournamentLogo = "";

  // Default teamA structure
  if (!data.teamA || typeof data.teamA !== "object") {
    toMerge.teamA = { id: "teamA", name: "", logo: "", color: "", rosterByTier: {}, handicapByPlayer: {} };
  } else {
    const teamA: any = { ...data.teamA };
    if (teamA.id === undefined) teamA.id = "teamA";
    if (teamA.name === undefined) teamA.name = "";
    if (teamA.logo === undefined) teamA.logo = "";
    if (teamA.color === undefined) teamA.color = "";
    if (teamA.rosterByTier === undefined) teamA.rosterByTier = {};
    if (teamA.handicapByPlayer === undefined) teamA.handicapByPlayer = {};
    toMerge.teamA = teamA;
  }

  // Default teamB structure
  if (!data.teamB || typeof data.teamB !== "object") {
    toMerge.teamB = { id: "teamB", name: "", logo: "", color: "", rosterByTier: {}, handicapByPlayer: {} };
  } else {
    const teamB: any = { ...data.teamB };
    if (teamB.id === undefined) teamB.id = "teamB";
    if (teamB.name === undefined) teamB.name = "";
    if (teamB.logo === undefined) teamB.logo = "";
    if (teamB.color === undefined) teamB.color = "";
    if (teamB.rosterByTier === undefined) teamB.rosterByTier = {};
    if (teamB.handicapByPlayer === undefined) teamB.handicapByPlayer = {};
    toMerge.teamB = teamB;
  }

  if (Object.keys(toMerge).length > 0) {
    toMerge._seededAt = FieldValue.serverTimestamp();
    await ref.set(toMerge, { merge: true });
  }
});

export const seedCourseDefaults = onDocumentCreated("courses/{courseId}", async (event) => {
  const ref = event.data?.ref;
  const data = event.data?.data();
  if (!ref || !data) return;

  const toMerge: any = {};
  
  if (!Array.isArray(data.holes)) {
    toMerge.holes = Array.from({ length: 18 }, (_, i) => ({
      number: i + 1,
      hcpIndex: 0,
      par: 4,
      yards: 0
    }));
  }
  
  if (data.par === undefined) toMerge.par = 72;
  if (data.name === undefined) toMerge.name = "";
  if (data.tees === undefined) toMerge.tees = "";
  
  if (Object.keys(toMerge).length > 0) {
    toMerge._seededAt = FieldValue.serverTimestamp();
    await ref.set(toMerge, { merge: true });
  }
});

// ============================================================================
// MATCH SCORING
// Computes match status and result on every match write
// ============================================================================

// `retry: true`: the handler is idempotent (the _computeSig guard + the
// transactional read-modify-write below make re-execution a no-op once derived
// state is current), so redelivering a transiently-failed execution is safe and
// closes the durability gap where a throw on the match-closing write would
// otherwise leave the match un-closed until the next edit.
export const computeMatchOnWrite = onDocumentWritten({ document: "matches/{matchId}", retry: true }, withTriggerLogging("computeMatchOnWrite", async (event) => {
  const before = event.data?.before?.data() || {};
  const after = event.data?.after?.data();
  if (!after) return;

  // Cheap pre-filters on the event snapshot to skip the common no-op writes
  // (our own write-back, unchanged holes) WITHOUT opening a transaction.
  const changed = [
    ...Object.keys(after).filter(k => JSON.stringify(after[k]) !== JSON.stringify(before[k])),
    ...Object.keys(before).filter(k => after[k] === undefined)
  ];
  if (changed.every(k => ["status", "result", "_computeSig", "_lastComputed", "completed"].includes(k))) return;

  const eventHolesSig = JSON.stringify(after.holes || {});
  if (after._computeSig === eventHolesSig) return;

  const roundId = after.roundId;
  if (!roundId) return;

  // Reuse cached round context (written to _lastComputed below on the first
  // compute) to avoid a round read on every hole entry. Only fields that are
  // immutable during scoring are cached; if any are missing we fall back to a
  // fresh read. The round-edit admin path must re-touch matches to refresh this.
  const cached = after._lastComputed;
  const haveCachedRound = !!cached
    && cached.roundId === roundId
    && typeof cached.format === "string"
    && cached.pointsValue !== undefined;

  let roundData: any;
  let format: RoundFormat;
  if (haveCachedRound) {
    format = cached.format as RoundFormat;
    roundData = { courseId: cached.courseId, pointsValue: cached.pointsValue, day: cached.day, startHole: cached.startHole };
  } else {
    const rSnap = await db.collection("rounds").doc(roundId).get();
    roundData = rSnap.data() || {};
    format = (roundData?.format as RoundFormat) || "twoManBestBall";
  }

  // Caches written before startHole existed lack it, which means hole 1:
  // updateRound clears the cache whenever a start hole is set.
  const startHole = normalizeStartHole(roundData.startHole);

  const matchRef = event.data!.after.ref;

  // Recompute derived state against the CURRENT doc inside a transaction. This
  // is what makes a burst of queued offline writes replaying on reconnect (or
  // any out-of-order / duplicate trigger delivery) safe: an older event no
  // longer overwrites fresh status/result with a stale computation, because it
  // reads the latest holes at commit time. If the current holes already match
  // the stored signature, another execution has already handled this state.
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(matchRef);
    const cur = snap.data();
    if (!cur) return;

    const curHolesSig = JSON.stringify(cur.holes || {});
    if (cur._computeSig === curHolesSig) return; // derived state already current

    const summary = summarize(format, cur, startHole);
    const { status, result } = buildStatusAndResult(summary);

    // Check if all 18 holes have scores entered
    const holesData = cur.holes || {};
    let completedHolesCount = 0;
    for (const key of Object.keys(holesData)) {
      const holeNum = parseInt(key, 10);
      if (holeNum >= 1 && holeNum <= 18) {
        const input = holesData[key]?.input;
        let hasScore = false;
        if (format === "singles") {
          hasScore = input?.teamAPlayerGross != null || input?.teamBPlayerGross != null;
        } else if (format === "twoManScramble" || format === "fourManScramble") {
          hasScore = input?.teamAGross != null || input?.teamBGross != null;
        } else if (format === "twoManBestBall" || format === "twoManShamble") {
          const aArr = input?.teamAPlayersGross;
          const bArr = input?.teamBPlayersGross;
          hasScore = (Array.isArray(aArr) && (aArr[0] != null || aArr[1] != null)) ||
                     (Array.isArray(bArr) && (bArr[0] != null || bArr[1] != null));
        }
        if (hasScore) completedHolesCount++;
      }
    }
    const allHolesCompleted = completedHolesCount === 18;

    // Auto-complete match when it's closed AND all 18 holes are scored
    const shouldAutoComplete = status.closed && allHolesCompleted && !cur.completed;

    // If the derived state is already current, don't write (avoids a needless
    // write-back + retrigger). _computeSig advances on the next status-changing
    // write; recompute cost per hole edit is unchanged from before.
    const statusUnchanged =
      JSON.stringify(cur.status) === JSON.stringify(status) &&
      JSON.stringify(cur.result) === JSON.stringify(result);
    if (statusUnchanged && !shouldAutoComplete) return;

    // Store computation signature and context for updateMatchFacts to avoid
    // re-fetching. This denormalization caches round data that doesn't change
    // during a match (resolved above from the cache or a one-time read).
    const updateData: any = {
      status,
      result,
      _computeSig: curHolesSig,
      _lastComputed: {
        format,
        roundId,
        courseId: roundData?.courseId,
        pointsValue: roundData?.pointsValue ?? 1,
        day: roundData?.day ?? 0,
        startHole,
      },
    };

    if (shouldAutoComplete) {
      updateData.completed = true;
    }

    tx.set(matchRef, updateData, { merge: true });
  });
}));

// ============================================================================
// STATS ENGINE
// Generates PlayerMatchFact documents when matches close
// ============================================================================

// `retry: true`: idempotent (facts are written via batch.set with deterministic
// `${matchId}_${playerId}` IDs and fully recomputed from the match doc), so a
// transiently-failed close is safely redelivered instead of leaving stats missing.
export const updateMatchFacts = onDocumentWritten({ document: "matches/{matchId}", retry: true }, withTriggerLogging("updateMatchFacts", async (event) => {
  const matchId = event.params.matchId;
  const after = event.data?.after?.data();
  const before = event.data?.before?.data();

  // Only write facts when match is closed (status.closed === true)
  const shouldWriteFacts = after?.status?.closed === true;

  if (!after || !shouldWriteFacts) {
    // playerMatchFacts only exist for matches that have been closed. If this
    // match was not closed before this write either, there is nothing to clean
    // up — skip the query entirely. This is the hot path: every score keystroke
    // on an open match triggers this function, and previously each one ran a
    // (near-always empty) playerMatchFacts query.
    if (before?.status?.closed !== true) return;
    // Match was closed and is now re-opened or deleted: remove its facts.
    const snap = await db.collection("playerMatchFacts").where("matchId", "==", matchId).get();
    if (snap.empty) return;
    const b = db.batch();
    snap.docs.forEach(d => b.delete(d.ref));
    await b.commit();
    return;
  }

  const tId = after.tournamentId || "";
  const rId = after.roundId || "";

  // Reuse cached context from computeMatchOnWrite to avoid redundant fetches
  // This optimization reduces Firestore reads by 1 (round doc) per match close
  const cachedData = after._lastComputed || {};
  let format: RoundFormat = (cachedData.format as RoundFormat) || "twoManBestBall";
  let points = cachedData.pointsValue ?? 1;
  let courseId = cachedData.courseId || "";
  let day = cachedData.day ?? 0;
  let startHole = normalizeStartHole(cachedData.startHole);

  // Only fetch round if cached data is incomplete (fallback for old matches)
  const needsRoundFetch = !cachedData.format || cachedData.pointsValue === undefined;
  if (needsRoundFetch && rId) {
    const rSnap = await db.collection("rounds").doc(rId).get();
    if (rSnap.exists) {
      const rData = rSnap.data();
      format = (rData?.format as RoundFormat) || format;
      points = rData?.pointsValue ?? points;
      courseId = courseId || (rData?.courseId || "");
      day = rData?.day ?? day;
      startHole = normalizeStartHole(rData?.startHole);
    }
  }
  
  // Extract course handicaps from match document
  // Array order: [teamA[0], teamA[1], teamB[0], teamB[1]]
  const matchCourseHandicaps: number[] = Array.isArray(after.courseHandicaps) 
    ? after.courseHandicaps 
    : [0, 0, 0, 0];
  
  let coursePar = DEFAULT_COURSE_PAR;
  let playerTierLookup: Record<string, string> = {};
  let playerHandicapLookup: Record<string, number> = {};
  let teamAId = "teamA";
  let teamBId = "teamB";
  let tournamentYear = 0;
  let tournamentName = "";
  let tournamentSeries = "";
  let teamACaptainId: string | null = null;
  let teamACoCaptainId: string | null = null;
  let teamBCaptainId: string | null = null;
  let teamBCoCaptainId: string | null = null;

  // Use pre-computed status/result from match document (computed by computeMatchOnWrite)
  // This avoids redundant computation and race conditions
  const status = after?.status || { leader: null, margin: 0, thru: 0, dormie: false, closed: false };
  const result = after?.result || {};
  
  // Get holes data for stats computation
  const holesData = after.holes || {};
  
  // Fetch course data ONCE (consolidating two separate fetches)
  let courseHoles: { number: number; par: number }[] = [];
  if (courseId) {
    const cSnap = await db.collection("courses").doc(courseId).get();
    if (cSnap.exists) {
      const cData = cSnap.data();
      // Extract par from course document
      if (typeof cData?.par === "number") {
        coursePar = cData.par;
      } else if (Array.isArray(cData?.holes)) {
        coursePar = cData.holes.reduce((sum: number, h: any) => sum + (h?.par || 4), 0);
      }
      // Extract holes array for ham-and-egg calculations
      if (Array.isArray(cData?.holes)) {
        courseHoles = cData.holes.map((h: any) => ({ number: h.number || 0, par: h.par || 4 }));
      }
    }
  }
  // Fallback to default pars if no course data
  if (courseHoles.length === 0) {
    courseHoles = Array.from({ length: 18 }, (_, idx) => ({ number: idx + 1, par: 4 }));
  }

  if (tId) {
    const tSnap = await db.collection("tournaments").doc(tId).get();
    if (tSnap.exists) {
      const dRaw = tSnap.data()!;
      const d = ensureTournamentTeamColors(dRaw as any) as any;
      teamAId = d.teamA?.id || "teamA";
      teamBId = d.teamB?.id || "teamB";
      tournamentYear = d.year || 0;
      tournamentName = d.name || "";
      tournamentSeries = d.series || "";
      teamACaptainId = d.teamA?.captainId || null;
      teamACoCaptainId = d.teamA?.coCaptainId || null;
      teamBCaptainId = d.teamB?.captainId || null;
      teamBCoCaptainId = d.teamB?.coCaptainId || null;
      
      const flattenTiers = (roster?: Record<string, string[]>) => {
        if (!roster) return;
        Object.entries(roster).forEach(([tier, pIds]) => {
          if (Array.isArray(pIds)) pIds.forEach(pid => playerTierLookup[pid] = tier);
        });
      };
      flattenTiers(d.teamA?.rosterByTier);
      flattenTiers(d.teamB?.rosterByTier);

      const flattenHandicaps = (hcpMap?: Record<string, number>) => {
        if (!hcpMap) return;
        Object.entries(hcpMap).forEach(([pid, hcp]) => {
          if (typeof hcp === "number") playerHandicapLookup[pid] = hcp;
        });
      };
      flattenHandicaps(d.teamA?.handicapByPlayer);
      flattenHandicaps(d.teamB?.handicapByPlayer);
    }
  }

  // Pre-calculate winningHole before main loop
  // This is the hole where the match was decided (margin > holes remaining)
  // Note: holesData already declared earlier in function for completedHolesCount check
  let winningHole: number | null = null;
  {
    let tempMargin = 0;
    for (const i of holesInPlayOrder(holesData, startHole)) {
      const holeResult = decideHole(format, i, after);
      if (holeResult === "teamA") tempMargin++;
      else if (holeResult === "teamB") tempMargin--;
      
      const margin = Math.abs(tempMargin);
      const holesLeft = 18 - playPosition(i, startHole);
      if (margin > holesLeft && winningHole === null) {
        winningHole = i;
        break;
      }
    }
  }
  
  // Check if there's post-match data (actual scores entered after winningHole)
  let hasPostMatchData = false;
  if (winningHole !== null) {
    for (const i of holesInPlayOrder(holesData, startHole)) {
      if (playPosition(i, startHole) <= playPosition(winningHole, startHole)) continue;
      const input = holesData[String(i)]?.input;
      let hasScore = false;
      if (format === "singles") {
        hasScore = input?.teamAPlayerGross != null || input?.teamBPlayerGross != null;
      } else if (format === "twoManScramble" || format === "fourManScramble") {
        hasScore = input?.teamAGross != null || input?.teamBGross != null;
      } else if (format === "twoManBestBall" || format === "twoManShamble") {
        const aArr = input?.teamAPlayersGross;
        const bArr = input?.teamBPlayersGross;
        hasScore = (Array.isArray(aArr) && (aArr[0] != null || aArr[1] != null)) ||
                   (Array.isArray(bArr) && (bArr[0] != null || bArr[1] != null));
      }
      if (hasScore) {
        hasPostMatchData = true;
        break;
      }
    }
  }

  // Calculate match-wide stats by iterating through holes
  let leadChanges = 0;
  let wasTeamANeverBehind = true;
  let wasTeamBNeverBehind = true;
  let prevLeader: "teamA" | "teamB" | null = null;
  let runningMargin = 0;
  
  // Ball usage tracking (best ball & shamble)
  const teamABallsUsed = [0, 0];
  const teamBBallsUsed = [0, 0];
  const teamABallsUsedSolo = [0, 0];
  const teamBBallsUsedSolo = [0, 0];
  const teamABallsUsedShared = [0, 0];
  const teamBBallsUsedShared = [0, 0];
  const teamABallsUsedSoloWonHole = [0, 0];
  const teamBBallsUsedSoloWonHole = [0, 0];
  const teamABallsUsedSoloPush = [0, 0];
  const teamBBallsUsedSoloPush = [0, 0];
  
  // Ham & Egg tracking (bestBall & shamble): one player net par or better, other net bogey or worse
  let teamAHamAndEggCount = 0;
  let teamBHamAndEggCount = 0;
  
  // Jekyll & Hyde tracking: compare worst ball total vs best ball total
  // For bestBall: uses NET scores; for shamble: uses GROSS scores
  let teamABestBallTotal = 0;
  let teamBBestBallTotal = 0;
  let teamAWorstBallTotal = 0;
  let teamBWorstBallTotal = 0;
  
  // Drive tracking (scramble & shamble)
  const teamADrivesUsed = [0, 0];
  const teamBDrivesUsed = [0, 0];
  
  // Scoring stats
  const teamAPlayerGross = [0, 0];
  const teamBPlayerGross = [0, 0];
  const teamAPlayerNet = [0, 0];
  const teamBPlayerNet = [0, 0];
  let teamATotalGross = 0;
  let teamBTotalGross = 0;
  
  const finalThru = status.thru || 18;
  
  // Final hole tracking: the last hole PLAYED, which is 18 unless the round
  // started elsewhere (start on 13 -> finish on 12).
  const finalHole = startHole === 1 ? 18 : startHole - 1;
  let marginGoingInto18 = 0;
  let hole18Result: "teamA" | "teamB" | "AS" | null = null;
  const teamABallUsedOn18: (boolean | null)[] = [null, null];
  const teamBBallUsedOn18: (boolean | null)[] = [null, null];
  
  for (const i of holesInPlayOrder(holesData, startHole)) {
    const h = holesData[String(i)]?.input ?? {};
    
    // Determine if this hole is part of the match (before or at winningHole)
    // Match stats only accumulate for match holes; scoring stats accumulate for all holes
    const isMatchHole = winningHole === null || playPosition(i, startHole) <= playPosition(winningHole, startHole);
    
    if (i === finalHole) {
      marginGoingInto18 = runningMargin;
    }
    
    const holeResult = decideHole(format, i, after);
    
    if (i === finalHole) {
      hole18Result = holeResult;
    }
    
    // Match status tracking - only for match holes
    if (isMatchHole) {
      if (holeResult === "teamA") {
        runningMargin++;
      } else if (holeResult === "teamB") {
        runningMargin--;
      }
      
      const currentLeader = runningMargin > 0 ? "teamA" : runningMargin < 0 ? "teamB" : null;
      
      if (currentLeader !== null && prevLeader !== null && currentLeader !== prevLeader) {
        leadChanges++;
      }
      if (currentLeader !== null) {
        prevLeader = currentLeader;
      }
      
      if (runningMargin < 0) wasTeamANeverBehind = false;
      if (runningMargin > 0) wasTeamBNeverBehind = false;
    }
    
    // Best Ball ball usage tracking - only for match holes
    if (format === "twoManBestBall" && isMatchHole) {
      const aArr = h.teamAPlayersGross;
      const bArr = h.teamBPlayersGross;
      
      if (Array.isArray(aArr) && aArr[0] != null && aArr[1] != null) {
        const a0Stroke = clamp01(after.teamAPlayers?.[0]?.strokesReceived?.[i-1]);
        const a1Stroke = clamp01(after.teamAPlayers?.[1]?.strokesReceived?.[i-1]);
        const a0Net = aArr[0] - a0Stroke;
        const a1Net = aArr[1] - a1Stroke;
        if (a0Net <= a1Net) teamABallsUsed[0]++;
        if (a1Net <= a0Net) teamABallsUsed[1]++;
        if (a0Net < a1Net) {
          teamABallsUsedSolo[0]++;
          if (holeResult === "teamA") teamABallsUsedSoloWonHole[0]++;
          if (holeResult === "AS") teamABallsUsedSoloPush[0]++;
          if (i === finalHole) { teamABallUsedOn18[0] = true; teamABallUsedOn18[1] = false; }
        } else if (a1Net < a0Net) {
          teamABallsUsedSolo[1]++;
          if (holeResult === "teamA") teamABallsUsedSoloWonHole[1]++;
          if (holeResult === "AS") teamABallsUsedSoloPush[1]++;
          if (i === finalHole) { teamABallUsedOn18[0] = false; teamABallUsedOn18[1] = true; }
        } else {
          teamABallsUsedShared[0]++;
          teamABallsUsedShared[1]++;
          if (i === finalHole) { teamABallUsedOn18[0] = true; teamABallUsedOn18[1] = true; }
        }
      }
      
      if (Array.isArray(bArr) && bArr[0] != null && bArr[1] != null) {
        const b0Stroke = clamp01(after.teamBPlayers?.[0]?.strokesReceived?.[i-1]);
        const b1Stroke = clamp01(after.teamBPlayers?.[1]?.strokesReceived?.[i-1]);
        const b0Net = bArr[0] - b0Stroke;
        const b1Net = bArr[1] - b1Stroke;
        if (b0Net <= b1Net) teamBBallsUsed[0]++;
        if (b1Net <= b0Net) teamBBallsUsed[1]++;
        if (b0Net < b1Net) {
          teamBBallsUsedSolo[0]++;
          if (holeResult === "teamB") teamBBallsUsedSoloWonHole[0]++;
          if (holeResult === "AS") teamBBallsUsedSoloPush[0]++;
          if (i === finalHole) { teamBBallUsedOn18[0] = true; teamBBallUsedOn18[1] = false; }
        } else if (b1Net < b0Net) {
          teamBBallsUsedSolo[1]++;
          if (holeResult === "teamB") teamBBallsUsedSoloWonHole[1]++;
          if (holeResult === "AS") teamBBallsUsedSoloPush[1]++;
          if (i === finalHole) { teamBBallUsedOn18[0] = false; teamBBallUsedOn18[1] = true; }
        } else {
          teamBBallsUsedShared[0]++;
          teamBBallsUsedShared[1]++;
          if (i === finalHole) { teamBBallUsedOn18[0] = true; teamBBallUsedOn18[1] = true; }
        }
      }
      
      // Ham & Egg tracking for Best Ball
      // One player NET par or better, other player NET double bogey or worse
      const hp = courseHoles.find(ch => ch.number === i)?.par ?? 4;
      if (Array.isArray(aArr) && aArr[0] != null && aArr[1] != null) {
        const a0Stroke = clamp01(after.teamAPlayers?.[0]?.strokesReceived?.[i-1]);
        const a1Stroke = clamp01(after.teamAPlayers?.[1]?.strokesReceived?.[i-1]);
        const a0Net = aArr[0] - a0Stroke;
        const a1Net = aArr[1] - a1Stroke;
        const a0NetVsPar = a0Net - hp;
        const a1NetVsPar = a1Net - hp;
        // Ham & Egg: one NET <= 0 (par or better) AND other NET >= 2 (double bogey or worse)
        if ((a0NetVsPar <= 0 && a1NetVsPar >= 2) || (a1NetVsPar <= 0 && a0NetVsPar >= 2)) {
          teamAHamAndEggCount++;
        }
        // Jekyll & Hyde tracking: best ball (min NET) and worst ball (max NET) per hole
        teamABestBallTotal += Math.min(a0Net, a1Net);
        teamAWorstBallTotal += Math.max(a0Net, a1Net);
      }
      if (Array.isArray(bArr) && bArr[0] != null && bArr[1] != null) {
        const b0Stroke = clamp01(after.teamBPlayers?.[0]?.strokesReceived?.[i-1]);
        const b1Stroke = clamp01(after.teamBPlayers?.[1]?.strokesReceived?.[i-1]);
        const b0Net = bArr[0] - b0Stroke;
        const b1Net = bArr[1] - b1Stroke;
        const b0NetVsPar = b0Net - hp;
        const b1NetVsPar = b1Net - hp;
        if ((b0NetVsPar <= 0 && b1NetVsPar >= 2) || (b1NetVsPar <= 0 && b0NetVsPar >= 2)) {
          teamBHamAndEggCount++;
        }
        // Jekyll & Hyde tracking: best ball (min NET) and worst ball (max NET) per hole
        teamBBestBallTotal += Math.min(b0Net, b1Net);
        teamBWorstBallTotal += Math.max(b0Net, b1Net);
      }
    }
    
    // Shamble ball usage tracking (GROSS scores) - only for match holes
    if (format === "twoManShamble" && isMatchHole) {
      const aArr = h.teamAPlayersGross;
      const bArr = h.teamBPlayersGross;
      
      if (Array.isArray(aArr) && aArr[0] != null && aArr[1] != null) {
        if (aArr[0] <= aArr[1]) teamABallsUsed[0]++;
        if (aArr[1] <= aArr[0]) teamABallsUsed[1]++;
        if (aArr[0] < aArr[1]) {
          teamABallsUsedSolo[0]++;
          if (holeResult === "teamA") teamABallsUsedSoloWonHole[0]++;
          if (holeResult === "AS") teamABallsUsedSoloPush[0]++;
          if (i === finalHole) { teamABallUsedOn18[0] = true; teamABallUsedOn18[1] = false; }
        } else if (aArr[1] < aArr[0]) {
          teamABallsUsedSolo[1]++;
          if (holeResult === "teamA") teamABallsUsedSoloWonHole[1]++;
          if (holeResult === "AS") teamABallsUsedSoloPush[1]++;
          if (i === finalHole) { teamABallUsedOn18[0] = false; teamABallUsedOn18[1] = true; }
        } else {
          teamABallsUsedShared[0]++;
          teamABallsUsedShared[1]++;
          if (i === finalHole) { teamABallUsedOn18[0] = true; teamABallUsedOn18[1] = true; }
        }
      }
      
      if (Array.isArray(bArr) && bArr[0] != null && bArr[1] != null) {
        if (bArr[0] <= bArr[1]) teamBBallsUsed[0]++;
        if (bArr[1] <= bArr[0]) teamBBallsUsed[1]++;
        if (bArr[0] < bArr[1]) {
          teamBBallsUsedSolo[0]++;
          if (holeResult === "teamB") teamBBallsUsedSoloWonHole[0]++;
          if (holeResult === "AS") teamBBallsUsedSoloPush[0]++;
          if (i === finalHole) { teamBBallUsedOn18[0] = true; teamBBallUsedOn18[1] = false; }
        } else if (bArr[1] < bArr[0]) {
          teamBBallsUsedSolo[1]++;
          if (holeResult === "teamB") teamBBallsUsedSoloWonHole[1]++;
          if (holeResult === "AS") teamBBallsUsedSoloPush[1]++;
          if (i === finalHole) { teamBBallUsedOn18[0] = false; teamBBallUsedOn18[1] = true; }
        } else {
          teamBBallsUsedShared[0]++;
          teamBBallsUsedShared[1]++;
          if (i === finalHole) { teamBBallUsedOn18[0] = true; teamBBallUsedOn18[1] = true; }
        }
      }
      
      // Ham & Egg tracking for Shamble (GROSS scores, since no strokes)
      // One player gross par or better, other gross double bogey or worse
      const hp = courseHoles.find(ch => ch.number === i)?.par ?? 4;
      if (Array.isArray(aArr) && aArr[0] != null && aArr[1] != null) {
        const a0VsPar = aArr[0] - hp;
        const a1VsPar = aArr[1] - hp;
        // Ham & Egg: one <= 0 (par or better) AND other >= 2 (double bogey or worse)
        if ((a0VsPar <= 0 && a1VsPar >= 2) || (a1VsPar <= 0 && a0VsPar >= 2)) {
          teamAHamAndEggCount++;
        }
        // Jekyll & Hyde tracking: best ball (min GROSS) and worst ball (max GROSS) per hole
        teamABestBallTotal += Math.min(aArr[0], aArr[1]);
        teamAWorstBallTotal += Math.max(aArr[0], aArr[1]);
      }
      if (Array.isArray(bArr) && bArr[0] != null && bArr[1] != null) {
        const b0VsPar = bArr[0] - hp;
        const b1VsPar = bArr[1] - hp;
        if ((b0VsPar <= 0 && b1VsPar >= 2) || (b1VsPar <= 0 && b0VsPar >= 2)) {
          teamBHamAndEggCount++;
        }
        // Jekyll & Hyde tracking: best ball (min GROSS) and worst ball (max GROSS) per hole
        teamBBestBallTotal += Math.min(bArr[0], bArr[1]);
        teamBWorstBallTotal += Math.max(bArr[0], bArr[1]);
      }
    }
    
    // Drive tracking - only for match holes
    if ((format === "twoManScramble" || format === "fourManScramble" || format === "twoManShamble") && isMatchHole) {
      const aDrive = h.teamADrive;
      const bDrive = h.teamBDrive;
      if (aDrive === 0) teamADrivesUsed[0]++;
      else if (aDrive === 1) teamADrivesUsed[1]++;
      if (bDrive === 0) teamBDrivesUsed[0]++;
      else if (bDrive === 1) teamBDrivesUsed[1]++;
    }
    
    // Scoring stats by format - tracks ALL holes (including post-match)
    if (format === "twoManScramble" || format === "fourManScramble") {
      const aGross = h.teamAGross;
      const bGross = h.teamBGross;
      if (isValidGross(aGross)) teamATotalGross += aGross;
      if (isValidGross(bGross)) teamBTotalGross += bGross;
    } else if (format === "singles") {
      const aGross = h.teamAPlayerGross;
      const bGross = h.teamBPlayerGross;
      if (isValidGross(aGross)) {
        teamAPlayerGross[0] += aGross;
        const aStroke = clamp01(after.teamAPlayers?.[0]?.strokesReceived?.[i-1]);
        teamAPlayerNet[0] += (aGross - aStroke);
      }
      if (isValidGross(bGross)) {
        teamBPlayerGross[0] += bGross;
        const bStroke = clamp01(after.teamBPlayers?.[0]?.strokesReceived?.[i-1]);
        teamBPlayerNet[0] += (bGross - bStroke);
      }
    } else if (format === "twoManShamble") {
      const aArr = h.teamAPlayersGross;
      const bArr = h.teamBPlayersGross;
      if (Array.isArray(aArr)) {
        if (isValidGross(aArr[0])) teamAPlayerGross[0] += aArr[0];
        if (isValidGross(aArr[1])) teamAPlayerGross[1] += aArr[1];
        if (isValidGross(aArr[0]) && isValidGross(aArr[1])) {
          teamATotalGross += Math.min(aArr[0], aArr[1]);
        } else if (isValidGross(aArr[0])) {
          teamATotalGross += aArr[0];
        } else if (isValidGross(aArr[1])) {
          teamATotalGross += aArr[1];
        }
      }
      if (Array.isArray(bArr)) {
        if (isValidGross(bArr[0])) teamBPlayerGross[0] += bArr[0];
        if (isValidGross(bArr[1])) teamBPlayerGross[1] += bArr[1];
        if (isValidGross(bArr[0]) && isValidGross(bArr[1])) {
          teamBTotalGross += Math.min(bArr[0], bArr[1]);
        } else if (isValidGross(bArr[0])) {
          teamBTotalGross += bArr[0];
        } else if (isValidGross(bArr[1])) {
          teamBTotalGross += bArr[1];
        }
      }
    } else {
      // Best Ball
      const aArr = h.teamAPlayersGross;
      const bArr = h.teamBPlayersGross;
      if (Array.isArray(aArr)) {
        if (isValidGross(aArr[0])) {
          teamAPlayerGross[0] += aArr[0];
          const a0Stroke = clamp01(after.teamAPlayers?.[0]?.strokesReceived?.[i-1]);
          teamAPlayerNet[0] += (aArr[0] - a0Stroke);
        }
        if (isValidGross(aArr[1])) {
          teamAPlayerGross[1] += aArr[1];
          const a1Stroke = clamp01(after.teamAPlayers?.[1]?.strokesReceived?.[i-1]);
          teamAPlayerNet[1] += (aArr[1] - a1Stroke);
        }
      }
      if (Array.isArray(bArr)) {
        if (isValidGross(bArr[0])) {
          teamBPlayerGross[0] += bArr[0];
          const b0Stroke = clamp01(after.teamBPlayers?.[0]?.strokesReceived?.[i-1]);
          teamBPlayerNet[0] += (bArr[0] - b0Stroke);
        }
        if (isValidGross(bArr[1])) {
          teamBPlayerGross[1] += bArr[1];
          const b1Stroke = clamp01(after.teamBPlayers?.[1]?.strokesReceived?.[i-1]);
          teamBPlayerNet[1] += (bArr[1] - b1Stroke);
        }
      }
    }
  }

  const batch = db.batch();

  // Determine which players in this match are captains
  const pA = after.teamAPlayers || [];
  const pB = after.teamBPlayers || [];
  const teamAPlayerIds = pA.map((p: any) => p?.playerId).filter(Boolean);
  const teamBPlayerIds = pB.map((p: any) => p?.playerId).filter(Boolean);
  
  const teamACaptainInMatch = teamACaptainId && teamAPlayerIds.includes(teamACaptainId);
  const teamBCaptainInMatch = teamBCaptainId && teamBPlayerIds.includes(teamBCaptainId);
  const isCaptainVsCaptainMatch = teamACaptainInMatch && teamBCaptainInMatch;

  const writeFact = (p: any, team: "teamA" | "teamB", pIdx: number, opponentPlayers: any[], myTeamPlayers: any[]) => {
    if (!p?.playerId) return;
    
    // Captain status for this player
    const myCaptainId = team === "teamA" ? teamACaptainId : teamBCaptainId;
    const myCoCaptainId = team === "teamA" ? teamACoCaptainId : teamBCoCaptainId;
    const isCaptain = p.playerId === myCaptainId;
    const isCoCaptain = p.playerId === myCoCaptainId;
    // captainVsCaptain is only true for the captains themselves in a captain-vs-captain match
    const captainVsCaptain = isCaptainVsCaptainMatch && isCaptain;
    
    let outcome: "win" | "loss" | "halve" = "loss"; 
    let pts = 0;
    if (result.winner === "AS") { outcome = "halve"; pts = points / 2; }
    else if (result.winner === team) { outcome = "win"; pts = points; }

    const holesWon = team === "teamA" ? (result.holesWonA || 0) : (result.holesWonB || 0);
    const holesLost = team === "teamA" ? (result.holesWonB || 0) : (result.holesWonA || 0);
    const holesHalved = finalThru - holesWon - holesLost;

    const wasDown3PlusBack9 = team === "teamA" ? status.wasTeamADown3PlusBack9 : status.wasTeamAUp3PlusBack9;
    const wasUp3PlusBack9 = team === "teamA" ? status.wasTeamAUp3PlusBack9 : status.wasTeamADown3PlusBack9;
    const comebackWin = outcome === "win" && wasDown3PlusBack9 === true;
    const blownLead = outcome === "loss" && wasUp3PlusBack9 === true;
    
    const wasNeverBehind = team === "teamA" ? wasTeamANeverBehind : wasTeamBNeverBehind;
    
    const strokesGiven = Array.isArray(p.strokesReceived) 
      ? p.strokesReceived.reduce((sum: number, v: number) => sum + (v || 0), 0)
      : 0;
    
    // Ball usage stats
    let ballsUsed: number | null = null;
    let ballsUsedSolo: number | null = null;
    let ballsUsedShared: number | null = null;
    let ballsUsedSoloWonHole: number | null = null;
    let ballsUsedSoloPush: number | null = null;
    let ballUsedOn18: boolean | null = null;
    
    if (format === "twoManBestBall" || format === "twoManShamble") {
      ballsUsed = team === "teamA" ? teamABallsUsed[pIdx] : teamBBallsUsed[pIdx];
      ballsUsedSolo = team === "teamA" ? teamABallsUsedSolo[pIdx] : teamBBallsUsedSolo[pIdx];
      ballsUsedShared = team === "teamA" ? teamABallsUsedShared[pIdx] : teamBBallsUsedShared[pIdx];
      ballsUsedSoloWonHole = team === "teamA" ? teamABallsUsedSoloWonHole[pIdx] : teamBBallsUsedSoloWonHole[pIdx];
      ballsUsedSoloPush = team === "teamA" ? teamABallsUsedSoloPush[pIdx] : teamBBallsUsedSoloPush[pIdx];
      ballUsedOn18 = team === "teamA" ? teamABallUsedOn18[pIdx] : teamBBallUsedOn18[pIdx];
    }
    
    // Drive stats
    let drivesUsed: number | null = null;
    if (format === "twoManScramble" || format === "fourManScramble" || format === "twoManShamble") {
      // Drive-tracking arrays are sized for the 2 players who hit drives; for
      // fourManScramble's extra roster slots (pIdx 2-3) the lookup is undefined,
      // which Firestore rejects — default to 0 (drives aren't tracked there).
      drivesUsed = (team === "teamA" ? teamADrivesUsed[pIdx] : teamBDrivesUsed[pIdx]) ?? 0;
    }
    
    // Ham & Egg stats (team-level count, same for both players on a team)
    let hamAndEggCount: number | null = null;
    if (format === "twoManBestBall" || format === "twoManShamble") {
      hamAndEggCount = team === "teamA" ? teamAHamAndEggCount : teamBHamAndEggCount;
    }
    
    // Jekyll & Hyde: worst ball total - best ball total >= JEKYLL_AND_HYDE_THRESHOLD
    let jekyllAndHyde: boolean | null = null;
    if (format === "twoManBestBall" || format === "twoManShamble") {
      const bestBallTotal = team === "teamA" ? teamABestBallTotal : teamBBestBallTotal;
      const worstBallTotal = team === "teamA" ? teamAWorstBallTotal : teamBWorstBallTotal;
      jekyllAndHyde = (worstBallTotal - bestBallTotal) >= JEKYLL_AND_HYDE_THRESHOLD;
    }
    
    // Scoring stats
    let totalGross: number | null = null;
    let totalNet: number | null = null;
    let strokesVsParGross: number | null = null;
    let strokesVsParNet: number | null = null;
    let teamTotalGross: number | null = null;
    let teamStrokesVsParGross: number | null = null;
    
    // Get player's course handicap from match document
    // Array structure depends on format:
    // - Singles: [teamA, teamB] (2 elements)
    // - 2-player formats: [teamA[0], teamA[1], teamB[0], teamB[1]] (4 elements)
    let courseHcpIndex: number;
    if (format === "singles") {
      // Singles: index 0 = teamA, index 1 = teamB
      courseHcpIndex = team === "teamA" ? 0 : 1;
    } else {
      // 2-player formats: [teamA[0], teamA[1], teamB[0], teamB[1]]
      courseHcpIndex = team === "teamA" ? pIdx : pIdx + 2;
    }
    const playerCourseHandicap = matchCourseHandicaps[courseHcpIndex] ?? 0;
    
    if (format === "twoManBestBall" || format === "singles") {
      // totalGross/totalNet will be computed from holePerformance below
      // (ensures post-match holes are included regardless of when match closed)
      totalGross = null;
      totalNet = null;
      strokesVsParGross = null;
      strokesVsParNet = null;
    } else if (format === "twoManScramble" || format === "fourManScramble" || format === "twoManShamble") {
      teamTotalGross = team === "teamA" ? teamATotalGross : teamBTotalGross;
      // teamStrokesVsParGross is computed from holePerformance below — it needs
      // the par of the holes actually played, which isn't known until then.
    }

    const myTier = playerTierLookup[p.playerId] || "Unknown";
    const myTeamId = team === "teamA" ? teamAId : teamBId;
    const oppTeamId = team === "teamA" ? teamBId : teamAId;
    const playerHandicap = playerHandicapLookup[p.playerId] ?? null;

    // 18th hole decision tracking
    let decidedOn18 = false;
    let won18thHole: boolean | null = null;
    
    // decidedOn18 = true when match went to 18 AND wasn't closed before hole 18
    // winningHole === null means AS match, winningHole === finalHole means decided on the last
    const matchWentTo18 = finalThru === 18 && (winningHole === null || winningHole === finalHole);
    
    if (matchWentTo18 && hole18Result !== null) {
      const myTeamWon18 = (team === "teamA" && hole18Result === "teamA") || 
                          (team === "teamB" && hole18Result === "teamB");
      const myTeamLost18 = (team === "teamA" && hole18Result === "teamB") || 
                           (team === "teamB" && hole18Result === "teamA");
      const pushed18 = hole18Result === "AS";
      
      if (marginGoingInto18 === 0) {
        if (!pushed18) {
          decidedOn18 = true;
          won18thHole = myTeamWon18 ? true : false;
        }
      } else if (Math.abs(marginGoingInto18) === 1) {
        if ((marginGoingInto18 > 0 && team === "teamB" && hole18Result === "teamB") ||
            (marginGoingInto18 < 0 && team === "teamA" && hole18Result === "teamA") ||
            (marginGoingInto18 > 0 && team === "teamA" && hole18Result === "teamB") ||
            (marginGoingInto18 < 0 && team === "teamB" && hole18Result === "teamA")) {
          decidedOn18 = true;
          won18thHole = myTeamWon18 ? true : myTeamLost18 ? false : null;
        }
      }
    }

    // Build holePerformance array (tracks ALL holes with any scores, including post-match)
    const holePerformance: any[] = [];
    // per-player scoring counters
    let birdies = 0;
    let eagles = 0;
    for (const holeNum of holesRange(holesData)) {
      const h = holesData[String(holeNum)]?.input ?? {};
      const holeInfo = courseHoles.find(ch => ch.number === holeNum) || { number: holeNum, par: 4 };
      
      // Determine hole result from team perspective
      const hResult = decideHole(format, holeNum, after);
      let holeResult: 'win' | 'loss' | 'halve' | null = null;
      if (hResult === team) holeResult = 'win';
      else if (hResult === 'AS') holeResult = 'halve';
      else if (hResult !== null) holeResult = 'loss';
      
      const holeData: any = {
        hole: holeNum,
        par: holeInfo.par,
        result: holeResult,
      };
      
      if (format === "singles") {
        const gross = team === "teamA" ? h.teamAPlayerGross : h.teamBPlayerGross;
        holeData.gross = gross ?? null;
        if (gross != null) {
          const strokeVal = clamp01(p.strokesReceived?.[holeNum - 1]);
          holeData.strokes = strokeVal as 0 | 1;
          holeData.net = gross - strokeVal;
        }
        // Count birdies/eagles for singles
        if (holeData.gross != null && holeInfo.par != null) {
          const diff = holeData.gross - holeInfo.par;
          if (diff === -1) birdies++;
          else if (diff <= -2) eagles++;
        }
      } else if (format === "twoManBestBall") {
        const arr = team === "teamA" ? h.teamAPlayersGross : h.teamBPlayersGross;
        const gross = Array.isArray(arr) ? arr[pIdx] : null;
        holeData.gross = gross ?? null;
        if (gross != null) {
          const strokeVal = clamp01(p.strokesReceived?.[holeNum - 1]);
          holeData.strokes = strokeVal as 0 | 1;
          holeData.net = gross - strokeVal;
        }
        // Partner's net score for comparison
        if (Array.isArray(arr)) {
          const partnerIdx = pIdx === 0 ? 1 : 0;
          const partnerGross = arr[partnerIdx];
          if (isValidGross(partnerGross)) {
            const partnerStroke = clamp01(myTeamPlayers?.[partnerIdx]?.strokesReceived?.[holeNum - 1]);
            holeData.partnerNet = partnerGross - partnerStroke;
          } else {
            holeData.partnerNet = null;
          }
          }
          // Count birdies/eagles for best ball from individual GROSS scores
          if (holeData.gross != null && holeInfo.par != null) {
            const diff = holeData.gross - holeInfo.par;
            if (diff === -1) birdies++;
            else if (diff <= -2) eagles++;
        }
      } else if (format === "twoManShamble") {
        // Shamble: individual gross, no net/strokes, but has driveUsed
        const arr = team === "teamA" ? h.teamAPlayersGross : h.teamBPlayersGross;
        const gross = Array.isArray(arr) ? arr[pIdx] : null;
        holeData.gross = gross ?? null;
        // Partner's gross score for comparison (shamble uses gross)
        if (Array.isArray(arr)) {
          const partnerIdx = pIdx === 0 ? 1 : 0;
          holeData.partnerGross = isValidGross(arr[partnerIdx]) ? arr[partnerIdx] : null;
        }
        const driveVal = team === "teamA" ? h.teamADrive : h.teamBDrive;
        holeData.driveUsed = driveVal === pIdx;
        // Count birdies/eagles for shamble (individual gross available)
        if (holeData.gross != null && holeInfo.par != null) {
          const diff = holeData.gross - holeInfo.par;
          if (diff === -1) birdies++;
          else if (diff <= -2) eagles++;
        }
      } else if (format === "twoManScramble" || format === "fourManScramble") {
        // Scramble (2- or 4-man): team gross, has driveUsed
        const gross = team === "teamA" ? h.teamAGross : h.teamBGross;
        holeData.gross = gross ?? null;
        const driveVal = team === "teamA" ? h.teamADrive : h.teamBDrive;
        holeData.driveUsed = driveVal === pIdx;
        // For scramble, attribute birdies/eagles to all team players (team gross applies to whole team)
        if (holeData.gross != null && holeInfo.par != null) {
          const diff = holeData.gross - holeInfo.par;
          if (diff === -1) birdies++;
          else if (diff <= -2) eagles++;
        }
      }
      
      holePerformance.push(holeData);
    }

    // After building holePerformance (which includes post-match holes), compute per-player totals
    // and how many holes this player actually has a score for
    const holesPlayedForPlayer = holePerformance.reduce(
      (sum, hh) => sum + (typeof hh.gross === "number" ? 1 : 0),
      0
    );

    // Par of the holes this player/team actually has a score for. Matches close
    // early (5&4 = 14 holes), so vs-par must never be measured against the full
    // 18-hole coursePar. Equals coursePar when all 18 are played.
    let parPlayed: number | null = null;

    if (format === "twoManBestBall" || format === "singles") {
      const grossSum = holePerformance.reduce((s, hh) => s + (typeof hh.gross === "number" ? hh.gross : 0), 0);
      totalGross = grossSum;
      parPlayed = parForPlayerHolesPlayed(holePerformance);
      // totalNet should be based on course handicap, not strokesReceived
      totalNet = typeof totalGross === "number" ? totalGross - playerCourseHandicap : null;
      strokesVsParGross = typeof totalGross === "number" ? (totalGross - parPlayed) : null;
      // Use player's course handicap for strokesVsParNet calculation (not strokesReceived)
      strokesVsParNet = typeof totalGross === "number" ? (totalGross - playerCourseHandicap - parPlayed) : null;
    } else if (format === "twoManScramble" || format === "fourManScramble" || format === "twoManShamble") {
      parPlayed = parForTeamHolesPlayed(holePerformance, format);
      teamStrokesVsParGross = typeof teamTotalGross === "number" ? (teamTotalGross - parPlayed) : null;
    }

    // Opponent/Partner arrays
    const opponentIds: string[] = [];
    const opponentTiers: string[] = [];
    const opponentHandicaps: (number | null)[] = [];
    const partnerIds: string[] = [];
    const partnerTiers: string[] = [];
    const partnerHandicaps: (number | null)[] = [];

    if (Array.isArray(opponentPlayers)) {
      opponentPlayers.forEach((op) => {
        if (op && op.playerId) {
          opponentIds.push(op.playerId);
          opponentTiers.push(playerTierLookup[op.playerId] || "Unknown");
          opponentHandicaps.push(playerHandicapLookup[op.playerId] ?? null);
        }
      });
    }

    if (Array.isArray(myTeamPlayers)) {
      myTeamPlayers.forEach((tm) => {
        if (tm && tm.playerId && tm.playerId !== p.playerId) {
          partnerIds.push(tm.playerId);
          partnerTiers.push(playerTierLookup[tm.playerId] || "Unknown");
          partnerHandicaps.push(playerHandicapLookup[tm.playerId] ?? null);
        }
      });
    }

    const factData: any = {
      playerId: p.playerId, matchId, tournamentId: tId, roundId: rId, format,
      team,
      outcome, pointsEarned: pts,
      playerTier: myTier,
      playerTeamId: myTeamId,
      opponentTeamId: oppTeamId,
      playerHandicap,
      opponentHandicaps,
      partnerHandicaps,
      opponentIds,
      opponentTiers,
      partnerIds,
      partnerTiers,
      holesWon,
      holesLost,
      holesHalved,
      finalMargin: status.margin || 0,
      finalThru: status.thru || 18,
      comebackWin,
      blownLead,
      strokesGiven,
      leadChanges,
      wasNeverBehind,
      winningHole,
      hasPostMatchData,
      holesPlayed: holesPlayedForPlayer,
      decidedOn18,
      won18thHole,
      courseId,
      day,
      tournamentYear,
      tournamentName,
      tournamentSeries,
      updatedAt: FieldValue.serverTimestamp(),
    };
    
    // Captain tracking - only add if true to avoid clutter
    if (isCaptain) factData.isCaptain = true;
    if (isCoCaptain) factData.isCoCaptain = true;
    if (captainVsCaptain) factData.captainVsCaptain = true;
    
    // Conditionally add format-specific stats
    if (ballsUsed !== null) factData.ballsUsed = ballsUsed;
    if (ballsUsedSolo !== null) factData.ballsUsedSolo = ballsUsedSolo;
    if (ballsUsedShared !== null) factData.ballsUsedShared = ballsUsedShared;
    if (ballsUsedSoloWonHole !== null) factData.ballsUsedSoloWonHole = ballsUsedSoloWonHole;
    if (ballsUsedSoloPush !== null) factData.ballsUsedSoloPush = ballsUsedSoloPush;
    if (ballUsedOn18 !== null) factData.ballUsedOn18 = ballUsedOn18;
    if (drivesUsed !== null) factData.drivesUsed = drivesUsed;
    if (hamAndEggCount !== null) factData.hamAndEggCount = hamAndEggCount;
    if (jekyllAndHyde === true) factData.jekyllAndHyde = true;
    
    // Best Ball & Worst Ball totals (for bestBall/shamble team comparison)
    if (format === "twoManBestBall" || format === "twoManShamble") {
      const bestBallTotal = team === "teamA" ? teamABestBallTotal : teamBBestBallTotal;
      const worstBallTotal = team === "teamA" ? teamAWorstBallTotal : teamBWorstBallTotal;
      factData.bestBallTotal = bestBallTotal;
      factData.worstBallTotal = worstBallTotal;
    }

    factData.coursePar = coursePar;
    if (parPlayed !== null) factData.parPlayed = parPlayed;
    factData.playerCourseHandicap = playerCourseHandicap;
    if (totalGross !== null) factData.totalGross = totalGross;
    if (totalNet !== null) factData.totalNet = totalNet;
    if (strokesVsParGross !== null) factData.strokesVsParGross = strokesVsParGross;
    if (strokesVsParNet !== null) factData.strokesVsParNet = strokesVsParNet;
    if (teamTotalGross !== null) factData.teamTotalGross = teamTotalGross;
    if (teamStrokesVsParGross !== null) factData.teamStrokesVsParGross = teamStrokesVsParGross;
    
    // Add holePerformance array
    factData.holePerformance = holePerformance;
    // Add birdie/eagle counters if any
    if (birdies > 0) factData.birdies = birdies;
    if (eagles > 0) factData.eagles = eagles;

    batch.set(db.collection("playerMatchFacts").doc(`${matchId}_${p.playerId}`), factData);
  };

  if (Array.isArray(pA)) pA.forEach((p: any, idx: number) => writeFact(p, "teamA", idx, pB, pA));
  if (Array.isArray(pB)) pB.forEach((p: any, idx: number) => writeFact(p, "teamB", idx, pA, pB));

  await batch.commit();
}));

// ============================================================================
// SKINS COMPUTATION
// Computes hole-by-hole skins data for the entire round when any match updates
// Stores pre-computed results in rounds/{roundId}/skinsResults/computed
// ============================================================================

export const computeRoundSkins = onDocumentWritten("matches/{matchId}", withTriggerLogging("computeRoundSkins", async (event) => {
  const after = event.data?.after?.data();
  const before = event.data?.before?.data();

  // Get round ID from after or before (handle deletion)
  const roundId = after?.roundId || before?.roundId;
  if (!roundId) return;

  // Skins depend only on holes data. Skip when holes are unchanged — this drops
  // the wasted full recompute triggered by computeMatchOnWrite's status/result
  // write-back (which fires this trigger again but never changes skins), and
  // skips admin/metadata edits too. Match create/delete still pass through:
  // one side's holes are undefined, so the comparison differs.
  if (after && before &&
      JSON.stringify(after.holes || {}) === JSON.stringify(before.holes || {})) {
    return;
  }

  // Fetch round to check if skins are enabled
  const roundSnap = await db.collection("rounds").doc(roundId).get();
  if (!roundSnap.exists) return;
  
  const round = roundSnap.data()!;
  const format = round.format as RoundFormat;
  
  // Only singles and twoManBestBall support skins
  if (format !== "singles" && format !== "twoManBestBall") return;
  
  const skinsGrossPot = round.skinsGrossPot ?? 0;
  const skinsNetPot = round.skinsNetPot ?? 0;
  
  // Skip if no skins configured
  if (skinsGrossPot <= 0 && skinsNetPot <= 0) return;
  
  // Fetch all matches for this round
  const matchesSnap = await db.collection("matches").where("roundId", "==", roundId).get();
  const matches = matchesSnap.docs.map(d => ({ id: d.id, ...d.data() }));

  if (matches.length === 0) return;

  // Computation signature over all match holes. Read the existing result doc
  // early so an unchanged round (duplicate/replayed trigger delivery) exits
  // before fetching the static course/tournament/player docs.
  const computeSig = JSON.stringify(matches.map((m: any) => m.holes || {}));
  const skinsResultRef = db.collection("rounds").doc(roundId).collection("skinsResults").doc("computed");
  const existingSnap = await skinsResultRef.get();
  const existing = existingSnap.exists ? (existingSnap.data() as SkinsResultDoc) : undefined;

  if (existing?._computeSig === computeSig) return;

  const courseId = round.courseId;
  if (!courseId) return;

  const tournamentId = round.tournamentId;
  if (!tournamentId) return;

  const playerIds = new Set<string>();
  matches.forEach((match: any) => {
    (match.teamAPlayers || []).forEach((p: any) => playerIds.add(p.playerId));
    (match.teamBPlayers || []).forEach((p: any) => playerIds.add(p.playerId));
  });
  const playerIdArray = Array.from(playerIds);

  // Static inputs (course layout, tournament handicaps, player names) change
  // rarely, so they're cached on the result doc — steady-state cost per hole
  // save is round + matches + result reads instead of ~26 extra static reads.
  // See SkinsStaticCache in types.ts for reuse/invalidation rules.
  const staticSig = [courseId, tournamentId, round.skinsHandicapPercent ?? 100].join("|");
  const cachedStatic = existing?._static;
  let skinsStatic: SkinsStaticCache;

  if (
    cachedStatic &&
    cachedStatic.sig === staticSig &&
    playerIdArray.every((id) => cachedStatic.playerNames[id] !== undefined)
  ) {
    skinsStatic = cachedStatic;
  } else {
    const courseSnap = await db.collection("courses").doc(courseId).get();
    if (!courseSnap.exists) return;

    const course = courseSnap.data()!;
    const freshCourseHoles: { number: number; par: number; hcpIndex: number }[] = course.holes || [];

    if (freshCourseHoles.length === 0) return;

    const tournamentSnap = await db.collection("tournaments").doc(tournamentId).get();
    if (!tournamentSnap.exists) return;

    const tournament = tournamentSnap.data()!;

    // Batch fetch players (30 at a time due to Firestore limit); ids with no
    // player doc fall back to the raw id so the completeness check above stays
    // satisfiable on later runs.
    const playerNames: Record<string, string> = {};
    for (let i = 0; i < playerIdArray.length; i += 30) {
      const batch = playerIdArray.slice(i, i + 30);
      const playersSnap = await db.collection("players").where("__name__", "in", batch).get();
      playersSnap.docs.forEach(d => {
        playerNames[d.id] = d.data().displayName || d.id;
      });
    }
    playerIdArray.forEach((id) => {
      if (playerNames[id] === undefined) playerNames[id] = id;
    });

    skinsStatic = {
      sig: staticSig,
      courseHoles: freshCourseHoles,
      coursePar: course.par ?? 72,
      slope: course.slope ?? 113,
      rating: course.rating ?? (course.par ?? 72),
      handicapByPlayerA: tournament.teamA?.handicapByPlayer ?? {},
      handicapByPlayerB: tournament.teamB?.handicapByPlayer ?? {},
      playerNames,
    };
  }

  const { courseHoles, playerNames } = skinsStatic;

  // Skins calculation parameters
  const handicapPercent = round.skinsHandicapPercent ?? 100;

  // Cache skins strokes per player to avoid recomputing
  const skinsStrokesCache = new Map<string, number[]>();

  const getSkinsStrokesForPlayer = (playerId: string, teamKey: "teamA" | "teamB"): number[] => {
    const cacheKey = `${teamKey}:${playerId}`;
    const cachedStrokes = skinsStrokesCache.get(cacheKey);
    if (cachedStrokes) return cachedStrokes;

    const handicapByPlayer = teamKey === "teamA" ? skinsStatic.handicapByPlayerA : skinsStatic.handicapByPlayerB;
    const handicapIndex = handicapByPlayer[playerId] ?? 0;

    const strokes = calculateSkinsStrokes(
      handicapIndex,
      handicapPercent,
      skinsStatic.slope,
      skinsStatic.rating,
      skinsStatic.coursePar,
      courseHoles
    );

    skinsStrokesCache.set(cacheKey, strokes);
    return strokes;
  };
  
  // Build hole-by-hole skins data
  const holeSkinsData: HoleSkinData[] = [];
  
  for (let holeNum = 1; holeNum <= 18; holeNum++) {
    const holeKey = String(holeNum);
    const holeInfo = courseHoles.find(h => h.number === holeNum);
    const par = holeInfo?.par ?? 4;
    
    // Collect all player scores for this hole across all matches
    const allScores: PlayerHoleScore[] = [];
    
    matches.forEach((match: any) => {
      const holeData = match.holes?.[holeKey];
      if (!holeData) return;
      
      const input = holeData.input || {};
      
      if (format === "singles") {
        // Singles: one player per team
        const teamAPlayer = match.teamAPlayers?.[0];
        const teamBPlayer = match.teamBPlayers?.[0];
        
        if (teamAPlayer) {
          const gross = input.teamAPlayerGross ?? null;
          const skinsStrokes = getSkinsStrokesForPlayer(teamAPlayer.playerId, "teamA");
          const strokesReceived = skinsStrokes[holeNum - 1];
          
          const net = gross !== null ? gross - strokesReceived : null;
          const playerThru = match.status?.thru ?? 0;
          
          allScores.push({
            playerId: teamAPlayer.playerId,
            playerName: playerNames[teamAPlayer.playerId] || teamAPlayer.playerId,
            gross,
            net,
            hasStroke: strokesReceived > 0,
            playerThru,
            playerTeeTime: match.teeTime ?? null,
          });
        }
        
        if (teamBPlayer) {
          const gross = input.teamBPlayerGross ?? null;
          const skinsStrokes = getSkinsStrokesForPlayer(teamBPlayer.playerId, "teamB");
          const strokesReceived = skinsStrokes[holeNum - 1];
          
          const net = gross !== null ? gross - strokesReceived : null;
          const playerThru = match.status?.thru ?? 0;
          
          allScores.push({
            playerId: teamBPlayer.playerId,
            playerName: playerNames[teamBPlayer.playerId] || teamBPlayer.playerId,
            gross,
            net,
            hasStroke: strokesReceived > 0,
            playerThru,
            playerTeeTime: match.teeTime ?? null,
          });
        }
      } else if (format === "twoManBestBall") {
        // Best Ball: two players per team
        [match.teamAPlayers, match.teamBPlayers].forEach((team: any[], teamIdx: number) => {
          const isTeamA = teamIdx === 0;
          team?.forEach((player: any, playerIdx: number) => {
            const grossArray = isTeamA 
              ? input.teamAPlayersGross 
              : input.teamBPlayersGross;
            
            const gross = grossArray?.[playerIdx] ?? null;
            const teamKey: "teamA" | "teamB" = isTeamA ? "teamA" : "teamB";
            const skinsStrokes = getSkinsStrokesForPlayer(player.playerId, teamKey);
            const strokesReceived = skinsStrokes[holeNum - 1];
            
            const net = gross !== null ? gross - strokesReceived : null;
            const playerThru = match.status?.thru ?? 0;
            
            allScores.push({
              playerId: player.playerId,
              playerName: playerNames[player.playerId] || player.playerId,
              gross,
              net,
              hasStroke: strokesReceived > 0,
              playerThru,
              playerTeeTime: match.teeTime ?? null,
            });
          });
        });
      }
    });
    
    // Determine gross winner
    const grossScores = allScores.filter(s => s.gross !== null);
    const grossLowScore = grossScores.length > 0 ? Math.min(...grossScores.map(s => s.gross!)) : null;
    const grossWinners = grossScores.filter(s => s.gross === grossLowScore);
    const grossWinner = grossWinners.length === 1 ? grossWinners[0].playerId : null;
    const grossTiedCount = grossWinners.length;
    
    // Determine net winner
    const netScores = allScores.filter(s => s.net !== null);
    const netLowScore = netScores.length > 0 ? Math.min(...netScores.map(s => s.net!)) : null;
    const netWinners = netScores.filter(s => s.net === netLowScore);
    const netWinner = netWinners.length === 1 ? netWinners[0].playerId : null;
    const netTiedCount = netWinners.length;
    
    // Sort all scores: lowest first, null scores at end
    allScores.sort((a, b) => {
      if (a.gross === null) return 1;
      if (b.gross === null) return -1;
      return a.gross - b.gross;
    });
    
    // Check if all players have completed this hole
    const allPlayersCompleted = allScores.length > 0 && allScores.every(s => s.gross !== null);
    
    holeSkinsData.push({
      holeNumber: holeNum,
      par,
      grossWinner,
      netWinner,
      grossLowScore,
      netLowScore,
      grossTiedCount,
      netTiedCount,
      allScores,
      allPlayersCompleted,
    });
  }
  
  // Compute player totals (leaderboard)
  const totalsMap = new Map<string, PlayerSkinsTotal>();
  
  // Initialize all players
  matches.forEach((match: any) => {
    [...(match.teamAPlayers || []), ...(match.teamBPlayers || [])].forEach((p: any) => {
      if (!totalsMap.has(p.playerId)) {
        totalsMap.set(p.playerId, {
          playerId: p.playerId,
          playerName: playerNames[p.playerId] || p.playerId,
          grossSkinsWon: 0,
          netSkinsWon: 0,
          grossHoles: [],
          netHoles: [],
          grossEarnings: 0,
          netEarnings: 0,
          totalEarnings: 0,
        });
      }
    });
  });
  
  // Count skins won per player
  holeSkinsData.forEach(hole => {
    if (hole.grossWinner) {
      const player = totalsMap.get(hole.grossWinner);
      if (player) {
        player.grossSkinsWon++;
        player.grossHoles.push(hole.holeNumber);
      }
    }
    if (hole.netWinner) {
      const player = totalsMap.get(hole.netWinner);
      if (player) {
        player.netSkinsWon++;
        player.netHoles.push(hole.holeNumber);
      }
    }
  });
  
  // Calculate earnings
  const totalGrossSkins = holeSkinsData.filter(h => h.grossWinner !== null).length;
  const totalNetSkins = holeSkinsData.filter(h => h.netWinner !== null).length;
  const grossValuePerSkin = totalGrossSkins > 0 ? skinsGrossPot / totalGrossSkins : 0;
  const netValuePerSkin = totalNetSkins > 0 ? skinsNetPot / totalNetSkins : 0;
  
  totalsMap.forEach(player => {
    player.grossEarnings = player.grossSkinsWon * grossValuePerSkin;
    player.netEarnings = player.netSkinsWon * netValuePerSkin;
    player.totalEarnings = player.grossEarnings + player.netEarnings;
  });
  
  // Build sorted player totals (highest earnings first, filter to only those with skins)
  const playerTotals = Array.from(totalsMap.values())
    .filter(p => p.grossSkinsWon > 0 || p.netSkinsWon > 0)
    .sort((a, b) => b.totalEarnings - a.totalEarnings);
  
  // Write pre-computed skins results (the computeSig no-change exit already
  // happened before the static fetches above)
  const skinsResultDoc: SkinsResultDoc = {
    holeSkinsData,
    playerTotals,
    skinsGrossPot,
    skinsNetPot,
    lastUpdated: FieldValue.serverTimestamp(),
    _computeSig: computeSig,
    _static: skinsStatic,
  };

  await skinsResultRef.set(skinsResultDoc);
}));

// ============================================================================
// ROUND POINT TOTALS (denormalized aggregate)
// Maintains round.pointTotals so aggregate views (home, tournament, history) can
// read per-round/tournament scores from the small `rounds` collection instead of
// each client subscribing to every match in the tournament. The recompute is
// from source (self-healing / idempotent) and only runs when a match's point
// contribution could have changed — its winner, or its closed/started state —
// not on every keystroke. Per-keystroke holes writes flow through
// computeMatchOnWrite first; this trigger reacts to that status/result write-back.
// ============================================================================

export const computeRoundTotals = onDocumentWritten("matches/{matchId}", withTriggerLogging("computeRoundTotals", async (event) => {
  const after = event.data?.after?.data();
  const before = event.data?.before?.data();

  // Points come from result.winner, gated by closed (confirmed) / started
  // (pending) state. Recompute only when one of those — or the match's existence
  // or round membership — changed. This skips the holes-only writes entirely.
  const winnerChanged = before?.result?.winner !== after?.result?.winner;
  const closedChanged = (before?.status?.closed === true) !== (after?.status?.closed === true);
  const startedChanged = ((before?.status?.thru ?? 0) > 0) !== ((after?.status?.thru ?? 0) > 0);
  const roundChanged = before?.roundId !== after?.roundId;
  const created = !before && !!after;
  const deleted = !!before && !after;
  if (!winnerChanged && !closedChanged && !startedChanged && !roundChanged && !created && !deleted) {
    return;
  }

  // A match can affect at most two rounds (if it was moved between them).
  const affectedRoundIds = [
    ...new Set([before?.roundId, after?.roundId].filter(Boolean) as string[]),
  ];

  for (const roundId of affectedRoundIds) {
    const roundRef = db.collection("rounds").doc(roundId);
    const matchesQuery = db.collection("matches").where("roundId", "==", roundId);

    // TRANSACTIONAL, and it must stay that way.
    //
    // This was previously a bare read -> query -> write. When several matches in
    // a round finish close together (normal at the end of a round — groups come
    // in within minutes of each other), two invocations interleave like:
    //
    //   A: query matches -> sees 5 closed
    //   B: query matches -> sees 6 closed
    //   B: write totals for 6
    //   A: write totals for 5      <-- clobbers B, and NOTHING re-triggers
    //
    // round.pointTotals is the denormalized source for the Home standings,
    // /tournament/:id, /teams and History's champion calculation, so a lost
    // update leaves the scoreboard permanently wrong — and it's most likely on a
    // round's FINAL match, where no later write ever heals it.
    //
    // The transaction makes the read set (round doc + matches query) part of the
    // commit's conflict check: a concurrent write to any of them aborts and
    // retries against fresh data. Contention here is low (this trigger is gated
    // to winner/closed/started transitions, not per-hole writes).
    //
    // Do NOT "optimize" this into FieldValue.increment — see the rationale above
    // computeRoundTotals: recomputing from source is what makes it self-healing.
    await db.runTransaction(async (tx) => {
      const roundSnap = await tx.get(roundRef);
      if (!roundSnap.exists) return;
      const pv = roundSnap.data()?.pointsValue ?? 1;

      const matchesSnap = await tx.get(matchesQuery);
      let teamAConfirmed = 0, teamBConfirmed = 0, teamAPending = 0, teamBPending = 0, matchCount = 0;
      for (const d of matchesSnap.docs) {
        const m = d.data();
        matchCount++;
        const w = m.result?.winner;
        const ptsA = w === "teamA" ? pv : w === "AS" ? pv / 2 : 0;
        const ptsB = w === "teamB" ? pv : w === "AS" ? pv / 2 : 0;
        const isClosed = m.status?.closed === true;
        const isStarted = (m.status?.thru ?? 0) > 0;
        if (isClosed) {
          teamAConfirmed += ptsA;
          teamBConfirmed += ptsB;
        } else if (isStarted) {
          teamAPending += ptsA;
          teamBPending += ptsB;
        }
      }

      const pointTotals = { teamAConfirmed, teamBConfirmed, teamAPending, teamBPending, matchCount };
      const sig = JSON.stringify(pointTotals);
      // Skip write when unchanged (avoids churn from no-op transitions).
      if (roundSnap.data()?.pointTotals?._sig === sig) return;

      tx.set(roundRef, { pointTotals: { ...pointTotals, _sig: sig } }, { merge: true });
    });
  }
}));

// ============================================================================
// NOTIFICATIONS (web push + in-app history)
// Match notifications (lead change / result) react to the status write-back from
// computeMatchOnWrite; tournament milestones (overall lead / round final /
// champion) react to the pointTotals write-back from computeRoundTotals. Both
// only READ those writes and store their own idempotency markers in dedicated
// *NotifyState collections, so they never re-trigger the scoring/stats chain.
// Per-category delivery preferences are applied inside notify().
// ============================================================================

export const notifyMatchEvents = onDocumentWritten(
  // APNs key: this trigger also drives the native "my match" Live Activity.
  { document: "matches/{matchId}", secrets: [APNS_AUTH_KEY] },
  withTriggerLogging("notifyMatchEvents", handleMatchNotify)
);

export const notifyTournamentEvents = onDocumentWritten(
  // The APNs key is bound here because this trigger also drives the native
  // app's Live Activities (messaging/nativePush.ts).
  { document: "rounds/{roundId}", secrets: [APNS_AUTH_KEY] },
  withTriggerLogging("notifyTournamentEvents", handleTournamentNotify)
);

// Pick settled (any settlement path) and draft "you're on the clock" alerts.
export const notifyBetSettled = onDocumentWritten(
  "bets/{betId}",
  withTriggerLogging("notifyBetSettled", handleBetSettledNotify)
);
export const notifyPairingDraftTurn = onDocumentWritten(
  "pairingDrafts/{roundId}",
  withTriggerLogging("notifyPairingDraftTurn", handlePairingDraftTurnNotify)
);
export const notifyTeamDraftTurn = onDocumentWritten(
  "teamDrafts/{tournamentId}",
  withTriggerLogging("notifyTeamDraftTurn", handleTeamDraftTurnNotify)
);

// Native iOS alert pushes queued by notify() (see messaging/nativePush.ts).
export const deliverNativePush = onDocumentCreated(
  { document: "nativePushOutbox/{id}", secrets: [APNS_AUTH_KEY] },
  withTriggerLogging("deliverNativePush", handleNativePushOutbox)
);

// ============================================================================
// PLAYER STATS AGGREGATION
// Aggregates PlayerMatchFact documents into PlayerStats by series, tournament, and round
// Collections: 
//   - playerStats/{playerId}/bySeries/{series}
//   - playerStats/{playerId}/byTournament/{tournamentId}
//   - playerStats/{playerId}/byRound/{roundId}
// ============================================================================

/**
 * Helper to build stats object from an array of playerMatchFact documents
 */
function buildStatsFromFacts(facts: FirebaseFirestore.QueryDocumentSnapshot[], idField: string, idValue: string): any {
  // Initialize stats
  let wins = 0, losses = 0, halves = 0, points = 0, matchesPlayed = 0;
  let totalGross = 0, totalNet = 0, holesPlayed = 0;
  let strokesVsParGross = 0, strokesVsParNet = 0;
  let birdies = 0, eagles = 0;
  let holesWon = 0, holesLost = 0, holesHalved = 0;
  let comebackWins = 0, blownLeads = 0, neverBehindWins = 0;
  let jekyllAndHydes = 0, clutchWins = 0;
  let drivesUsed = 0, ballsUsed = 0, ballsUsedSolo = 0, hamAndEggs = 0;
  let captainWins = 0, captainLosses = 0, captainHalves = 0;
  let captainVsCaptainWins = 0, captainVsCaptainLosses = 0, captainVsCaptainHalves = 0;
  
  // Get playerId from first fact (all should have same playerId)
  const playerId = facts.length > 0 ? facts[0].data().playerId : null;
  
  // Format breakdown
  const formatBreakdown: Record<string, { wins: number; losses: number; halves: number; matches: number }> = {
    singles: { wins: 0, losses: 0, halves: 0, matches: 0 },
    twoManBestBall: { wins: 0, losses: 0, halves: 0, matches: 0 },
    twoManShamble: { wins: 0, losses: 0, halves: 0, matches: 0 },
    twoManScramble: { wins: 0, losses: 0, halves: 0, matches: 0 },
    fourManScramble: { wins: 0, losses: 0, halves: 0, matches: 0 },
  };

  facts.forEach(d => {
    const f = d.data();
    matchesPlayed++;
    points += (f.pointsEarned || 0);
    
    // Win/Loss/Halve
    if (f.outcome === "win") {
      wins++;
      if (f.format && formatBreakdown[f.format]) formatBreakdown[f.format].wins++;
    } else if (f.outcome === "loss") {
      losses++;
      if (f.format && formatBreakdown[f.format]) formatBreakdown[f.format].losses++;
    } else {
      halves++;
      if (f.format && formatBreakdown[f.format]) formatBreakdown[f.format].halves++;
    }
    if (f.format && formatBreakdown[f.format]) formatBreakdown[f.format].matches++;
    
    // Hole results
    holesWon += (f.holesWon || 0);
    holesLost += (f.holesLost || 0);
    holesHalved += (f.holesHalved || 0);
    
    // Scoring stats (only for individual formats)
    if (f.format === "singles" || f.format === "twoManBestBall") {
      if (typeof f.totalGross === "number") totalGross += f.totalGross;
      if (typeof f.totalNet === "number") totalNet += f.totalNet;
      if (typeof f.strokesVsParGross === "number") strokesVsParGross += f.strokesVsParGross;
      if (typeof f.strokesVsParNet === "number") strokesVsParNet += f.strokesVsParNet;
      // Prefer explicit holesPlayed from fact when present; otherwise
      // fall back to counting gross scores in holePerformance or finalThru.
      let factHolesPlayed = 0;
      if (typeof f.holesPlayed === "number") {
        factHolesPlayed = f.holesPlayed;
      } else if (Array.isArray(f.holePerformance)) {
        factHolesPlayed = f.holePerformance.reduce(
          (sum: number, hp: any) => sum + (typeof hp.gross === "number" ? 1 : 0),
          0
        );
      } else {
        factHolesPlayed = f.finalThru || 18;
      }
      holesPlayed += factHolesPlayed;
      
      // Count birdies and eagles from holePerformance
      if (Array.isArray(f.holePerformance)) {
        f.holePerformance.forEach((hp: any) => {
          if (hp.gross != null && hp.par != null) {
            const diff = hp.gross - hp.par;
            if (diff === -1) birdies++;
            else if (diff <= -2) eagles++;
          }
        });
      }
    }
    
    // Badge counters
    if (f.comebackWin === true) comebackWins++;
    if (f.blownLead === true) blownLeads++;
    if (f.wasNeverBehind === true && f.outcome === "win") neverBehindWins++;
    if (f.jekyllAndHyde === true) jekyllAndHydes++;
    
    // Clutch win: match decided on 18th AND player's team won
    if (f.decidedOn18 === true && f.won18thHole === true) clutchWins++;
    
    // Team format stats
    if (typeof f.drivesUsed === "number") drivesUsed += f.drivesUsed;
    if (typeof f.ballsUsed === "number") ballsUsed += f.ballsUsed;
    if (typeof f.ballsUsedSolo === "number") ballsUsedSolo += f.ballsUsedSolo;
    if (typeof f.hamAndEggCount === "number") hamAndEggs += f.hamAndEggCount;
    
    // Captain stats
    if (f.isCaptain === true) {
      if (f.outcome === "win") captainWins++;
      else if (f.outcome === "loss") captainLosses++;
      else captainHalves++;
      
      if (f.captainVsCaptain === true) {
        if (f.outcome === "win") captainVsCaptainWins++;
        else if (f.outcome === "loss") captainVsCaptainLosses++;
        else captainVsCaptainHalves++;
      }
    }
  });

  // Build the stats document
  const statsDoc: any = {
    playerId,
    [idField]: idValue,
    wins,
    losses,
    halves,
    points,
    matchesPlayed,
    formatBreakdown,
    holesWon,
    holesLost,
    holesHalved,
    comebackWins,
    blownLeads,
    neverBehindWins,
    jekyllAndHydes,
    clutchWins,
    lastUpdated: FieldValue.serverTimestamp(),
  };
  
  // Only include scoring stats if we have individual format data
  if (holesPlayed > 0) {
    statsDoc.totalGross = totalGross;
    statsDoc.totalNet = totalNet;
    statsDoc.holesPlayed = holesPlayed;
    statsDoc.strokesVsParGross = strokesVsParGross;
    statsDoc.strokesVsParNet = strokesVsParNet;
    statsDoc.birdies = birdies;
    statsDoc.eagles = eagles;
  }
  
  // Only include team format stats if we have them
  if (drivesUsed > 0) statsDoc.drivesUsed = drivesUsed;
  if (ballsUsed > 0) statsDoc.ballsUsed = ballsUsed;
  if (ballsUsedSolo > 0) statsDoc.ballsUsedSolo = ballsUsedSolo;
  if (hamAndEggs > 0) statsDoc.hamAndEggs = hamAndEggs;
  
  // Only include captain stats if player was ever captain
  if (captainWins > 0 || captainLosses > 0 || captainHalves > 0) {
    statsDoc.captainWins = captainWins;
    statsDoc.captainLosses = captainLosses;
    statsDoc.captainHalves = captainHalves;
  }
  if (captainVsCaptainWins > 0 || captainVsCaptainLosses > 0 || captainVsCaptainHalves > 0) {
    statsDoc.captainVsCaptainWins = captainVsCaptainWins;
    statsDoc.captainVsCaptainLosses = captainVsCaptainLosses;
    statsDoc.captainVsCaptainHalves = captainVsCaptainHalves;
  }

  return statsDoc;
}

// `retry: true`: idempotent — every stats doc is rebuilt from source (a fresh
// query of the player's facts) and committed in one batch, so redelivering a
// transiently-failed run converges rather than corrupting.
export const aggregatePlayerStats = onDocumentWritten({ document: "playerMatchFacts/{factId}", retry: true }, withTriggerLogging("aggregatePlayerStats", async (event) => {
  const data = event.data?.after?.data() || event.data?.before?.data();
  if (!data?.playerId) return;

  const playerId = data.playerId;
  const series = data.tournamentSeries;
  const tournamentId = data.tournamentId;
  const roundId = data.roundId;

  // If no series, skip aggregation (shouldn't happen but be safe)
  if (!series) {
    console.warn(`playerMatchFact ${event.params.factId} has no tournamentSeries, skipping aggregation`);
    return;
  }

  // Denormalize the player's display name onto the stats docs so the all-time
  // leaderboard can render names from a single collectionGroup("bySeries") query
  // without a separate players read. One extra read per aggregation — and this
  // only fires when a match closes/reopens, never on the per-keystroke hot path.
  const playerSnap = await db.collection("players").doc(playerId).get();
  const displayName = (playerSnap.data()?.displayName as string) || playerId;

  // Collect all three scope rebuilds, then commit atomically. Writing them via
  // separate awaits risked leaving bySeries/byTournament/byRound inconsistent if
  // an execution died between them; one batch keeps the player's stats coherent.
  const batch = db.batch();

  // Aggregate by series
  const seriesSnap = await db.collection("playerMatchFacts")
    .where("playerId", "==", playerId)
    .where("tournamentSeries", "==", series)
    .get();

  const seriesStatsRef = db.collection("playerStats").doc(playerId)
    .collection("bySeries").doc(series);

  if (seriesSnap.empty) {
    batch.delete(seriesStatsRef);
  } else {
    const seriesStats = buildStatsFromFacts(seriesSnap.docs, "series", series);
    seriesStats.displayName = displayName;
    batch.set(seriesStatsRef, seriesStats);
  }

  // Aggregate by tournament
  if (tournamentId) {
    const tournamentSnap = await db.collection("playerMatchFacts")
      .where("playerId", "==", playerId)
      .where("tournamentId", "==", tournamentId)
      .get();

    const tournamentStatsRef = db.collection("playerStats").doc(playerId)
      .collection("byTournament").doc(tournamentId);

    if (tournamentSnap.empty) {
      batch.delete(tournamentStatsRef);
    } else {
      const tournamentStats = buildStatsFromFacts(tournamentSnap.docs, "tournamentId", tournamentId);
      tournamentStats.displayName = displayName;
      batch.set(tournamentStatsRef, tournamentStats);
    }
  }

  // Aggregate by round
  if (roundId) {
    const roundSnap = await db.collection("playerMatchFacts")
      .where("playerId", "==", playerId)
      .where("roundId", "==", roundId)
      .get();

    const roundStatsRef = db.collection("playerStats").doc(playerId)
      .collection("byRound").doc(roundId);

    if (roundSnap.empty) {
      batch.delete(roundStatsRef);
    } else {
      const roundStats = buildStatsFromFacts(roundSnap.docs, "roundId", roundId);
      roundStats.displayName = displayName;
      batch.set(roundStatsRef, roundStats);
    }
  }

  await batch.commit();

  // These facts feed the round's recap, which is a precomputed doc — nothing
  // else recomputes it. Keep it in step so a stats rebuild can't leave a stale
  // recap on screen. No-ops unless the round is locked, and never throws.
  await regenerateRoundRecapIfLocked(roundId as string | undefined);
}));

// ============================================================================
// SPORTSBOOK SETTLEMENT TRIGGER
// Settles peer-to-peer match bets. Independent of computeMatchOnWrite /
// updateMatchFacts (Firestore allows multiple triggers per path) and only ever
// writes the `bets` collection — never the match. Off the hot path: it returns
// immediately unless the match crossed a start/close boundary or was deleted.
// ============================================================================

/** A match has "started" (for betting purposes) once a hole is scored or it closes. */
function matchStartedForBets(m: FirebaseFirestore.DocumentData | undefined): boolean {
  if (!m) return false;
  const thru = m.status?.thru;
  return (typeof thru === "number" && thru > 0) || m.status?.closed === true;
}

/** Void every bet on `matchId` whose status is in `statuses` (small per-match set). */
async function voidBetsForMatch(matchId: string, statuses: BetStatus[]): Promise<void> {
  const snap = await db.collection("bets").where("matchId", "==", matchId).get();
  if (snap.empty) return;
  const batch = db.batch();
  let count = 0;
  snap.docs.forEach((d) => {
    if (statuses.includes(d.data().status as BetStatus)) {
      batch.update(d.ref, { status: "void" });
      count++;
    }
  });
  if (count > 0) await batch.commit();
}

/** Void round-market bets on `roundId` whose status is in `statuses` (round just started). */
async function voidRoundBets(roundId: string | undefined, statuses: BetStatus[]): Promise<void> {
  if (!roundId) return;
  const snap = await db.collection("bets").where("roundId", "==", roundId).get();
  if (snap.empty) return;
  const batch = db.batch();
  let count = 0;
  snap.docs.forEach((d) => {
    if (statuses.includes(d.data().status as BetStatus)) {
      batch.update(d.ref, { status: "void" });
      count++;
    }
  });
  if (count > 0) await batch.commit();
}

/** The realized value for a match-scoped over/under, read from the closed match. */
function overUnderActual(bet: BetDoc, match: FirebaseFirestore.DocumentData): number | null {
  if (bet.metric === "matchHolesPlayed") return match.status?.thru ?? 0;
  if (bet.metric === "matchMargin") return Math.abs(match.status?.margin ?? 0);
  return null;
}

/**
 * When the last match in a round closes, settle its round/session-winner bets.
 * Points are computed straight from the round's matches (same rule as
 * computeRoundTotals) rather than the denormalized totals, since trigger ordering
 * with that sibling trigger isn't guaranteed.
 */
async function settleRoundBetsIfComplete(roundId: string | undefined): Promise<void> {
  if (!roundId) return;
  const roundSnap = await db.collection("rounds").doc(roundId).get();
  if (!roundSnap.exists) return;
  const pv = roundSnap.data()?.pointsValue ?? 1;

  const matchesSnap = await db.collection("matches").where("roundId", "==", roundId).get();
  if (matchesSnap.empty) return;
  let teamAPoints = 0;
  let teamBPoints = 0;
  for (const d of matchesSnap.docs) {
    const m = d.data();
    if (m.status?.closed !== true) return; // round not complete yet
    const w = m.result?.winner;
    teamAPoints += w === "teamA" ? pv : w === "AS" ? pv / 2 : 0;
    teamBPoints += w === "teamB" ? pv : w === "AS" ? pv / 2 : 0;
  }

  const betsSnap = await db.collection("bets").where("roundId", "==", roundId).get();
  if (betsSnap.empty) return;
  const batch = db.batch();
  let count = 0;
  betsSnap.docs.forEach((d) => {
    const bet = d.data() as BetDoc;
    if (bet.status !== "active") return;
    const result = settleRoundBet(bet, teamAPoints, teamBPoints);
    batch.update(d.ref, { status: "settled", result, settledAt: FieldValue.serverTimestamp() });
    count++;
  });
  if (count > 0) await batch.commit();
}

export const settleMatchBets = onDocumentWritten("matches/{matchId}", withTriggerLogging("settleMatchBets", async (event) => {
  const matchId = event.params.matchId;
  const before = event.data?.before?.data();
  const after = event.data?.after?.data();

  // Match deleted: void every non-settled bet on it.
  if (!after) {
    if (!before) return;
    await voidBetsForMatch(matchId, ["open", "pending", "active"]);
    return;
  }

  const startedBefore = matchStartedForBets(before);
  const startedAfter = matchStartedForBets(after);
  const closedBefore = before?.status?.closed === true;
  const closedAfter = after?.status?.closed === true;
  const justClosed = !closedBefore && closedAfter;
  const justStarted = !startedBefore && startedAfter;

  // Hot path: nothing relevant changed (e.g. a mid-round score keystroke).
  if (!justClosed && !justStarted) return;

  if (justClosed) {
    const winner = after.result?.winner as "teamA" | "teamB" | "AS" | undefined;
    // Both match-winner and match-scoped over/under bets carry this matchId.
    const snap = await db.collection("bets").where("matchId", "==", matchId).get();
    const batch = db.batch();
    let count = 0;
    snap.docs.forEach((d) => {
      const bet = d.data() as BetDoc;
      if (bet.status === "active") {
        let result: BetResult | null = null;
        if (bet.market === "match" && winner) {
          result = settleMatchBet(bet, winner);
        } else if (bet.market === "overUnder" && typeof bet.line === "number") {
          const actual = overUnderActual(bet, after);
          if (actual !== null) result = settleOverUnderBet(bet, actual, bet.line);
        }
        if (result) {
          batch.update(d.ref, { status: "settled", result, settledAt: FieldValue.serverTimestamp() });
          count++;
        }
      } else if (bet.status === "open" || bet.status === "pending") {
        // Never locked in before the match ended.
        batch.update(d.ref, { status: "void" });
        count++;
      }
    });
    if (count > 0) await batch.commit();

    // Closing this match may complete its round — settle round/session bets.
    await settleRoundBetsIfComplete(after.roundId as string | undefined);
    return;
  }

  // Match just started but is not closed: void anything not locked in yet —
  // both this match's bets and the round's session bets.
  await voidBetsForMatch(matchId, ["open", "pending"]);
  await voidRoundBets(after.roundId as string | undefined, ["open", "pending"]);
}));

// ============================================================================
// ADMIN MATCH & STATS CALLABLES
// Implementations live in callables/matchOps.ts and callables/statsOps.ts.
// Re-exported here so the deployed function names stay unchanged.
// ============================================================================

export { seedMatch, editMatch, recalculateMatchStrokes } from "./callables/matchOps.js";
export { recalculateAllStats, computeRoundRecap } from "./callables/statsOps.js";


// ============================================================================
// ADMIN OPS CALLABLES
// Tournament/round/match/player management for the in-app Admin UI
// ============================================================================

export {
  createTournament,
  updateTournament,
  createRound,
  updateRound,
  deleteRound,
  setMatchLock,
  adminOverrideHoleScore,
  deleteMatch,
  createPlayer,
  updatePlayerInfo,
  linkAuthToPlayer,
  getPlayerPrivate,
  deletePlayer,
  setPlayerAdmin,
} from "./callables/adminOps.js";

export { upsertCourse, deleteCourse } from "./callables/courseOps.js";

// ============================================================================
// SIDE EVENT CALLABLES
// The optional, non-scoring 9-hole game (3-man scramble). Lives in its own
// collections so no scoring/stats trigger can ever see it.
// ============================================================================

export {
  createSideEvent,
  updateSideEvent,
  deleteSideEvent,
  saveSideEventTeam,
  deleteSideEventTeam,
} from "./callables/sideEventOps.js";

// ============================================================================
// CAPTAINS' MATCH CALLABLES
// The pre-draft running singles match between the two captains
// (captainsMatches/{tournamentId}). Its own collection, so no scoring/stats
// trigger can ever see it.
// ============================================================================

export {
  saveCaptainsMatch,
  saveCaptainsMatchRound,
  deleteCaptainsMatchRound,
  deleteCaptainsMatch,
} from "./callables/captainsMatchOps.js";

// ============================================================================
// PAIRINGS DRAFT CALLABLES
// Live snake-draft for round pairings (pairingDrafts/{roundId}).
// ============================================================================

export {
  createPairingDraft,
  startPairingDraft,
  submitDraftPick,
  undoDraftPick,
  resetPairingDraft,
  finalizePairingDraft,
  setPairingDraftVisibility,
} from "./callables/draftOps.js";

// Captains' team draft (teamDrafts/{tournamentId}): snake-draft the draft pool onto the teams.
export {
  startTeamDraft,
  submitTeamDraftPick,
  undoTeamDraftPick,
  resetTeamDraft,
  finalizeTeamDraft,
} from "./callables/teamDraftOps.js";

// Captains' private per-team pairing plans (pairingPlans/{roundId}__{team}).
export { savePairingPlan } from "./callables/pairingPlanOps.js";

// ============================================================================
// SPORTSBOOK CALLABLES
// Peer-to-peer betting (bets/{betId}). See callables/betsOps.ts.
// ============================================================================

export {
  createBetOffer,
  createBetChallenge,
  acceptBet,
  cancelBet,
  declineBet,
  settleCupFutures,
  settlePlayerFutures,
  settleCaptainsMatchBets,
} from "./callables/betsOps.js";

// Settle-up ("mark as paid") for head-to-head betting tabs (betSettlements/{id}).
// See callables/settlementOps.ts.
export { recordSettlement, confirmSettlement, cancelSettlement } from "./callables/settlementOps.js";

// ============================================================================
// COMMENTS CALLABLES
// Match threads + the sportsbook trash-talk feed (comments/{commentId}).
// See callables/commentOps.ts.
// ============================================================================

export { postComment, deleteComment, toggleReaction } from "./callables/commentOps.js";

// ============================================================================
// PUSH NOTIFICATION CALLABLES
// Register/unregister a player's web-push device tokens (pushTokens/{token}).
// See callables/pushOps.ts.
// ============================================================================

export { registerPushToken, unregisterPushToken, setNotificationPrefs, sendTestPush } from "./callables/pushOps.js";
// Native iOS app device registry (APNs tokens + Live Activities).
// See callables/nativeDeviceOps.ts.
export { registerNativeDevice, unregisterNativeDevice, reportNativeTokens } from "./callables/nativeDeviceOps.js";

export { reportDevice, getDeviceDashboard } from "./callables/deviceOps.js";
