import { chargesNow, formatWait, nextChargeIn, type ChargeRule, type StoredCharges } from '../../shared/charges';
import type { Charges } from '../../shared/protocol';
import { IconDrop } from './icons';

/** Paint charges as this device keeps them: the server's count, with times on this device's clock. */
export type LocalCharges = StoredCharges & ChargeRule;

export const toLocalCharges = (c: Charges, now = Date.now()): LocalCharges => ({
  count: c.count,
  max: c.max,
  everyMs: c.everyMs,
  // When the last one came back, so the next one is due `nextInMs` from now.
  at: c.nextInMs === null ? now : now + c.nextInMs - c.everyMs,
});

/** Your paint left on this canvas, and a countdown to the next charge. */
export function ChargeMeter({ charges, now, tint }: { charges: LocalCharges; now: number; /** The paint colour. */ tint: string }) {
  const c = chargesNow(charges, charges, now);
  const wait = nextChargeIn(c, charges, now);
  const every = Math.round(charges.everyMs / 1000);
  return (
    <div
      className={`charges${c.count === 0 ? ' empty' : ''}`}
      role="status"
      title={`Paint: ${c.count} of ${charges.max}. Each pixel uses one; one comes back every ${every} s.`}
      aria-label={`Paint: ${c.count} of ${charges.max}${wait !== null ? `, one more in ${formatWait(wait)}` : ''}`}
    >
      <span className="charges-drop" style={{ color: tint }}>
        <IconDrop />
      </span>
      <span className="charges-count">
        <b>{c.count}</b>/{charges.max}
      </span>
      {wait !== null && <span className="charges-next">+1 in {formatWait(wait)}</span>}
      <span className="charges-bar" style={{ width: `${wait === null ? 100 : Math.max(0, Math.min(100, Math.round((1 - wait / charges.everyMs) * 100)))}%` }} />
    </div>
  );
}
