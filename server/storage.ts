import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join } from 'node:path';

/** Where the game database lives if DB_PATH is not set. */
export const LEGACY_DB_PATH = join('data', 'colorland.db');

/**
 * On Windows the database goes in the user's local app-data folder rather than next to the code:
 * projects often sit inside OneDrive (Desktop, Documents), and syncing a live SQLite database
 * can lock or corrupt it. Elsewhere it stays in ./data.
 */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  if (env.DB_PATH) return env.DB_PATH;
  // Hosted on Railway with a volume attached: keep the data on the volume (anything else is wiped
  // on every update).
  if (env.RAILWAY_VOLUME_MOUNT_PATH) return join(env.RAILWAY_VOLUME_MOUNT_PATH, 'colorland.db');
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

/** Copies saved before an upgrade or a map reset (colorland-before-….db) are kept this long. */
export const ONE_OFF_COPY_DAYS = 30;

/**
 * Keeps one copy of the database per day in a "backups" folder next to it
 * (colorland-YYYY-MM-DD.db), deleting all but the newest `keep`, and the copies saved before
 * upgrades once they are ONE_OFF_COPY_DAYS old (so deleted accounts don't live on in them). Makes
 * today's copy if it is missing (safe while the game is running) and returns its path; otherwise
 * returns null.
 */
export function backupDatabase(dbPath: string, keep: number, now = new Date()): string | null {
  if (!(keep > 0) || !existsSync(dbPath)) return null;
  const dir = join(dirname(dbPath), 'backups');
  const name = basename(dbPath).replace(/\.db$/, '');
  const file = join(dir, `${name}-${now.toISOString().slice(0, 10)}.db`);
  if (existsSync(file)) return null;
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
  renameSync(tmp, file);
  const copies = readdirSync(dir)
    .filter((f) => /^.+-\d{4}-\d{2}-\d{2}\.db$/.test(f) && f.startsWith(`${name}-`))
    .sort();
  for (const f of copies.slice(0, Math.max(0, copies.length - keep))) rmSync(join(dir, f), { force: true });
  for (const f of readdirSync(dir)) {
    if (!f.startsWith(`${name}-before-`) || !f.endsWith('.db')) continue;
    if (now.getTime() - statSync(join(dir, f)).mtimeMs > ONE_OFF_COPY_DAYS * 86_400_000) rmSync(join(dir, f), { force: true });
  }
  return file;
}
