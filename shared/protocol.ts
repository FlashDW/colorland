export interface PixelDTO {
  x: number;
  y: number;
  color: number;
  owner: string | null;
  t: number;
}

export interface PlayerStats {
  username: string;
  placed: number;
  owned: number;
  rankPlaced: number;
  rankOwned: number;
}

export interface LeaderboardEntry {
  username: string;
  value: number;
}

export interface Leaderboards {
  placed: LeaderboardEntry[];
  owned: LeaderboardEntry[];
  players: number;
}

export interface ServerConfig {
  gridLevel: number;
  chunkSize: number;
  overviewMaxZoom: number;
  devLocationAllowed: boolean;
  maxAccuracyMeters: number;
}

export interface LocationPayload {
  lat: number;
  lng: number;
  accuracy: number;
  simulated?: boolean;
}

export type LocationStatus =
  | { ok: true; x: number; y: number }
  | { ok: false; reason: string };

export type PaintResult =
  | { ok: true; pixel: PixelDTO; stats: PlayerStats }
  | { ok: false; error: string };
