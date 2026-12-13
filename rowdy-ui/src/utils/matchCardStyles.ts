import type { CSSProperties } from "react";

/**
 * Returns background and border styles for match card based on state.
 * Use this alongside MatchStatusBadge for consistent card styling.
 */
export function getMatchCardStyles(
  status?: { closed?: boolean; leader?: "teamA" | "teamB" | null } | null,
  result?: { winner?: "teamA" | "teamB" | "AS" | null } | null,
  teamAColor = "var(--team-a-default)",
  teamBColor = "var(--team-b-default)"
): { bgStyle: CSSProperties; borderStyle: CSSProperties; textColor: string } {
  const isClosed = status?.closed === true;
  const leader = status?.leader;
  const winner = result?.winner;

  let bgStyle: CSSProperties = {};
  let borderStyle: CSSProperties = {};
  let textColor = "text-foreground";

  if (isClosed && winner && winner !== "AS") {
    // Completed match with a winner - full team color background
    const winnerColor = winner === "teamA" ? teamAColor : teamBColor;
    bgStyle = { backgroundColor: winnerColor };
    textColor = "text-white";
  } else if (isClosed && winner === "AS") {
    // Halved match - grey background with team color borders
    bgStyle = { backgroundColor: "var(--divider)" };
    borderStyle = {
      borderLeft: `4px solid ${teamAColor}`,
      borderRight: `4px solid ${teamBColor}`,
    };
    textColor = "text-foreground";
  } else if (leader === "teamA") {
    bgStyle = { background: `linear-gradient(90deg, ${teamAColor}11 0%, transparent 30%)` };
    borderStyle = { borderLeft: `4px solid ${teamAColor}`, borderRight: "4px solid transparent" };
  } else if (leader === "teamB") {
    bgStyle = { background: `linear-gradient(-90deg, ${teamBColor}11 0%, transparent 30%)` };
    borderStyle = { borderRight: `4px solid ${teamBColor}`, borderLeft: "4px solid transparent" };
  }

  return { bgStyle, borderStyle, textColor };
}
