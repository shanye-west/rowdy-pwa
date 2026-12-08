/**
 * Request/response contracts for the admin callables in functions/.
 *
 * KEEP IN SYNC with functions/src/callables/contracts.ts — the two files are
 * mirrored by convention (functions and rowdy-ui have separate tsconfig
 * projects, so types are duplicated rather than shared).
 */

import type {
  RoundFormat,
  TierMap,
  BetMarket,
  BetOverUnderMetric,
  BetSide,
  SideEventNine,
  SideEventPayout,
} from "../types";

/** Default success payload returned by most admin callables. */
export interface AdminResult {
  success: boolean;
}

// ============================================================================
// TOURNAMENT
// ============================================================================

/** Editable team fields accepted by updateTournament (whitelist-validated server-side). */
export interface TeamUpdates {
  name?: string;
  color?: string;
  logo?: string;
  captainId?: string;
  coCaptainId?: string;
  rosterByTier?: TierMap;
  handicapByPlayer?: Record<string, number>;
}

export interface TournamentUpdates {
  name?: string;
  year?: number;
  series?: string;
  active?: boolean;
  openPublicEdits?: boolean;
  sportsbookEnabled?: boolean;
  commentsEnabled?: boolean;
  test?: boolean;
  archived?: boolean;
  // "teamA" | "teamB" designates the tiebreaker winner; null clears it.
  tiebreakerWinner?: "teamA" | "teamB" | null;
  // Hide the Draft Pool from the UI without deleting the pool data.
  hideDraftPool?: boolean;
  // IANA venue timezone for tee times (e.g. "America/Los_Angeles"); null reverts
  // to the default, US Eastern.
  timeZone?: string | null;
  // Total points contested across the whole tournament; null reverts to auto-sum
  // of created matches.
  totalPointsAvailable?: number | null;
  // true: the "Rules Official" menu link opens the in-app Grok chat; false/absent
  // links out to the free NotebookLM notebook instead.
  rulesOfficialUseGrok?: boolean;
  // Extra players (beyond captains, co-captains and admins) allowed a personal
  // pairing-planning board. null/[] clears the list.
  planAccessPlayerIds?: string[] | null;
  teamA?: TeamUpdates;
  teamB?: TeamUpdates;
}

export interface UpdateTournamentRequest {
  tournamentId: string;
  updates: TournamentUpdates;
}

export interface UpdateTournamentResult extends AdminResult {
  tournamentId: string;
  updatedFields: string[];
}

export interface CreateTournamentRequest {
  id?: string;
  name: string;
  year: number;
  series: string;
  active?: boolean;
  test?: boolean;
  teamA?: TeamUpdates;
  teamB?: TeamUpdates;
}

export interface CreateTournamentResult extends AdminResult {
  tournamentId: string;
}

// ============================================================================
// ROUND
// ============================================================================

export interface RoundUpdates {
  day?: number;
  format?: RoundFormat | null;
  courseId?: string | null;
  pointsValue?: number;
  locked?: boolean;
  trackDrives?: boolean;
  pairingDraftDisabled?: boolean;
  allowSameTierPairs?: boolean;
  skinsGrossPot?: number;
  skinsNetPot?: number;
  skinsHandicapPercent?: number;
}

export interface CreateRoundRequest extends RoundUpdates {
  tournamentId: string;
  id?: string;
}

export interface CreateRoundResult extends AdminResult {
  roundId: string;
}

export interface UpdateRoundRequest {
  roundId: string;
  updates: RoundUpdates;
}

export interface UpdateRoundResult extends AdminResult {
  roundId: string;
  updatedFields: string[];
}

export interface DeleteRoundRequest {
  roundId: string;
  /** Required when the round still has matches; cascades their deletion. */
  force?: boolean;
}

export interface DeleteRoundResult extends AdminResult {
  roundId: string;
  matchesDeleted: number;
}

// ============================================================================
// SIDE EVENT
// The optional, non-scoring 9-hole game (3-man scramble). Separate collections
// from rounds/matches on purpose — see functions/src/callables/sideEventOps.ts.
// ============================================================================

export interface SideEventUpdates {
  name?: string;
  courseId?: string | null;
  nine?: SideEventNine;
  payouts?: SideEventPayout[];
  locked?: boolean;
  hidden?: boolean;
}

export interface CreateSideEventRequest extends SideEventUpdates {
  tournamentId: string;
}

export interface CreateSideEventResult extends AdminResult {
  sideEventId: string;
}

export interface UpdateSideEventRequest {
  sideEventId: string;
  updates: SideEventUpdates;
}

export interface DeleteSideEventRequest {
  sideEventId: string;
}

export interface DeleteSideEventResult extends AdminResult {
  teamsDeleted: number;
}

export interface SaveSideEventTeamRequest {
  sideEventId: string;
  /** Omit to create a new team. */
  teamId?: string;
  playerIds: string[];
  /** Admin score fix; keyed by real course hole number. */
  holes?: Record<string, { gross: number | null }>;
}

export interface SaveSideEventTeamResult extends AdminResult {
  teamId: string;
}

export interface DeleteSideEventTeamRequest {
  sideEventId: string;
  teamId: string;
}

// ============================================================================
// CAPTAINS' MATCH
// The pre-draft running singles match between the captains. Its own collection,
// apart from rounds/matches — see functions/src/callables/captainsMatchOps.ts.
// ============================================================================

export interface CaptainsMatchSettings {
  name?: string;
  subtitle?: string;
  stakes?: string;
  playerAId?: string;
  playerBId?: string;
  totalRounds?: number;
  /** Master switch for the captains'-match sportsbook markets. */
  bettingOpen?: boolean;
}

/** Creates the tournament's match when it has none yet, otherwise updates it. */
export interface SaveCaptainsMatchRequest extends CaptainsMatchSettings {
  tournamentId: string;
}

export interface SaveCaptainsMatchResult extends AdminResult {
  created: boolean;
}

/** Writes one round's whole card, replacing any earlier version of it. */
export interface SaveCaptainsMatchRoundRequest {
  tournamentId: string;
  roundNumber: number;
  playedOn: string | null;
  courseId: string | null;
  /** Used only when courseId is null; otherwise copied from the course. */
  courseName: string | null;
  grossA: (number | null)[];
  grossB: (number | null)[];
  strokesA: number[];
  strokesB: number[];
}

export interface DeleteCaptainsMatchRoundRequest {
  tournamentId: string;
  roundNumber: number;
}

export interface DeleteCaptainsMatchRequest {
  tournamentId: string;
}

// ============================================================================
// MATCH
// ============================================================================

export interface SetMatchLockRequest {
  matchId: string;
  locked: boolean;
}

export interface SetMatchLockResult extends AdminResult {
  matchId: string;
  locked: boolean;
}

export interface AdminOverrideHoleScoreRequest {
  matchId: string;
  hole: number;
  /** Format-specific hole input — see HoleInput variants in types.ts. */
  input: Record<string, unknown>;
}

export interface DeleteMatchRequest {
  matchId: string;
}

export interface MatchPlayerInput {
  playerId: string;
  /** Optional override; the server falls back to tournament.handicapByPlayer. */
  handicapIndex?: number;
}

export interface SeedMatchRequest {
  id: string;
  tournamentId: string;
  roundId: string;
  /** ISO string; the server stores it as a Timestamp. */
  teeTime?: string;
  teamAPlayers: MatchPlayerInput[];
  teamBPlayers: MatchPlayerInput[];
  matchNumber?: number;
}

export interface SeedMatchResult extends AdminResult {
  matchId: string;
}

export interface EditMatchRequest {
  matchId: string;
  tournamentId: string;
  roundId: string;
  teeTime?: string;
  teamAPlayers: MatchPlayerInput[];
  teamBPlayers: MatchPlayerInput[];
}

export interface RecalculateMatchStrokesRequest {
  matchId: string;
}

export interface RecalculateMatchStrokesResult extends AdminResult {
  matchId: string;
  courseHandicaps: number[];
}

// ============================================================================
// PLAYER
// ============================================================================

export interface CreatePlayerRequest {
  id: string;
  displayName: string;
}

export interface UpdatePlayerInfoRequest {
  playerId: string;
  displayName: string;
  /**
   * Subjective free-text scouting note used by AI for draft/pairing help.
   * Omit to leave unchanged; pass "" to clear it.
   */
  scoutingNotes?: string;
}

export interface LinkAuthToPlayerRequest {
  playerId: string;
  email: string;
}

export interface LinkAuthToPlayerResult extends AdminResult {
  playerId: string;
  authUid: string;
}

export interface GetPlayerPrivateRequest {
  playerId: string;
}

/** Private per-player PII, fetched via an admin-gated callable (not on the doc). */
export interface GetPlayerPrivateResult {
  email: string | null;
  scoutingNotes: string | null;
}

export interface DeletePlayerRequest {
  playerId: string;
}

export interface SetPlayerAdminRequest {
  playerId: string;
  isAdmin: boolean;
}

// ============================================================================
// COURSE
// ============================================================================

export interface CourseHoleInput {
  number: number;
  par: number;
  hcpIndex: number;
  yards?: number;
}

export interface UpsertCourseRequest {
  /** Omit to create with an auto id; provide to create-with-id or update. */
  courseId?: string;
  name: string;
  tees?: string;
  par: number;
  rating: number;
  slope: number;
  holes: CourseHoleInput[];
}

export interface UpsertCourseResult extends AdminResult {
  courseId: string;
  created: boolean;
}

export interface DeleteCourseRequest {
  courseId: string;
}

// ============================================================================
// STATS
// ============================================================================

export interface RecalculateAllStatsRequest {
  dryRun?: boolean;
}

export interface RecalculateAllStatsDryRunResult {
  success: boolean;
  dryRun: true;
  factsToDelete: number;
  affectedPlayers: number;
  tournamentsAffected: number;
  matchesToRecalculate: number;
  message: string;
}

export interface RecalculateAllStatsExecuteResult {
  success: boolean;
  dryRun: false;
  factsDeleted: number;
  statsAutoCleanedUp: number;
  tournamentsRecalculated: number;
  matchesRecalculated: number;
  message: string;
}

export type RecalculateAllStatsResult =
  | RecalculateAllStatsDryRunResult
  | RecalculateAllStatsExecuteResult;

export interface ComputeRoundRecapRequest {
  roundId: string;
}

export interface ComputeRoundRecapResult {
  success: boolean;
  roundId: string;
  stats: {
    playersAnalyzed: number;
    vsAllMatchupsSimulated: number;
    birdiesGrossLeader: string;
    birdiesGrossCount: number;
    eaglesGrossLeader: string;
    eaglesGrossCount: number;
  };
  message: string;
}

// ============================================================================
// PAIRINGS / DRAFT
// ============================================================================

export type DraftTeam = "teamA" | "teamB";

/** Who can watch the draft happen. See DraftVisibility in types.ts. */
export type DraftVisibility = "live" | "private";

export interface CreatePairingDraftRequest {
  roundId: string;
  /** Player ids available this round, per team (each list belongs to that team's roster). */
  availableTeamA: string[];
  availableTeamB: string[];
  /**
   * Coin-flip outcome: which team nominates match 1. Omit to create the draft
   * in `staging` — availability locked in, coin flip recorded later via
   * `startPairingDraft`, so captains can plan against the real rosters first.
   */
  firstPickTeam?: DraftTeam | null;
  /** Who can watch. Defaults to `live` (the historical behaviour). */
  visibility?: DraftVisibility;
  /** Overwrite an existing (non-finalized) draft for this round. */
  reset?: boolean;
}

export interface CreatePairingDraftResult extends AdminResult {
  roundId: string;
  totalMatches: number;
  phase: "staging" | "drafting";
  visibility: DraftVisibility;
}

export interface StartPairingDraftRequest {
  roundId: string;
  /** Coin-flip outcome: which team nominates match 1. */
  firstPickTeam: DraftTeam;
}

export interface SubmitDraftPickRequest {
  roundId: string;
  /** The team the caller is acting for; must be captain/co-captain of it (or admin). */
  team: DraftTeam;
  /** Players being placed (length = players-per-side). */
  playerIds: string[];
}

export interface UndoDraftPickRequest {
  roundId: string;
  /** The team the caller is acting for (captain/co-captain of it, or admin). */
  team: DraftTeam;
}

export interface ResetPairingDraftRequest {
  roundId: string;
}

export interface SetPairingDraftVisibilityRequest {
  roundId: string;
  /** `live` publishes the board to every signed-in player; `private` hides it again. */
  visibility: DraftVisibility;
}

export interface FinalizePairingDraftRequest {
  roundId: string;
  /** Create matches even if some already exist for the round. */
  force?: boolean;
}

export interface FinalizePairingDraftResult extends AdminResult {
  roundId: string;
  matchIds: string[];
}

// ---------------------------------------------------------------------------
// Captains' team draft (teamDrafts/{tournamentId})
// ---------------------------------------------------------------------------

export interface StartTeamDraftRequest {
  tournamentId: string;
  /** Which team makes the first pick (the admin's call). */
  firstPickTeam: "teamA" | "teamB";
}

export interface SubmitTeamDraftPickRequest {
  tournamentId: string;
  /** The team the caller is picking for; must captain/co-captain it (or be admin). */
  team: "teamA" | "teamB";
  playerId: string;
}

export interface TeamDraftTournamentRequest {
  tournamentId: string;
}

export interface FinalizeTeamDraftRequest {
  tournamentId: string;
  /** Overwrite rosters that already hold players other than the captains. */
  force?: boolean;
}

/** One planned matchup: your side vs. who you think you'll be facing. */
export interface PlannedMatchup {
  teamA: string[];
  teamB: string[];
}

export interface SavePairingPlanRequest {
  roundId: string;
  /**
   * The whole board, one entry per matchup, each side holding
   * 0..playersPerSide ids. Saved to the CALLER's own plan — ownership comes
   * from auth, never from the request.
   */
  matchups: PlannedMatchup[];
  /** Free-text strategy notes, private to the plan's owner. */
  notes?: string;
}

// ============================================================================
// SPORTSBOOK (PEER-TO-PEER BETTING)
// ============================================================================

/** Post an open marketplace offer (anyone may take the other side). */
export interface CreateBetOfferRequest {
  tournamentId: string;
  market: BetMarket;
  /** Required for "match" and match-scoped "overUnder" markets. */
  matchId?: string;
  /** Required when market === "round". */
  roundId?: string;
  /** Required when market === "overUnder". */
  metric?: BetOverUnderMetric;
  /** The over/under line (required when market === "overUnder"). */
  line?: number;
  /** Player O/U (playerTournamentPoints / playerTournamentWins): the player bet on. */
  subjectId?: string;
  /** playerMatchup: player backed by the teamA side. */
  subjectAId?: string;
  /** playerMatchup: player backed by the teamB side. */
  subjectBId?: string;
  /** Required when market === "captainsRound": which round is being bet on. */
  captainsRoundNumber?: number;
  /** Team to win (team / playerMatchup markets) or "over"/"under" (overUnder). */
  side: BetSide;
  /** Even-money stake each side risks. */
  amount: number;
}

/** Post a directed challenge to one specific player. */
export interface CreateBetChallengeRequest extends CreateBetOfferRequest {
  targetId: string;
}

export interface CreateBetResult extends AdminResult {
  betId: string;
}

/** Shared payload for the single-bet lifecycle actions. */
export interface BetActionRequest {
  betId: string;
}

/** Admin: resolve the Cup-futures market for a tournament. */
export interface SettleCupFuturesRequest {
  tournamentId: string;
  /** "push" retains/ties the Cup — all futures bets refund. */
  winningTeam: BetSide | "push";
}

export interface SettleCupFuturesResult extends AdminResult {
  settledCount: number;
}

/** Admin: settle the player-futures markets (matchups + player point O/Us). */
export interface SettlePlayerFuturesRequest {
  tournamentId: string;
}

export interface SettlePlayerFuturesResult extends AdminResult {
  settledCount: number;
}

/**
 * Admin: settle the captains'-match markets. "round" resolves one round's
 * winner bets; "season" resolves the overall winner plus the clinch-round and
 * rounds-won over/unders.
 */
export interface SettleCaptainsMatchBetsRequest {
  tournamentId: string;
  scope: "round" | "season";
  /** Required when scope === "round". */
  roundNumber?: number;
}

export interface SettleCaptainsMatchBetsResult extends AdminResult {
  settledCount: number;
}


/** Debtor records a payment that clears part of a head-to-head tab. */
export interface RecordSettlementRequest {
  tournamentId: string;
  /** The creditor being paid (caller is the payer). */
  payeeId: string;
  amount: number;
}

export interface RecordSettlementResult extends AdminResult {
  settlementId: string;
}

/** Shared payload for confirm/cancel of a settlement. */
export interface SettlementActionRequest {
  settlementId: string;
}

// ============================================================================
// COMMENTS (match threads + sportsbook trash-talk feed)
// ============================================================================

/** Post a comment to a match thread or the sportsbook feed. */
export interface PostCommentRequest {
  tournamentId: string;
  threadType: "match" | "sportsbook";
  /** matchId for match threads; `sb_${tournamentId}` for the feed. */
  threadId: string;
  text: string;
  /** When set, posts a one-level reply under this top-level comment. */
  parentId?: string;
}

export interface PostCommentResult extends AdminResult {
  /** Id of the created comment (or reply, when parentId was supplied). */
  commentId: string;
}

/** Delete a comment or reply (author or admin). */
export interface DeleteCommentRequest {
  commentId: string;
  /** Set when deleting a reply: the top-level comment it lives under. */
  parentId?: string;
}

/** Toggle the caller's emoji reaction on a comment. */
export interface ToggleReactionRequest {
  commentId: string;
  emoji: string;
}
