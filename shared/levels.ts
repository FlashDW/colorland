/**
 * Levels and achievements. Each achievement is a goal for one of a player's counts (pixels drawn,
 * distance walked while drawing, …). Reaching it gives XP, and XP sets the player's level. The
 * level sets how wide a trail they draw: 1 pixel at level 1, up to 6 pixels at level 6.
 * Shared by the server (which draws the trail) and the game (which shows the progress).
 */

/** What a player has done, as counted by the server (see Store.recordProgress). */
export type StatKey = 'painted' | 'distance' | 'days' | 'places' | 'captured' | 'owned';
export const STAT_KEYS: StatKey[] = ['painted', 'distance', 'days', 'places', 'captured', 'owned'];
export type Counts = Record<StatKey, number>;

const plain = (n: number) => n.toLocaleString('en');
/** Metres as the game shows them: "800 m", "1 km", "12.5 km". */
export const formatDistance = (m: number) =>
  m < 1000 ? `${Math.floor(m)} m` : `${(Math.floor(m / 100) / 10).toLocaleString('en')} km`;

/** Each count, as the achievement list describes it. `show` writes a value of it. */
export const STATS: Record<StatKey, { title: string; goal: (n: string) => string; show: (n: number) => string; hint?: string }> = {
  painted: { title: 'Drawing', goal: (n) => `Draw ${n} pixels`, show: plain },
  distance: { title: 'Walking', goal: (n) => `Walk ${n} while drawing`, show: formatDistance },
  days: { title: 'Days', goal: (n) => `Draw on ${n} different days`, show: plain },
  places: {
    title: 'Places',
    goal: (n) => `Draw in ${n} different places`,
    show: plain,
    hint: 'A place is a square of the map about 1 km across.',
  },
  captured: { title: 'Takeovers', goal: (n) => `Take ${n} pixels from other teams`, show: plain },
  owned: { title: 'Land', goal: (n) => `Hold ${n} pixels at once`, show: plain },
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
  ...tiers('distance', [[1_000, 'Stroller', 25], [10_000, 'Walker', 100], [50_000, 'Hiker', 250], [200_000, 'Trekker', 500]]),
  ...tiers('days', [[2, 'Back again', 25], [7, 'Regular', 100], [30, 'Devoted', 250], [100, 'Fixture', 500]]),
  ...tiers('places', [[2, 'Wanderer', 25], [5, 'Explorer', 75], [20, 'Traveller', 200], [50, 'Globetrotter', 400]]),
  ...tiers('captured', [[25, 'Raider', 50], [250, 'Conqueror', 150], [2_500, 'Warlord', 300]]),
  ...tiers('owned', [[100, 'Landowner', 50], [1_000, 'Landlord', 150], [5_000, 'Tycoon', 300]]),
];

/**
 * XP needed for each level (level 1 is the first entry), and the width of the trail it draws, in
 * pixels: everything within that many pixels of your path turns your team's colour.
 */
export const LEVELS: { xp: number; width: number }[] = [
  { xp: 0, width: 1 },
  { xp: 100, width: 2 },
  { xp: 300, width: 3 },
  { xp: 700, width: 4 },
  { xp: 1_400, width: 5 },
  { xp: 2_400, width: 6 },
];
export const MAX_LEVEL = LEVELS.length;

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

/** How many pixels wide a player of this level draws. */
export const trailWidth = (level: number) => LEVELS[Math.min(MAX_LEVEL, Math.max(1, level)) - 1].width;

/** Everything the game shows about a player's level. */
export function levelInfo(counts: Partial<Counts>) {
  const xp = xpOf(counts);
  const level = levelOf(xp);
  const next = level < MAX_LEVEL ? { level: level + 1, ...LEVELS[level] } : null;
  return { xp, level, width: trailWidth(level), levelXp: LEVELS[level - 1].xp, next };
}
