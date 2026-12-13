/**
 * Levels and achievements. Each achievement is a goal for one of a player's counts (pixels painted,
 * days they painted on, …). Reaching it gives XP, and XP sets the player's level. The level sets
 * the size of the square around them that they can paint in (5×5 at level 1, up to 15×15 at
 * level 6) and how many drops of paint they can hold on each canvas (20, up to 80).
 * Shared by the server (which enforces the square) and the game (which shows the progress).
 */

/** What a player has done, as counted by the server (see Store.recordProgress). */
export type StatKey = 'painted' | 'days' | 'places' | 'colors' | 'battle' | 'captured' | 'owned';
export const STAT_KEYS: StatKey[] = ['painted', 'days', 'places', 'colors', 'battle', 'captured', 'owned'];
export type Counts = Record<StatKey, number>;

/** Each count, as the achievement list describes it. */
export const STATS: Record<StatKey, { title: string; goal: (n: string) => string; hint?: string }> = {
  painted: { title: 'Painting', goal: (n) => `Paint ${n} pixels` },
  days: { title: 'Days', goal: (n) => `Paint on ${n} different days` },
  places: {
    title: 'Places',
    goal: (n) => `Paint in ${n} different places`,
    hint: 'A place is a square of the map about 1 km across.',
  },
  colors: { title: 'Colours', goal: (n) => `Use ${n} different colours in Free draw` },
  battle: { title: 'Competition', goal: (n) => `Paint ${n} pixels in Competition` },
  captured: { title: 'Takeovers', goal: (n) => `Paint over ${n} of the other team's pixels` },
  owned: { title: 'Land', goal: (n) => `Own ${n} pixels at once` },
};

export interface Achievement {
  id: string;
  stat: StatKey;
  goal: number;
  xp: number;
  name: string;
}

const tiers = (stat: StatKey, list: [goal: number, name: string, xp: number][]): Achievement[] =>
  list.map(([goal, name, xp]) => ({ id: `${stat}-${goal}`, stat, goal, xp, name }));

/** Every achievement, each count's goals from easiest to hardest. */
export const ACHIEVEMENTS: Achievement[] = [
  ...tiers('painted', [[10, 'First strokes', 25], [100, 'Painter', 50], [500, 'Artist', 100], [2_000, 'Muralist', 200], [10_000, 'Master painter', 400], [50_000, 'Legend', 600]]),
  ...tiers('days', [[2, 'Back again', 25], [7, 'Regular', 100], [30, 'Devoted', 250], [100, 'Fixture', 500]]),
  ...tiers('places', [[2, 'Wanderer', 25], [5, 'Explorer', 75], [20, 'Traveller', 200], [50, 'Globetrotter', 400]]),
  ...tiers('colors', [[5, 'Colourful', 25], [12, 'Rainbow', 75], [18, 'Full palette', 150]]),
  ...tiers('battle', [[10, 'Recruit', 25], [250, 'Soldier', 100], [2_000, 'Veteran', 250]]),
  ...tiers('captured', [[25, 'Raider', 50], [250, 'Conqueror', 150], [2_500, 'Warlord', 300]]),
  ...tiers('owned', [[100, 'Landowner', 50], [1_000, 'Landlord', 150], [5_000, 'Tycoon', 300]]),
];

/**
 * XP needed for each level (level 1 is the first entry), and what it gives: you paint within
 * `reach` cells of your own (a square of 2 × reach + 1 cells across), and hold up to `charges`
 * drops of paint on each canvas (one comes back every 30 s; see shared/charges.ts).
 */
export const LEVELS: { xp: number; reach: number; charges: number }[] = [
  { xp: 0, reach: 2, charges: 20 }, // 5×5
  { xp: 100, reach: 3, charges: 30 }, // 7×7
  { xp: 300, reach: 4, charges: 40 }, // 9×9
  { xp: 700, reach: 5, charges: 50 }, // 11×11
  { xp: 1_400, reach: 6, charges: 65 }, // 13×13
  { xp: 2_400, reach: 7, charges: 80 }, // 15×15
];
export const MAX_LEVEL = LEVELS.length;
export const MAX_REACH = LEVELS[MAX_LEVEL - 1].reach;

/** Cells across the square for a reach: 2 → 5 (a 5×5 square). */
export const squareSize = (reach: number) => 2 * reach + 1;

export const hasEarned = (a: Achievement, counts: Partial<Counts>) => (counts[a.stat] ?? 0) >= a.goal;

/** The achievements these counts have reached. */
export const earned = (counts: Partial<Counts>) => ACHIEVEMENTS.filter((a) => hasEarned(a, counts));

export const xpOf = (counts: Partial<Counts>) => earned(counts).reduce((sum, a) => sum + a.xp, 0);

/** The level (1 to MAX_LEVEL) this much XP reaches. */
export function levelOf(xp: number): number {
  let level = 1;
  while (level < MAX_LEVEL && xp >= LEVELS[level].xp) level++;
  return level;
}

const levelRow = (level: number) => LEVELS[Math.min(MAX_LEVEL, Math.max(1, level)) - 1];
export const reachOf = (level: number) => levelRow(level).reach;
/** The most drops of paint a player of this level holds on each canvas. */
export const chargesOfLevel = (level: number) => levelRow(level).charges;

/** Everything the game shows about a player's level. */
export function levelInfo(counts: Partial<Counts>) {
  const xp = xpOf(counts);
  const level = levelOf(xp);
  const reach = reachOf(level);
  const next = level < MAX_LEVEL ? { level: level + 1, ...LEVELS[level] } : null;
  return { xp, level, reach, size: squareSize(reach), charges: chargesOfLevel(level), levelXp: LEVELS[level - 1].xp, next };
}
