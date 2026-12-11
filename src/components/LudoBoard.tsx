import { memo, useEffect, useId, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Star } from 'lucide-react';
import {
  ALL_SEAT_COLORS,
  getActiveSeatOrder,
  getTokenCoord,
  OUTER_TRACK,
  STAR_OUTER_INDICES,
} from '../shared/ludoEngine';
import type { MatchState, PlayerSeatColor } from '../shared/types';
import { useI18n } from '../i18n/LanguageContext';
import { soundFX } from '../utils/sound';
import { normalizeTokenTuple, toSafeArray } from '../services/dbMappers';

interface LudoBoardProps {
  match: MatchState;
  myColor: PlayerSeatColor | null;
  interactionLocked?: boolean;
  onAnimatingChange?: (animating: boolean) => void;
  onSelectToken: (tokenIndex: number) => void;
}

type FullBoardColor = 'red' | 'green' | 'yellow' | 'blue';

const OUTER_CELL_LOOKUP = new Map<string, number>();
OUTER_TRACK.forEach((coord, idx) => {
  OUTER_CELL_LOOKUP.set(`${coord.row},${coord.col}`, idx);
});

const PIN_PALETTES: Record<
  FullBoardColor,
  { main: string; dark: string; light: string; stroke: string }
> = {
  red: {
    main: '#EF233C',
    dark: '#991B1B',
    light: '#FB7185',
    stroke: '#7F1D1D',
  },
  yellow: {
    main: '#F5B700',
    dark: '#B45309',
    light: '#FDE047',
    stroke: '#78350F',
  },
  green: {
    main: '#00A651',
    dark: '#166534',
    light: '#4ADE80',
    stroke: '#14532D',
  },
  blue: {
    main: '#0077E6',
    dark: '#1E40AF',
    light: '#60A5FA',
    stroke: '#1E3A8A',
  },
};

const LudoMapPin = memo(function LudoMapPin({
  color,
  isLegal,
  isFinished,
}: {
  color: FullBoardColor;
  isLegal: boolean;
  isFinished: boolean;
}) {
  const uid = useId();
  const palette = PIN_PALETTES[color];
  const gradId = `pin-grad-${color}-${uid}`;
  const highlightId = `pin-shine-${color}-${uid}`;

  return (
    <svg
      viewBox="0 0 44 44"
      className={`h-full w-full ${isFinished ? 'opacity-90 scale-90' : ''}`}
      aria-hidden="true"
    >
      <defs>
        <radialGradient id={gradId} cx="35%" cy="28%" r="72%">
          <stop offset="0%" stopColor={palette.light} />
          <stop offset="48%" stopColor={palette.main} />
          <stop offset="100%" stopColor={palette.dark} />
        </radialGradient>
        <linearGradient id={highlightId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.65" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>

      {/* Ground contact shadow */}
      <ellipse cx="22" cy="40.5" rx="8" ry="2.2" fill="rgba(15, 23, 42, 0.35)" />

      {/* Legal move outer halo */}
      {isLegal && (
        <path
          d="M22 40.5 C22 40.5 7.5 27.5 7.5 16.8 C7.5 8.8 14 2.5 22 2.5 C30 2.5 36.5 8.8 36.5 16.8 C36.5 27.5 22 40.5 22 40.5 Z"
          fill="none"
          stroke="#FACC15"
          strokeWidth="3"
        />
      )}

      {/* Outer white rim for crisp contrast */}
      <path
        d="M22 39.4 C22 39.4 9.2 27.2 9.2 16.8 C9.2 9.7 14.9 4 22 4 C29.1 4 34.8 9.7 34.8 16.8 C34.8 27.2 22 39.4 22 39.4 Z"
        fill="#FFFFFF"
        stroke={palette.stroke}
        strokeWidth="1.2"
      />

      {/* 3D colored map-pin body */}
      <path
        d="M22 37.2 C22 37.2 11 26.2 11 16.8 C11 10.7 15.9 5.8 22 5.8 C28.1 5.8 33 10.7 33 16.8 C33 26.2 22 37.2 22 37.2 Z"
        fill={`url(#${gradId})`}
      />

      {/* Specular gloss arc */}
      <path
        d="M14.5 15 C14.5 10.8 17.8 7.6 21.8 7.6 C19.2 9.5 17.5 12.2 17 15.8 Z"
        fill={`url(#${highlightId})`}
      />

      {/* Classic Ludo King inner white ring + colored center dot */}
      <circle
        cx="22"
        cy="16.5"
        r="5.6"
        fill="#FFFFFF"
        stroke={palette.dark}
        strokeWidth="1"
      />
      <circle cx="22" cy="16.5" r="2.9" fill={palette.main} />
    </svg>
  );
});

interface CellStyle {
  bg: string;
  isStar?: boolean;
  starColor?: string;
  entryArrow?: { dir: 'up' | 'down' | 'left' | 'right'; color: string };
  startArrow?: { dir: 'up' | 'down' | 'left' | 'right' };
}

function getCellStyling(row: number, col: number): CellStyle {
  const outerIdx = OUTER_CELL_LOOKUP.get(`${row},${col}`);
  if (outerIdx !== undefined) {
    // 4 Colored Start Squares (Safe Zones)
    if (outerIdx === 0) {
      return {
        bg: 'bg-[#EF233C]',
        isStar: true,
        starColor: 'text-white fill-white',
        startArrow: { dir: 'up' },
      };
    }
    if (outerIdx === 13) {
      return {
        bg: 'bg-[#00A651]',
        isStar: true,
        starColor: 'text-white fill-white',
        startArrow: { dir: 'right' },
      };
    }
    if (outerIdx === 26) {
      return {
        bg: 'bg-[#F5B700]',
        isStar: true,
        starColor: 'text-white fill-white',
        startArrow: { dir: 'down' },
      };
    }
    if (outerIdx === 39) {
      return {
        bg: 'bg-[#0077E6]',
        isStar: true,
        starColor: 'text-white fill-white',
        startArrow: { dir: 'left' },
      };
    }

    // 4 Star Safe Zones on crisp white tiles
    if (outerIdx === 8) {
      return { bg: 'bg-[#FFFFFF]', isStar: true, starColor: 'text-[#EF233C] fill-[#EF233C]/20' };
    }
    if (outerIdx === 21) {
      return { bg: 'bg-[#FFFFFF]', isStar: true, starColor: 'text-[#00A651] fill-[#00A651]/20' };
    }
    if (outerIdx === 34) {
      return { bg: 'bg-[#FFFFFF]', isStar: true, starColor: 'text-[#D97706] fill-[#F5B700]/25' };
    }
    if (outerIdx === 47) {
      return { bg: 'bg-[#FFFFFF]', isStar: true, starColor: 'text-[#0077E6] fill-[#0077E6]/20' };
    }
    if (STAR_OUTER_INDICES.has(outerIdx)) {
      return { bg: 'bg-[#FFFFFF]', isStar: true, starColor: 'text-[#64748B]' };
    }

    // 4 Home-Stretch Entry Arrow Tiles (leading into colored home paths)
    if (outerIdx === 50) {
      return { bg: 'bg-[#FFFFFF]', entryArrow: { dir: 'up', color: 'text-[#EF233C]' } };
    }
    if (outerIdx === 11) {
      return { bg: 'bg-[#FFFFFF]', entryArrow: { dir: 'right', color: 'text-[#00A651]' } };
    }
    if (outerIdx === 24) {
      return { bg: 'bg-[#FFFFFF]', entryArrow: { dir: 'down', color: 'text-[#D97706]' } };
    }
    if (outerIdx === 37) {
      return { bg: 'bg-[#FFFFFF]', entryArrow: { dir: 'left', color: 'text-[#0077E6]' } };
    }

    return { bg: 'bg-[#FFFFFF]' };
  }

  // Colored Home Stretch Columns
  if (col === 7 && row >= 9 && row <= 13) return { bg: 'bg-[#EF233C]' }; // Red
  if (row === 7 && col >= 1 && col <= 5) return { bg: 'bg-[#00A651]' };  // Green
  if (col === 7 && row >= 1 && row <= 5) return { bg: 'bg-[#F5B700]' };  // Yellow
  if (row === 7 && col >= 9 && col <= 13) return { bg: 'bg-[#0077E6]' }; // Blue

  return { bg: 'bg-[#FFFFFF]' };
}

function DirectionalArrow({
  dir,
  className,
}: {
  dir: 'up' | 'down' | 'left' | 'right';
  className: string;
}) {
  if (dir === 'up') return <ArrowUp className={className} strokeWidth={2.75} />;
  if (dir === 'down') return <ArrowDown className={className} strokeWidth={2.75} />;
  if (dir === 'left') return <ArrowLeft className={className} strokeWidth={2.75} />;
  return <ArrowRight className={className} strokeWidth={2.75} />;
}

const IDLE_YARD_PINS: Array<{ color: 'green' | 'blue'; row: number; col: number }> = [
  // Green (Top-Left)
  { color: 'green', row: 1.75, col: 1.75 },
  { color: 'green', row: 1.75, col: 3.25 },
  { color: 'green', row: 3.25, col: 1.75 },
  { color: 'green', row: 3.25, col: 3.25 },
  // Blue (Bottom-Right)
  { color: 'blue', row: 10.75, col: 10.75 },
  { color: 'blue', row: 10.75, col: 12.25 },
  { color: 'blue', row: 12.25, col: 10.75 },
  { color: 'blue', row: 12.25, col: 12.25 },
];

const TRACK_CELLS: Array<{ row: number; col: number }> = (() => {
  const cells: Array<{ row: number; col: number }> = [];
  for (let r = 0; r < 15; r++) {
    for (let c = 0; c < 15; c++) {
      const inTopLeft = r < 6 && c < 6;
      const inTopRight = r < 6 && c >= 9;
      const inBottomLeft = r >= 9 && c < 6;
      const inBottomRight = r >= 9 && c >= 9;
      const inCenter = r >= 6 && r <= 8 && c >= 6 && c <= 8;
      if (!inTopLeft && !inTopRight && !inBottomLeft && !inBottomRight && !inCenter) {
        cells.push({ row: r, col: c });
      }
    }
  }
  return cells;
})();

const ActiveBaseCornerMarkers = ({ seat }: { seat: PlayerSeatColor }) => (
  <div
    aria-hidden="true"
    data-testid={`active-turn-corners-${seat}`}
    className="pointer-events-none absolute inset-[3px]"
  >
    <span className="absolute left-0 top-0 h-2.5 w-2.5 rounded-tl-[7px] border-l-[2.5px] border-t-[2.5px] border-[#0F172A]/85" />
    <span className="absolute right-0 top-0 h-2.5 w-2.5 rounded-tr-[7px] border-r-[2.5px] border-t-[2.5px] border-[#0F172A]/85" />
    <span className="absolute bottom-0 left-0 h-2.5 w-2.5 rounded-bl-[7px] border-b-[2.5px] border-l-[2.5px] border-[#0F172A]/85" />
    <span className="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-br-[7px] border-b-[2.5px] border-r-[2.5px] border-[#0F172A]/85" />
  </div>
);

const StaticLudoGrid = memo(function StaticLudoGrid({
  currentTurn,
  isFinished,
  activeSeatOrder,
  redName,
  yellowName,
  greenName,
  blueName,
  homeLabel,
}: {
  currentTurn: PlayerSeatColor;
  isFinished: boolean;
  activeSeatOrder: PlayerSeatColor[];
  redName: string;
  yellowName: string;
  greenName: string;
  blueName: string;
  homeLabel: string;
}) {
  const greenActive = activeSeatOrder.includes('green');
  const blueActive = activeSeatOrder.includes('blue');

  return (
    <>
      <div
        style={{
          gridTemplateColumns: 'repeat(15, minmax(0, 1fr))',
          gridTemplateRows: 'repeat(15, minmax(0, 1fr))',
        }}
        className="grid h-full w-full overflow-hidden rounded-lg bg-[#FFFFFF]"
      >
        {/* Top-Left Quadrant: GREEN */}
        <div
          style={{ gridColumn: '1 / span 6', gridRow: '1 / span 6' }}
          className="relative bg-[#00A651] p-[16.6667%] shadow-[inset_0_0_0_1px_#166534]"
        >
          <div className="relative h-full w-full rounded-xl bg-white shadow-[inset_0_2px_6px_rgba(0,0,0,0.12),0_0_0_2px_rgba(20,83,45,0.28)]">
            {greenActive && currentTurn === 'green' && !isFinished && (
              <ActiveBaseCornerMarkers seat="green" />
            )}
            <div className="absolute left-[31.25%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#00A651]/15 shadow-[inset_0_0_0_2px_#00A651]" />
            <div className="absolute left-[68.75%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#00A651]/15 shadow-[inset_0_0_0_2px_#00A651]" />
            <div className="absolute left-[31.25%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#00A651]/15 shadow-[inset_0_0_0_2px_#00A651]" />
            <div className="absolute left-[68.75%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#00A651]/15 shadow-[inset_0_0_0_2px_#00A651]" />
          </div>
          <span className="pointer-events-none absolute top-1 left-2 right-2 truncate text-[10px] font-bold text-white/95">
            {greenName}
          </span>
        </div>

        {/* Top-Right Quadrant: YELLOW */}
        <div
          style={{ gridColumn: '10 / span 6', gridRow: '1 / span 6' }}
          className="relative bg-[#F5B700] p-[16.6667%] shadow-[inset_0_0_0_1px_#B45309]"
        >
          <div className="relative h-full w-full rounded-xl bg-white shadow-[inset_0_2px_6px_rgba(0,0,0,0.12),0_0_0_2px_rgba(146,64,14,0.28)]">
            {currentTurn === 'yellow' && !isFinished && (
              <ActiveBaseCornerMarkers seat="yellow" />
            )}
            <div className="absolute left-[31.25%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#F5B700]/15 shadow-[inset_0_0_0_2px_#F5B700]" />
            <div className="absolute left-[68.75%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#F5B700]/15 shadow-[inset_0_0_0_2px_#F5B700]" />
            <div className="absolute left-[31.25%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#F5B700]/15 shadow-[inset_0_0_0_2px_#F5B700]" />
            <div className="absolute left-[68.75%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#F5B700]/15 shadow-[inset_0_0_0_2px_#F5B700]" />
          </div>
          <span className="pointer-events-none absolute top-1 left-2 right-2 truncate text-[10px] font-bold text-[#451A03]">
            {yellowName}
          </span>
        </div>

        {/* Bottom-Left Quadrant: RED */}
        <div
          style={{ gridColumn: '1 / span 6', gridRow: '10 / span 6' }}
          className="relative bg-[#EF233C] p-[16.6667%] shadow-[inset_0_0_0_1px_#991B1B]"
        >
          <div className="relative h-full w-full rounded-xl bg-white shadow-[inset_0_2px_6px_rgba(0,0,0,0.12),0_0_0_2px_rgba(127,29,29,0.28)]">
            {currentTurn === 'red' && !isFinished && (
              <ActiveBaseCornerMarkers seat="red" />
            )}
            <div className="absolute left-[31.25%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#EF233C]/15 shadow-[inset_0_0_0_2px_#EF233C]" />
            <div className="absolute left-[68.75%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#EF233C]/15 shadow-[inset_0_0_0_2px_#EF233C]" />
            <div className="absolute left-[31.25%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#EF233C]/15 shadow-[inset_0_0_0_2px_#EF233C]" />
            <div className="absolute left-[68.75%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#EF233C]/15 shadow-[inset_0_0_0_2px_#EF233C]" />
          </div>
          <span className="pointer-events-none absolute bottom-1 left-2 right-2 truncate text-[10px] font-bold text-white">
            {redName}
          </span>
        </div>

        {/* Bottom-Right Quadrant: BLUE */}
        <div
          style={{ gridColumn: '10 / span 6', gridRow: '10 / span 6' }}
          className="relative bg-[#0077E6] p-[16.6667%] shadow-[inset_0_0_0_1px_#1E40AF]"
        >
          <div className="relative h-full w-full rounded-xl bg-white shadow-[inset_0_2px_6px_rgba(0,0,0,0.12),0_0_0_2px_rgba(30,58,138,0.28)]">
            {blueActive && currentTurn === 'blue' && !isFinished && (
              <ActiveBaseCornerMarkers seat="blue" />
            )}
            <div className="absolute left-[31.25%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#0077E6]/15 shadow-[inset_0_0_0_2px_#0077E6]" />
            <div className="absolute left-[68.75%] top-[31.25%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#0077E6]/15 shadow-[inset_0_0_0_2px_#0077E6]" />
            <div className="absolute left-[31.25%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#0077E6]/15 shadow-[inset_0_0_0_2px_#0077E6]" />
            <div className="absolute left-[68.75%] top-[68.75%] h-[26%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#0077E6]/15 shadow-[inset_0_0_0_2px_#0077E6]" />
          </div>
          <span className="pointer-events-none absolute bottom-1 right-2 left-2 truncate text-right text-[10px] font-bold text-white/95">
            {blueName}
          </span>
        </div>

        {/* Center 3x3 Home Goal Triangles */}
        <div
          style={{ gridColumn: '7 / span 3', gridRow: '7 / span 3' }}
          className="relative bg-white shadow-[inset_0_0_0_0.5px_#94A3B8]"
        >
          <svg viewBox="0 0 100 100" className="h-full w-full">
            <polygon points="0,0 50,50 0,100" fill="#00A651" stroke="#FFFFFF" strokeWidth="1.5" />
            <polygon points="0,0 100,0 50,50" fill="#F5B700" stroke="#FFFFFF" strokeWidth="1.5" />
            <polygon points="100,0 100,100 50,50" fill="#0077E6" stroke="#FFFFFF" strokeWidth="1.5" />
            <polygon points="0,100 100,100 50,50" fill="#EF233C" stroke="#FFFFFF" strokeWidth="1.5" />
            <circle cx="50" cy="50" r="14.5" fill="#FFFFFF" stroke="#334155" strokeWidth="2" />
            <text
              x="50"
              y="53.5"
              textAnchor="middle"
              fill="#0F172A"
              fontSize="8.2"
              fontWeight="800"
              fontFamily="Outfit, 'Noto Sans Ethiopic', sans-serif"
            >
              {homeLabel}
            </text>
          </svg>
        </div>

        {/* 72 Crisp White & Colored Track Cells */}
        {TRACK_CELLS.map(({ row, col }) => {
          const styling = getCellStyling(row, col);
          return (
            <div
              key={`${row}-${col}`}
              style={{ gridColumn: col + 1, gridRow: row + 1 }}
              className={`relative flex items-center justify-center shadow-[inset_0_0_0_0.5px_#94A3B8] ${styling.bg}`}
            >
              {styling.isStar && (
                <Star
                  className={`h-4 w-4 ${styling.starColor ?? 'text-[#64748B]'}`}
                  strokeWidth={2.2}
                />
              )}
              {styling.entryArrow && (
                <DirectionalArrow
                  dir={styling.entryArrow.dir}
                  className={`h-4 w-4 ${styling.entryArrow.color}`}
                />
              )}
              {styling.startArrow && (
                <span className="pointer-events-none absolute bottom-0.5 right-0.5 opacity-65">
                  <DirectionalArrow
                    dir={styling.startArrow.dir}
                    className="h-2.5 w-2.5 text-white"
                  />
                </span>
              )}
            </div>
          );
        })}
      </div>

      {/* Classic Decorative Idle Pawns for Unoccupied Seats */}
      <div className="pointer-events-none absolute inset-0 overflow-visible">
        {IDLE_YARD_PINS.filter((idle) => !activeSeatOrder.includes(idle.color)).map((idle, idx) => (
          <div
            key={`idle-${idle.color}-${idx}`}
            style={{
              width: '6.666667%',
              height: '6.666667%',
              transform: `translate3d(${idle.col * 100}%, ${idle.row * 100}%, 0)`,
            }}
            className="pointer-events-none absolute left-0 top-0 z-10 p-[0.45%] opacity-90"
          >
            <div className="h-full w-full p-[6.5%]">
              <LudoMapPin color={idle.color} isLegal={false} isFinished={false} />
            </div>
          </div>
        ))}
      </div>
    </>
  );
});

const STEP_INTERVAL_MS = 135;
const LANDING_SETTLE_MS = 160;

type FourColorTupleMap = Record<PlayerSeatColor, [number, number, number, number]>;

function cloneTokenMap(src: FourColorTupleMap): FourColorTupleMap {
  return {
    red: [...src.red] as [number, number, number, number],
    green: [...src.green] as [number, number, number, number],
    yellow: [...src.yellow] as [number, number, number, number],
    blue: [...src.blue] as [number, number, number, number],
  };
}

function emptyHopMap(): FourColorTupleMap {
  return {
    red: [0, 0, 0, 0],
    green: [0, 0, 0, 0],
    yellow: [0, 0, 0, 0],
    blue: [0, 0, 0, 0],
  };
}

export function LudoBoard({
  match,
  myColor,
  interactionLocked = false,
  onAnimatingChange,
  onSelectToken,
}: LudoBoardProps) {
  const { copy } = useI18n();
  const activeSeatOrder = getActiveSeatOrder(match);
  const safeTokens: FourColorTupleMap = {
    red: normalizeTokenTuple(match?.tokens?.red),
    green: normalizeTokenTuple(match?.tokens?.green),
    yellow: normalizeTokenTuple(match?.tokens?.yellow),
    blue: normalizeTokenTuple(match?.tokens?.blue),
  };
  const safeLegalIndices = toSafeArray<number>(match?.legalTokenIndices);
  const tokensKey = ALL_SEAT_COLORS.map((c) => safeTokens[c].join(',')).join('|');

  const [displayTokens, setDisplayTokens] = useState<FourColorTupleMap>(() =>
    cloneTokenMap(safeTokens)
  );
  const [hopCounts, setHopCounts] = useState<FourColorTupleMap>(() => emptyHopMap());
  const [isSteppingAnim, setIsSteppingAnim] = useState(false);

  const matchIdRef = useRef(match.id);
  const displayTokensRef = useRef(displayTokens);
  displayTokensRef.current = displayTokens;
  const safeTokensRef = useRef(safeTokens);
  safeTokensRef.current = safeTokens;
  const onAnimatingChangeRef = useRef(onAnimatingChange);
  onAnimatingChangeRef.current = onAnimatingChange;

  // Sequential tile-by-tile stepping animation with per-step hop pop & deferred capture snap
  useEffect(() => {
    const targetTokens = safeTokensRef.current;
    if (matchIdRef.current !== match.id) {
      matchIdRef.current = match.id;
      const resetTokens = cloneTokenMap(targetTokens);
      displayTokensRef.current = resetTokens;
      setDisplayTokens(resetTokens);
      setHopCounts(emptyHopMap());
      setIsSteppingAnim(false);
      onAnimatingChangeRef.current?.(false);
      return;
    }

    const tokensDiffer = (a: FourColorTupleMap, b: FourColorTupleMap) =>
      ALL_SEAT_COLORS.some((color) =>
        [0, 1, 2, 3].some((idx) => a[color][idx] !== b[color][idx])
      );

    if (!tokensDiffer(displayTokensRef.current, targetTokens)) {
      setIsSteppingAnim(false);
      onAnimatingChangeRef.current?.(false);
      return;
    }

    setIsSteppingAnim(true);
    onAnimatingChangeRef.current?.(true);

    let stepTimerId: ReturnType<typeof setTimeout> | null = null;
    let settleTimerId: ReturnType<typeof setTimeout> | null = null;
    let rafId: number | null = null;
    let disposed = false;

    const executeOneTick = (): boolean => {
      const prev = displayTokensRef.current;
      const next = cloneTokenMap(prev);
      const stepped: Array<{ color: PlayerSeatColor; idx: number }> = [];
      let anyForwardStep = false;

      const latestTargets = safeTokensRef.current;

      // Phase 1: Advance forward-moving tokens 1 square at a time
      ALL_SEAT_COLORS.forEach((color) => {
        for (let i = 0; i < 4; i++) {
          const cur = prev[color][i];
          const target = latestTargets[color][i];
          if (cur === target) continue;

          if (cur === -1 && target >= 0 && target <= 6) {
            next[color][i] = 0;
            stepped.push({ color, idx: i });
            anyForwardStep = true;
          } else if (cur >= 0 && target > cur && target - cur <= 6) {
            next[color][i] = cur + 1;
            stepped.push({ color, idx: i });
            anyForwardStep = true;
          }
        }
      });

      // Phase 2: Once forward hops finish, resolve captures (-1) or large resync jumps
      let triggeredCapture = false;
      if (!anyForwardStep) {
        ALL_SEAT_COLORS.forEach((color) => {
          for (let i = 0; i < 4; i++) {
            const cur = prev[color][i];
            const target = latestTargets[color][i];
            if (cur === target) continue;
            if (cur >= 0 && target === -1) {
              triggeredCapture = true;
            }
            next[color][i] = target;
            stepped.push({ color, idx: i });
          }
        });
      }

      if (stepped.length > 0) {
        displayTokensRef.current = next;
        setDisplayTokens(next);
        setHopCounts((prevHops) => {
          const nextHops = cloneTokenMap(prevHops);
          for (const s of stepped) {
            nextHops[s.color][s.idx] += 1;
          }
          return nextHops;
        });

        if (triggeredCapture) {
          soundFX.playCapture();
        } else {
          soundFX.playTokenStep();
        }
      }

      return tokensDiffer(next, latestTargets);
    };

    const finishStepping = () => {
      if (stepTimerId) {
        clearTimeout(stepTimerId);
        stepTimerId = null;
      }
      settleTimerId = setTimeout(() => {
        if (disposed) return;
        setIsSteppingAnim(false);
        onAnimatingChangeRef.current?.(false);
      }, LANDING_SETTLE_MS);
    };

    rafId = requestAnimationFrame(() => {
      if (disposed) return;
      let nextTickAt = performance.now();

      const runScheduledTick = () => {
        if (disposed) return;
        const moreSteps = executeOneTick();
        if (!moreSteps) {
          finishStepping();
          return;
        }
        nextTickAt += STEP_INTERVAL_MS;
        const delay = Math.max(16, nextTickAt - performance.now());
        stepTimerId = setTimeout(runScheduledTick, delay);
      };

      runScheduledTick();
    });

    return () => {
      disposed = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (stepTimerId) clearTimeout(stepTimerId);
      if (settleTimerId) clearTimeout(settleTimerId);
    };
  }, [match.id, tokensKey]);

  const canInteract =
    !interactionLocked &&
    !isSteppingAnim &&
    match.phase === 'MOVE' &&
    myColor !== null &&
    !match.players?.[myColor]?.eliminated &&
    match.currentTurn === myColor;

  const getColorLabel = (c: PlayerSeatColor): string => {
    if (c === 'red') return copy.arena.redLabel;
    if (c === 'green') return copy.arena.greenLabel;
    if (c === 'yellow') return copy.arena.yellowLabel;
    return copy.arena.blueLabel;
  };

  // Build active seat token render list with GPU cell offsets
  const tokenItems: Array<{
    color: PlayerSeatColor;
    index: number;
    progress: number;
    row: number;
    col: number;
    offsetXCells: number;
    offsetYCells: number;
    isStacked: boolean;
    isLegal: boolean;
    isStepping: boolean;
    isEliminated: boolean;
    hopCount: number;
  }> = [];

  const cellBuckets = new Map<string, Array<{ color: PlayerSeatColor; index: number }>>();
  activeSeatOrder.forEach((color) => {
    displayTokens[color].forEach((prog, idx) => {
      const coord = getTokenCoord(color, idx, prog);
      const key = `${coord.row.toFixed(2)},${coord.col.toFixed(2)}`;
      if (!cellBuckets.has(key)) cellBuckets.set(key, []);
      cellBuckets.get(key)!.push({ color, index: idx });
    });
  });

  activeSeatOrder.forEach((color) => {
    const isEliminated = Boolean(match.players?.[color]?.eliminated);
    displayTokens[color].forEach((prog, idx) => {
      const coord = getTokenCoord(color, idx, prog);
      const key = `${coord.row.toFixed(2)},${coord.col.toFixed(2)}`;
      const bucket = cellBuckets.get(key) ?? [];
      const slot = bucket.findIndex((b) => b.color === color && b.index === idx);
      const count = bucket.length;

      let offsetXCells = 0;
      let offsetYCells = 0;
      const isStacked = count > 1 && prog >= 0;
      if (isStacked) {
        const angle = (slot / count) * Math.PI * 2;
        offsetXCells = Math.cos(angle) * 0.22;
        offsetYCells = Math.sin(angle) * 0.22;
      }

      const isLegal =
        canInteract &&
        color === myColor &&
        safeLegalIndices.includes(idx);
      const isStepping = prog !== safeTokens[color][idx];

      tokenItems.push({
        color,
        index: idx,
        progress: prog,
        row: coord.row,
        col: coord.col,
        offsetXCells,
        offsetYCells,
        isStacked,
        isLegal,
        isStepping,
        isEliminated,
        hopCount: hopCounts[color][idx],
      });
    });
  });

  // Render non-legal pawns first, legal pawns above them, and actively hopping pawns on top
  tokenItems.sort(
    (a, b) =>
      Number(a.isStepping) * 2 +
      Number(a.isLegal) -
      (Number(b.isStepping) * 2 + Number(b.isLegal))
  );

  return (
    <div className="relative mx-auto w-full max-w-[min(100%,max(280px,calc(100dvh-290px)))] lg:max-w-[580px] aspect-square rounded-2xl border-[3px] sm:border-4 border-[#D4AF37]/75 bg-[#1B140C] p-1.5 sm:p-2.5 shadow-[0_24px_60px_rgba(0,0,0,0.75)]">
      {/* Outer border sits outside the shared 15x15 coordinate space so grid and overlay align 1:1 */}
      <div className="relative h-full w-full rounded-lg ring-2 ring-[#334155]">
        <StaticLudoGrid
          currentTurn={match.currentTurn}
          isFinished={match.phase === 'FINISHED'}
          activeSeatOrder={activeSeatOrder}
          redName={match.players?.red?.displayName ?? copy.arena.redLabel}
          yellowName={match.players?.yellow?.displayName ?? copy.arena.yellowLabel}
          greenName={
            activeSeatOrder.includes('green')
              ? (match.players?.green?.displayName ?? copy.arena.greenLabel)
              : copy.arena.greenLabel
          }
          blueName={
            activeSeatOrder.includes('blue')
              ? (match.players?.blue?.displayName ?? copy.arena.blueLabel)
              : copy.arena.blueLabel
          }
          homeLabel={copy.arena.homeLabel}
        />

        {/* Active Interactive Map-Pin Pawns Animated Step-by-Step via GPU translate3d */}
        <div className="pointer-events-none absolute inset-0 overflow-visible">
          {tokenItems.map((tok) => {
            const hopClass =
              tok.hopCount > 0
                ? tok.hopCount % 2 === 1
                  ? 'animate-pawn-hop-a'
                  : 'animate-pawn-hop-b'
                : '';

            return (
              <div
                key={`${tok.color}-${tok.index}`}
                style={{
                  width: '6.666667%',
                  height: '6.666667%',
                  transform: `translate3d(${(tok.col + tok.offsetXCells) * 100}%, ${(tok.row + tok.offsetYCells) * 100}%, 0)`,
                  transition: 'transform 135ms cubic-bezier(0.25, 0.85, 0.35, 1)',
                  willChange: tok.isStepping ? 'transform' : 'auto',
                }}
                className={`pointer-events-none absolute left-0 top-0 ${
                  tok.isStepping ? 'z-50' : tok.isLegal ? 'z-40' : 'z-20'
                } ${tok.isEliminated ? 'opacity-45' : ''}`}
              >
                <button
                  type="button"
                  disabled={!tok.isLegal}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (tok.isLegal) {
                      onSelectToken(tok.index);
                    }
                  }}
                  aria-label={`${getColorLabel(tok.color)} ${copy.arena.pawnWord} ${tok.index + 1}${tok.isLegal ? ` ${copy.arena.movableTag}` : ''}`}
                  className={`absolute flex items-center justify-center rounded-full touch-manipulation select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FACC15] ${
                    tok.isLegal
                      ? 'pointer-events-auto -inset-[20%] p-[18%] cursor-pointer'
                      : 'pointer-events-none inset-[6.5%]'
                  }`}
                >
                  <span
                    style={{
                      transform:
                        tok.isStacked && !tok.isStepping ? 'scale(0.82)' : undefined,
                    }}
                    className="pointer-events-none block h-full w-full transition-transform duration-150"
                  >
                    <span className={`pointer-events-none block h-full w-full ${hopClass}`}>
                      <span
                        className={`pointer-events-none block h-full w-full ${
                          tok.isLegal ? 'animate-token-ready' : ''
                        }`}
                      >
                        <LudoMapPin
                          color={tok.color}
                          isLegal={tok.isLegal}
                          isFinished={tok.progress === 56}
                        />
                      </span>
                    </span>
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
