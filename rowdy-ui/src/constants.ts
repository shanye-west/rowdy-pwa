/**
 * Shared constants for the Rowdy Cup PWA
 */

// =============================================================================
// SCORECARD LAYOUT
// =============================================================================

/** Width of score input cells in pixels */
export const SCORECARD_CELL_WIDTH = 44;

/** Width of player label column in pixels */
export const SCORECARD_LABEL_WIDTH = 120;

/** Width of OUT/IN/TOT summary columns in pixels */
export const SCORECARD_TOTAL_COL_WIDTH = 48;

/** Width of match-end divider column in pixels */
export const SCORECARD_DIVIDER_WIDTH = 28;

// =============================================================================
// GOLF SCORING
// =============================================================================

/** Default course par when not specified */
export const DEFAULT_COURSE_PAR = 72;

/** Minimum drives required per player in scramble/shamble per 9 holes */
export const MIN_DRIVES_PER_NINE = 3;

/** Total drives required per player per round (6 = 3 per 9) */
export const MIN_DRIVES_PER_ROUND = 6;

// =============================================================================
// STAT BADGES & THRESHOLDS
// =============================================================================

/** 
 * Jekyll & Hyde threshold: If worst ball total - best ball total >= this value,
 * the team earns the Jekyll & Hyde badge (indicating wildly inconsistent play)
 */
export const JEKYLL_AND_HYDE_THRESHOLD = 24;

/**
 * Comeback/Blown Lead threshold: Number of holes a team must be down/up
 * on the back 9 to qualify for comeback win or blown lead badges
 */
export const COMEBACK_THRESHOLD = 3;

// =============================================================================
// FIRESTORE LIMITS
// =============================================================================

/** Maximum IDs allowed in a Firestore 'in' query */
export const FIRESTORE_IN_QUERY_LIMIT = 30;

// =============================================================================
// LOADING / RESILIENCE
// =============================================================================

/**
 * How long a data hook will block the UI on a spinner before giving up and
 * rendering whatever (cached/partial) data it already has. Backstops a wedged
 * Firestore connection so a page can never spin forever. Brand-new loads with
 * no cached data keep spinning past this — LoadingScreen surfaces its manual
 * Reload/Reset escape hatch instead.
 */
export const LOAD_TIMEOUT_MS = 8000;

// =============================================================================
// RESULTS UNDER APPEAL
// =============================================================================

export interface ResultAppeal {
  /** The team whose win is being appealed */
  team: "teamA" | "teamB";
  /** The disputed round */
  roundId: string;
  /** Footnote shown wherever the asterisk appears */
  note: string;
}

/**
 * Wins shown with an asterisk, keyed by tournament id. Display only: points,
 * stats and bets are unaffected. Delete the entry once the appeal is settled.
 */
export const RESULT_APPEALS: Partial<Record<string, ResultAppeal>> = {
  "2026ChristmasClassic": {
    team: "teamB",
    roundId: "z5ORxEiXx6SDbIQINrWX",
    note: "HoHoHosel Rockets' victory is under appeal",
  },
};
