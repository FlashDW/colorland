import type {
  Account,
  AreaMap,
  AreaScope,
  AuthResult,
  BoardScope,
  ChunkRuns,
  EditTuple,
  Leaderboard,
  LoginProvider,
  Period,
  PlayerStats,
  ReportedPlayer,
  ReportReason,
  ServerConfig,
  SignInReply,
} from '../../shared/protocol';

import { SERVER } from './native';

const TOKEN_KEY = 'colorland.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string) => localStorage.setItem(TOKEN_KEY, t);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

async function json<T>(r: Response): Promise<T> {
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const { error, field } = body as { error?: string; field?: string };
    const err = new Error(error ?? `Request failed (${r.status})`);
    throw Object.assign(err, { status: r.status, field });
  }
  // A reply cut short (e.g. its request was cancelled) is an error, not an empty answer.
  return (await r.json()) as T;
}

const post = (path: string, body: object, token?: string | null) =>
  fetch(SERVER + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

type Area = { x0: number; y0: number; x1: number; y1: number };
const box = (a: Area) => `x0=${a.x0}&y0=${a.y0}&x1=${a.x1}&y1=${a.y1}`;

export const api = {
  config: () => fetch(`${SERVER}/api/config`).then((r) => json<ServerConfig>(r)),
  /** A new account; with an email, a link to confirm it is sent there. */
  register: (username: string, password: string, email?: string) =>
    post('/api/register', { username, password, ...(email ? { email } : {}) }).then((r) => json<AuthResult>(r)),
  /** Log in with a username, or with an account's confirmed email. */
  login: (username: string, password: string) => post('/api/login', { username, password }).then((r) => json<AuthResult>(r)),
  /** Emails a link to set a new password, if the account has a confirmed email. Always answers ok. */
  forgotPassword: (login: string) => post('/api/password/forgot', { login }).then((r) => json<{ ok: true }>(r)),
  /** Sets a new password with an emailed link: logs out everywhere else and in here. */
  resetPassword: (link: string, password: string) =>
    post('/api/password/reset', { token: link, password }).then((r) => json<AuthResult>(r)),
  confirmEmail: (link: string) => post('/api/email/confirm', { token: link }).then((r) => json<{ ok: true; email: string }>(r)),
  /** Sends a link to confirm a new email (null removes the account's email). */
  setEmail: (token: string, email: string | null) =>
    post('/api/email', { email }, token).then((r) => json<{ ok: true; account: Account }>(r)),
  cancelEmail: (token: string) => post('/api/email/cancel', {}, token).then((r) => json<{ ok: true; account: Account }>(r)),
  /** Sign in with a Google or Apple ID token. A first sign-in asks for a username (`needsName`). */
  signIn: (provider: LoginProvider, idToken: string, name?: string) =>
    post(`/api/signin/${provider}`, { token: idToken, ...(name ? { name } : {}) }).then((r) => json<SignInReply>(r)),
  finishSignIn: (ticket: string, username: string) =>
    post('/api/signin/finish', { ticket, username }).then((r) => json<AuthResult>(r)),
  linkLogin: (token: string, provider: LoginProvider, idToken: string) =>
    post(`/api/signin/${provider}/link`, { token: idToken }, token).then((r) => json<{ ok: true; account: Account }>(r)),
  unlinkLogin: (token: string, provider: LoginProvider) =>
    post(`/api/signin/${provider}/unlink`, {}, token).then((r) => json<{ ok: true; account: Account }>(r)),
  logout: (token: string) => post('/api/logout', {}, token).catch(() => undefined),
  /** Reports a player to whoever looks after the game. */
  report: (token: string, username: string, reason: ReportReason, note: string) =>
    post('/api/report', { username, reason, note }, token).then((r) => json<{ ok: true }>(r)),
  /** For whoever looks after the game: reported players, and what can be done about them. */
  admin: {
    reports: (token: string) =>
      fetch(`${SERVER}/api/admin/reports`, { headers: { authorization: `Bearer ${token}` } }).then((r) => json<{ players: ReportedPlayer[] }>(r)),
    rename: (token: string, username: string) =>
      post('/api/admin/rename', { username }, token).then((r) => json<{ ok: true; username: string }>(r)),
    remove: (token: string, username: string) => post('/api/admin/remove', { username }, token).then((r) => json<{ ok: true }>(r)),
    dismiss: (token: string, username: string) => post('/api/admin/dismiss', { username }, token).then((r) => json<{ ok: true }>(r)),
  },
  /** Deletes the account and everything it made: with its password, or else its username typed out. */
  deleteAccount: (token: string, proof: { password: string } | { username: string }) =>
    post('/api/account/delete', proof, token).then((r) => json<{ ok: true }>(r)),
  setPassword: (token: string, password: string, current?: string) =>
    post('/api/password', { password, current }, token).then((r) => json<{ ok: true; signedOutOthers: boolean }>(r)),
  me: (token: string) =>
    fetch(`${SERVER}/api/me`, { headers: { authorization: `Bearer ${token}` } }).then((r) => json<PlayerStats>(r)),
  player: (username: string) =>
    fetch(`${SERVER}/api/players/${encodeURIComponent(username)}`).then((r) => json<PlayerStats>(r)),
  /**
   * A leaderboard. Every scope but the world is for an area: the one around cell `where`, or one
   * picked on the map (`{ area: id }`). With a token it includes your place.
   */
  leaderboard: (
    scope: BoardScope,
    period: Period,
    where: { x: number; y: number } | { area: string } | null,
    token: string | null,
    signal?: AbortSignal,
  ) => {
    const at = !where ? '' : 'area' in where ? `&area=${encodeURIComponent(where.area)}` : `&x=${where.x}&y=${where.y}`;
    return fetch(`${SERVER}/api/leaderboard?scope=${scope}&period=${period}${at}`, {
      signal,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }).then((r) => json<Leaderboard>(r));
  },
  /** Neighbourhoods or cities in a view (outlines except for `have`), and team totals per area. */
  areas: (scope: AreaScope, period: Period, view: number[], have: string[], signal?: AbortSignal) => {
    const [w, s, e, n] = view.map((v) => v.toFixed(5));
    const q = `scope=${scope}&period=${period}&w=${w}&s=${s}&e=${e}&n=${n}&have=${have.map(encodeURIComponent).join(',')}`;
    return fetch(`${SERVER}/api/areas?${q}`, { signal }).then((r) => json<AreaMap>(r));
  },
  /** The drawn pixels of a chunk, as runs: each pixel's team only, never who drew it. */
  chunk: (cx: number, cy: number, signal?: AbortSignal) =>
    fetch(`${SERVER}/api/chunks/${cx}/${cy}`, { signal }).then((r) => json<ChunkRuns>(r)),
  heat: (level: number, a: Area, signal?: AbortSignal) =>
    fetch(`${SERVER}/api/heat?level=${level}&${box(a)}`, { signal }).then((r) => json<{ level: number; cells: number[] }>(r)),
  edits: (a: Area) => fetch(`${SERVER}/api/edits?${box(a)}`).then((r) => json<{ edits: EditTuple[]; truncated: boolean }>(r)),
};
