# Colorland

> **Disclaimer:** This project was made using AI. The code was written with Claude Code, Anthropic's AI coding assistant.

One persistent pixel canvas covering the whole planet. Every geographic grid cell is a pixel.
You can paint the 7×7 block of pixels around where you're standing — nothing else. No cooldowns,
no limits: anyone can overwrite anyone, and the latest edit wins.

There are two canvases, switched with the toggle at the top:

- **Free draw** — paint anything, in any colour.
- **Competition** — every player is randomly put on **Team Red** or **Team Blue** when they join and
  paints only in their team's colour. Teams fight over territory; painting a pixel that is already
  your team's colour does nothing.

Tap or click a pixel inside your square to paint it, or drag across the square to paint a line of
pixels. To move the map, drag from outside the square (or use two fingers). Zoomed out, a heat map
shows where people have been painting.

Leaderboards rank pixels currently owned, for the **world** and for your **neighbourhood**
(real neighbourhood boundaries from OpenStreetMap, shown as faint borders while the local
leaderboard is open; where a place has no neighbourhoods, its town, borough or township is used,
and where OpenStreetMap has neither, the area within about 13 km). The
**time-lapse** button replays how the area on screen was painted. Accounts have a username and
password, so you can log in on several devices.

## Play

Requires [Node.js](https://nodejs.org) 22.13 or newer (it uses the built-in `node:sqlite`) and
[Git](https://git-scm.com).

**Windows:** double-click a launcher in the project folder. Each one downloads the latest version
first, so there is nothing to re-download by hand.

- **`Play on computer.bat`** opens the game in your browser at http://localhost:5173.
- **`Play on phone.bat`** shows a QR code: scan it with your phone's camera and allow location
  access. The first time, it installs Cloudflare's free tunnel tool (`cloudflared`).

Both can be open at once: they share one game server, and if you close one window the other keeps
the game running. Keep at least one window open while you play. The phone link changes every time,
so on the phone you log in with your username and password. If Cloudflare says "429" (too many
requests), it is briefly limiting free links from your internet connection: leave the window open
and it tries again by itself, waiting a little longer each time.

**Other systems:** `npm install`, then `npm run play` (computer) or `npm run phone` (phone; install
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
first).

If something goes wrong, the details are in `colorland-computer-log.txt` / `colorland-log.txt`.

### Testing tools

The browser on the computer running the game gets a **Simulate location** panel (top-left, marked
TEST) to teleport to the map centre and step one pixel at a time, and it accepts the rough Wi-Fi
locations laptops report. Players coming in through the phone link never get these: they need a
real, precise (≤ 150 m) location.

### Where the game data lives

On Windows: `%LOCALAPPDATA%\Colorland\colorland.db` (kept out of OneDrive, whose syncing can damage
a database that is in use). Elsewhere: `data/colorland.db` in the project folder. Set `DB_PATH` to
choose another place. The server prints the location when it starts. To back up, copy the file while
the game is closed.

## Develop

```bash
npm install
npm run dev        # server on :3001 with auto-reload, client on http://localhost:5173
npm test           # server tests: reach, overwrite, teams, accounts, persistence, realtime, leaderboards
npm run typecheck
```

In development everyone gets the testing tools. Production: `npm run build`, then `npm start`
(serves the built client and API on :3001, testing tools off). Geolocation only works on `localhost`
or over HTTPS, so deploy behind TLS for phones. Settings are listed in `.env.example`.

## How it works

- **Grid** (`shared/grid.ts`): a fixed Web-Mercator grid of 2^`GRID_LEVEL` × 2^`GRID_LEVEL` cells
  (default 21 ≈ 19 m at the equator, ≈13 m at 45°). Cells are integer `(x, y)` pairs, independent of
  zoom and screen, and render as perfect squares. Change the size with `GRID_LEVEL`; the client reads
  it from `/api/config`.
- **Server** (`server/`): Express + Socket.IO + SQLite. The client reports its location; the server
  turns it into a cell and is the only authority on which 49 pixels a player may paint. It rejects stale
  (> 2 min), imprecise (`MAX_ACCURACY_M`, 150 m) and implausibly fast-moving fixes. Simulated
  locations and Wi-Fi-grade precision (`RELAXED_ACCURACY_M`, 5 km) are allowed only in development or,
  with `--local-tools`, for a browser on the host computer that is not coming through a tunnel or
  proxy. Locations are kept in memory per connection and never sent to other players.
- **Accounts**: passwords are hashed with scrypt; each device gets its own session token, stored
  only as a SHA-256 hash. Log-in and sign-up attempts are rate-limited; changing a password signs out
  your other devices.
- **Launchers** (`scripts/launch.mjs`): rebuild the client only when its files changed, start or
  share the production server (`--local-tools`) on port 5173, and for phones run a Cloudflare quick
  tunnel and print its QR code.
- **Storage** (`server/db.ts`): `players` (scrypt-hashed passwords, team), `sessions` (one per
  device), `pixels` and `edits` per canvas (unpainted pixels are implicitly white; edits are the
  time-lapse history), `ownership` (pixels owned per player per canvas, updated in the same transaction
  as each edit). Older databases are upgraded automatically on start.
- **Neighbourhoods** (`server/neighbourhoods.ts`): boundaries are fetched from the free Overpass API
  the first time an area is asked about, then cached in the database. Set `NEIGHBOURHOODS=off` to
  disable lookups. Queries go to the public Overpass servers one at a time, moving on to a mirror
  when one is busy; `OVERPASS_URL` (one URL or a comma-separated list) overrides them. All SQL lives
  in one class to ease a move to PostgreSQL/PostGIS.
- **Map** (`client/src/canvasMap.ts`): MapLibre GL with the free OpenFreeMap Positron style (no API key).
  Zoomed out, the canvas comes from server-rendered PNG tiles (one tile pixel = one cell at z13,
  nearest-neighbour overzoom; an edit re-renders only the tiles that contain it). Zoomed in, the client loads 256×256-cell chunks for the viewport only,
  subscribes to them over Socket.IO and renders live vector pixels. Below z15 a heat map, built from
  painted-pixel counts per block (`/api/heat`, one SQL `GROUP BY`), shows where people paint.
