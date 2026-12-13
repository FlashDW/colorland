import type { Cell } from '../../shared/grid';

/**
 * Testing tool: simulate the player's location. The server offers it only in development, to the
 * browser on the computer running the game (never to players coming in through the phone link), and
 * to the accounts named in LOCATION_TESTERS.
 */
export function DevPanel({
  active,
  onToggle,
  onHere,
  onStep,
  cell,
  hint,
}: {
  active: boolean;
  onToggle: (on: boolean) => void;
  onHere: () => void;
  onStep: (dx: number, dy: number) => void;
  cell: Cell | null;
  /** Who gets this tool, shown on the TEST tag. */
  hint: string;
}) {
  return (
    <div className="dev">
      <label className="dev-toggle">
        <input type="checkbox" checked={active} onChange={(e) => onToggle(e.target.checked)} />
        <span>Simulate location</span>
        <span className="dev-tag" title={hint}>TEST</span>
      </label>
      {active && (
        <>
          <button onClick={onHere}>Move here (map center)</button>
          <div className="dev-pad">
            <span />
            <button onClick={() => onStep(0, -1)} aria-label="North">↑</button>
            <span />
            <button onClick={() => onStep(-1, 0)} aria-label="West">←</button>
            <span className="dev-cell">{cell ? `${cell.x}\n${cell.y}` : '—'}</span>
            <button onClick={() => onStep(1, 0)} aria-label="East">→</button>
            <span />
            <button onClick={() => onStep(0, 1)} aria-label="South">↓</button>
            <span />
          </div>
        </>
      )}
    </div>
  );
}
