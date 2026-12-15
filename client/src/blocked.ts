import { useSyncExternalStore } from 'react';

/**
 * Players you've blocked: their names are hidden from you (on leaderboards and their profile, as
 * "Blocked player"). Kept on this device only; nobody is told.
 */
const KEY = 'colorland.blocked';

const read = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : [];
  } catch {
    return [];
  }
};

// The list as last read (the same array until it changes, as useSyncExternalStore needs).
let names: string[] | null = null;
const listeners = new Set<() => void>();
const current = () => (names ??= read());

export function setBlocked(username: string, on: boolean) {
  const name = username.toLowerCase();
  const rest = current().filter((n) => n !== name);
  const next = on ? [...rest, name].slice(-500) : rest;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // (Storage full or off: blocked until this page is closed.)
  }
  names = next;
  for (const l of listeners) l();
}

/** Who you've blocked (lower case), kept up to date: `blocked.includes(name.toLowerCase())`. */
export const useBlocked = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    current,
  );

export const isBlocked = (blocked: string[], username: string) => blocked.includes(username.toLowerCase());
