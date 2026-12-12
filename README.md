# Colorland

> **Disclaimer:** This project was made using AI. The code was written with Claude Code, Anthropic's AI coding assistant.

One persistent pixel canvas covering the whole planet. Every geographic grid cell is a pixel.
You can paint the pixel you're standing in and its 8 neighbours — nothing else. No cooldowns,
no limits: anyone can overwrite anyone, and the latest edit wins.

## Run locally

Requires Node.js 22.13+ (uses the built-in `node:sqlite`).

```bash
npm install
npm run dev        # server on :3001, client on http://localhost:5173
```

Open http://localhost:5173, pick a username and allow location access.
In development a **Simulate location** panel (top-left) lets you teleport to the map centre and
step one pixel at a time, so you can test anywhere in the world.

Production:

```bash
npm run build
npm start          # serves the built client + API on :3001, simulated location OFF
```

Geolocation only works on `localhost` or over HTTPS, so deploy behind TLS for phones.

### Play on your phone

**Windows:** double-click **`Play on phone.bat`**. It updates the game, installs the free Cloudflare
tunnel tool the first time, starts everything and shows a QR code: scan it with your phone's camera
and allow location access. Keep the window open while you play; close it to stop.
(**`Play on computer.bat`** does the same for playing in your computer's browser.)

Other systems: install
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/),
then run `npm run phone`.

The link changes every time and only works while your computer is on and the window is open.

```bash
npm test           # server gameplay tests (reach, overwrite, persistence, realtime, leaderboard)
```

## How it works

- **Grid** (`shared/grid.ts`): a fixed Web-Mercator grid of 2^`GRID_LEVEL` × 2^`GRID_LEVEL` cells
  (default 21 ≈ 19 m at the equator, ≈13 m at 45°). Cells are integer `(x, y)` pairs, independent of
  zoom and screen, and render as perfect squares. Change the size with `GRID_LEVEL`; the client reads
  it from `/api/config`.
- **Server** (`server/`): Express + Socket.IO + SQLite. The client reports its location; the server
  turns it into a cell and is the only authority on which 9 pixels a player may paint. It rejects stale
  (> 2 min), imprecise and implausibly fast-moving fixes, and refuses simulated locations in production.
  The precision limit (`MAX_ACCURACY_M`) is 150 m in production and 5 km in development, because
  laptops locate by Wi-Fi and are often hundreds of metres off. Locations are kept in memory per connection and never sent to other players.
- **Storage** (`server/db.ts`): `pixels` (current colour + owner; unpainted pixels are implicitly white),
  `edits` (append-only history), `players` (an owned-pixel counter updated in the same transaction as
  each edit). Repainting your own pixel the colour it already is changes nothing. All SQL lives in one class to ease a move to PostgreSQL/PostGIS.
- **Map** (`client/src/canvasMap.ts`): MapLibre GL with the free OpenFreeMap Positron style (no API key).
  Zoomed out, the canvas comes from server-rendered PNG tiles (one tile pixel = one cell at z13,
  nearest-neighbour overzoom). Zoomed in, the client loads 256×256-cell chunks for the viewport only,
  subscribes to them over Socket.IO and renders live vector pixels.
