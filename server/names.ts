/**
 * Usernames other players see (on the leaderboards and profiles): names that are plainly offensive,
 * or that pass for the game's own staff, can't be picked. A short list, not a complete one: the
 * game's owner can rename anyone, and players can report names (see the reports in app.ts).
 */

/** Offensive however they are joined to other letters (none is part of an ordinary word or name). */
const ANYWHERE = [
  'fuck', 'cunt', 'nigger', 'nigga', 'faggot', 'retard', 'whore', 'bitch', 'hitler', 'pedophil', 'paedophil',
  'porno', 'pornstar', 'pornhub', 'jizz', 'wanker', 'twat', 'asshole', 'dickhead', 'cocksuck', 'blowjob',
  'handjob', 'dildo', 'penis', 'vagina', 'nazis', 'siegheil', 'gaschamber', 'tranny', 'shithead', 'shitface',
  'bullshit', 'motherf', 'slut', 'cumshot',
];
/**
 * Offensive as a whole name or one part of it (between separators, digits or a capital letter):
 * they are inside ordinary words and names too (Dickens, Sussex, therapist, Pornchai…).
 */
const WHOLE = [
  'shit', 'cock', 'dick', 'sex', 'anal', 'cum', 'tits', 'titty', 'boobs', 'pussy', 'nazi', 'chink', 'spic',
  'fag', 'ass', 'arse', 'piss', 'rape', 'raped', 'rapist', 'coon', 'gook', 'wetback', 'porn', 'wank', 'kkk',
];
/** Passing for the game's own staff. */
const STAFF = ['admin', 'administrator', 'moderator', 'mod', 'colorland', 'official', 'support', 'staff', 'system', 'owner'];
const STAFF_START = ['admin', 'moderator', 'colorland', 'official'];

// Letters and digits players use to spell around a list (n1gger, 4ss).
const LOOKALIKE: Record<string, string> = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g' };

/** Why a username can't be used (null: it can). */
export function nameProblem(username: string): string | null {
  const lower = username.toLowerCase();
  // The parts between separators, digits and capitals (BigDick99), and the whole name's letters
  // (digits read as the letters they look like).
  const parts = username
    .split(/[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/)
    .map((p) => p.toLowerCase())
    .filter(Boolean);
  const letters = [...lower].map((c) => LOOKALIKE[c] ?? c).join('').replace(/[^a-z]/g, '');
  const squeezed = letters.replace(/(.)\1+/g, '$1'); // fuuuck
  // (Places whose names have a word of the list inside.)
  const forms = [letters, squeezed].map((f) => f.replace(/scunthorpe|penistone/g, ''));
  const offensive =
    ANYWHERE.some((w) => forms.some((f) => f.includes(w))) ||
    WHOLE.some((w) => forms.includes(w) || parts.includes(w));
  if (offensive) return 'Please pick a different name: that one is not allowed.';
  if (STAFF.some((w) => forms.includes(w)) || STAFF_START.some((w) => letters.startsWith(w))) {
    return 'Please pick a different name: that one looks like the game’s own staff.';
  }
  return null;
}
