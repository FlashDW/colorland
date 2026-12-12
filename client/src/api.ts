import type { AuthResult, BoardScope, CanvasId, EditTuple, Leaderboard, Period, PixelDTO, PlayerStats, ServerConfig } from '../../shared/protocol';

const TOKEN_KEY = 'colorland.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string) => localStorage.setItem(TOKEN_KEY, t);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

async function json<T>(r: Response): Promise<T> {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error((body as { error?: string }).error ?? `Request failed (${r.status})`);
    throw Object.assign(err, { status: r.status });
  }
  return body as T;
}

const post = (path: string, body: object, token?: string | null) =>
  fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

export const api = {
  config: () => fetch('/api/config').then((r) => json<ServerConfig>(r)),
  register: (username: string, password: string) => post('/api/register', { username, password }).then((r) => json<AuthResult>(r)),
  login: (username: string, password: string) => post('/api/login', { username, password }).then((r) => json<AuthResult>(r)),
  logout: (token: string) => post('/api/logout', {}, token).catch(() => undefined),
  setPassword: (token: string, password: string, current?: string) =>
    post('/api/password', { password, current }, token).then((r) => json<{ ok: true; signedOutOthers: boolean }>(r)),
  me: (token: string) =>
    fetch('/api/me', { headers: { authorization: `Bearer ${token}` } }).then((r) => json<PlayerStats>(r)),
  player: (username: string) =>
    fetch(`/api/players/${encodeURIComponent(username)}`).then((r) => json<PlayerStats>(r)),
  /** A leaderboard; every scope but the world is the area around cell `at`. With a token it includes your place. */
  leaderboard: (
    canvas: CanvasId,
    scope: BoardScope,
    period: Period,
    at: { x: number; y: number } | null,
    token: string | null,
    signal?: AbortSignal,
  ) =>
    fetch(`/api/leaderboard?canvas=${canvas}&scope=${scope}&period=${period}${at ? `&x=${at.x}&y=${at.y}` : ''}`, {
      signal,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }).then((r) => json<Leaderboard>(r)),
  chunk: (canvas: CanvasId, cx: number, cy: number, signal?: AbortSignal) =>
    fetch(`/api/chunks/${canvas}/${cx}/${cy}`, { signal }).then((r) => json<{ pixels: PixelDTO[] }>(r)),
  heat: (canvas: CanvasId, level: number, a: { x0: number; y0: number; x1: number; y1: number }, signal?: AbortSignal) =>
    fetch(`/api/heat?canvas=${canvas}&level=${level}&x0=${a.x0}&y0=${a.y0}&x1=${a.x1}&y1=${a.y1}`, { signal }).then((r) =>
      json<{ level: number; cells: number[] }>(r),
    ),
  edits: (canvas: CanvasId, a: { x0: number; y0: number; x1: number; y1: number }) =>
    fetch(`/api/edits?canvas=${canvas}&x0=${a.x0}&y0=${a.y0}&x1=${a.x1}&y1=${a.y1}`).then((r) =>
      json<{ edits: EditTuple[]; truncated: boolean }>(r),
    ),
};
