import { isAfterClose } from "../../utils/matchScoring";
import { memo } from "react";
import type { HoleData } from "./PlayerScoreRow";

/** Props for DriveSelectorsSection */
export interface DriveSelectorsSectionProps {
  holes: HoleData[];
  teamAColor: string;
  teamBColor: string;
  teamAName: string;
  teamBName: string;
  teamAPlayers: Array<{ playerId?: string }>;
  teamBPlayers: Array<{ playerId?: string }>;
  cellWidth: number;
  totalColWidth: number;
  isMatchClosed: boolean;
  isHoleLocked: (holeNum: number) => boolean;
  getDriveValue: (hole: HoleData, team: "A" | "B") => 0 | 1 | 2 | 3 | null;
  getPlayerInitials: (playerId?: string) => string;
  onDriveClick: (hole: HoleData, team: "A" | "B") => void;
  /** 0-indexed hole where match closed (null if went to 18) */
  closingHole?: number | null;
  /** First hole played (default 1). */
  startHole?: number;
}

/** Props for a single drive row */
interface DriveRowProps {
  team: "A" | "B";
  teamName: string;
  teamColor: string;
  teamPlayers: Array<{ playerId?: string }>;
  holes: HoleData[];
  cellWidth: number;
  totalColWidth: number;
  isMatchClosed: boolean;
  isHoleLocked: (holeNum: number) => boolean;
  getDriveValue: (hole: HoleData, team: "A" | "B") => 0 | 1 | 2 | 3 | null;
  getPlayerInitials: (playerId?: string) => string;
  onDriveClick: (hole: HoleData, team: "A" | "B") => void;
  closingHole?: number | null;
  /** First hole played (default 1). */
  startHole?: number;
}

/** Single drive row for a team */
const DriveRow = memo(function DriveRow({
  team,
  teamName,
  teamColor,
  teamPlayers,
  holes,
  cellWidth,
  totalColWidth,
  isMatchClosed,
  isHoleLocked,
  getDriveValue,
  getPlayerInitials,
  onDriveClick,
  closingHole,
  startHole = 1,
}: DriveRowProps) {
  const renderDriveButton = (hole: HoleData, options?: { isFirstBack9?: boolean; isPostMatch?: boolean }) => {
    const { isFirstBack9, isPostMatch } = options || {};
    const locked = isHoleLocked(hole.num);
    const currentDrive = getDriveValue(hole, team);
    // Support 2-player (twoManScramble) and 4-player (fourManScramble) teams
    const initials = currentDrive != null && currentDrive >= 0 && currentDrive < teamPlayers.length
      ? getPlayerInitials(teamPlayers[currentDrive]?.playerId)
      : null;
    
    // Build class and style
    let cellClass = "p-0.5";
    if (isFirstBack9) cellClass += " border-l-2 border-border";
    if (isPostMatch) cellClass += " bg-muted/50";
    
    return (
      <td 
        key={`drive${team}-${hole.k}`} 
        className={cellClass}
        style={{ 
          width: cellWidth, 
          minWidth: cellWidth,
        }}
      >
        <button
          type="button"
          disabled={locked || isMatchClosed}
          onClick={() => onDriveClick(hole, team)}
          className={`
            w-10 h-7 text-xs font-bold rounded border transition-colors
            ${locked || isMatchClosed
              ? "bg-muted text-muted-foreground border-border cursor-default"
              : initials
                ? "text-white border-transparent"
                : "bg-card border-border text-muted-foreground hover:border-slate-400 hover:bg-muted"
            }
          `}
          style={initials && !locked ? { backgroundColor: teamColor } : {}}
        >
          {initials || "–"}
        </button>
      </td>
    );
  };

  // Faint team wash for the row. Opaque on purpose: the label cell is sticky,
  // so a translucent background would let the drive buttons show through it as
  // the card scrolls sideways. Row and label share one value so they can't drift.
  const rowTint = `color-mix(in srgb, ${teamColor} 8%, hsl(var(--card)))`;

  return (
    <tr style={{ backgroundColor: rowTint }}>
      <td
        className="sticky left-0 z-10 text-left px-3 py-1.5 font-semibold whitespace-nowrap text-xs"
        style={{ backgroundColor: rowTint, color: teamColor }}
      >
        {teamName} Drive
      </td>
      {/* Front 9 */}
      {holes.slice(0, 9).map(h => renderDriveButton(h))}
      {/* OUT spacer */}
      <td className="bg-muted border-l-2 border-border" style={{ width: totalColWidth, minWidth: totalColWidth }}></td>
      {/* Back 9 - post-match cells have border and tint */}
      {holes.slice(9, 18).map((h, i) => {
        const holeIdx = 9 + i;
        const isPostMatch = isAfterClose(holeIdx, closingHole, startHole);
        return renderDriveButton(h, { 
          isFirstBack9: i === 0, 
          isPostMatch, 
        });
      })}
      {/* IN spacer */}
      <td className="bg-muted border-l-2 border-border" style={{ width: totalColWidth, minWidth: totalColWidth }}></td>
      {/* TOT spacer */}
      <td className="bg-muted" style={{ width: totalColWidth, minWidth: totalColWidth }}></td>
    </tr>
  );
});

/**
 * Drive selector rows for scramble/shamble formats
 * Renders Team A and Team B drive selection rows inside the scorecard table
 */
export const DriveSelectorsSection = memo(function DriveSelectorsSection({
  holes,
  teamAColor,
  teamBColor,
  teamAName,
  teamBName,
  teamAPlayers,
  teamBPlayers,
  cellWidth,
  totalColWidth,
  isMatchClosed,
  isHoleLocked,
  getDriveValue,
  getPlayerInitials,
  onDriveClick,
  closingHole,
  startHole = 1,
}: DriveSelectorsSectionProps) {
  return (
    <>
      <DriveRow
        team="A"
        teamName={teamAName}
        teamColor={teamAColor}
        teamPlayers={teamAPlayers}
        holes={holes}
        cellWidth={cellWidth}
        totalColWidth={totalColWidth}
        isMatchClosed={isMatchClosed}
        isHoleLocked={isHoleLocked}
        getDriveValue={getDriveValue}
        getPlayerInitials={getPlayerInitials}
        onDriveClick={onDriveClick}
        closingHole={closingHole}
        startHole={startHole}
      />
      <DriveRow
        team="B"
        teamName={teamBName}
        teamColor={teamBColor}
        teamPlayers={teamBPlayers}
        holes={holes}
        cellWidth={cellWidth}
        totalColWidth={totalColWidth}
        isMatchClosed={isMatchClosed}
        isHoleLocked={isHoleLocked}
        getDriveValue={getDriveValue}
        getPlayerInitials={getPlayerInitials}
        onDriveClick={onDriveClick}
        closingHole={closingHole}
        startHole={startHole}
      />
    </>
  );
});
