import type { Cell } from '../../shared/grid';

/** Development-only: simulate the player's location. Not bundled into production builds. */
export function DevPanel({
  active,
  onToggle,
  onHere,
  onStep,
  cell,
}: {
  active: boolean;
  onToggle: (on: boolean) => void;
  onHere: () => void;
  onStep: (dx: number, dy: number) => void;
  cell: Cell | null;
}) {
  return (
    <div className="dev">
      <label className="dev-toggle">
        <input type="checkbox" checked={active} onChange={(e) => onToggle(e.target.checked)} />
        <span>Simulate location</span>
        <span className="dev-tag">DEV</span>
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
