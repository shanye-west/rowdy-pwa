/**
 * Shared types for Cloud Functions
 */

import type { Timestamp, FieldValue } from "firebase-admin/firestore";

export type RoundFormat = "twoManBestBall" | "twoManShamble" | "twoManScramble" | "fourManScramble" | "singles";

// ============================================================================
// HOLE INPUT TYPES - Format-specific score input structures
// ============================================================================

/** Singles: one gross score per player */
export type SinglesHoleInput = {
  teamAPlayerGross: number | null;
  teamBPlayerGross: number | null;
};

/** Scramble: one team gross score + drive selection per team */
export type ScrambleHoleInput = {
  teamAGross: number | null;
  teamBGross: number | null;
  teamADrive: number | null;
  teamBDrive: number | null;
};

/** Best Ball: two individual gross scores per team (best net wins) */
export type BestBallHoleInput = {
  teamAPlayersGross: [number | null, number | null];
  teamBPlayersGross: [number | null, number | null];
};

/** Shamble: two individual gross scores + drive selection per team */
export type ShambleHoleInput = {
  teamAPlayersGross: [number | null, number | null];
  teamBPlayersGross: [number | null, number | null];
  teamADrive: number | null;
  teamBDrive: number | null;
};

/** Union of all format-specific inputs */
export type HoleInput = SinglesHoleInput | ScrambleHoleInput | BestBallHoleInput | ShambleHoleInput;

/**
 * Loose HoleInput for backwards compatibility - all fields optional.
 * Use format-specific types when format is known.
 */
export interface HoleInputLoose {
  teamAGross?: number | null;
  teamBGross?: number | null;
  teamADrive?: number | null;
  teamBDrive?: number | null;
  teamAPlayerGross?: number | null;
  teamBPlayerGross?: number | null;
  teamAPlayersGross?: (number | null)[];
  teamBPlayersGross?: (number | null)[];
}

/** Wrapper for hole data in match document */
export type HoleData = {
  /** 
   * Use HoleInputLoose for backwards compatibility with existing code.
   * When format is known, narrow with type guards.
   */
  input: HoleInputLoose;
};

// ============================================================================
// TYPE GUARDS - Check format type
// ============================================================================

/** Check if format is singles */
export function isSinglesFormat(format: RoundFormat | null | undefined): boolean {
  return format === "singles";
}

/** Check if format is scramble */
export function isScrambleFormat(format: RoundFormat | null | undefined): boolean {
  return format === "twoManScramble" || format === "fourManScramble";
}

/** Check if format is best ball */
export function isBestBallFormat(format: RoundFormat | null | undefined): boolean {
  return format === "twoManBestBall";
}

/** Check if format is shamble */
export function isShambleFormat(format: RoundFormat | null | undefined): boolean {
  return format === "twoManShamble";
}

/** Check if format uses individual player scores (2 per team) */
export function isFourPlayerFormat(format: RoundFormat | null | undefined): boolean {
  return format === "twoManBestBall" || format === "twoManShamble";
}

/** Check if format tracks drives */
export function isDriveTrackingFormat(format: RoundFormat | null | undefined): boolean {
  return format === "twoManScramble" || format === "fourManScramble" || format === "twoManShamble";
}

// ============================================================================
// MATCH TYPES
// ============================================================================

export interface MatchStatus {
  leader: "teamA" | "teamB" | null;
  margin: number;
  thru: number;
  dormie: boolean;
  closed: boolean;
  wasTeamADown3PlusBack9?: boolean;
  wasTeamAUp3PlusBack9?: boolean;
  marginHistory?: number[];
}

export interface MatchResult {
  winner: "teamA" | "teamB" | "AS";
  holesWonA: number;
  holesWonB: number;
}

export interface PlayerInMatch {
  playerId: string;
  strokesReceived: number[];
}

// =============================================================================
// PLAYER STATS BY SERIES
// Aggregated stats per player per tournament series (rowdyCup, christmasClassic)
// =============================================================================

export type TournamentSeries = "rowdyCup" | "christmasClassic";

export interface PlayerStatsBySeries {
  playerId: string;
  series: TournamentSeries;
  
  // Core record
  wins: number;
  losses: number;
  halves: number;
  points: number;
  matchesPlayed: number;
  
  // Format breakdown
  formatBreakdown?: {
    singles?: { wins: number; losses: number; halves: number; matches: number };
    twoManBestBall?: { wins: number; losses: number; halves: number; matches: number };
    twoManShamble?: { wins: number; losses: number; halves: number; matches: number };
    twoManScramble?: { wins: number; losses: number; halves: number; matches: number };
    fourManScramble?: { wins: number; losses: number; halves: number; matches: number };
  };

  // Scoring stats (individual formats only: singles, bestBall)
  totalGross?: number;        // Cumulative gross strokes
  totalNet?: number;          // Cumulative net strokes
  holesPlayed?: number;       // For calculating averages
  strokesVsParGross?: number; // Cumulative strokes vs par (gross)
  strokesVsParNet?: number;   // Cumulative strokes vs par (net)
  
  // Counting stats
  birdies?: number;
  eagles?: number;
  holesWon?: number;
  holesLost?: number;
  holesHalved?: number;
  
  // Badge counters
  comebackWins: number;
  blownLeads: number;
  neverBehindWins: number;   // Won without ever trailing
  jekyllAndHydes: number;    // Worst ball - best ball >= 24
  clutchWins: number;        // Match decided on 18th hole AND player's team won
  
  // Team format stats
  drivesUsed?: number;
  ballsUsed?: number;
  ballsUsedSolo?: number;
  hamAndEggs?: number;
  
  // Captain stats
  captainWins?: number;
  captainLosses?: number;
  captainHalves?: number;
  captainVsCaptainWins?: number;
  captainVsCaptainLosses?: number;
  captainVsCaptainHalves?: number;
  
  lastUpdated: any; // FieldValue.serverTimestamp()
}

export interface MatchData {
  tournamentId?: string;
  roundId?: string;
  teamAPlayers?: PlayerInMatch[];
  teamBPlayers?: PlayerInMatch[];
  holes?: Record<string, HoleData>;
  status?: MatchStatus;
  result?: MatchResult;
}

// ============================================================================
// SIDE EVENTS
// A fun, optional 9-hole game (e.g. the 3-man scramble) that is deliberately
// NOT part of the Cup: no tournament points, no playerMatchFacts, no stats, and
// teams are free-form (a player from either roster can be on any team).
//
// It lives in its own collections precisely so none of the scoring machinery
// (all of which triggers on `matches/{matchId}` / `playerMatchFacts/{factId}`)
// can ever see it. Do NOT model these as rounds/matches.
// ============================================================================

/** Which nine of an 18-hole course a side event plays. */
export type SideEventNine = "front" | "back";

/** One paid finishing position. `place` is 1-based; ties split the pooled cash. */
export interface SideEventPayout {
  place: number;
  amount: number;
}

/** sideEvents/{eventId} — server-write only. */
export interface SideEventDoc {
  id: string;
  tournamentId: string;
  name: string;                    // e.g. "3-Man Scramble"
  courseId: string | null;
  nine: SideEventNine;
  payouts: SideEventPayout[];      // variable length — admin-editable at any time
  locked?: boolean;                // freezes score entry (fanned out to team docs)
  hidden?: boolean;                // hide the menu link without deleting the data
}

/**
 * sideEventTeams/{teamId} — top-level, NOT a subcollection of sideEvents.
 *
 * `rounds/{id}/{document=**}` is server-write-only, and score entry needs a
 * direct client write so Firestore's offline queue works the same way it does
 * on the match scorecard. `authorizedUids` + `locked` are denormalized here so
 * the security rule needs no cross-document get().
 */
export interface SideEventTeamDoc {
  id: string;
  sideEventId: string;
  tournamentId: string;
  teamNumber: number;
  playerIds: string[];             // 2-4 players, any mix of rosters
  authorizedUids: string[];
  locked?: boolean;
  /**
   * Keyed by REAL course hole number ("1".."9" or "10".."18").
   *
   * A cleared hole keeps its key with `gross: null` rather than being deleted —
   * the security rule forbids dropping hole keys (that guard is what stops one
   * scorer's write wiping another's). Non-numeric reads as "not scored".
   */
  holes: Record<string, { gross: number | null }>;
}

// ============================================================================
// CAPTAINS' MATCH
// The pre-draft running singles match between the two captains, entered by an
// admin after each round. Its own collection (captainsMatches/{tournamentId})
// for the same reason side events have theirs: nothing that triggers on
// `matches` can see it, so it awards no Cup points and records no stats.
// ============================================================================

/** One round's card. Arrays are hole-indexed (0 = hole 1), always length 18. */
export interface CaptainsMatchRound {
  roundNumber: number;             // 1..totalRounds; also its key in `rounds`
  playedOn: string | null;         // "YYYY-MM-DD" wall-clock date
  courseId: string | null;
  courseName: string | null;       // copied from the course, or free text
  tees: string | null;
  grossA: (number | null)[];
  grossB: (number | null)[];
  strokesA: number[];              // 0|1 per hole, like strokesReceived
  strokesB: number[];
}

/** captainsMatches/{tournamentId} — server-write only. */
export interface CaptainsMatchDoc {
  tournamentId: string;
  name: string;
  subtitle?: string;               // tagline under the name on the home page
  stakes: string;
  playerAId: string;               // left, teamA color
  playerBId: string;               // right, teamB color
  totalRounds: number;
  rounds: Record<string, CaptainsMatchRound>;
}

// ============================================================================
// SKINS TYPES
// Pre-computed skins results stored in rounds/{roundId}/skinsResults/computed
// ============================================================================

export interface PlayerHoleScore {
  playerId: string;
  playerName: string;
  gross: number | null;
  net: number | null;
  hasStroke: boolean;
  playerThru: number; // Number of holes completed by this player
  playerTeeTime?: any; // Firestore Timestamp
}

export interface HoleSkinData {
  holeNumber: number;
  par: number;
  grossWinner: string | null; // playerId or null if tied
  netWinner: string | null;
  grossLowScore: number | null;
  netLowScore: number | null;
  grossTiedCount: number; // 0 if winner, >1 if tied
  netTiedCount: number;
  allScores: PlayerHoleScore[]; // All player scores for this hole
  allPlayersCompleted: boolean; // True if all players have completed this hole
}

export interface PlayerSkinsTotal {
  playerId: string;
  playerName: string;
  grossSkinsWon: number;
  netSkinsWon: number;
  grossHoles: number[]; // Hole numbers won
  netHoles: number[];
  grossEarnings: number;
  netEarnings: number;
  totalEarnings: number;
}

/**
 * Rarely-changing inputs to the skins computation, cached on the result doc so
 * the per-score-save recompute doesn't re-fetch course/tournament/player docs.
 * Reused while `sig` matches AND every match playerId is present in
 * `playerNames`; updateRound deletes the field when courseId/skins settings
 * change (re-saving a skins pot is the escape hatch for mid-round tournament
 * handicap edits).
 */
export interface SkinsStaticCache {
  sig: string; // [courseId, tournamentId, skinsHandicapPercent].join("|")
  courseHoles: { number: number; par: number; hcpIndex: number }[];
  coursePar: number;
  slope: number;
  rating: number;
  handicapByPlayerA: Record<string, number>;
  handicapByPlayerB: Record<string, number>;
  playerNames: Record<string, string>;
}

export interface SkinsResultDoc {
  holeSkinsData: HoleSkinData[];
  playerTotals: PlayerSkinsTotal[];
  skinsGrossPot: number;
  skinsNetPot: number;
  lastUpdated: any; // FieldValue.serverTimestamp()
  _computeSig: string; // Hash to detect changes
  _static?: SkinsStaticCache;
}

// ============================================================================
// ROUND RECAP TYPES
// Pre-computed round statistics including "vs All" simulations
// ============================================================================

export interface VsAllRecord {
  playerId: string;
  playerName: string;
  wins: number;
  losses: number;
  ties: number;
  teamKey?: string; // For team formats: "player1Id_player2Id"
}

export interface HoleAverageData {
  holeNumber: number;
  par: number;
  avgGross: number | null;
  avgNet: number | null; // Only for singles/bestBall
  lowestGross: number | null;
  lowestNet: number | null;
  highestGross: number | null;
  highestNet: number | null;
  scoringCount: number; // Number of players with scores
}

export interface BirdieEagleLeader {
  playerId: string;
  playerName: string;
  count: number;
  holes: number[]; // Hole numbers where achieved
}
export interface ScoringLeader {
  playerId: string;
  playerName: string;
  strokesVsPar: number; // Display value (actual strokes vs par)
  holesCompleted: number; // Number of holes actually played
  strokesVsParPer18: number; // Normalized value for ranking: (strokesVsPar * 18) / holesCompleted
  teamKey?: string; // For team formats
}

export interface RoundRecapDoc {
  roundId: string;
  tournamentId: string;
  format: RoundFormat;
  day?: number;
  courseId: string;
  courseName: string;
  coursePar: number;

  // "vs All" simulation results
  vsAllRecords: VsAllRecord[];

  // Hole-by-hole averages
  holeAverages: HoleAverageData[];

  // Leaders
  leaders: {
    birdiesGross: BirdieEagleLeader[];
    birdiesNet: BirdieEagleLeader[];
    eaglesGross: BirdieEagleLeader[];
    eaglesNet: BirdieEagleLeader[];

    // Scoring leaders (strokes vs par)
    scoringGross?: ScoringLeader[];
    scoringNet?: ScoringLeader[];
    scoringTeamGross?: ScoringLeader[]; // Team gross for shamble/scramble
    scoringTeamNet?: ScoringLeader[]; // Team net for bestBall

    // Best/worst holes
    bestHole?: { holeNumber: number; avgStrokesUnderPar: number }; // Lowest avg vs par
    worstHole?: { holeNumber: number; avgStrokesOverPar: number }; // Highest avg vs par
  };

  computedAt: any; // FieldValue.serverTimestamp()
  computedBy: string; // uid of admin who triggered
}

// ============================================================================
// SPORTSBOOK (PEER-TO-PEER BETTING)
// Greenfield feature: friendly, no-real-money wagers between two players on a
// match outcome or the overall Cup winner. All writes go through the betsOps
// callables + the settleMatchBets trigger via the Admin SDK; clients never write
// the `bets` collection directly. See SPORTSBOOK plan for the full lifecycle.
// ============================================================================

/**
 * Which betting market a wager belongs to.
 *  - match:        who wins a single match (sides teamA/teamB)
 *  - round:        who wins a round/session's points (sides teamA/teamB)
 *  - cupFuture:    who wins the overall Cup (sides teamA/teamB)
 *  - overUnder:    a numeric prop vs a line (sides over/under); see BetOverUnderMetric
 *  - playerMatchup: which of two players scores more tournament points
 *                  (positional sides: teamA backs subjectAId, teamB backs subjectBId)
 *  - captainsMatch: who wins the captains' match outright (teamA = player A,
 *                  teamB = player B); a halved match is a push
 *  - captainsRound: who wins one round of the captains' match (teamA/teamB),
 *                  identified by captainsRoundNumber; a halved round is a push
 */
export type BetMarket =
  | "match"
  | "round"
  | "cupFuture"
  | "overUnder"
  | "playerMatchup"
  | "captainsMatch"
  | "captainsRound";

/** What an over/under bet is measured against.
 *  - matchHolesPlayed:        holes the match went before closing (status.thru)
 *  - matchMargin:             final margin of victory
 *  - playerTournamentPoints:  a single player's total tournament points (subjectId).
 *    Lines run every half-point 0.5–3.5, so whole-point lines can push.
 *  - playerTournamentWins:    a single player's count of won matches (subjectId).
 *    Lines are half-points only (0.5/1.5/2.5/3.5) so it can never push.
 *    Match-scoped metrics close with their match; the player-tournament metrics
 *    are tournament-scoped (close when the tournament starts).
 *  - captainsClinchRound:     the captains'-match round the match was decided in;
 *    settles at totalRounds when it goes the distance. Half-lines only (no push).
 *  - captainsRoundsWon:       rounds one captain (subjectId) won outright across
 *    the season; halved rounds count for neither. Half-lines only (no push).
 *    Both captains metrics open/close on captainsMatches/{tid}.bettingOpen. */
export type BetOverUnderMetric =
  | "matchHolesPlayed"
  | "matchMargin"
  | "playerTournamentPoints"
  | "playerTournamentWins"
  | "captainsClinchRound"
  | "captainsRoundsWon";

/** open marketplace offer (anyone may take) vs directed challenge (one target). */
export type BetKind = "offer" | "challenge";

/**
 * Bet lifecycle:
 *   open -> pending -> active -> settled
 * with cancelled/declined/void as terminal off-ramps. A bet only ever pays out
 * from the `active` state; both parties must confirm to reach it.
 */
export type BetStatus =
  | "open"        // posted, no counterparty yet
  | "pending"     // counterparty took it; awaiting both confirmations
  | "active"      // both confirmed + locked; live until the result is known
  | "settled"     // resolved; result populated
  | "cancelled"   // proposer pulled it
  | "declined"    // target declined a challenge
  | "void";       // never locked before tee-off, or underlying match deleted

/**
 * The side a player backs. For team markets (match / round / cupFuture) it is a
 * team; for `overUnder` markets it is "over" / "under" the line. Proposer and
 * acceptor always hold opposite sides.
 */
export type BetSide = "teamA" | "teamB" | "over" | "under";

/** Settlement outcome written when a bet is resolved. */
export interface BetResult {
  outcome: BetSide | "push";           // push = tie at the line / halved — no money moves
  winnerId?: string;                   // playerId owed the money (omitted on push)
  loserId?: string;                    // playerId who pays (omitted on push)
  payout: number;                      // === amount on a win, 0 on push
}

export interface BetDoc {
  id: string;
  tournamentId: string;
  market: BetMarket;
  matchId?: string;                    // present for match markets + match-scoped over/unders
  roundId?: string;                    // present when market === "round"
  metric?: BetOverUnderMetric;         // present when market === "overUnder"
  line?: number;                       // the over/under line (use half-lines to avoid pushes)
  subjectId?: string;                  // player O/U: the player whose tournament points are bet on
  subjectAId?: string;                 // playerMatchup: player backed by the teamA side
  subjectBId?: string;                 // playerMatchup: player backed by the teamB side
  captainsRoundNumber?: number;        // present when market === "captainsRound"
  kind: BetKind;
  status: BetStatus;
  amount: number;                      // even-money stake each side risks

  proposerId: string;                  // playerId who posted
  proposerSide: BetSide;
  targetId?: string;                   // directed challenge only: playerId who must accept

  acceptorId?: string;                 // filled when someone takes the offer
  acceptorSide?: BetSide;              // always the opposite of proposerSide

  // Two-phase mutual confirmation. Both must be true to transition pending -> active.
  proposerConfirmed: boolean;
  acceptorConfirmed: boolean;

  result?: BetResult;                  // populated on settlement

  // Denormalized union of the parties for "my bets" array-contains queries.
  // open offer: [proposer]; challenge: [proposer, target]; pending/active: [proposer, acceptor].
  participantIds: string[];

  createdAt?: Timestamp | FieldValue;
  acceptedAt?: Timestamp | FieldValue; // entered pending
  lockedAt?: Timestamp | FieldValue;   // both confirmed -> active
  settledAt?: Timestamp | FieldValue;
}

// ----------------------------------------------------------------------------
// SETTLE-UP ("mark as paid")
// A real-money transfer that clears part of a player's head-to-head tab. The
// debtor records the payment (status "pending"); the creditor confirms receipt
// (status "confirmed"). Confirmed settlements reduce the amounts-owed tab only —
// they never touch the Money Leaders standings (lifetime betting P&L).
// betSettlements/{id}: public-read / server-write, like bets.
// ----------------------------------------------------------------------------

export type SettlementStatus = "pending" | "confirmed" | "cancelled";

export interface BetSettlementDoc {
  id: string;
  tournamentId: string;
  payerId: string;     // player who paid (the debtor)
  payeeId: string;     // player who received (the creditor)
  amount: number;      // whole-dollar amount transferred
  status: SettlementStatus;
  initiatedBy: string; // playerId who created the record
  createdAt?: Timestamp | FieldValue;
  confirmedAt?: Timestamp | FieldValue;
}

// ============================================================================
// COMMENTS (match threads + sportsbook trash-talk feed)
// Public-read / server-write only; all mutations go through the commentOps
// callables. Keep this block in sync with rowdy-ui/src/types.ts.
// ============================================================================

/** Which surface a comment thread belongs to. */
export type CommentThreadType = "match" | "sportsbook";

export interface CommentDoc {
  id: string;
  tournamentId: string;            // scoping + commentsEnabled gate
  threadType: CommentThreadType;   // "match" | "sportsbook"
  threadId: string;                // matchId for match threads; `sb_${tournamentId}` for the feed
  authorId: string;                // player doc id, e.g. "pShane"
  authorName: string;              // denormalized display name at post time
  text: string;
  reactions?: Record<string, string[]>; // emoji -> playerIds who reacted
  createdAt?: Timestamp | FieldValue;
  // Threading: top-level comments live in `comments` and carry `replyCount`;
  // replies live in `comments/{parentId}/replies` and carry `parentId` (one level
  // deep). Reactions are top-level only.
  replyCount?: number;             // denormalized # of replies (top-level comments)
  parentId?: string;               // set on reply docs; the comment they answer
}

// ============================================================================
// PUSH NOTIFICATIONS (web push via FCM)
// pushTokens/{token}: server-only (no security rule — denied to clients by
// default, written by the pushOps callables via the Admin SDK).
// players/{playerId}/notifications/{id}: per-player in-app history that drives the
// notification bell + unread badges; owner-readable (see firestore.rules).
// Keep this block in sync with rowdy-ui/src/types.ts.
// ============================================================================

/**
 * Which feature a notification belongs to. Drives in-app badges and the
 * per-category delivery preference (players/{id}.notificationPrefs), checked at
 * send time in messaging/notify.ts. Keep in lockstep with rowdy-ui/src/types.ts.
 *  - chat:            match-thread + sportsbook-feed comments/replies
 *  - sportsbook:      bet challenge / accept
 *  - matchResult:     a match closes (won / lost / halved)
 *  - matchLeadChange: the leader in a match flips
 *  - tournament:      overall team lead flips · a round goes final · champion decided
 */
export type NotificationCategory =
  | "chat"
  | "sportsbook"
  | "matchResult"
  | "matchLeadChange"
  | "tournament"
  /** Every other match's final result (your own match is `matchResult`). Opt-in. */
  | "allMatchResults"
  /** Captains: it's your team's turn in the pairings or team draft. */
  | "draft";

/** A registered web-push device token for a player (doc id === the token). */
export interface PushTokenDoc {
  token: string;       // FCM registration token (also the doc id)
  playerId: string;    // player doc id this device belongs to
  userAgent?: string | null;
  createdAt?: Timestamp | FieldValue;
  lastSeenAt?: Timestamp | FieldValue;
}

/** A delivered notification, mirrored in-app under the recipient's player doc. */
export interface NotificationDoc {
  id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  link: string;        // app-relative deep link, e.g. "/sportsbook" or "/match/abc"
  read: boolean;
  createdAt?: Timestamp | FieldValue;
  readAt?: Timestamp | FieldValue;
  expireAt?: Timestamp;  // TTL reap time; a Firestore TTL policy deletes past this
}
