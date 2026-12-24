import OfflineImage from "./OfflineImage";
import { getTournamentWinner } from "../utils";
import { RESULT_APPEALS } from "../constants";
import type { TournamentDoc } from "../types";

interface ChampionBannerProps {
  tournament: TournamentDoc;
  teamAConfirmed: number;
  teamBConfirmed: number;
  totalPointsAvailable: number;
}

/**
 * Champions banner shown once a tournament is decided. A winner is declared when
 * either:
 *   - a team has clinched on points (confirmed >= points-to-win, i.e. a majority
 *     that the other team can no longer catch), or
 *   - the tournament finished tied after regulation and the admin designated a
 *     winner via `tournament.tiebreakerWinner` (Admin → Tournament Settings).
 *
 * Renders nothing while the tournament is still undecided or ended in an
 * unbroken tie, so it's safe to drop in unconditionally — including on the live
 * home view, where it only appears after the cup is actually won.
 */
export default function ChampionBanner({
  tournament,
  teamAConfirmed,
  teamBConfirmed,
  totalPointsAvailable,
}: ChampionBannerProps) {
  const winner = getTournamentWinner(
    tournament.tiebreakerWinner,
    teamAConfirmed,
    teamBConfirmed,
    totalPointsAvailable,
  );

  if (!winner) return null;
  const { winnerKey, viaTiebreaker } = winner;

  const team = winnerKey === "teamA" ? tournament.teamA : tournament.teamB;
  const fallbackColor = winnerKey === "teamA" ? "var(--team-a-default)" : "var(--team-b-default)";
  const color = team?.color || fallbackColor;
  const name = team?.name || (winnerKey === "teamA" ? "Team A" : "Team B");
  const tournamentAppeal = RESULT_APPEALS[tournament.id];
  const appeal = tournamentAppeal?.team === winnerKey ? tournamentAppeal : undefined;
  const label = viaTiebreaker ? "🏆 Tiebreaker Champions" : "🏆 Champions";

  return (
    <div className="flex items-center justify-center gap-3 rounded-2xl border border-amber-200 bg-gradient-to-r from-amber-50 via-white to-amber-50 px-4 py-3 shadow-sm">
      <OfflineImage
        src={team?.logo}
        alt={name}
        fallbackIcon="🏆"
        style={{ width: 44, height: 44, objectFit: "contain" }}
      />
      <div className="text-left">
        <div className="text-[0.6rem] font-semibold uppercase tracking-[0.2em] text-amber-700">
          {label}
        </div>
        <div className="text-lg font-bold leading-tight" style={{ color }}>
          {name}{appeal && "*"}
        </div>
        {appeal && <div className="text-xs italic text-slate-600">* {appeal.note}</div>}
      </div>
    </div>
  );
}
