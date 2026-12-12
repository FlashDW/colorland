import type { Leaderboards, PixelDTO, PlayerStats, ServerConfig } from '../../shared/protocol';

const TOKEN_KEY = 'colorland.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string) => localStorage.setItem(TOKEN_KEY, t);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

async function json<T>(r: Response): Promise<T> {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as { error?: string }).error ?? `Request failed (${r.status})`);
  return body as T;
}

export const api = {
  config: () => fetch('/api/config').then((r) => json<ServerConfig>(r)),
  register: (username: string) =>
    fetch('/api/players', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username }),
    }).then((r) => json<{ username: string; token: string }>(r)),
  me: (token: string) =>
    fetch('/api/me', { headers: { authorization: `Bearer ${token}` } }).then((r) => json<PlayerStats>(r)),
  player: (username: string) =>
    fetch(`/api/players/${encodeURIComponent(username)}`).then((r) => json<PlayerStats>(r)),
  leaderboard: () => fetch('/api/leaderboard').then((r) => json<Leaderboards>(r)),
  chunk: (cx: number, cy: number, signal?: AbortSignal) =>
    fetch(`/api/chunks/${cx}/${cy}`, { signal }).then((r) => json<{ pixels: PixelDTO[] }>(r)),
};
