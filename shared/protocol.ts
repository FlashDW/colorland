export interface PixelDTO {
  x: number;
  y: number;
  color: number;
  owner: string | null;
  t: number;
}

export interface PlayerStats {
  username: string;
  owned: number;
  rank: number;
}

export interface LeaderboardEntry {
  username: string;
  value: number;
}

export interface Leaderboards {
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
  | { ok: true; changed: boolean; pixel: PixelDTO; stats: PlayerStats }
  | { ok: false; error: string };
