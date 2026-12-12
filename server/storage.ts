import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';

/** Where the game database lives if DB_PATH is not set. */
export const LEGACY_DB_PATH = join('data', 'colorland.db');

/**
 * On Windows the database goes in the user's local app-data folder rather than next to the code:
 * projects often sit inside OneDrive (Desktop, Documents), and syncing a live SQLite database
 * can lock or corrupt it. Elsewhere it stays in ./data.
 */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.DB_PATH) return env.DB_PATH;
  if (platform === 'win32' && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, 'Colorland', 'colorland.db');
  return LEGACY_DB_PATH;
}

/**
 * Copies an existing database to its new home, once. The copy is a consistent snapshot (it
 * includes anything still in the write-ahead log) and the old file is left where it was.
 * Returns true if a copy was made.
 */
export function copyDatabaseOnce(from: string, to: string): boolean {
  if (from === to || existsSync(to) || !existsSync(from)) return false;
  mkdirSync(dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  try {
    const src = new DatabaseSync(from, { readOnly: true });
    try {
      src.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
    } finally {
      src.close();
    }
    if (existsSync(to)) return false; // another server started at the same moment and won
    renameSync(tmp, to);
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}
