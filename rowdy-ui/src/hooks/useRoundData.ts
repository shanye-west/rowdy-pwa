import { useEffect, useMemo, useState, useRef } from "react";
import { collection, doc, query, where, onSnapshot, type DocumentData, type QuerySnapshot } from "firebase/firestore";
import { db } from "../firebase";
import type { RoundDoc, TournamentDoc, MatchDoc, PlayerDoc, CourseDoc } from "../types";
import { ensureTournamentTeamColors } from "../utils/teamColors";
import { useTournamentContextOptional, usePlayers } from "../contexts/TournamentContext";
import { getDocCacheFirst, getDocsCacheFirst } from "../utils/firestoreReads";
import { useResolvedLoading } from "./useResolvedLoading";

interface UseRoundDataResult {
  loading: boolean;
  error: string | null;
  round: RoundDoc | null;
  tournament: TournamentDoc | null;
  course: CourseDoc | null;
  matches: MatchDoc[];
  players: Record<string, PlayerDoc>;
  stats: {
    finalTeamA: number;
    finalTeamB: number;
    projectedTeamA: number;
    projectedTeamB: number;
  };
}

/**
 * Hook to fetch all data for a single round view.
 * Handles cascading subscriptions: round → tournament/course → matches → players
 */
export function useRoundData(roundId: string | undefined): UseRoundDataResult {
  const [rawLoading, setRawLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  
  const [round, setRound] = useState<RoundDoc | null>(null);
  
  // Try to get tournament from shared context
  const tournamentContext = useTournamentContextOptional();
  
  const [localTournament, setLocalTournament] = useState<TournamentDoc | null>(null);
  const [course, setCourse] = useState<CourseDoc | null>(null);
  const [matches, setMatches] = useState<MatchDoc[]>([]);

  // Cache refs to avoid re-fetching
  const fetchedCourseIdRef = useRef<string | undefined>(undefined);

  // Track loading states for coordinated display
  const [roundLoaded, setRoundLoaded] = useState(false);
  const [tournamentLoaded, setTournamentLoaded] = useState(false);
  const [matchesLoaded, setMatchesLoaded] = useState(false);

  // 1) Subscribe to round document
  useEffect(() => {
    if (!roundId) {
      setRawLoading(false);
      setError("Round ID is missing.");
      return;
    }

    setRawLoading(true);
    setError(null);
    setRoundLoaded(false);
    setTournamentLoaded(false);
    setMatchesLoaded(false);
    // Clear stale data from previous round
    setRound(null);
    setMatches([]);
    setCourse(null);

    const unsub = onSnapshot(
      doc(db, "rounds", roundId),
      (snap) => {
        if (!snap.exists()) {
          setError("Round not found.");
          setRound(null);
        } else {
          setRound({ id: snap.id, ...snap.data() } as RoundDoc);
        }
        setRoundLoaded(true);
      },
      (err) => {
        console.error("Round subscription error:", err);
        setError("Unable to load round data.");
        setRoundLoaded(true);
      }
    );
    return () => unsub();
  }, [roundId]);

  // 2) Get tournament from context cache or fetch once
  useEffect(() => {
    if (!round?.tournamentId) {
      setLocalTournament(null);
      setTournamentLoaded(true);
      return;
    }

    const tournamentId = round.tournamentId;

    // Check if context has this tournament as the main tournament
    if (tournamentContext?.tournament?.id === tournamentId) {
      setLocalTournament(tournamentContext.tournament);
      setTournamentLoaded(true);
      return;
    }

    // Check if it's in the context cache
    const cachedTournament = tournamentContext?.getTournamentById(tournamentId);
    if (cachedTournament) {
      setLocalTournament(cachedTournament);
      setTournamentLoaded(true);
      return;
    }

    // Not in cache - fetch it and add to cache
    let cancelled = false;
    async function fetchTournament() {
      try {
        // Cache-first: this branch only runs for a tournament not already in the
        // shared context (historical/non-active), which is static for the session.
        const snap = await getDocCacheFirst(doc(db, "tournaments", tournamentId));
        if (cancelled) return;
        if (snap.exists()) {
          const tournament = ensureTournamentTeamColors({ id: snap.id, ...snap.data() } as TournamentDoc);
          setLocalTournament(tournament);
          // Add to context cache for future use
          if (tournament) {
            tournamentContext?.addTournament(tournament);
          }
        } else {
          setLocalTournament(null);
        }
        setTournamentLoaded(true);
      } catch (err) {
        console.error("Tournament fetch error:", err);
        setLocalTournament(null);
        setTournamentLoaded(true);
      }
    }
    fetchTournament();

    return () => { cancelled = true; };
  }, [round?.tournamentId, tournamentContext?.tournament]);

  // 3) Fetch course once (courses don't change during session)
  useEffect(() => {
    if (!round?.courseId) {
      setCourse(null);
      return;
    }

    // Skip if already fetched this course
    if (fetchedCourseIdRef.current === round.courseId && course?.id === round.courseId) {
      return;
    }

    // Check context cache first
    if (tournamentContext?.courses[round.courseId]) {
      const cachedCourse = tournamentContext.courses[round.courseId];
      setCourse(cachedCourse);
      fetchedCourseIdRef.current = round.courseId;
      return;
    }

    let cancelled = false;
    const courseIdToFetch = round.courseId;
    async function fetchCourse() {
      try {
        // Courses are static during a tournament — cache-first.
        const snap = await getDocCacheFirst(doc(db, "courses", courseIdToFetch));
        if (cancelled) return;
        if (snap.exists()) {
          const courseData = { id: snap.id, ...snap.data() } as CourseDoc;
          setCourse(courseData);
          fetchedCourseIdRef.current = courseIdToFetch;
          // Add to context cache if available
          tournamentContext?.addCourse(courseData);
        }
      } catch (err) {
        console.error("Course fetch error:", err);
      }
    }
    fetchCourse();

    return () => { cancelled = true; };
  }, [round?.courseId, tournamentContext?.courses]);

  // 4) Subscribe to matches for this round (optimized for locked rounds)
  // Locked rounds use one-time batch read; active rounds use real-time subscription
  useEffect(() => {
    if (!roundId || !round) return;

    let unsub: (() => void) | undefined;
    let cancelled = false;

    // No matches yet (pre-draft): the server-maintained matchIds list says so,
    // and querying anyway costs a read and waits on the server — Firestore
    // won't serve an empty result from cache while online. Seeding the first
    // match updates the round doc, which re-runs this effect.
    if (Array.isArray(round.matchIds) && round.matchIds.length === 0) {
      setMatches([]);
      setMatchesLoaded(true);
      return;
    }
    
    // If round is locked, use one-time batch read (static data)
    if (round.locked) {
      const applySnap = (snap: QuerySnapshot<DocumentData>) => {
        if (cancelled) return;
        const ms = snap.docs
          .map(d => ({ id: d.id, ...d.data() } as MatchDoc))
          .sort((a, b) => (a.matchNumber ?? 0) - (b.matchNumber ?? 0) || a.id.localeCompare(b.id));
        setMatches(ms);
        setMatchesLoaded(true);
      };
      const fetchStaticMatches = async () => {
        try {
          // Locked round: paint the cached copy instantly, then revalidate once
          // from the server (stale-while-revalidate). A locked round isn't
          // necessarily finished — e.g. a pre-round lock — so an admin edit like
          // a tee-time change must still reach devices that cached it earlier.
          const snap = await getDocsCacheFirst(
            query(collection(db, "matches"), where("roundId", "==", roundId)),
            applySnap
          );
          applySnap(snap);
        } catch (err) {
          console.error("Matches fetch error:", err);
          if (!cancelled) setMatchesLoaded(true);
        }
      };
      fetchStaticMatches();
      return () => { cancelled = true; };
    }
    
    // Real-time subscription for active/unlocked rounds
    unsub = onSnapshot(
      query(collection(db, "matches"), where("roundId", "==", roundId)),
      (snap) => {
        const ms = snap.docs
          .map(d => ({ id: d.id, ...d.data() } as MatchDoc))
          .sort((a, b) => (a.matchNumber ?? 0) - (b.matchNumber ?? 0) || a.id.localeCompare(b.id));
        setMatches(ms);
        setMatchesLoaded(true);
      },
      (err) => {
        console.error("Matches subscription error:", err);
        setMatchesLoaded(true);
      }
    );
    return () => unsub?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundId, round?.locked, Array.isArray(round?.matchIds) && round.matchIds.length === 0]);

  // 5) Resolve player docs for the round's matches from the shared cache. These
  // overlap the tournament roster, so they're usually already warmed (no read).
  const roundPlayerIds = useMemo(() => {
    const ids = new Set<string>();
    matches.forEach((m) => {
      m.teamAPlayers?.forEach((p) => p.playerId && ids.add(p.playerId));
      m.teamBPlayers?.forEach((p) => p.playerId && ids.add(p.playerId));
    });
    return Array.from(ids);
  }, [matches]);
  const { players, loaded: playersResolved } = usePlayers(roundPlayerIds);
  // Wait for the match list before declaring players ready for the coordinated loader.
  const playersLoaded = matchesLoaded && playersResolved;

  // Coordinated loading state - wait for round, tournament, matches, and players
  useEffect(() => {
    const allLoaded = roundLoaded && tournamentLoaded && matchesLoaded && playersLoaded;
    setRawLoading(!allLoaded);
  }, [roundLoaded, tournamentLoaded, matchesLoaded, playersLoaded]);

  // Backstop a wedged secondary read so the round page can't spin forever once
  // the round itself is in hand — render cached/partial data after the timeout.
  const loading = useResolvedLoading(rawLoading, round !== null);

  // Compute round stats
  const stats = useMemo(() => {
    let finalTeamA = 0, finalTeamB = 0, projectedTeamA = 0, projectedTeamB = 0;
    const pv = round?.pointsValue ?? 1;
    
    for (const m of matches) {
      const w = m.result?.winner;
      const ptsA = w === "teamA" ? pv : w === "AS" ? pv / 2 : 0;
      const ptsB = w === "teamB" ? pv : w === "AS" ? pv / 2 : 0;
      const isClosed = m.status?.closed === true;
      const isStarted = (m.status?.thru ?? 0) > 0;

      if (isClosed) {
        finalTeamA += ptsA;
        finalTeamB += ptsB;
      } else if (isStarted) {
        projectedTeamA += ptsA;
        projectedTeamB += ptsB;
      }
    }
    
    return { finalTeamA, finalTeamB, projectedTeamA, projectedTeamB };
  }, [matches, round]);

  // Use tournament from context if available (prioritize context for consistency)
  const tournament = useMemo(() => {
    // If context has the tournament we need, use it
    const contextTournament = tournamentContext?.tournament;
    if (contextTournament?.id === round?.tournamentId) {
      return contextTournament;
    }
    // Otherwise use the local fetch result
    return localTournament;
  }, [tournamentContext?.tournament, round?.tournamentId, localTournament]);

  return {
    loading,
    error,
    round,
    tournament: tournament || null,
    course,
    matches,
    players,
    stats,
  };
}
