import {
  ACHIEVEMENTS,
  STATS,
  STAT_KEYS,
  chargesOfLevel,
  hasEarned,
  levelInfo,
  reachOf,
  squareSize,
  type Achievement,
  type Counts,
} from '../../shared/levels';

const fmt = (n: number) => n.toLocaleString();
const square = (reach: number) => `${squareSize(reach)}×${squareSize(reach)}`;

/** "Level 3 · 9×9 square", for anyone's profile. */
export const levelLine = (level: number) => `Level ${level} · ${square(reachOf(level))} square`;

/** Your level, XP, and how far it is to the next level. */
export function LevelCard({ counts }: { counts: Counts }) {
  const info = levelInfo(counts);
  const span = info.next ? info.next.xp - info.levelXp : 1;
  const done = info.next ? info.xp - info.levelXp : 1;
  return (
    <div className="level-card">
      <div className="level-head">
        <span className="level-badge" aria-hidden>{info.level}</span>
        <span className="level-title">
          <b>Level {info.level}</b>
          <span className="small muted">
            A {square(info.reach)} square and {info.charges} drops of paint
          </span>
        </span>
        <span className="level-xp">{fmt(info.xp)} XP</span>
      </div>
      <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={span} aria-valuenow={done} aria-label="XP toward the next level">
        <span style={{ width: `${Math.min(100, (done / span) * 100)}%` }} />
      </div>
      <p className="small muted level-next">
        {info.next
          ? `${fmt(info.next.xp - info.xp)} XP to level ${info.next.level}: a ${square(info.next.reach)} square and ${info.next.charges} drops. Earn XP with achievements.`
          : 'Top level: the biggest square and the most paint there is.'}
      </p>
    </div>
  );
}

/** Every achievement, one row per count: the next goal, how close you are, and what you have earned. */
export function AchievementList({ counts }: { counts: Counts }) {
  const total = ACHIEVEMENTS.length;
  const got = ACHIEVEMENTS.filter((a) => hasEarned(a, counts)).length;
  return (
    <div className="achievements">
      <h4>
        Achievements <span className="muted">{got} of {total}</span>
      </h4>
      <ul>
        {STAT_KEYS.map((stat) => {
          const tiers = ACHIEVEMENTS.filter((a) => a.stat === stat);
          const won = tiers.filter((a) => hasEarned(a, counts));
          const next = tiers.find((a) => !hasEarned(a, counts));
          const value = counts[stat];
          const from = won.at(-1)?.goal ?? 0;
          const pct = next ? Math.min(100, ((value - from) / (next.goal - from)) * 100) : 100;
          return (
            <li key={stat} className={next ? '' : 'done'}>
              <div className="ach-head">
                <b>{STATS[stat].title}</b>
                <span className="pips" aria-label={`${won.length} of ${tiers.length} earned`}>
                  {tiers.map((a) => (
                    <span key={a.id} className={hasEarned(a, counts) ? 'on' : ''} title={a.name} />
                  ))}
                </span>
                <span className="ach-count">{next ? `${fmt(value)} / ${fmt(next.goal)}` : `${fmt(value)} ✓`}</span>
              </div>
              {next ? (
                <p className="small ach-next">
                  <span>
                    <b>{next.name}</b>: {STATS[stat].goal(fmt(next.goal))}
                  </span>
                  <span className="ach-xp">+{next.xp} XP</span>
                </p>
              ) : (
                <p className="small ach-next muted">All {tiers.length} earned.</p>
              )}
              <div className="bar thin">
                <span style={{ width: `${pct}%` }} />
              </div>
              {won.length > 0 && <p className="small muted ach-won">Earned: {won.map((a) => a.name).join(', ')}</p>}
              {STATS[stat].hint && <p className="small muted ach-hint">{STATS[stat].hint}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What to say about achievements just earned (and a level just reached, if any). */
export function celebrationText(fresh: Achievement[], newLevel: number | null): { title: string; text: string } {
  const xp = fresh.reduce((n, a) => n + a.xp, 0);
  const names = fresh.map((a) => a.name).join(', ');
  if (newLevel) {
    return {
      title: `Level ${newLevel}!`,
      text: `Your square is now ${square(reachOf(newLevel))} and you hold ${chargesOfLevel(newLevel)} drops of paint.${fresh.length ? ` ${names}: +${fmt(xp)} XP.` : ''}`,
    };
  }
  if (fresh.length === 1) {
    const a = fresh[0];
    return { title: `Achievement: ${a.name}`, text: `${STATS[a.stat].goal(fmt(a.goal))}. +${fmt(a.xp)} XP` };
  }
  return { title: `${fresh.length} achievements`, text: `${names}. +${fmt(xp)} XP` };
}
