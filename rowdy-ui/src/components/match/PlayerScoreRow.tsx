import { isAfterClose } from "../../utils/matchScoring";
import React, { memo } from "react";
import { ScoreInputCell } from "./ScoreInputCell";
import type { HoleInputLoose } from "../../types";

/** Hole data structure used by PlayerScoreRow */
export interface HoleData {
  k: string;
  num: number;
  input: HoleInputLoose;
  par: number;
  hcpIndex?: number;
  yards?: number;
}

/** Props for PlayerScoreRow */
export interface PlayerScoreRowProps {
  /** Team key, kept for compatibility with callers */
  team?: "A" | "B";
  pIdx: number;
  label: React.ReactNode;
  color: string;
  holes: HoleData[];
  isLastOfTeam: boolean;
  isTeamB?: boolean; // For different bottom border style
  trackDrives: boolean;
  getCellValue: (holeKey: string) => number | "";
  isHoleLocked: (holeNum: number) => boolean;
  hasStroke: (holeIdx: number) => boolean;
  getDriveValue: (holeKey: string) => 0 | 1 | 2 | 3 | null;
  getLowScoreStatus: (holeKey: string) => 'solo' | 'tied' | null;
  hasSkinWin: (holeKey: string) => boolean;
  /** Hole keys whose last save failed — flags the whole column for retry. */
  erroredKeys?: Set<string>;
  onCellChange: (holeKey: string, value: number | null) => void;
  outTotal: number | null;
  inTotal: number | null;
  totalScore: number | null;
  /** 0-indexed hole where match closed (null if match ongoing or went to 18) */
  closingHole?: number | null;
  /** First hole played (default 1). */
  startHole?: number;
}

/** Memoized player score row - renders 18 ScoreInputCells + totals */
export const PlayerScoreRow = memo(function PlayerScoreRow({
  team,
  pIdx,
  label,
  color,
  holes,
  isLastOfTeam,
  isTeamB,
  trackDrives,
  getCellValue,
  isHoleLocked,
  hasStroke,
  getDriveValue,
  getLowScoreStatus,
  hasSkinWin,
  erroredKeys,
  onCellChange,
  outTotal,
  inTotal,
  totalScore,
  closingHole,
  startHole = 1,
}: PlayerScoreRowProps) {
  // Team B last row has thicker border
  const rowClassName = isTeamB && isLastOfTeam 
    ? "border-b-2 border-border" 
    : isLastOfTeam 
      ? "" 
      : "border-b border-border";

  return (
    <tr className={rowClassName}>
      <td 
        className="sticky left-0 z-10 bg-card text-left px-3 py-1 font-semibold whitespace-nowrap"
        style={{ color }}
      >
        {label}
      </td>
      {/* Front 9 holes */}
      {holes.slice(0, 9).map((h, i) => {
        const holeIdx = i;
        const isPostMatch = isAfterClose(holeIdx, closingHole, startHole);
        
        let cellClass = "p-0.5";
        if (isPostMatch) cellClass += " bg-muted/60";
        
        return (
          <td 
            key={h.k} 
            className={cellClass}
          >
            <ScoreInputCell
              holeKey={h.k}
              holeNum={h.num}
              hasError={!!erroredKeys?.has(h.k)}
              value={getCellValue(h.k)}
              par={h.par}
              locked={isHoleLocked(h.num)}
              hasStroke={hasStroke(h.num - 1)}
              hasDrive={trackDrives && getDriveValue(h.k) === pIdx}
              lowScoreStatus={getLowScoreStatus(h.k)}
              teamColor={color}
              onChange={onCellChange}
              isPostMatch={isPostMatch}
              hasSkinWin={hasSkinWin(h.k)}
              cellId={`${team || 'team'}-p${pIdx}-${h.k}`}
            />
          </td>
        );
      })}
      {/* OUT total */}
      <td className="py-1 bg-muted font-bold text-foreground border-l-2 border-border">
        {outTotal ?? "–"}
      </td>
      {/* Back 9 holes - post-match cells have border and tint */}
      {holes.slice(9, 18).map((h, i) => {
        const holeIdx = 9 + i;
        const isPostMatch = isAfterClose(holeIdx, closingHole, startHole);
        
        // Build class: first hole of back 9 gets border, first post-match gets thick colored border
        let cellClass = "p-0.5";
        if (i === 0) cellClass += " border-l-2 border-border";
        if (isPostMatch) cellClass += " bg-muted/60";
        
        return (
          <td 
            key={h.k} 
            className={cellClass}
          >
            <ScoreInputCell
              holeKey={h.k}
              holeNum={h.num}
              hasError={!!erroredKeys?.has(h.k)}
              value={getCellValue(h.k)}
              par={h.par}
              locked={isHoleLocked(h.num)}
              hasStroke={hasStroke(h.num - 1)}
              hasDrive={trackDrives && getDriveValue(h.k) === pIdx}
              lowScoreStatus={getLowScoreStatus(h.k)}
              teamColor={color}
              onChange={onCellChange}
              isPostMatch={isPostMatch}
              hasSkinWin={hasSkinWin(h.k)}
              cellId={`${team || 'team'}-p${pIdx}-${h.k}`}
            />
          </td>
        );
      })}
      {/* IN total */}
      <td className="py-1 bg-muted font-bold text-foreground border-l-2 border-border">
        {inTotal ?? "–"}
      </td>
      {/* TOTAL */}
      <td className="py-1 bg-muted font-bold text-foreground text-base">
        {totalScore ?? "–"}
      </td>
    </tr>
  );
});
