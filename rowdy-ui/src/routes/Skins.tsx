import { memo, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Crown,
  ListChecks,
  Target,
  Trophy,
} from "lucide-react";
import { useSkinsData } from "../hooks/useSkinsData";
import type { SkinType } from "../hooks/useSkinsData";
import { useAuth } from "../contexts/AuthContext";
import { toFirstNameLastInitial } from "../utils/playerHelpers";
import { formatTeeTime, toDateOrNull } from "../utils";
import { scoreLabel } from "../utils/scoreLabel";
import Layout from "../components/Layout";
import LoadingScreen from "../components/LoadingScreen";
import LastUpdated from "../components/LastUpdated";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { cn } from "../lib/utils";
import { prize, pw } from "../native/picks";

function SkinsComponent() {
  const { roundId } = useParams();
  const { user } = useAuth();
  // Logged-out (public) viewers see "First L." instead of full last names.
  const showName = (n: string) => (user ? n : toFirstNameLastInitial(n));
  const {
    loading,
    error,
    round,
    tournament,
    skinsEnabled,
    holeSkinsData,
    playerTotals,
  } = useSkinsData(roundId);

  const [selectedTab, setSelectedTab] = useState<SkinType>("gross");
  const [expandedHole, setExpandedHole] = useState<number | null>(null);

  const tName = tournament?.name || "Skins Game";
  const tSeries = tournament?.series;
  const tLogo = tournament?.tournamentLogo;

  const hasGross = (round?.skinsGrossPot ?? 0) > 0;
  const hasNet = (round?.skinsNetPot ?? 0) > 0;
  const skinModeLabel = hasGross && hasNet ? "Gross + Net" : hasGross ? "Gross" : "Net";

  useEffect(() => {
    if (!round) return;
    if (hasNet && !hasGross) {
      setSelectedTab("net");
    } else if (hasGross && !hasNet) {
      setSelectedTab("gross");
    }
  }, [round, hasGross, hasNet]);

  if (loading) {
    return (
      <Layout title="Loading..." showBack series={tSeries} tournamentLogo={tLogo}>
        <LoadingScreen className="min-h-[60vh]" />
      </Layout>
    );
  }

  if (error) {
    return (
      <Layout title="Skins" showBack series={tSeries} tournamentLogo={tLogo}>
        <div className="px-4 py-10">
          <Card className="mx-auto max-w-md border-red-200 bg-red-50/70">
            <CardContent className="py-6 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-red-100 text-red-600">
                <AlertTriangle className="h-6 w-6" />
              </div>
              <div className="text-sm font-semibold text-red-700">Unable to load skins</div>
              <div className="mt-1 text-sm text-red-600">{error}</div>
            </CardContent>
          </Card>
        </div>
      </Layout>
    );
  }

  if (!round || !skinsEnabled) {
    if (!round) {
      return (
        <Layout title="Skins" showBack series={tSeries} tournamentLogo={tLogo}>
          <div className="px-4 py-10">
            <Card className="mx-auto max-w-md border-border/80 bg-card/90 text-center">
              <CardContent className="py-8">
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  <Target className="h-6 w-6" />
                </div>
                <div className="text-lg font-semibold text-foreground">Round not found</div>
                <div className="mt-1 text-sm text-muted-foreground">
                  This round is not available right now.
                </div>
                <Button asChild className="mt-4">
                  <Link to="/">Go Home</Link>
                </Button>
              </CardContent>
            </Card>
          </div>
        </Layout>
      );
    }

    return (
      <Layout title="Skins" showBack series={tSeries} tournamentLogo={tLogo}>
        <div className="px-4 py-10">
          <Card className="mx-auto max-w-md border-border/80 bg-card/90 text-center">
            <CardContent className="py-8">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <Target className="h-6 w-6" />
              </div>
              <div className="text-lg font-semibold text-foreground">Skins not configured</div>
              <div className="mt-1 text-sm text-muted-foreground">
                No skins game has been set for this round.
              </div>
            </CardContent>
          </Card>
        </div>
      </Layout>
    );
  }

  const leaderboard = playerTotals
    .filter((player) => (selectedTab === "gross" ? player.grossSkinsWon > 0 : player.netSkinsWon > 0))
    .sort((a, b) => {
      if (selectedTab === "gross") {
        return b.grossSkinsWon - a.grossSkinsWon || b.grossEarnings - a.grossEarnings;
      }
      return b.netSkinsWon - a.netSkinsWon || b.netEarnings - a.netEarnings;
    });

  const totalPot =
    selectedTab === "gross" ? round.skinsGrossPot ?? 0 : round.skinsNetPot ?? 0;
  const skinsWonCount = holeSkinsData.filter((hole) =>
    selectedTab === "gross" ? hole.grossWinner !== null : hole.netWinner !== null
  ).length;
  const valuePerSkin = skinsWonCount > 0 ? totalPot / skinsWonCount : 0;

  const roundLabel = round.day ? `Round ${round.day}` : "Round";

  return (
    <Layout title={tName} series={tSeries} showBack tournamentLogo={tLogo}>
      <div className="space-y-6 px-4 py-6">
        <section>
          <Card className="relative overflow-hidden border-white/50 bg-card/85 shadow-xl">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top,_rgba(15,23,42,0.05),_transparent_65%)]" />
            <CardContent className="relative space-y-5 py-6">
              <div className="text-center">
                <div className="text-2xl font-semibold text-foreground">Skins Game</div>
                <div className="mt-1 text-sm text-muted-foreground">{roundLabel} • {skinModeLabel}</div>
              </div>

              {hasGross && hasNet && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    size="sm"
                    variant={selectedTab === "gross" ? "default" : "outline"}
                    className="rounded-full"
                    onClick={() => setSelectedTab("gross")}
                  >
                    Gross Skins
                  </Button>
                  <Button
                    size="sm"
                    variant={selectedTab === "net" ? "default" : "outline"}
                    className="rounded-full"
                    onClick={() => setSelectedTab("net")}
                  >
                    Net Skins
                  </Button>
                </div>
              )}

              <div className="grid gap-3">
                <Card className="border-border/70 bg-muted/80">
                  <CardContent className="text-center py-6">
                    <div className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
                      {pw("Total Pot", "Total Points")}
                    </div>
                    <div className="text-2xl font-semibold text-foreground mt-2">
                      {prize(Math.round(totalPot))}
                    </div>
                    <div className="mt-2 text-sm text-muted-foreground">
                      {skinsWonCount} skin{skinsWonCount !== 1 ? "s" : ""} won • {skinsWonCount > 0 ? `${prize(Math.round(valuePerSkin * 100) / 100)} per skin` : "--"}
                    </div>
                  </CardContent>
                </Card>
              </div>
            </CardContent>
          </Card>
        </section>

        <section>
          <Card className="border-border/80 bg-card/85">
            <CardHeader className="flex flex-row items-center justify-between gap-3">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Trophy className="h-4 w-4 text-primary" />
                  Leaderboard
                </CardTitle>
                <CardDescription>
                  {selectedTab === "gross" ? "Gross skins results" : "Net skins results"}
                </CardDescription>
              </div>
              <Badge variant="outline" className="uppercase tracking-[0.2em]">
                {leaderboard.length} players
              </Badge>
            </CardHeader>
            <CardContent className="space-y-3">
              {leaderboard.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-muted/80 p-6 text-center text-sm text-muted-foreground">
                  No skins won yet
                </div>
              ) : (
                leaderboard.map((player, idx) => {
                  const playerSkins =
                    selectedTab === "gross" ? player.grossSkinsWon : player.netSkinsWon;
                  const playerHoles =
                    selectedTab === "gross" ? player.grossHoles : player.netHoles;
                  const earnings =
                    selectedTab === "gross" ? player.grossEarnings : player.netEarnings;
                  const isLeader = idx === 0;

                  return (
                    <div
                      key={player.playerId}
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-4 rounded-xl border px-4 py-3",
                        isLeader
                          ? "border-primary/30 bg-primary/5"
                          : "border-border/80 bg-card/80"
                      )}
                    >
                      <div className="flex items-center gap-3">
                        <div
                          className={cn(
                            "flex h-10 w-10 items-center justify-center rounded-full text-sm font-semibold",
                            isLeader
                              ? "bg-primary text-primary-foreground"
                              : "bg-muted text-muted-foreground"
                          )}
                        >
                          {isLeader ? <Crown className="h-5 w-5" /> : idx + 1}
                        </div>
                        <div>
                          <div className="text-sm font-semibold text-foreground">
                            {showName(player.playerName)}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {playerSkins} skin{playerSkins !== 1 ? "s" : ""} - Holes{" "}
                            {playerHoles.join(", ")}
                          </div>
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
                          {pw("Earnings", "Points")}
                        </div>
                        <div className="text-lg font-semibold text-emerald-600">
                          {pw(`$${earnings.toFixed(2)}`, prize(Math.round(earnings * 100) / 100))}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>
        </section>

        <section>
          <Card className="border-border/80 bg-card/85">
            <CardHeader className="flex flex-row items-center justify-between gap-3">
              <div>
                <CardTitle className="flex items-center gap-2 text-base">
                  <ListChecks className="h-4 w-4 text-primary" />
                  Hole Results
                </CardTitle>
                <CardDescription>Tap a hole to see full scoring.</CardDescription>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              {holeSkinsData.map((hole) => {
                const isExpanded = expandedHole === hole.holeNumber;
                const winner = selectedTab === "gross" ? hole.grossWinner : hole.netWinner;
                const lowScore = selectedTab === "gross" ? hole.grossLowScore : hole.netLowScore;
                const par = hole.par;
                const tiedCount = selectedTab === "gross" ? hole.grossTiedCount : hole.netTiedCount;

                let winnerText = "--";
                if (lowScore !== null) {
                  if (winner) {
                    const playerName =
                      hole.allScores.find((score) => score.playerId === winner)?.playerName ||
                      winner;
                    winnerText = showName(playerName);
                  } else if (tiedCount > 1) {
                    winnerText = `${tiedCount} players tied`;
                  }
                }

                const allPlayersCompleted = hole.allPlayersCompleted;
                const isHoleWinner = !!winner && lowScore !== null;

                return (
                  <Card
                    key={hole.holeNumber}
                    className={cn(
                      "overflow-hidden border-border/80 card-hover",
                      allPlayersCompleted ? "bg-emerald-50/40" : "bg-card"
                    )}
                  >
                    <button
                      onClick={() => setExpandedHole(isExpanded ? null : hole.holeNumber)}
                      className={cn(
                        "flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition",
                        allPlayersCompleted
                          ? "bg-emerald-50/70 hover:bg-emerald-50"
                          : "bg-muted/70 hover:bg-muted"
                      )}
                    >
                      <div className="flex items-center gap-3">
                        <div
                          className={cn(
                            "flex h-9 w-9 items-center justify-center rounded-full border text-sm font-semibold",
                            allPlayersCompleted
                              ? "border-emerald-200 bg-card text-emerald-700"
                              : "border-border bg-card text-muted-foreground"
                          )}
                        >
                          {hole.holeNumber}
                        </div>
                        <div>
                          <div
                            className={cn(
                              "text-sm font-semibold",
                              isHoleWinner ? "text-foreground" : "text-foreground"
                            )}
                          >
                            {winnerText}
                          </div>
                          <div className="text-xs text-muted-foreground">Par {hole.par}</div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        {lowScore !== null && (
                          <Badge
                            variant="outline"
                            className={cn(
                              "text-xs",
                              allPlayersCompleted
                                ? "border-emerald-200 text-emerald-700"
                                : "border-border text-muted-foreground"
                            )}
                          >
                            {scoreLabel(lowScore, par)}
                          </Badge>
                        )}
                        {isExpanded ? (
                          <ChevronUp className="h-4 w-4 text-muted-foreground" />
                        ) : (
                          <ChevronDown className="h-4 w-4 text-muted-foreground" />
                        )}
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="overflow-hidden">
                        <div className="space-y-3 px-4 pb-4">
                          <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
                            <span>All Scores</span>
                            <span>{selectedTab === "gross" ? "Gross" : "Net"}</span>
                          </div>
                          <div className="space-y-2">
                            {(() => {
                              const sorted = [...hole.allScores].sort((a, b) => {
                                const aVal = selectedTab === "gross" ? a.gross : a.net;
                                const bVal = selectedTab === "gross" ? b.gross : b.net;

                                const aCompleted = aVal !== null && aVal !== undefined;
                                const bCompleted = bVal !== null && bVal !== undefined;

                                if (aCompleted && !bCompleted) return -1;
                                if (!aCompleted && bCompleted) return 1;

                                if (aCompleted && bCompleted) {
                                  if (aVal !== bVal) return (aVal as number) - (bVal as number);
                                  return a.playerName.localeCompare(b.playerName);
                                }

                                const aThru = a.playerThru ?? 0;
                                const bThru = b.playerThru ?? 0;
                                if (aThru !== bThru) return bThru - aThru;

                                const aT = toDateOrNull(a.playerTeeTime)?.getTime() ?? null;
                                const bT = toDateOrNull(b.playerTeeTime)?.getTime() ?? null;

                                if (aT !== null && bT !== null) return aT - bT;
                                if (aT !== null && bT === null) return -1;
                                if (aT === null && bT !== null) return 1;

                                return a.playerName.localeCompare(b.playerName);
                              });

                              return sorted.map((score) => {
                                const scoreValue = selectedTab === "gross" ? score.gross : score.net;
                                const hasScore = scoreValue !== null && scoreValue !== undefined;
                                const isWinner = score.playerId === winner;
                                const thru = score.playerThru ?? 0;
                                const scoreDisplay = hasScore
                                  ? scoreLabel(scoreValue as number, hole.par)
                                  : thru === 0 && score.playerTeeTime
                                    ? formatTeeTime(score.playerTeeTime)
                                    : `Thru ${thru}`;

                                return (
                                  <div
                                    key={score.playerId}
                                    className={cn(
                                      "flex items-center justify-between rounded-lg border px-3 py-2 text-sm",
                                      isWinner
                                        ? "border-emerald-200 bg-emerald-50"
                                        : "border-border bg-muted/70"
                                    )}
                                  >
                                    <div className="flex items-center gap-2 text-foreground">
                                      <span className="font-medium">{showName(score.playerName)}</span>
                                      {selectedTab === "net" && score.hasStroke && (
                                        <span className="inline-flex h-2 w-2 rounded-full bg-blue-500" />
                                      )}
                                    </div>
                                    <div
                                      className={cn(
                                        "text-sm font-semibold",
                                        hasScore ? "text-foreground" : "text-muted-foreground"
                                      )}
                                    >
                                      {scoreDisplay}
                                    </div>
                                  </div>
                                );
                              });
                            })()}
                          </div>
                        </div>
                      </div>
                    )}
                  </Card>
                );
              })}
            </CardContent>
          </Card>
        </section>

        <div>
          <LastUpdated />
        </div>
      </div>
    </Layout>
  );
}

export default memo(SkinsComponent);
