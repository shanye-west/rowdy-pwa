import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronRight, HelpCircle } from "lucide-react";
import { ViewTransitionLink } from "../components/ViewTransitionLink";
import LoadingScreen from "../components/LoadingScreen";
import Layout from "../components/Layout";
import SectionLabel from "../components/SectionLabel";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import BetSheet, { type BetEvent } from "../components/BetSheet";
import PlayerPropSheet from "../components/PlayerPropSheet";
import BetEventRow from "../components/BetEventRow";
import BetSummaryCard from "../components/BetSummaryCard";
import PlayerAvatar from "../components/PlayerAvatar";
import { useAuth } from "../contexts/AuthContext";
import { useTournamentContext } from "../contexts/TournamentContext";
import { useToast } from "../contexts/ToastContext";
import { useTournamentData } from "../hooks/useTournamentData";
import {
  useBets,
  useBetSettlements,
  useRosterPlayers,
  selectMyBets,
  settledDelta,
  computeLedger,
  headToHead,
  selectPendingSettlements,
} from "../hooks/useBets";
import { betsApi } from "../api/bets";
import { teeTimeToMillis, formatTeeTime, formatRoundType } from "../utils";
import { EVENT_TIME_ZONE } from "../utils/timeZone";
import ConfirmDialog from "../components/admin/ConfirmDialog";
import BetMatchup, { type MatchupSide } from "../components/BetMatchup";
import SportsbookHowTo from "../components/SportsbookHowTo";
import CaptainsBetSheet from "../components/CaptainsBetSheet";
import { useCaptainsMatch } from "../hooks/useCaptainsMatch";
import { BOOK_NAME, PICKS_MODE, pw, stake } from "../native/picks";
import type { BetDoc, BetOverUnderMetric, BetSide, MatchDoc, PlayerDoc, RoundDoc } from "../types";

type Tab = "markets" | "inplay" | "mybets";

const money = stake;
const oppositeSide = (s: BetSide): BetSide =>
  s === "teamA" ? "teamB" : s === "teamB" ? "teamA" : s === "over" ? "under" : "over";

// Over/under tile colors (mirrors OverUnderBetCard): over = emerald, under = slate.
const OVER_COLOR = "#059669";
const UNDER_COLOR = "#475569";
// Player-matchup tile colors (mirror PlayerPropSheet): subject A = blue, B = amber.
const SUBJECT_A_COLOR = "#2563eb";
const SUBJECT_B_COLOR = "#d97706";

// Tournament-long player O/U metrics (vs match-scoped over/unders like holes/margin).
const isPlayerOuMetric = (m?: BetOverUnderMetric): boolean =>
  m === "playerTournamentPoints" || m === "playerTournamentWins";
// Captains'-match O/U metrics — neither match-scoped nor player props, so every
// bucket below has to exclude them explicitly or they land in the wrong group.
const isCaptainsOuMetric = (m?: BetOverUnderMetric): boolean =>
  m === "captainsClinchRound" || m === "captainsRoundsWon";
/** Every market that belongs to the captains' match. */
const isCaptainsBet = (b: BetDoc): boolean =>
  b.market === "captainsMatch" || b.market === "captainsRound" || isCaptainsOuMetric(b.metric);

export default function Sportsbook() {
  const { player } = useAuth();
  const { tournament } = useTournamentContext();
  // Venue zone the wall-clock tee times are in — mirrors the backend bet lock.
  const venueTimeZone = tournament?.timeZone || EVENT_TIME_ZONE;
  const { showToast } = useToast();
  // Needs per-match data for bet gating (so no denormalized-totals fast path),
  // but locked rounds are static — only unlocked rounds keep a live listener.
  const { matchesByRound, rounds, loading: tdLoading } = useTournamentData({
    prefetchedTournament: tournament,
    splitLockedRounds: true,
  });
  const { bets, loading: betsLoading } = useBets(tournament?.id);
  // The captains' match (2027-style pre-draft tournaments). One doc listener,
  // opened only when the tournament actually has one.
  const { match: captainsMatch, summary: captainsSummary } = useCaptainsMatch(
    tournament?.hasCaptainsMatch ? tournament.id : undefined
  );
  const settlements = useBetSettlements(tournament?.id);
  // Pre-draft, the team rosters are empty but a draft pool exists — surface those
  // players so they can be bet on (player-prop subjects + challenge targets)
  // before the draft assigns them to teams.
  const draftPoolIds = useMemo(
    () => (tournament?.draftPool ? Object.keys(tournament.draftPool) : []),
    [tournament]
  );
  // The two captains are usually on no roster and in no draft pool yet, so they
  // must be requested explicitly or every captains' bet renders "Unknown".
  const captainIds = useMemo(
    () => [captainsMatch?.playerAId, captainsMatch?.playerBId].filter(Boolean) as string[],
    [captainsMatch?.playerAId, captainsMatch?.playerBId]
  );
  const extraPlayerIds = useMemo(
    () => [
      ...new Set([
        ...bets.flatMap((b) => [b.proposerId, b.acceptorId, b.targetId].filter(Boolean) as string[]),
        ...settlements.flatMap((s) => [s.payerId, s.payeeId]),
        ...draftPoolIds,
        ...captainIds,
      ]),
    ],
    [bets, settlements, draftPoolIds, captainIds]
  );
  const { players, loading: playersLoading } = useRosterPlayers(tournament, extraPlayerIds);

  // Back the active tab with a URL search param so it survives navigation: tap
  // into a match scorecard and the browser Back button returns to the same tab,
  // not a freshly-mounted default. `replace` keeps tab switches out of history.
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const tab: Tab = tabParam === "mybets" ? "mybets" : tabParam === "inplay" ? "inplay" : "markets";
  const setTab = (t: Tab) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (t === "markets") next.delete("tab");
        else next.set("tab", t);
        return next;
      },
      { replace: true }
    );
  // The event whose focused bet sheet is open (null = closed).
  const [selectedEvent, setSelectedEvent] = useState<BetEvent | null>(null);
  // The tournament-long player-props sheet (matchups + player point O/Us).
  const [propSheetOpen, setPropSheetOpen] = useState(false);
  // The captains'-match sheet (outright / round / clinch O/U / rounds-won O/U).
  const [captainsSheetOpen, setCaptainsSheetOpen] = useState(false);
  // The "How it works" guide (betting mechanics + the list of markets).
  const [howToOpen, setHowToOpen] = useState(false);

  // Wall-clock used to tell whether a match has teed off; refreshed periodically
  // (read via state to keep Date.now() out of the render path). The interval is
  // paused while the app is backgrounded so a hidden tab doesn't re-render this
  // heavy page every 30s; it resyncs immediately on becoming visible again.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    let id: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (id !== undefined) {
        clearInterval(id);
        id = undefined;
      }
    };
    const start = () => {
      if (id === undefined) {
        setNowMs(Date.now());
        id = setInterval(() => setNowMs(Date.now()), 30_000);
      }
    };
    const onVisibility = () => (document.hidden ? stop() : start());
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Never fall back to the raw player ID — show a neutral placeholder if a name
  // hasn't resolved (the loading gate below normally prevents this from showing).
  const playerName = (pid: string | undefined): string =>
    (pid && players[pid]?.displayName) || "Unknown";
  const sideNames = (side?: { playerId: string }[]): string =>
    (side ?? []).map((p) => playerName(p.playerId)).join(" & ") || "TBD";
  // Last name only — keeps the compact Open Bets rows from cutting off (no two
  // players share a last name, so it stays unambiguous).
  const lastName = (full: string): string => {
    const parts = full.trim().split(/\s+/);
    return parts[parts.length - 1] || full;
  };
  const sideLastNames = (side?: { playerId: string }[]): string =>
    (side ?? []).map((p) => lastName(playerName(p.playerId))).join(" & ") || "TBD";

  const allMatches = useMemo(() => Object.values(matchesByRound).flat(), [matchesByRound]);
  const matchesById = useMemo(() => {
    const map: Record<string, MatchDoc> = {};
    allMatches.forEach((m) => (map[m.id] = m));
    return map;
  }, [allMatches]);
  const tournamentStarted = useMemo(
    () => allMatches.some((m) => (m.status?.thru ?? 0) > 0 || m.status?.closed === true),
    [allMatches]
  );

  /** Mirror of the backend's matchStartedPlay: scored, closed, locked, or teed off. */
  const matchHasStarted = useCallback((m: MatchDoc | undefined): boolean => {
    if (!m) return true; // unknown match -> treat as locked, hide cancel
    if (m.locked === true || m.status?.closed === true) return true;
    if ((m.status?.thru ?? 0) > 0) return true;
    const teeMs = teeTimeToMillis(m.teeTime, venueTimeZone);
    return teeMs !== null && teeMs <= nowMs;
  }, [nowMs, venueTimeZone]);
  /** A locked-in bet can still be called off until its market starts. */
  const canCancelLocked = (b: BetDoc): boolean => {
    // Captains' markets mirror the server predicate: the book has to be open,
    // and a round bet also dies once that round's card is entered. There are no
    // matches behind this tournament, so tournamentStarted can never close it.
    if (isCaptainsBet(b)) {
      if (!captainsBettingOpen) return false;
      if (b.market !== "captainsRound") return true;
      return typeof b.captainsRoundNumber === "number"
        ? captainsBettableRounds.includes(b.captainsRoundNumber)
        : false;
    }
    // Tournament-long futures (Cup, player matchups, player point O/Us) stay
    // callable until any match starts.
    if (b.market === "cupFuture" || b.market === "playerMatchup") return !tournamentStarted;
    if (b.market === "overUnder" && isPlayerOuMetric(b.metric)) return !tournamentStarted;
    if (b.market === "round") {
      const ms = b.roundId ? (matchesByRound[b.roundId] ?? []) : [];
      return ms.length > 0 && ms.every((m) => !matchHasStarted(m));
    }
    // match + match-scoped over/under
    return !matchHasStarted(b.matchId ? matchesById[b.matchId] : undefined);
  };
  /** True while the bet's underlying match is in progress (drives the live pulse). */
  const isBetLive = (b: BetDoc): boolean => {
    if (b.market !== "match" || !b.matchId) return false;
    const m = matchesById[b.matchId];
    return !!m && (m.status?.thru ?? 0) > 0 && m.status?.closed !== true;
  };

  const teamNames = {
    teamA: tournament?.teamA?.name || "Team A",
    teamB: tournament?.teamB?.name || "Team B",
  };
  const teamColors = {
    teamA: tournament?.teamA?.color || "var(--team-a-default, #1e40af)",
    teamB: tournament?.teamB?.color || "var(--team-b-default, #b91c1c)",
  };

  // The captains' match sides. Player A is the teamA side and B the teamB side,
  // matching CaptainsMatchSection — but 2027's stored team names/colors are
  // still empty strings, so labels come from the players and colors fall back to
  // the same CSS defaults that section uses.
  const captainsNames = {
    teamA: playerName(captainsMatch?.playerAId),
    teamB: playerName(captainsMatch?.playerBId),
  };
  const captainsColors = {
    teamA: tournament?.teamA?.color || "var(--team-a-default, #1e40af)",
    teamB: tournament?.teamB?.color || "var(--team-b-default, #b91c1c)",
  };
  /** Rounds with no card yet (or a card with no scores) — the only bettable ones. */
  const captainsBettableRounds = useMemo(() => {
    if (!captainsSummary) return [];
    const played = new Set(captainsSummary.rounds.filter((r) => r.thru > 0).map((r) => r.roundNumber));
    return Array.from({ length: captainsSummary.totalRounds }, (_, i) => i + 1).filter((n) => !played.has(n));
  }, [captainsSummary]);
  const captainsBettingOpen = captainsMatch?.bettingOpen === true;

  /** Labels for a team bet's two sides — player names for matches, team names otherwise. */
  const sideLabelsForBet = (b: BetDoc): { teamA: string; teamB: string } => {
    if (b.market === "captainsMatch" || b.market === "captainsRound") return captainsNames;
    if (b.market === "cupFuture" || b.market === "round") return teamNames;
    if (b.market === "playerMatchup") {
      return { teamA: playerName(b.subjectAId), teamB: playerName(b.subjectBId) };
    }
    const m = b.matchId ? matchesById[b.matchId] : undefined;
    return { teamA: sideNames(m?.teamAPlayers), teamB: sideNames(m?.teamBPlayers) };
  };
  /** The team `playerId` is betting on this bet. */
  const mySide = (b: BetDoc, playerId: string): BetSide | null => {
    if (b.proposerId === playerId) return b.proposerSide;
    if (b.acceptorId === playerId) return b.acceptorSide ?? oppositeSide(b.proposerSide);
    if (b.targetId === playerId) return oppositeSide(b.proposerSide); // incoming challenge: I'd take the other side
    return null;
  };

  const rosterOptions = useMemo(
    () =>
      Object.values(players)
        .filter((p: PlayerDoc) => p.id !== player?.id)
        .map((p) => ({ id: p.id, name: p.displayName || p.id })),
    [players, player?.id]
  );
  // Player-prop subjects can be anyone in the field, including yourself — and the
  // draft pool before the draft (see extraPlayerIds), so pool players are bettable early.
  const propSubjectOptions = useMemo(
    () => Object.values(players).map((p: PlayerDoc) => ({ id: p.id, name: p.displayName || p.id })),
    [players]
  );

  // One in-flight callable at a time: a rapid double-tap on Accept/Take would
  // otherwise fire the Cloud Function twice. Callables also can't queue offline
  // (unlike score writes), so say so instead of surfacing a network error.
  const [actionBusy, setActionBusy] = useState(false);
  async function runAction(fn: () => Promise<unknown>, successMsg: string) {
    if (actionBusy) return;
    if (!navigator.onLine) {
      showToast({ variant: "error", message: pw("You're offline — betting actions need a connection.", "You're offline — picks need a connection.") });
      return;
    }
    setActionBusy(true);
    try {
      await fn();
      showToast({ variant: "success", message: successMsg });
    } catch (e) {
      showToast({ variant: "error", message: e instanceof Error ? e.message : "Something went wrong" });
    } finally {
      setActionBusy(false);
    }
  }

  // Cancel/withdraw actions confirm first — pulling a bet shouldn't be a stray tap.
  const [confirmState, setConfirmState] = useState<{
    title: string;
    body: string;
    confirmLabel: string;
    run: () => Promise<unknown>;
    success: string;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const confirmThen = (opts: {
    title: string;
    body: string;
    confirmLabel: string;
    run: () => Promise<unknown>;
    success: string;
  }) => setConfirmState(opts);

  // ---- derived bet/market data ----
  // Memoized so the 30s clock tick (and unrelated state changes) don't redo the
  // ledger math or churn child props; only the tee-time gates depend on the
  // clock. Hooks, so they live above the gating returns.
  const myBets = useMemo(() => selectMyBets(bets, player?.id), [bets, player?.id]);
  const openOffers = useMemo(() => bets.filter((b) => b.status === "open" && b.kind === "offer"), [bets]);

  // In Play: every locked-in (active) bet across the whole field — not just the
  // viewer's. These already arrive in the `useBets` listener (it carries
  // open/pending/active), so this is a pure client-side regroup with no extra
  // reads. Split by market so it reads like the Open Bets board.
  const activeBets = useMemo(() => bets.filter((b) => b.status === "active"), [bets]);
  // Cluster bets on the same match together, soonest tee time first.
  const inPlayMatches = useMemo(() => {
    const teeMs = (b: BetDoc): number => {
      const m = b.matchId ? matchesById[b.matchId] : undefined;
      return teeTimeToMillis(m?.teeTime, venueTimeZone) ?? Number.MAX_SAFE_INTEGER;
    };
    return activeBets
      .filter(
        (b) =>
          b.market === "match" ||
          (b.market === "overUnder" && !isPlayerOuMetric(b.metric) && !isCaptainsOuMetric(b.metric))
      )
      .sort((a, z) => teeMs(a) - teeMs(z) || (a.matchId ?? "").localeCompare(z.matchId ?? ""));
  }, [activeBets, matchesById, venueTimeZone]);
  const inPlaySessions = useMemo(() => activeBets.filter((b) => b.market === "round"), [activeBets]);
  const inPlayCup = useMemo(() => activeBets.filter((b) => b.market === "cupFuture"), [activeBets]);
  const inPlayCaptains = useMemo(() => activeBets.filter(isCaptainsBet), [activeBets]);
  const inPlayProps = useMemo(
    () =>
      activeBets.filter(
        (b) => b.market === "playerMatchup" || (b.market === "overUnder" && isPlayerOuMetric(b.metric))
      ),
    [activeBets]
  );

  // Bettable events for the Open Bets list. A round/match is bettable until it
  // tees off; the Cup until the tournament starts. These do depend on the clock
  // (via matchHasStarted) — markets close as tee times pass with no data change.
  const roundsById = useMemo<Record<string, RoundDoc>>(
    () => Object.fromEntries(rounds.map((r) => [r.id, r])),
    [rounds]
  );
  const bettableRounds = useMemo(
    () =>
      rounds.filter((r) => {
        const ms = matchesByRound[r.id] ?? [];
        return ms.length > 0 && ms.every((m) => !matchHasStarted(m));
      }),
    [rounds, matchesByRound, matchHasStarted]
  );
  const bettableMatches = useMemo(
    () => allMatches.filter((m) => !matchHasStarted(m)),
    [allMatches, matchHasStarted]
  );

  const ledger = useMemo(() => computeLedger(bets), [bets]);
  const h2h = useMemo(() => headToHead(bets, settlements, player?.id), [bets, settlements, player?.id]);
  const pendingSettlements = useMemo(
    () => selectPendingSettlements(settlements, player?.id),
    [settlements, player?.id]
  );
  const outgoingPendingTo = useMemo(
    () => new Set(pendingSettlements.outgoing.map((s) => s.payeeId)),
    [pendingSettlements]
  );

  // My Bets summary hero: settled P&L + record, plus outstanding tab totals.
  const summary = useMemo(() => {
    const acc = { net: 0, wins: 0, losses: 0, pushes: 0 };
    if (player) {
      for (const b of myBets.settled) {
        const d = settledDelta(b, player.id);
        acc.net += d;
        if (d > 0) acc.wins++;
        else if (d < 0) acc.losses++;
        else acc.pushes++;
      }
    }
    const owedToYou = h2h.reduce((s, r) => (r.net > 0 ? s + r.net : s), 0);
    const youOwe = h2h.reduce((s, r) => (r.net < 0 ? s + Math.abs(r.net) : s), 0);
    return { ...acc, owedToYou, youOwe };
  }, [myBets, h2h, player]);

  // ---- gating ----
  if (!tournament) {
    return (
      <Layout title={BOOK_NAME} showBack>
        <div className="empty-state">
          <div className="empty-state-icon">🎲</div>
          <div className="empty-state-text">No active tournament.</div>
        </div>
      </Layout>
    );
  }
  if (!tournament.sportsbookEnabled) {
    return (
      <Layout title={BOOK_NAME} series={tournament.series} showBack tournamentLogo={tournament.tournamentLogo}>
        <div className="empty-state">
          <div className="empty-state-icon">🎲</div>
          <div className="empty-state-text">{pw("The sportsbook", "Picks")} isn't open for this tournament yet.</div>
        </div>
      </Layout>
    );
  }

  // Hold the spinner until display names are ready so player IDs never flash in.
  // Only gate on the *initial* name fetch (no roster cached yet) — once we have
  // names, a later real-time bet update shouldn't blank the whole page.
  const namesPending = playersLoading && Object.keys(players).length === 0;
  const loading = tdLoading || betsLoading || namesPending;

  /** How many open offers sit on an event — drives the row's "N open" chip. */
  const cupOfferCount = openOffers.filter((b) => b.market === "cupFuture").length;
  const captainsOffers = openOffers.filter(isCaptainsBet);
  const playerPropOffers = openOffers.filter(
    (b) => b.market === "playerMatchup" || (b.market === "overUnder" && isPlayerOuMetric(b.metric))
  );
  const roundOfferCount = (roundId: string) =>
    openOffers.filter((b) => b.market === "round" && b.roundId === roundId).length;
  const matchOfferCount = (matchId: string) => openOffers.filter((b) => b.matchId === matchId).length;

  const activeCount =
    myBets.incomingChallenges.length + myBets.myOpenOffers.length + myBets.active.length;

  // A captains'-match tournament has no rounds, matches or roster yet, so none
  // of the Cup markets mean anything until its own rounds exist. Same predicate
  // routes/Tournament.tsx uses to decide whether to show the Cup sections.
  const showCup = !tournament.hasCaptainsMatch || rounds.length > 0;

  // ---- shared render helpers ----
  /**
   * Head-to-head tile data for a bet, filling `highlightSide`. Team markets put
   * teamA on the left / teamB on the right; over/under markets put Under on the
   * left / Over on the right. The bettor on each side fills in by name.
   */
  const matchupSides = (b: BetDoc, highlightSide: BetSide | null): { teamA: MatchupSide; teamB: MatchupSide } => {
    // The proposer sits on proposerSide; the counterparty (acceptor/target) on the other.
    const counterpartyId = b.acceptorId ?? b.targetId ?? null;
    const contentOn = (key: BetSide): ReactNode => {
      const name = b.proposerSide === key ? playerName(b.proposerId) : counterpartyId ? playerName(counterpartyId) : null;
      return name ? <span className="block truncate">{name}</span> : <span className="text-muted-foreground">Open</span>;
    };
    const tile = (key: BetSide, label: string, color: string): MatchupSide => ({
      label,
      color,
      filled: highlightSide === key,
      content: contentOn(key),
    });

    if (b.market === "overUnder") {
      const line = b.line ?? 0;
      // Player props carry the player's name + a unit ("pts"/"wins"); match-scoped
      // over/unders (holes, margin) read as a bare number.
      const isPlayerProp = isPlayerOuMetric(b.metric);
      const named = (isPlayerProp || b.metric === "captainsRoundsWon") && b.subjectId;
      const prefix = named ? `${lastName(playerName(b.subjectId))} ` : "";
      const unit =
        b.metric === "playerTournamentWins"
          ? " wins"
          : b.metric === "captainsRoundsWon"
            ? " rds"
            : isPlayerProp
              ? " pts"
              : "";
      return {
        teamA: tile("under", `${prefix}Under ${line}${unit}`, UNDER_COLOR),
        teamB: tile("over", `${prefix}Over ${line}${unit}`, OVER_COLOR),
      };
    }
    const labels = sideLabelsForBet(b);
    // Player matchups aren't team-affiliated — use neutral subject colors.
    // Captains' markets use the two team colors, matching the home-page section.
    const colors =
      b.market === "playerMatchup"
        ? { teamA: SUBJECT_A_COLOR, teamB: SUBJECT_B_COLOR }
        : isCaptainsBet(b)
          ? { teamA: captainsColors.teamA, teamB: captainsColors.teamB }
          : { teamA: teamColors.teamA, teamB: teamColors.teamB };
    return {
      teamA: tile("teamA", labels.teamA, colors.teamA),
      teamB: tile("teamB", labels.teamB, colors.teamB),
    };
  };

  const opponentName = (b: BetDoc): string =>
    playerName(player && b.proposerId === player.id ? b.acceptorId : b.proposerId);

  /**
   * Live match tracking for a match bet: a scorecard link plus a status strip
   * (tee time → live score from the bettor's perspective → final result).
   * Returns `{}` for Cup futures or matches we haven't loaded yet.
   */
  const matchTrack = (b: BetDoc): { to?: string; status?: ReactNode } => {
    if (b.market !== "match" || !b.matchId) return {};
    const m = matchesById[b.matchId];
    if (!m) return {};
    const pick = player ? mySide(b, player.id) : null;
    return { to: `/match/${b.matchId}`, status: <MatchTrackLine match={m} pick={pick} /> };
  };

  /** Header label, team-side labels, and open offers for a tapped event's bet sheet. */
  const eventSheetData = (ev: BetEvent): { label: string; sideLabels: { teamA: string; teamB: string }; offers: BetDoc[] } => {
    if (ev.kind === "cup") {
      return { label: "🏆 Cup Winner", sideLabels: teamNames, offers: openOffers.filter((b) => b.market === "cupFuture") };
    }
    if (ev.kind === "round") {
      const r = roundsById[ev.roundId];
      const label = r ? `${r.day ? `Round ${r.day}` : "Round"} · ${formatRoundType(r.format)}` : "Session";
      return {
        label,
        sideLabels: teamNames,
        offers: openOffers.filter((b) => b.market === "round" && b.roundId === ev.roundId),
      };
    }
    const m = matchesById[ev.matchId];
    const sideLabels = { teamA: sideNames(m?.teamAPlayers), teamB: sideNames(m?.teamBPlayers) };
    return {
      label: `${sideLabels.teamA} vs ${sideLabels.teamB}`,
      sideLabels,
      offers: openOffers.filter((b) => b.matchId === ev.matchId),
    };
  };

  /**
   * One market group on the In Play board. Each locked-in bet reuses the My-Bets
   * matchup tile, so both bettors' names show on their side; the viewer's side is
   * highlighted when they're a participant, neutral otherwise. Match bets also
   * get the live scorecard link + pulse via matchTrack.
   *
   * Your own bets are marked in the tile's stake column ("Yours") rather than in
   * a row underneath — this is the longest list on the page, and a whole extra
   * row per card for one word made it scroll far more than it needed to.
   */
  const renderInPlayGroup = (title: string, groupBets: BetDoc[]): ReactNode => {
    return (
      <BetGroup title={title} count={groupBets.length} trailing={<CountTag>{groupBets.length}</CountTag>}>
        {groupBets.map((b) => {
          const highlight = player ? mySide(b, player.id) : null;
          const sides = matchupSides(b, highlight);
          return (
            <BetCard
              key={b.id}
              {...matchTrack(b)}
              live={isBetLive(b)}
              mine={highlight !== null}
              teamA={sides.teamA}
              teamB={sides.teamB}
              amount={b.amount}
            />
          );
        })}
      </BetGroup>
    );
  };

  return (
    <Layout title={BOOK_NAME} series={tournament.series} showBack tournamentLogo={tournament.tournamentLogo}>
      <div className="space-y-6 px-4 py-6">
        {/* Tabs + How-it-works. A segmented control (muted track, raised active
            thumb) rather than three filled pills — quieter, and it reads as one
            control instead of three competing buttons. */}
        <div className="flex items-center gap-2">
          <div className="flex flex-1 rounded-full bg-muted p-1">
            {(
              [
                { id: "markets", label: pw("Open Bets", "Open Picks") },
                { id: "inplay", label: "In Play" },
                { id: "mybets", label: pw("My Bets", "My Picks") },
              ] as { id: Tab; label: string }[]
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                aria-pressed={tab === t.id}
                className={`flex-1 whitespace-nowrap rounded-full px-3 py-2 text-xs font-semibold transition-colors ${
                  tab === t.id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setHowToOpen(true)}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground transition-transform active:scale-95"
            aria-label={pw("How the sportsbook works", "How Picks works")}
            title="How it works"
          >
            <HelpCircle className="h-4 w-4" />
          </button>
        </div>

        {loading ? (
          <LoadingScreen className="min-h-[40vh]" />
        ) : tab === "markets" ? (
          // ========================== OPEN BETS ===========================
          // The markets board, and the reason this tab exists — so it leads.
          // Tap any row to open its focused bet sheet: pick a side, set the
          // stake, post an open offer or challenge a player. The shared ledger
          // (everyone's standings) sits underneath, out of the way.
          <div className="space-y-6">
            {/* Bettable events — a calm, tappable list. Cup + Player Props are open
                until the tournament starts (no rounds/draft needed); sessions and
                matches appear once they exist. Only truly empty once play has begun
                and nothing is left to bet. */}
            {showCup && tournamentStarted && bettableRounds.length === 0 && bettableMatches.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-icon">🎲</div>
                <div className="empty-state-text">
                  No open markets right now — check back before the next round tees off.
                </div>
              </div>
            ) : (
              <>
                {/* Cup + Player Props are both tournament-long markets and both are
                    single rows — one "Futures" card rather than a section apiece. */}
                {showCup && !tournamentStarted && (
                  <BetGroup title="Futures" count={2}>
                    <Card className="overflow-hidden">
                      <ul className="divide-y divide-border/60">
                        <li>
                          <BetEventRow
                            label={<span className="block truncate">Cup Winner</span>}
                            subtitle={`${teamNames.teamA} v ${teamNames.teamB}`}
                            accent={teamColors}
                            openCount={cupOfferCount}
                            onClick={() => setSelectedEvent({ kind: "cup" })}
                          />
                        </li>
                        <li>
                          <BetEventRow
                            label={<span className="block truncate">Player Props</span>}
                            subtitle="Matchups · points & wins O/U"
                            accent={{ teamA: SUBJECT_A_COLOR, teamB: SUBJECT_B_COLOR }}
                            openCount={playerPropOffers.length}
                            onClick={() => setPropSheetOpen(true)}
                          />
                        </li>
                      </ul>
                    </Card>
                  </BetGroup>
                )}

                {captainsMatch && captainsBettingOpen && (
                  <BetGroup title="Captains' Match" count={1}>
                    <Card className="overflow-hidden">
                      <ul className="divide-y divide-border/60">
                        <li>
                          <BetEventRow
                            label={<span className="block truncate">{captainsMatch.name}</span>}
                            subtitle={`${captainsNames.teamA} v ${captainsNames.teamB} · outright, rounds & props`}
                            accent={captainsColors}
                            openCount={captainsOffers.length}
                            onClick={() => setCaptainsSheetOpen(true)}
                          />
                        </li>
                      </ul>
                    </Card>
                  </BetGroup>
                )}

                <BetGroup title="Sessions" count={showCup ? bettableRounds.length : 0}>
                  <Card className="overflow-hidden">
                    <ul className="divide-y divide-border/60">
                      {bettableRounds.map((r) => (
                        <li key={r.id}>
                          <BetEventRow
                            label={
                              <span className="block truncate">
                                {`${r.day ? `Round ${r.day}` : "Round"} winner`}
                              </span>
                            }
                            subtitle={formatRoundType(r.format)}
                            accent={teamColors}
                            openCount={roundOfferCount(r.id)}
                            onClick={() => setSelectedEvent({ kind: "round", roundId: r.id })}
                          />
                        </li>
                      ))}
                    </ul>
                  </Card>
                </BetGroup>

                <BetGroup
                  title="Matches"
                  count={showCup ? bettableMatches.length : 0}
                  trailing={<CountTag>{bettableMatches.length}</CountTag>}
                >
                  <Card className="overflow-hidden">
                    <ul className="divide-y divide-border/60">
                      {bettableMatches.map((m) => {
                        const r = m.roundId ? roundsById[m.roundId] : undefined;
                        return (
                          <li key={m.id}>
                            <BetEventRow
                              label={
                                <>
                                  <span className="block truncate">
                                    {sideLastNames(m.teamAPlayers)} <span className="font-normal text-muted-foreground">vs</span>
                                  </span>
                                  <span className="block truncate">{sideLastNames(m.teamBPlayers)}</span>
                                </>
                              }
                              subtitle={r ? `${r.day ? `Round ${r.day}` : "Round"} · ${formatRoundType(r.format)}` : undefined}
                              accent={teamColors}
                              openCount={matchOfferCount(m.id)}
                              onClick={() => setSelectedEvent({ kind: "match", matchId: m.id })}
                            />
                          </li>
                        );
                      })}
                    </ul>
                  </Card>
                </BetGroup>
              </>
            )}

            {/* Shared ledger — everyone's settled-bet standings. */}
            <section className="space-y-2">
              <SectionLabel>{pw("Money Leaders", "Leaders")}</SectionLabel>
              {ledger.length === 0 ? (
                <p className="px-1 text-xs text-muted-foreground">
                  {pw("No settled bets yet — the ledger fills in as matches finish.", "No settled picks yet — the leaderboard fills in as matches finish.")}
                </p>
              ) : (
                <Card className="overflow-hidden">
                  <ul className="divide-y divide-border/60">
                    {ledger.map((row, i) => {
                      const isMe = !!player && row.playerId === player.id;
                      return (
                        <li
                          key={row.playerId}
                          className={`flex items-center gap-3 px-4 py-3 ${isMe ? "bg-muted/50" : ""}`}
                        >
                          <RankBadge rank={i + 1} />
                          <PlayerAvatar name={playerName(row.playerId)} playerId={row.playerId} size={32} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-semibold text-foreground">{playerName(row.playerId)}</span>
                              {isMe && (
                                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[0.6rem] font-bold uppercase tracking-wide text-muted-foreground">
                                  You
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-muted-foreground">
                              {row.wins}W · {row.losses}L{row.pushes > 0 ? ` · ${row.pushes}P` : ""}
                            </div>
                          </div>
                          <div className={`text-lg font-bold tabular-nums ${row.net > 0 ? "text-emerald-600" : row.net < 0 ? "text-red-600" : "text-muted-foreground"}`}>
                            {money(row.net)}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </Card>
              )}
            </section>
          </div>
        ) : tab === "inplay" ? (
          // ============================ IN PLAY ===============================
          // The public "who's backing whom" board: every locked-in bet across
          // the whole field, grouped by market. A golfer can scan the Matches
          // group to see exactly who bet on — or against — his match.
          <div className="space-y-6">
            {activeBets.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-icon">🤝</div>
                <div className="empty-state-text">
                  {pw("No bets are locked in yet. As soon as someone takes a bet, it shows up here for the whole field to see.", "No picks are locked in yet. As soon as someone takes a pick, it shows up here for the whole field to see.")}
                </div>
              </div>
            ) : (
              <>
                <p className="px-1 text-xs text-muted-foreground">
                  {pw("Every locked-in bet across the field — see who's backing whom. Tap a match to follow it live.", "Every locked-in pick across the field — see who's backing whom. Tap a match to follow it live.")}
                </p>
                {renderInPlayGroup("Matches", inPlayMatches)}
                {renderInPlayGroup("Sessions", inPlaySessions)}
                {renderInPlayGroup("Captains' Match", inPlayCaptains)}
                {renderInPlayGroup("Cup", inPlayCup)}
                {renderInPlayGroup("Player Props", inPlayProps)}
              </>
            )}
          </div>
        ) : (
          // ============== MY BETS (your tab + active/completed) ===============
          <div className="space-y-6">
            {/* Summary hero: settled net + record + outstanding tab totals */}
            {player && (myBets.settled.length > 0 || h2h.length > 0) && (
              <BetSummaryCard
                net={summary.net}
                wins={summary.wins}
                losses={summary.losses}
                pushes={summary.pushes}
                owedToYou={summary.owedToYou}
                youOwe={summary.youOwe}
              />
            )}

            {/* Your tab: head-to-head balances + settle-up */}
            {player && !PICKS_MODE &&
              (h2h.length > 0 ||
                pendingSettlements.incoming.length > 0 ||
                pendingSettlements.outgoing.length > 0) && (
                <section className="space-y-2">
                  <SectionLabel>Your tab</SectionLabel>
                  <Card className="space-y-3 p-4">
                    {h2h.length > 0 && (
                      <ul className="space-y-2">
                        {h2h.map((row) => {
                          const owe = row.net < 0;
                          return (
                            <li key={row.otherId} className="flex items-center justify-between gap-2 text-sm">
                              <span className="min-w-0 truncate text-foreground">
                                {row.net > 0 ? `${playerName(row.otherId)} owes you` : `You owe ${playerName(row.otherId)}`}
                              </span>
                              <span className="flex shrink-0 items-center gap-2">
                                <span className={`font-bold tabular-nums ${row.net > 0 ? "text-emerald-600" : "text-red-600"}`}>
                                  {money(Math.abs(row.net))}
                                </span>
                                {owe && !outgoingPendingTo.has(row.otherId) && (
                                  <Button
                                    size="sm"
                                    onClick={() =>
                                      confirmThen({
                                        title: "Settle up?",
                                        body: `Mark $${Math.abs(row.net)} as paid to ${playerName(row.otherId)}? They'll confirm they received it, then it clears from your tab.`,
                                        confirmLabel: "Mark paid",
                                        run: () =>
                                          betsApi.recordSettlement({
                                            tournamentId: tournament.id,
                                            payeeId: row.otherId,
                                            amount: Math.abs(row.net),
                                          }),
                                        success: "Marked paid — waiting on them to confirm.",
                                      })
                                    }
                                  >
                                    Settle up
                                  </Button>
                                )}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    {/* Incoming: someone says they paid you — confirm or dispute */}
                    {pendingSettlements.incoming.map((s) => (
                      <div
                        key={s.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm ring-1 ring-amber-200"
                      >
                        <span className="min-w-0 truncate text-amber-900">
                          {playerName(s.payerId)} paid you <span className="font-bold">${s.amount}</span>
                        </span>
                        <span className="flex shrink-0 gap-2">
                          <Button
                            size="sm"
                            disabled={actionBusy}
                            onClick={() =>
                              runAction(() => betsApi.confirmSettlement({ settlementId: s.id }), "Confirmed — tab updated.")
                            }
                          >
                            Confirm
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              confirmThen({
                                title: "Dispute this payment?",
                                body: `Reject ${playerName(s.payerId)}'s record of paying you $${s.amount}? Use this if you didn't receive it.`,
                                confirmLabel: "Dispute",
                                run: () => betsApi.cancelSettlement({ settlementId: s.id }),
                                success: "Payment record removed.",
                              })
                            }
                          >
                            Dispute
                          </Button>
                        </span>
                      </div>
                    ))}

                    {/* Outgoing: you recorded a payment — awaiting their confirm */}
                    {pendingSettlements.outgoing.map((s) => (
                      <div
                        key={s.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2 text-sm"
                      >
                        <span className="min-w-0 truncate text-muted-foreground">
                          You paid {playerName(s.payeeId)} <span className="font-bold">${s.amount}</span> · awaiting confirm
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            confirmThen({
                              title: "Cancel this record?",
                              body: `Remove your record of paying ${playerName(s.payeeId)} $${s.amount}?`,
                              confirmLabel: "Remove",
                              run: () => betsApi.cancelSettlement({ settlementId: s.id }),
                              success: "Payment record removed.",
                            })
                          }
                        >
                          Cancel
                        </Button>
                      </div>
                    ))}
                  </Card>
                </section>
              )}

            {/* Personal bets (login required) */}
            {!player ? (
              <div className="empty-state">
                <div className="empty-state-icon">🔒</div>
                <div className="empty-state-text">
                  <Link to="/login" className="font-semibold text-blue-600 underline">
                    Log in
                  </Link>{" "}
                  {pw("to place and track your bets.", "to make and track your picks.")}
                </div>
              </div>
            ) : (
              <>
                <BetGroup title="Incoming challenges" count={myBets.incomingChallenges.length}>
                  {myBets.incomingChallenges.map((b) => {
                    const sides = matchupSides(b, b.proposerSide);
                    return (
                      <BetCard key={b.id} {...matchTrack(b)} teamA={sides.teamA} teamB={sides.teamB} amount={b.amount}>
                        <span className="min-w-0 truncate text-xs font-semibold text-muted-foreground">
                          {playerName(b.proposerId)} challenges you
                        </span>
                        <span className="flex shrink-0 gap-2">
                          <Button
                            size="sm"
                            disabled={actionBusy}
                            onClick={() => runAction(() => betsApi.acceptBet({ betId: b.id }), pw("Bet accepted and locked in!", "Pick accepted and locked in!"))}
                          >
                            Accept
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={actionBusy}
                            onClick={() => runAction(() => betsApi.declineBet({ betId: b.id }), "Challenge declined.")}
                          >
                            Decline
                          </Button>
                        </span>
                      </BetCard>
                    );
                  })}
                </BetGroup>

                <BetGroup title="Your open offers" count={myBets.myOpenOffers.length}>
                  {myBets.myOpenOffers.map((b) => {
                    const sides = matchupSides(b, b.proposerSide);
                    return (
                      <BetCard key={b.id} {...matchTrack(b)} teamA={sides.teamA} teamB={sides.teamB} amount={b.amount}>
                        <span className="min-w-0 truncate text-xs font-semibold text-muted-foreground">
                          {b.kind === "challenge" ? `Challenge to ${playerName(b.targetId)}` : "Open to anyone"}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          className="shrink-0"
                          onClick={() =>
                            confirmThen({
                              title: "Cancel this offer?",
                              body: `This removes your ${stake(b.amount)} offer from the board. No one has taken it yet.`,
                              confirmLabel: "Cancel offer",
                              run: () => betsApi.cancelBet({ betId: b.id }),
                              success: "Offer cancelled.",
                            })
                          }
                        >
                          Cancel
                        </Button>
                      </BetCard>
                    );
                  })}
                </BetGroup>

                <BetGroup title="Locked in" count={myBets.active.length}>
                  {myBets.active.map((b) => {
                    const sides = matchupSides(b, mySide(b, player.id));
                    const cancellable = canCancelLocked(b);
                    return (
                      <BetCard key={b.id} {...matchTrack(b)} live={isBetLive(b)} teamA={sides.teamA} teamB={sides.teamB} amount={b.amount}>
                        <span className="flex min-w-0 flex-col items-start gap-0.5">
                          <StatusPill tone="emerald">Locked in</StatusPill>
                          {cancellable && (
                            <span className="text-xs text-muted-foreground">
                              Either player can cancel until the match starts.
                            </span>
                          )}
                        </span>
                        {cancellable && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="shrink-0"
                            onClick={() =>
                              confirmThen({
                                title: pw("Cancel this bet?", "Cancel this pick?"),
                                body: `This calls off your locked-in ${stake(b.amount)} ${pw("bet", "pick")} with ${opponentName(b)}. Neither of you wins or loses. This can't be undone once the match starts.`,
                                confirmLabel: pw("Cancel bet", "Cancel pick"),
                                run: () => betsApi.cancelBet({ betId: b.id }),
                                success: pw("Bet cancelled.", "Pick cancelled."),
                              })
                            }
                          >
                            Cancel
                          </Button>
                        )}
                      </BetCard>
                    );
                  })}
                </BetGroup>

                {activeCount === 0 && (
                  <p className="px-1 text-xs text-muted-foreground">
                    {pw("No active bets — find some action in Open Bets.", "No active picks — find some in Open Picks.")}
                  </p>
                )}

                <section className="space-y-2">
                  <SectionLabel
                    trailing={
                      myBets.settled.length > 0 ? (
                        <NetBadge net={myBets.settled.reduce((sum, b) => sum + settledDelta(b, player.id), 0)} />
                      ) : undefined
                    }
                  >
                    Completed
                  </SectionLabel>
                  {myBets.settled.length === 0 ? (
                    <p className="px-1 text-xs text-muted-foreground">{pw("No completed bets yet.", "No completed picks yet.")}</p>
                  ) : (
                    <div className="space-y-3">
                      {myBets.settled.map((b) => {
                        const delta = settledDelta(b, player.id);
                        const sides = matchupSides(b, mySide(b, player.id));
                        return (
                          <BetCard key={b.id} {...matchTrack(b)} teamA={sides.teamA} teamB={sides.teamB} amount={b.amount}>
                            <StatusPill tone={delta > 0 ? "emerald" : delta < 0 ? "red" : "slate"}>
                              {delta > 0 ? "Won" : delta < 0 ? "Lost" : "Push"}
                            </StatusPill>
                            <span
                              className={`text-sm font-bold tabular-nums ${
                                delta > 0 ? "text-emerald-600" : delta < 0 ? "text-red-600" : "text-muted-foreground"
                              }`}
                            >
                              {delta === 0 ? "Push" : money(delta)}
                            </span>
                          </BetCard>
                        );
                      })}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        )}
      </div>

      {/* How-it-works guide: mechanics + the full list of markets. */}
      <SportsbookHowTo
        isOpen={howToOpen}
        onClose={() => setHowToOpen(false)}
        hasCaptainsMatch={!!captainsMatch}
      />

      {confirmState && (
        <ConfirmDialog
          isOpen
          danger
          busy={confirmBusy}
          title={confirmState.title}
          confirmLabel={confirmState.confirmLabel}
          cancelLabel="Keep it"
          onConfirm={async () => {
            setConfirmBusy(true);
            await runAction(confirmState.run, confirmState.success);
            setConfirmBusy(false);
            setConfirmState(null);
          }}
          onCancel={() => setConfirmState(null)}
        >
          {confirmState.body}
        </ConfirmDialog>
      )}

      {/* Focused bet sheet for the tapped event (match winner / holes O/U, session, or cup). */}
      {selectedEvent &&
        (() => {
          const d = eventSheetData(selectedEvent);
          const key =
            selectedEvent.kind === "match"
              ? `m-${selectedEvent.matchId}`
              : selectedEvent.kind === "round"
                ? `r-${selectedEvent.roundId}`
                : "cup";
          return (
            <BetSheet
              key={key}
              isOpen
              onClose={() => setSelectedEvent(null)}
              tournamentId={tournament.id}
              event={selectedEvent}
              label={d.label}
              sideLabels={d.sideLabels}
              teamTags={teamNames}
              teamColors={teamColors}
              openOffers={d.offers}
              loggedIn={!!player}
              meId={player?.id}
              rosterOptions={rosterOptions}
              bettorName={playerName}
              onTake={(b) => runAction(() => betsApi.acceptBet({ betId: b.id }), pw("Bet taken and locked in!", "Pick taken and locked in!"))}
            />
          );
        })()}

      {/* Captains' match sheet (outright, per-round, and the two season O/Us). */}
      {captainsSheetOpen && captainsMatch && (
        <CaptainsBetSheet
          isOpen
          onClose={() => setCaptainsSheetOpen(false)}
          tournamentId={tournament.id}
          label={captainsMatch.name}
          sideLabels={captainsNames}
          sideColors={captainsColors}
          playerAId={captainsMatch.playerAId}
          playerBId={captainsMatch.playerBId}
          bettableRounds={captainsBettableRounds}
          openOffers={captainsOffers}
          loggedIn={!!player}
          meId={player?.id}
          rosterOptions={propSubjectOptions}
          bettorName={playerName}
          onTake={(b) => runAction(() => betsApi.acceptBet({ betId: b.id }), pw("Bet taken and locked in!", "Pick taken and locked in!"))}
        />
      )}

      {/* Tournament-long player props sheet (matchups + player point O/Us). */}
      {propSheetOpen && (
        <PlayerPropSheet
          isOpen
          onClose={() => setPropSheetOpen(false)}
          tournamentId={tournament.id}
          openOffers={playerPropOffers}
          loggedIn={!!player}
          meId={player?.id}
          rosterOptions={propSubjectOptions}
          bettorName={playerName}
          onTake={(b) => runAction(() => betsApi.acceptBet({ betId: b.id }), pw("Bet taken and locked in!", "Pick taken and locked in!"))}
        />
      )}
    </Layout>
  );
}

// ============================================================================
// SMALL PRESENTATIONAL HELPERS
// ============================================================================

/**
 * A titled group of bets. Renders nothing when empty, so callers can list every
 * group unconditionally and let the page shrink to what's actually there.
 *
 * Deliberately always-expanded: these groups are short and the whole point of
 * the page is seeing what's on offer. Collapsing them behind disclosure headers
 * only added chrome and hid the content.
 */
function BetGroup({
  title,
  count,
  trailing,
  children,
}: {
  title: string;
  count: number;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <section className="space-y-2">
      <SectionLabel trailing={trailing}>{title}</SectionLabel>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

/** A muted count beside a section label, for groups long enough that the size matters. */
function CountTag({ children }: { children: ReactNode }) {
  return <span className="text-xs font-semibold tabular-nums text-muted-foreground">{children}</span>;
}

/**
 * A bet entry: the head-to-head matchup tile, plus a status/action row beneath
 * it. The card supplies the only border — the matchup renders `bare` inside it
 * rather than drawing a second box of its own.
 *
 * For match bets, `status` shows live scoring inside the tile and `to` makes the
 * tile tap through to the match scorecard. Actions live in `children`, outside
 * the link, so they never trip navigation.
 */
function BetCard({
  teamA,
  teamB,
  amount,
  to,
  status,
  live,
  mine,
  children,
}: {
  teamA: MatchupSide;
  teamB: MatchupSide;
  amount: number;
  to?: string;
  status?: ReactNode;
  /** When the underlying match is in progress, give the card a soft pulse. */
  live?: boolean;
  /** Mark the stake column as the viewer's own bet (see BetMatchup). */
  mine?: boolean;
  /** Status + action row; laid out as a single justify-between line. */
  children?: ReactNode;
}) {
  const matchup = <BetMatchup bare mine={mine} teamA={teamA} teamB={teamB} amount={amount} footer={status} />;
  return (
    <Card className={`overflow-hidden ${live ? "animate-soft-pulse" : ""}`}>
      {to ? (
        <ViewTransitionLink to={to} className="block active:opacity-80">
          {matchup}
        </ViewTransitionLink>
      ) : (
        matchup
      )}
      {children && (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-2">
          {children}
        </div>
      )}
    </Card>
  );
}

/**
 * The live-tracking strip inside a match bet's tile. Reads from the bettor's
 * perspective (`pick`): tee time before the off, "You're 2 up · Thru 5" while
 * live (green when ahead, red when behind), and the final result when closed.
 * A chevron signals the tile taps through to the scorecard.
 */
// Memoized: a pure function of {match, pick}. The Sportsbook re-renders every 30s
// (the `nowMs` tick) and on any bet change; without memo each render re-runs the
// string interpolation + formatTeeTime() for every match bet. Match references are
// stable between snapshots (see `matchesById`) and `pick` is a primitive, so this
// bails out unless the underlying match actually changed.
const MatchTrackLine = memo(function MatchTrackLine({ match, pick }: { match: MatchDoc; pick: BetSide | null }) {
  const st = match.status;
  const thru = st?.thru ?? 0;
  const closed = st?.closed === true;
  const leader = st?.leader ?? null;
  const margin = st?.margin ?? 0;

  let dot: ReactNode = null;
  let text: string;
  let tone: "win" | "lose" | "neutral" = "neutral";

  if (closed) {
    const winner = match.result?.winner ?? leader ?? "AS";
    if (winner === "AS" || !leader) {
      text = "Halved · Final";
    } else {
      const marginText = thru >= 18 ? `${margin} UP` : `${margin}&${18 - thru}`;
      if (pick) {
        const won = winner === pick;
        text = `${won ? "Won" : "Lost"} ${marginText} · Final`;
        tone = won ? "win" : "lose";
      } else {
        text = `${marginText} · Final`;
      }
    }
  } else if (thru > 0) {
    // Live — a pulsing dot plus the score from the bettor's point of view.
    dot = <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-red-500" />;
    if (!leader) {
      text = `All square · Thru ${thru}`;
    } else if (pick) {
      const up = leader === pick;
      text = `You're ${margin} ${up ? "up" : "down"} · Thru ${thru}`;
      tone = up ? "win" : "lose";
    } else {
      text = `${margin} up · Thru ${thru}`;
    }
  } else {
    const tee = formatTeeTime(match.teeTime);
    text = tee ? `Tees off ${tee}` : "Not started";
  }

  const toneClass =
    tone === "win" ? "text-emerald-600" : tone === "lose" ? "text-red-600" : "text-muted-foreground";

  return (
    <div className="flex items-center justify-between gap-2">
      <span className={`flex min-w-0 items-center gap-1.5 ${toneClass}`}>
        {dot}
        <span className="truncate">{text}</span>
      </span>
      <span className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
        <span className="text-[0.6rem] uppercase tracking-wide">Scorecard</span>
        <ChevronRight className="h-3.5 w-3.5" />
      </span>
    </div>
  );
});

/** Leaderboard rank chip — medal colors for the top 3, neutral circle otherwise. */
function RankBadge({ rank }: { rank: number }) {
  const medal: Record<number, string> = {
    1: "bg-amber-100 text-amber-700 ring-1 ring-amber-300",
    2: "bg-muted text-muted-foreground ring-1 ring-border",
    3: "bg-orange-100 text-orange-700 ring-1 ring-orange-300",
  };
  return (
    <span
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
        medal[rank] ?? "bg-muted text-muted-foreground"
      }`}
    >
      {rank}
    </span>
  );
}

/** A small status pill with a semantic tone, for a bet's lifecycle state. */
function StatusPill({ tone, children }: { tone: "amber" | "emerald" | "red" | "slate"; children: ReactNode }) {
  const cls = {
    amber: "bg-amber-100 text-amber-700",
    emerald: "bg-emerald-100 text-emerald-700",
    red: "bg-red-100 text-red-700",
    slate: "bg-muted text-muted-foreground",
  }[tone];
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[0.6rem] font-bold uppercase tracking-wide ${cls}`}>
      {children}
    </span>
  );
}

function NetBadge({ net }: { net: number }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs font-bold tabular-nums ${
        net > 0 ? "bg-emerald-100 text-emerald-700" : net < 0 ? "bg-red-100 text-red-700" : "bg-muted text-muted-foreground"
      }`}
    >
      {stake(net)}
    </span>
  );
}
