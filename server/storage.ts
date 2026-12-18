import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join } from 'node:path';

/** The database's file name. */
const DB_FILE = 'paperirl.db';

/**
 * Where the database was kept in the project folder: on Windows before it moved out of it, and
 * elsewhere until the game was renamed from Colorland to paper.irl.
 */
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
  if (env.RAILWAY_VOLUME_MOUNT_PATH) return join(env.RAILWAY_VOLUME_MOUNT_PATH, DB_FILE);
  if (platform === 'win32' && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, 'paper.irl', DB_FILE);
  return join('data', DB_FILE);
}

/** Where defaultDbPath was while the game was called Colorland (null when DB_PATH is set). */
export function oldDefaultDbPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  if (env.DB_PATH) return null;
  if (env.RAILWAY_VOLUME_MOUNT_PATH) return join(env.RAILWAY_VOLUME_MOUNT_PATH, 'colorland.db');
  if (platform === 'win32' && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, 'Colorland', 'colorland.db');
  return LEGACY_DB_PATH;
}

/**
 * Moves the database saved under the game's old name (oldDefaultDbPath) to its new one, with its
 * copies in "backups", once. Nothing moves while another program has it open, or if the move
 * fails: the game then goes on using it where it is, and the move is tried again at the next
 * start. Returns where the database is now.
 */
export function moveRenamedDatabase(from: string, to: string): { path: string; moved: boolean } {
  if (from === to || existsSync(to) || !existsSync(from)) return { path: to, moved: false };
  try {
    // Fold the write-ahead log into the file, so the file alone is the whole database. Closing
    // the last connection to it deletes the log; if the log is still there, someone else has it
    // open.
    const db = new DatabaseSync(from);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    if (existsSync(`${from}-wal`) || existsSync(`${from}-journal`)) return { path: from, moved: false };
    rmSync(`${from}-shm`, { force: true });
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
  } catch {
    return { path: from, moved: false };
  }
  moveCopies(from, to);
  return { path: to, moved: true };
}

/** Moves and renames the copies of a renamed database (see backupDatabase); the rest stays. */
function moveCopies(from: string, to: string) {
  const oldName = basename(from).replace(/\.db$/, '');
  const newName = basename(to).replace(/\.db$/, '');
  const oldDir = join(dirname(from), 'backups');
  const newDir = join(dirname(to), 'backups');
  try {
    if (existsSync(oldDir)) {
      mkdirSync(newDir, { recursive: true });
      for (const f of readdirSync(oldDir)) {
        if (!f.startsWith(`${oldName}-`) || !f.endsWith('.db')) continue;
        const copy = join(newDir, newName + f.slice(oldName.length));
        if (!existsSync(copy)) renameSync(join(oldDir, f), copy);
      }
    }
    // The old folder, if it was a folder of its own and nothing else is left in it.
    if (dirname(from) !== dirname(to)) {
      if (existsSync(oldDir)) rmdirSync(oldDir);
      rmdirSync(dirname(from));
    }
  } catch {
    // (A copy left behind is still a good copy.)
  }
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

/** Copies saved before an upgrade or a map reset (paperirl-before-….db) are kept this long. */
export const ONE_OFF_COPY_DAYS = 30;

/**
 * Keeps one copy of the database per day in a "backups" folder next to it
 * (paperirl-YYYY-MM-DD.db), deleting all but the newest `keep`, and the copies saved before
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
