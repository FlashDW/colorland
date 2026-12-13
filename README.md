# Colorland

> **Disclaimer:** This project was made using AI. The code was written with Claude Code, Anthropic's AI coding assistant.

One persistent pixel canvas covering the whole planet. Every geographic grid cell is a pixel.
You can paint the square of pixels around where you're standing — nothing else. It starts at 5×5
and grows as you level up, up to 15×15 (see Levels below). Each pixel
you paint uses a drop of paint (a paint charge): you hold 20 on each canvas at first, up to 80 as you
level up, and one comes back every 30 seconds (the counter at the bottom shows how many you have and
when the next one arrives).
Anyone can overwrite anyone, and the latest edit wins.

You don't need an account to look around: close the sign-up window (the × or Esc) and the whole map,
time-lapse and leaderboards are open, with pixels appearing live as people paint and a tap showing
who painted a pixel. The **Sign up** button at the top, or **Sign up** / **Log in** at the bottom,
brings the window back when you want to paint. It stays closed for the rest of that visit.

There are two canvases, switched with the toggle at the top:

- **Free draw** — paint anything, in any colour. You make a draft first, then paint it in one go.
- **Competition** — every player is randomly put on **Team Red** or **Team Blue** when they join and
  paints only in their team's colour. Teams fight over territory; painting a pixel that is already
  your team's colour does nothing.

In **Free draw**, tapping or clicking a pixel inside your square, or dragging across it, puts pixels
into your **draft**: drawn with a dashed outline, seen only by you, costing no paint, and kept on your
device until you paint or delete it. The bar above the palette has **Undo** (the last tap or drag;
Ctrl+Z on a computer), **Delete** (tap twice) and **Paint**, which puts the draft on the map using one
charge per pixel that changes. Pixels it has no paint for yet, or that are outside your square now,
stay in the draft for later. In **Competition**, a tap or drag paints straight away.

Free draw's palette also has an **eraser** (makes pixels unpainted again, so the map shows through;
it uses paint like painting does, and works on anyone's pixels inside your square) and an
**eyedropper** (tap any pixel on the map to paint in its colour). On a computer, B, E and I switch
between brush, eraser and eyedropper.

Your pixels show your name to anyone who taps them. To keep others from telling which pixels are
yours (around your home, say), turn on **Hide my name on my pixels** in your profile: other players
then see your pixels without a name, while you still see yours. Leaderboards still list you.

**Levels.** Achievements give XP, and XP raises your level, which makes your square bigger and lets
you hold more drops of paint (on each canvas; the extra drops come straight away when you level up):

| Level | XP | Square | Drops |
| --- | --- | --- | --- |
| 1 | 0 | 5×5 | 20 |
| 2 | 100 | 7×7 | 30 |
| 3 | 300 | 9×9 | 40 |
| 4 | 700 | 11×11 | 50 |
| 5 | 1,400 | 13×13 | 65 |
| 6 | 2,400 | 15×15 | 80 |

Achievements come in tiers for: pixels painted (10 to 50,000), different days you painted on (2 to
100), different places you painted in (~1 km squares of the map, 2 to 50), colours used in Free draw
(5 to 18), pixels painted in Competition (10 to 2,000), pixels taken from the other team (25 to
2,500) and the most pixels owned at once (100 to 5,000). Only pixels that actually change count, and
erasing doesn't. Your profile shows your level, the XP to the next one and every achievement with
your progress; a message pops up when you earn one. Other players see your level on your profile.
The list, XP and levels are in `shared/levels.ts`. Painting done before levels existed is counted
from the edit history the first time the server starts with them.

To move the map, drag from outside the square (or use two fingers). The refresh button at the bottom
right asks your device for a fresh location, for when your square hasn't caught up with where you
are. Zoomed out, a heat map shows where people have been painting.

Leaderboards rank pixels currently owned, for your **neighbourhood**, **city**, **country** and
the **world**, over the past **day**, **week**, **month** or **year** (pixels you still own that you
painted in that time) or **all time**. Neighbourhoods are real boundaries from OpenStreetMap; where a
place has no neighbourhoods, its town, borough or township is used, and where OpenStreetMap has
neither, the area within about 13 km. Cities come from OpenStreetMap too, and country borders from
[Natural Earth](https://www.naturalearthdata.com/) (public domain). While the leaderboard is open,
the map shows the borders of every neighbourhood, city or country (whichever tab is open): tap one
to see its leaderboard. In **Competition**, each area is filled with the colour of the team that owns
more of its pixels over the chosen time frame. Neighbourhood borders come from a free, shared map
server, so the first look at a brand-new place can take a minute or two (the panel says when it is
still loading); the server looks them up ahead of time wherever players have been or painted, and
after that they are kept and appear at once. The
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
choose another place. The server prints the location when it starts. Each day it also saves a copy
in a `backups` folder next to the database and keeps the newest 3 (`BACKUPS=0` turns this off,
`BACKUPS=7` keeps a week).

## Put it online

To have Colorland always on at a real web address (no computer left running, the same link every
time, and it updates itself whenever `main` changes), host it on [Railway](https://railway.com).
It needs a server that stays running and a disk that keeps the database, so free "static site"
hosts will not work. Railway's Hobby plan is $5 a month, which covers a game this size.

1. Sign up at railway.com with your GitHub account and pick the Hobby plan.
2. **New Project → Deploy from GitHub repo**, and choose this repository (allow Railway to see it
   if asked). It builds with the `Dockerfile`, which takes a few minutes the first time.
3. **Add a volume, or the game data is wiped on every update:** right-click the service on the
   project canvas → **Attach volume**, and set the mount path to `/data`. The server finds it by
   itself (the log shows `Game data: /data/colorland.db`; without a volume it prints a WARNING).
4. **Settings → Networking → Generate Domain** gives the game an address such as
   `https://colorland-production.up.railway.app`. Open it on any phone or computer.

From then on every push to `main` redeploys the site, and nothing needs to be running at home.
The Play launchers still work for trying changes locally; they use their own separate database.

**Your own domain** (e.g. `colorland.fun`): buy one from a registrar such as Cloudflare, Porkbun or
Namecheap (usually $10–15 a year), then in Railway **Settings → Networking → Custom Domain**, type
it in and add the DNS record Railway shows at your registrar. Railway sets up HTTPS by itself.

**Other hosts:** the `Dockerfile` runs anywhere that keeps a disk (Fly.io, Render with a paid
instance and a disk, a VPS). Point `DB_PATH` at the disk, run a single instance (the database is
one SQLite file), and set `CLIENT_IP_HEADER` to the header your host's proxy sets to the visitor's
real IP (Fly.io is recognised automatically), so sign-up and log-in limits apply per visitor.

## Develop

```bash
npm install
npm run dev        # server on :3001 with auto-reload, client on http://localhost:5173
npm test           # server tests: reach and levels, overwrite, teams, accounts, persistence, realtime, leaderboards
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
  turns it into a cell and is the only authority on which 121 pixels a player may paint. A Free-draw
  draft is sent as one `paintMany` message, and each of its pixels is checked and charged exactly like
  a single paint, in order. It rejects stale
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
- **Storage** (`server/db.ts`): `players` (scrypt-hashed passwords, team, whether they hide their name
  on their pixels), `sessions` (one per
  device), `pixels` and `edits` per canvas (unpainted pixels are implicitly white; edits are the
  time-lapse history; an erased pixel is an edit of colour -1), `ownership` (pixels owned per player per canvas, updated in the same transaction
  as each edit), `charges` (paint charges per player per canvas: the count at a moment, so the ones
  that came back since are worked out on the next paint; `shared/charges.ts`), `progress` and
  `progress_marks` (each player's counts for achievements, and the different days, places and
  colours behind three of them), `meta` (one-off jobs done, such as counting past painting). Older
  databases are upgraded automatically on start. `CHARGE_SECONDS` (30) sets how often a drop comes
  back; the square's size and how many drops you hold come from your level.
- **Neighbourhoods** (`server/neighbourhoods.ts`): boundaries are fetched from the free Overpass API
  the first time an area is asked about (by a player's location, or by looking at it on the map with
  the local leaderboard open), then cached in the database. The public servers take 10–40 s to
  answer even a tiny query, so each query covers a whole lookup area (grid level 10, about 30 km
  across), split into quarters if a server says it is too big. Lookups run on several servers at
  once (two on overpass-api.de, one on each mirror), each going to the free server that has been
  answering fastest; a busy server rests for 5, 15, then 45 s while the others carry on. Map views
  ask for the areas nearest the middle first, at most four at a time, and the areas around each
  player are looked up in the background as soon as their location arrives, so their own
  surroundings are usually ready before they open the map. Borders are also prepared ahead of time:
  half a minute after the server starts and every six hours, it goes through every lookup area where
  players have painted or been located (busiest first), then the areas next to those, one lookup at a
  time and only while nothing else is being looked up (`PREPARE_BORDERS=off` stops this). A city or town is used only where it
  has no neighbourhoods of its own. A failed area waits from one minute up to 30 minutes before it
  is asked about again. Set `NEIGHBOURHOODS=off` to disable lookups; `OVERPASS_URL` (one URL or a
  comma-separated list) replaces the public servers. All SQL lives in one class to ease a move to
  PostgreSQL/PostGIS. `/api/areas` returns the simplified outlines in the map view (zoom in to about
  0.8° across), skipping areas that are almost entirely split into smaller ones.
- **Cities and countries** (`server/places.ts`): the map is cut into tiles of about 1 km; the first
  time a player stands in one (or it holds pixels), its centre is looked up once with OpenStreetMap's
  Nominatim (at most one request a second) and cached in the database. Each pixel records its city
  and country, so those leaderboards are plain counts; pixels painted before their tile was known are
  filled in every couple of minutes. Each new city's outline is fetched once from Nominatim and
  cached (`area_shapes`) for the city borders on the map; looking at the map also looks up a few
  tiles across the view, so nearby cities appear over time. `PLACES=off` turns lookups off;
  `NOMINATIM_URL` picks another server (its base URL, e.g. `https://nominatim.openstreetmap.org`).
- **Countries** (`shared/countries.json`): Natural Earth 1:50m country borders, simplified, built
  with `node scripts/build-countries.mjs ne_50m_admin_0_countries.geojson`. The client draws them;
  the server only sends each country's team counts.
- **Map** (`client/src/canvasMap.ts`): MapLibre GL with the free OpenFreeMap Positron style (no API key).
  Zoomed out, the canvas comes from server-rendered PNG tiles (one tile pixel = one cell at z13,
  nearest-neighbour overzoom; an edit re-renders only the tiles that contain it). Zoomed in, the client loads 256×256-cell chunks for the viewport only,
  subscribes to them over Socket.IO and renders live vector pixels. Below z15 a heat map, built from
  painted-pixel counts per block (`/api/heat`, one SQL `GROUP BY`), shows where people paint.
