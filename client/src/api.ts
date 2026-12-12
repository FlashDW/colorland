import type { AreaMap, AreaScope, AuthResult, BoardScope, CanvasId, EditTuple, Leaderboard, Period, PixelDTO, PlayerStats, ServerConfig } from '../../shared/protocol';

const TOKEN_KEY = 'colorland.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string) => localStorage.setItem(TOKEN_KEY, t);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

async function json<T>(r: Response): Promise<T> {
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const err = new Error((body as { error?: string }).error ?? `Request failed (${r.status})`);
    throw Object.assign(err, { status: r.status });
  }
  // A reply cut short (e.g. its request was cancelled) is an error, not an empty answer.
  return (await r.json()) as T;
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
  settings: (token: string, settings: { hideName: boolean }) =>
    post('/api/settings', settings, token).then((r) => json<PlayerStats>(r)),
  me: (token: string) =>
    fetch('/api/me', { headers: { authorization: `Bearer ${token}` } }).then((r) => json<PlayerStats>(r)),
  player: (username: string) =>
    fetch(`/api/players/${encodeURIComponent(username)}`).then((r) => json<PlayerStats>(r)),
  /**
   * A leaderboard. Every scope but the world is for an area: the one around cell `where`, or one
   * picked on the map (`{ area: id }`). With a token it includes your place.
   */
  leaderboard: (
    canvas: CanvasId,
    scope: BoardScope,
    period: Period,
    where: { x: number; y: number } | { area: string } | null,
    token: string | null,
    signal?: AbortSignal,
  ) => {
    const at = !where ? '' : 'area' in where ? `&area=${encodeURIComponent(where.area)}` : `&x=${where.x}&y=${where.y}`;
    return fetch(`/api/leaderboard?canvas=${canvas}&scope=${scope}&period=${period}${at}`, {
      signal,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }).then((r) => json<Leaderboard>(r));
  },
  /** Neighbourhoods or cities in a view (outlines except for `have`), and team totals per area. */
  areas: (canvas: CanvasId, scope: AreaScope, period: Period, view: number[], have: string[], signal?: AbortSignal) => {
    const [w, s, e, n] = view.map((v) => v.toFixed(5));
    const q = `canvas=${canvas}&scope=${scope}&period=${period}&w=${w}&s=${s}&e=${e}&n=${n}&have=${have.map(encodeURIComponent).join(',')}`;
    return fetch(`/api/areas?${q}`, { signal }).then((r) => json<AreaMap>(r));
  },
  /** Painted pixels of a chunk. Signed in, your own pixels keep your name even if you hide it. */
  chunk: (canvas: CanvasId, cx: number, cy: number, signal?: AbortSignal) => {
    const token = getToken();
    return fetch(`/api/chunks/${canvas}/${cx}/${cy}`, { signal, headers: token ? { authorization: `Bearer ${token}` } : {} }).then((r) =>
      json<{ pixels: PixelDTO[] }>(r),
    );
  },
  heat: (canvas: CanvasId, level: number, a: { x0: number; y0: number; x1: number; y1: number }, signal?: AbortSignal) =>
    fetch(`/api/heat?canvas=${canvas}&level=${level}&x0=${a.x0}&y0=${a.y0}&x1=${a.x1}&y1=${a.y1}`, { signal }).then((r) =>
      json<{ level: number; cells: number[] }>(r),
    ),
  edits: (canvas: CanvasId, a: { x0: number; y0: number; x1: number; y1: number }) =>
    fetch(`/api/edits?canvas=${canvas}&x0=${a.x0}&y0=${a.y0}&x1=${a.x1}&y1=${a.y1}`).then((r) =>
      json<{ edits: EditTuple[]; truncated: boolean }>(r),
    ),
};
