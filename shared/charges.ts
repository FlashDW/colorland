/**
 * Paint charges: painting a pixel (one that actually changes) uses one; one comes back every
 * `everyMs`, up to `max`. Each canvas has its own. A player's charges are stored as the count they
 * had at a moment (`at`), so nothing needs a timer; anyone not seen yet has a full set.
 */
export interface ChargeRule {
  max: number;
  everyMs: number;
}

export interface StoredCharges {
  count: number;
  /** When the last charge came back (ms since 1970), or when the count was last full. */
  at: number;
}

/** A player's charges at `now`, counting the ones that came back since they were stored. */
export function chargesNow(stored: StoredCharges | null, rule: ChargeRule, now: number): StoredCharges {
  if (!stored || stored.count >= rule.max) return { count: rule.max, at: now };
  const back = Math.max(0, Math.floor((now - stored.at) / rule.everyMs));
  const count = stored.count + back;
  return count >= rule.max ? { count: rule.max, at: now } : { count, at: stored.at + back * rule.everyMs };
}

/** Milliseconds until the next charge comes back, or null when full. */
export function nextChargeIn(c: StoredCharges, rule: ChargeRule, now: number): number | null {
  return c.count >= rule.max ? null : Math.max(0, c.at + rule.everyMs - now);
}

/** "0:23", for a countdown. */
export function formatWait(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
