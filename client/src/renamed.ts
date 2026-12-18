/** What the game saves on this device (sign-in, settings, a walk in progress) is under this prefix. */
export const SAVED_PREFIX = 'paperirl.';
/** …and was under this one while the game was called Colorland. */
const OLD_PREFIX = 'colorland.';

/**
 * Moves what was saved under the game's old name to its new one, so nobody is signed out and no
 * walk or setting is lost. Run before anything reads what was saved.
 */
export function carryOverOldNames(stores: Storage[]) {
  for (const store of stores) {
    try {
      const old: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key?.startsWith(OLD_PREFIX)) old.push(key);
      }
      for (const oldKey of old) {
        const value = store.getItem(oldKey);
        const key = SAVED_PREFIX + oldKey.slice(OLD_PREFIX.length);
        // (Removed first, so a nearly full storage has room for it under the new name.)
        store.removeItem(oldKey);
        if (value === null || store.getItem(key) !== null) continue;
        try {
          store.setItem(key, value);
        } catch {
          store.setItem(oldKey, value);
        }
      }
    } catch {
      // (Storage off: nothing was saved.)
    }
  }
}
