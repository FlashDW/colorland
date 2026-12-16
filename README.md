# Colorland

> **Disclaimer:** This project was made using AI. The code was written with Claude Code, Anthropic's AI coding assistant.

A real-world territory game. The whole planet is one map of pixels (each about 13 m across), and
four teams, **Red**, **Blue**, **Green** and **Yellow**, race to color it. Each new player joins the
team with the fewest players (a random one of those, if several tie), so the teams stay even.

**Drawing.** Press **Start drawing** and get moving, at any speed: on foot, by bike, or as a passenger
in a car, bus or train. Your trail, 1 pixel wide, turns your team's color, pixels other teams drew
before you included. Your teammates' pixels stay as they are. Press **Stop** when you're done.

**Loops.** Whenever your trail closes a ring of your team's color, everything inside turns your
team's color too, other teams' pixels included. The ring can be made of any of your team's pixels,
touching side by side or corner to corner: your trail on this trip or earlier ones, your teammates'
trails and land. Draw half a loop today and close it tomorrow, or finish a teammate's. Other teams'
pixels never count as part of your ring. On the trip you're on, getting back within 2 pixels of your
own trail closes the loop too (GPS doesn't always meet up exactly). Going out and back the same way
surrounds nothing. Loops can be any size: small ones fill in at once, big ones (more than
20,000 pixels inside) fill in the background, and the game tells you when yours is done. Filled
areas cost the server almost nothing to keep: a loop round a 50 km square (16 million pixels) fills
in about 5 seconds and takes about 1 MB on disk, history included. When a loop closes, its new
color floods out across the map from where you closed it, with a glowing edge and sparkles, then
flashes once as it settles (and "+N pixels" rises for you); everyone watching that spot sees the flood.

While you draw, a white line over your trail shows the part you've walked since your last loop
closed, so you can see the ring you're making; it starts again from where you are each time a loop
closes, and goes when you press Stop. The map follows you and a dark beam from your dot shows which way you're facing,
from the phone's compass (there's no beam without one, e.g. on a computer). On iPhone the compass
needs permission, asked the first time you press Start drawing or the target button. The bar at the bottom counts the pixels you have colored, the distance and the loops.

**In the iPhone app, put your phone away:** drawing carries on with the screen locked or while you
use other apps, until you press Stop. The app keeps taking your location in the background meanwhile
(the iPhone shows that it does) and sends it to the server as you go, about every 10 seconds, so your
trail is drawn live, loops included, and other players see it as it happens. Without signal it keeps
the places you pass and sends them once it can, or when you open Colorland again, joined up as you
walked them. Back in the app, the bar counts what was drawn meanwhile and a message sums it up. It
stops by itself after an hour without moving or 10 hours in the background, and says so when you're
back. (If it can't draw in the background, it keeps
the screen on and asks you to keep it open, as the website does.) **On the website, keep Colorland
open while you draw:** phones pause web pages that are in the background or behind a locked screen,
so drawing pauses too, and the screen stays on while you draw. A notice above the bar says so the
whole time you draw; coming back after the page was in the background, it says for how long drawing
was paused, and closing the page while drawing asks first.

**No signal on the way?** Keep walking: the places you pass are kept on the phone and drawn in as
soon as the connection is back (up to a day later), joined up as you walked them, loops
included. **The page reloaded, or the app was closed?** Phones sometimes reload a page that was put
away, and iOS can close an app in the background. Coming back within 30 minutes, a card offers to
**Resume** the trip, with its count so far (in the app, after drawing in what it recorded until it
closed); the line carries on from where it stopped. If only the app's page was reloaded while it
went on recording, drawing simply carries on. **Location off?** The notice at the top opens step-by-step help for your
device (browsers don't ask a second time once location was refused); once it is allowed, the game
picks it up by itself.

A few rules keep trails honest:

- a rough location (worse than ±40 m, e.g. indoors) draws nothing until a precise one comes;
- after more than two minutes without a location, or a jump of more than 1 km, the trail starts
  again where you are, with no line across (and no loop through the gap).

Other players never see your dot or which pixels are yours: tapping a pixel shows only its team.
Pixels change color on everyone's map as they're drawn, with no names. The leaderboards say how
many pixels each player holds.

**How to play.** Right after you make an account, a short tour shows the game on the map around
you: your team's color fills the screen, then the map dives down to where you are and a demo walk
draws a trail, cuts through another team's pixels and closes a loop that floods in, before the
leaderboard, safety tips and the Start drawing button are pointed out. The demo is only on your
screen (nothing is drawn for real) and is gone when the tour ends; without a location yet it plays on
an example street. The **?** at the top of your profile shows it again; arrows step through it and
Esc skips it.

You don't need an account to look around: close the sign-up window (the × or Esc) and the whole map,
time-lapse and leaderboards are open, with pixels appearing live as people draw. The **Sign up**
button at the top, or **Sign up** / **Log in** at the bottom, brings the window back. It stays closed
for the rest of that visit.

**Levels.** Achievements give XP, and XP raises your level (1 to 6, at 0, 100, 300, 700, 1,400 and
2,400 XP), a badge on your profile. Everyone draws the same 1-pixel trail whatever their level.

Achievements come in tiers for: pixels drawn (10 to 50,000), distance travelled while drawing (1 to
1,000 km), loops closed that took pixels (1 to 50), different days you drew on (2 to 100), pixels
taken from other teams (25 to 2,500) and the most pixels held at once (100 to 5,000). Only pixels that actually change count. Your profile shows your level, the XP to the next one
and every achievement with your progress; a message pops up when you earn one. Other players see
your level on your profile. The list, XP and levels are in `shared/levels.ts`.

The refresh button at the bottom right asks your device for a fresh location, and the target button
takes the map back to you (and, while drawing, makes it follow you again after you've moved it).
Zoomed out, the map is a globe you can spin (places at their true size), which flattens into the
usual flat map as you zoom in to a city, and a heat map shows where people have been drawing.

Leaderboards rank the pixels each player holds right now, for your **neighbourhood**, **city**,
**country** and the **world**, over the past **day**, **week**, **month** or **year** (pixels you
still hold that you drew in that time) or **all time**, with each team's total above. Neighbourhoods
are real boundaries from OpenStreetMap; where a place has no neighbourhoods, its town, borough or
township is used, and where OpenStreetMap has neither, the area within about 13 km. Cities come from
OpenStreetMap too, and country borders from [Natural Earth](https://www.naturalearthdata.com/)
(public domain). While the leaderboard is open, the map shows the borders of every neighbourhood,
city or country (whichever tab is open), each filled with the color of the team holding the most
pixels there: tap one to see its leaderboard. The **World** tab zooms out to the globe, turned
toward where you are and tinted the color of the team holding the most pixels; leaving it flies
back to where you were. Neighbourhood borders come from a free, shared map
server, so the first look at a brand-new place can take a minute or two (the panel says when it is
still loading); the server looks them up ahead of time wherever players have been or drawn, and
after that they are kept and appear at once. The **time-lapse** button replays how the area on
screen was colored: trails pixel by pixel, and each filled-in loop as one flood from where it closed.

**Accounts.** Make one with a username and password, or with **Continue with Google** or **Continue
with Apple** (the first time, you pick the username other players see). Adding an email (when making
the account, or later in your profile) lets you **reset a forgotten password**: "Forgot password?"
on the Log in tab emails a link, good for an hour, to set a new one. You can also log in with that
email instead of your username. Your profile's **Logging in** section shows your email, connects or
disconnects Google and Apple, and sets or changes your password; the last way in can't be removed.
Signing in with Google or Apple whose email is already confirmed on an account opens that account.
Each of these needs setting up on the server first (see [Sign-in](#sign-in-email-google-apple)).

**Upgrading from the two-canvas version** starts the game afresh: accounts, passwords and signed-in
devices are kept (everyone is dealt out evenly to the four teams, at random), while all pixels, history,
levels and achievements are erased. A copy of the old database is saved first, in the `backups`
folder next to it (`colorland-before-four-teams.db`).

**Upgrading from the four-team version before compact storage** keeps everything: every pixel, the
time-lapse history, leaderboards, levels and achievements are converted to the new storage the first
time the new server starts (a few seconds for a big map). A copy of the old database is saved first,
in the `backups` folder (`colorland-before-blocks.db`). Browser tabs left open from before need a
reload to show pixels.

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
TEST) to teleport to the map centre and step one pixel at a time (with drawing on, each step draws,
so you can try the game without going outside), and it accepts the rough Wi-Fi locations laptops
report. Players coming in through the phone link never get these: they need a real, precise
location (±150 m to be located, ±40 m to draw).

The accounts listed in `LOCATION_TESTERS` (usernames, comma-separated; set it empty to turn this
off) get the Simulate location panel everywhere, the live site and phones included, to set their
location by hand. If it is not set, only the owner's account `wbk2011` gets it, and only the one
made before 16 December 2026 (so a new server's `wbk2011` is an ordinary player). Their real GPS
fixes keep the normal precision rules. Pixels drawn this way count like any others.

### Where the game data lives

On Windows: `%LOCALAPPDATA%\Colorland\colorland.db` (kept out of OneDrive, whose syncing can damage
a database that is in use). Elsewhere: `data/colorland.db` in the project folder. Set `DB_PATH` to
choose another place. The server prints the location when it starts. Each day it also saves a copy
in a `backups` folder next to the database and keeps the newest 3 (`BACKUPS=0` turns this off,
`BACKUPS=7` keeps a week).

**Clearing the map** (say, after test drawing on the live site): raise `MAP_RESET` in
`server/db.ts` and deploy. The next time the server starts it erases every pixel, trail, loop,
leaderboard count, time-lapse stroke, level and achievement, once; accounts, teams, signed-in devices
and the looked-up places and borders are kept. A copy of the map as it was is saved first, in
`backups` (`colorland-before-map-reset-N.db`); to undo the reset, stop the server and put that copy
in the database's place (it is marked so it is not cleared again). Reset 1 (December 2026) cleared
the drawing made while trying out the location simulator; reset 2 (December 2026) cleared it again.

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

### Sign-in: email, Google, Apple

The game's privacy policy is at `/privacy` (linked from the sign-up screen and the profile; Google
asks for it). Add `CONTACT_EMAIL` in Railway with the address players should write to about their
data; it is shown on that page. If what the game stores changes, update `server/privacy.ts` to match.

Players delete their own account at the bottom of their profile (**Delete account…**, confirmed
with their password, or their username for accounts without one). It is erased straight away:
the account, its sign-ins, email, devices, counts and achievements, its pixels on the map (what
others drew over since stays theirs) and its strokes in the time-lapse. The daily backups age out
in `BACKUPS` days, and the copies saved before upgrades and map resets after 30 days, so nothing
of it is kept longer than that. (The App Store requires deleting an account in the app.)

**Keeping it friendly** (the App Store asks this of any game where players see each other's
names). The terms of use are at `/terms`, next to the privacy policy. Plainly offensive usernames,
and ones passing for the game's staff (`admin`, `colorland_team`…), can't be picked (the short list
is in `server/names.ts`). On another player's profile, anyone can **Block** them (their name then
shows as "Blocked player" on that device; they aren't told) and players who are logged in can
**Report…** them (an offensive username, cheating, or something else, with a note).

Whoever looks after the game sees the reports at the bottom of their own profile (with
**Dismiss** for each player, and a box to open any player by username), and on any other player's
profile gets **Owner tools**: **Give a plain name** (`player` and 4 digits; the
player is told and stays logged in), **Dismiss reports**, **Password reset link** and **Remove
player…** (their account is deleted, as if they had deleted it themselves). Look at reports at
least once a day: the terms promise that. These are the accounts in `ADMINS` (usernames,
comma-separated); if it is not set, only the owner's account `wbk2011` (the one made before
16 December 2026). The tools don't work on those accounts themselves.

**A player who forgot their password** and has no confirmed email (or when email isn't set up)
can't get back in by themselves, so the help page tells them to get in touch. Once you're sure the
account is theirs (they can tell you when they joined, their team, where they play…), open their
profile, tap **Password reset link** and send them the link: it opens the website, where they pick
a new password. It works once, within a day, and logs them out on their other devices.

Usernames and passwords always work. The rest turn on when their settings are in Railway's
**Variables** tab (the server log's `Sign-in:` line says which are on); any can be left out.

**Email** (for confirming addresses and "Forgot password?"), with [Resend](https://resend.com)
(free for 3,000 emails a month):

1. Sign up at resend.com, **Domains → Add domain**, and add the DNS records it shows at your
   registrar (a domain of your own is needed: emails can't come from `railway.app`).
2. **API Keys → Create API key** (sending access is enough).
3. In Railway add `RESEND_API_KEY` (the key) and `MAIL_FROM`, e.g.
   `Colorland <hello@colorland.fun>` (an address on that domain).

The links in emails go to the site's Railway address; with your own domain, also set `PUBLIC_URL`
(e.g. `https://colorland.fun`). In development, without Resend, the links are printed in the server
window instead of being sent.

**Google** (free):

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and set up its
   **OAuth consent screen** (called **Google Auth Platform** in newer consoles): an External app
   with its name, a support email and your domain.
2. **Credentials → Create credentials → OAuth client ID**, type **Web application**. Under
   **Authorized JavaScript origins** add the site's address (e.g. `https://colorland.fun` and the
   Railway one). No redirect URI is needed.
3. In Railway add `GOOGLE_CLIENT_ID` (the client ID, ending `.apps.googleusercontent.com`).

**Apple** needs a paid [Apple Developer Program](https://developer.apple.com/programs/) membership
($99 a year):

1. In **Certificates, Identifiers & Profiles → Identifiers**, make an **App ID** with **Sign in with
   Apple** ticked, then a **Services ID** (e.g. `fun.colorland.web`). Tick **Sign in with Apple** on
   the Services ID, **Configure**, pick the App ID, and add your domain (e.g. `colorland.fun`) and
   the return URL `https://colorland.fun/` (the site's address with a `/` at the end; Apple doesn't
   accept `localhost`, so try it on the real site).
2. People who choose "Hide My Email" get an `@privaterelay.appleid.com` address; for your emails to
   reach them, add your sending domain under **Services → Sign in with Apple for Email
   Communication**.
3. In Railway add `APPLE_CLIENT_ID` (the Services ID).

**Other hosts:** the `Dockerfile` runs anywhere that keeps a disk (Fly.io, Render with a paid
instance and a disk, a VPS). Point `DB_PATH` at the disk, run a single instance (the database is
one SQLite file), and set `CLIENT_IP_HEADER` to the header your host's proxy sets to the visitor's
real IP (Fly.io is recognised automatically), so sign-up and log-in limits apply per visitor.

## iPhone app

`ios/` is the game as an iPhone app: the same pages, inside [Capacitor](https://capacitorjs.com),
playing on the live server, with the phone's own location, a buzz when a loop closes, and the
screen kept on while drawing. GitHub builds it on a Mac for every change (**Actions → iOS app**);
run that workflow by hand with **upload** ticked to send a signed build to TestFlight. Getting it
onto the App Store, all from Windows, is in [docs/APP_STORE.md](docs/APP_STORE.md): the Apple
account, the keys GitHub needs (`npm run ios:key` makes the signing key), the store page, App
Store screenshots from your own (`npm run ios:screenshots`), and what to tell Apple's reviewers.
`npm run app:build` builds the app's pages into `dist-app/` and copies them into `ios/`.

The app keeps its own copy of the game's pages, so a player can go on using an old version for a
long time. If a change to the server would stop older versions working, set `MIN_APP_VERSION` in
Railway to the oldest version that still works with it (like `1.1`): older apps then say *This
version of Colorland is out of date* and send the player to the App Store instead of starting the
game (one already open switches over when it reconnects, as it does when the server restarts with
the new setting). `APP_STORE_URL` (the app's `https://apps.apple.com/…` address) gives that screen its button.
Each upload builds its own version number into the app; the website is never asked.

## Develop

```bash
npm install
npm run dev        # server on :3001 with auto-reload, client on http://localhost:5173
npm test           # server tests: drawing rules, teams, levels, accounts, upgrades, realtime, leaderboards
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
- **Server** (`server/`): Express + Socket.IO + SQLite. The client reports its location (`location`)
  and turns drawing on and off (`draw`); the server is the only authority on what is drawn. With
  drawing on, each fix colors the 4-connected line of cells from the previous fix (`lineCells`), in
  one transaction, skipping cells that are already the player's team's. Each cell that turns the
  team's color may close a ring of the team's cells, however and whenever they were drawn
  (`server/enclose.ts`): if the open ground round it falls into separate groups (a cheap check of its
  eight neighbours), the edge between the team's cells and each group is followed from there, all
  groups in turn, until each comes back round; the way an edge goes round says whether the ground
  beside it is surrounded. Following edges costs their length, not the area inside, so any size of
  loop is found at once (a 50 km loop in a few milliseconds), and what it surrounds comes out row by
  row from the edge. Each connection also remembers the stretch walked on this trip, so coming within
  2 cells of an older part of it closes a loop with a short line. Up to 20,000 cells are painted in the same transaction; more are painted in the
  background, 16,000 cells a turn, taking turns between loops, and the player is sent `loopFilled`.
  Each loop's fill is announced with `fill` (its rows of cells and the cell that closed it, at most
  4,096 rows) just before its pixels, to whoever watches those chunks and to the player; a big one
  sends `fillDone` when the background fill is finished. The map floods it in on a canvas over the
  map (`client/src/fillFx.ts`), holding the affected pixels at their old look until the flood
  reaches them, and fades once the map has drawn the new pixels (zoomed out: the new overview tiles).
  It rejects imprecise (`MAX_ACCURACY_M`, 150 m) and
  implausible fixes (faster than `MAX_SPEED_MPS`, 120 m/s, over more than 250 m), draws nothing from
  fixes worse than `DRAW_ACCURACY_M` (40 m), and starts a new stretch after a 2-minute or 1 km gap.
  A fix may say how long ago it was taken (`age`, up to a day): the client holds fixes taken
  while the connection is down (or whose answer timed out) and sends them once it is back, starting
  with the last one the server had, so gaps are timed by when they were walked; a fix older than
  the last one the connection had draws nothing (`client/src/trip.ts`). The trip in progress is also
  saved on the device, so it can be resumed after a reload. In the iPhone app, a recorder
  (`ios/App/App/BackgroundTripPlugin.swift`, used from `client/src/backgroundTrip.ts`) takes the
  fixes while the app is in the background and drawing is on, and sends them itself as it goes
  (`POST /api/trip` with the player's login: `{ trip, fixes }`, each fix with its `age`, every 10
  seconds or so, 250 at a time, from the last one the server has, retrying with backoff), so the
  walk is drawn live. The answer says what each fix drew, which the recorder keeps for the page to
  count when it is back, with the fixes it couldn't send, which the page sends the same way as
  held ones. Going into the background, the page hands the recorder what it hadn't sent. `draw`
  carries the trip's id (`trip`), so a trip turned on again on a later connection goes on with the
  same trail, and a loop closes across the gap. A trip's trail is shared by the page's connections
  and the recorder's uploads: the line goes on from its last point whichever sent it, and a fix
  taken before that point (sent twice, by both) draws nothing. Uploads for a trip the player has
  moved on from since (another device started a new one) are refused (409). Simulated locations and Wi-Fi-grade precision (`RELAXED_ACCURACY_M`, 5 km) are allowed only in
  development or, with `--local-tools`, for a browser on the host computer that is not coming through
  a tunnel or proxy; simulated locations also for the accounts in `LOCATION_TESTERS`. Locations are kept in memory per connection (and a trip's last point for up to a day, so it can carry on) and never sent to other players;
  changes go out per 256×256 chunk, only to chunks someone is looking at (`runs`: runs of cells of
  one team, `shared/runs.ts`), with their team only, never who drew them.
- **Accounts**: passwords are hashed with scrypt; each device gets its own session token, stored
  only as a SHA-256 hash. Log-in and sign-up attempts are rate-limited; changing a password signs out
  your other devices. Google and Apple sign-in happen in their own windows (Google's button and
  Apple's JS); the ID token they give is checked on the server (`server/oauth.ts`): its RS256
  signature against the provider's published keys (cached, refetched for a new key), issuer,
  audience (the client ID) and expiry. An account is found by the provider's account ID; an email
  is used only if the provider says it is verified, and links an account only when it matches that
  account's confirmed email. A first sign-in gets a 15-minute ticket to pick a username with.
  Emails (`server/mail.ts`, sent through Resend's HTTP API) carry single-use links, stored as
  SHA-256 hashes: confirming an address (a day) and resetting a password (an hour, which signs out
  every device). "Forgot password?" answers the same whether or not the account exists, and sending
  is rate-limited per account and per IP.
- **Launchers** (`scripts/launch.mjs`): rebuild the client only when its files changed, start or
  share the production server (`--local-tools`) on port 5173, and for phones run a Cloudflare quick
  tunnel and print its QR code.
- **Storage** (`server/db.ts`, schema version 5): `players` (scrypt-hashed passwords, team),
  `sessions` (one per device), `emails` (each account's confirmed address), `logins` (Google and
  Apple account IDs), `email_links` (hashed links waiting to be opened), `progress` and `progress_marks` (each player's counts for
  achievements, and the different days and places behind two of them), the caches of neighbourhood,
  city and country lookups, and the map itself in three compact tables, all updated in the same
  transaction as each change:
  - `blocks`: the map in blocks of 64×64 cells (`server/blocks.ts`). Each block is one row holding
    every drawn cell's team, who drew it and the minute they did, run-length encoded (cells in a row
    that share all three are one run), plus a summary (pixel count, centre, newest team and time)
    for zoomed-out tiles and the heat map. Undrawn blocks are absent. A filled-in area is a few bytes
    per block; a walked trail about 5 bytes a pixel.
  - `held`: running counts of the pixels each player holds per place tile (about 1 km) and hour they
    drew them, which is all the city, country and world leaderboards need (pixels still held that were
    drawn since the period began). Counts older than 400 days are merged into one row per player and
    tile once a day.
  - `strokes`: the time-lapse history, per player and 256×256 chunk: trails as steps from one
    cell to the next with the time between (merged over up to 10 minutes or 2,000 cells), and filled
    loops as their rows of cells (first and last cell per row). `/api/edits` marks a loop's pixels,
    and the time-lapse (`shared/replay.ts`) plays each loop as one flood rather than row by row.

  A walked trail costs about 12 bytes a pixel in all (it was about 150 before version 5); a filled
  loop, a few bytes per 64×64 block. Older databases are upgraded automatically on start (see
  "Upgrading" above).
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
  players have drawn or been located (busiest first), then the areas next to those, one lookup at a
  time and only while nothing else is being looked up (`PREPARE_BORDERS=off` stops this). A city or town is used only where it
  has no neighbourhoods of its own. A failed area waits from one minute up to 30 minutes before it
  is asked about again. Set `NEIGHBOURHOODS=off` to disable lookups; `OVERPASS_URL` (one URL or a
  comma-separated list) replaces the public servers. All SQL lives in one class to ease a move to
  PostgreSQL/PostGIS. `/api/areas` returns the simplified outlines in the map view (zoom in to about
  0.8° across), skipping areas that are almost entirely split into smaller ones.
- **Cities and countries** (`server/places.ts`): the map is cut into tiles of about 1 km; the first
  time a player stands in one (or it holds pixels), its centre is looked up once with OpenStreetMap's
  Nominatim (at most one request a second) and cached in the database. The held counts are kept per
  tile, so a city's or country's leaderboard adds up its tiles' counts; tiles holding pixels that are
  not looked up yet are looked up every couple of minutes, and count from then on. Each new city's outline is fetched once from Nominatim and
  cached (`area_shapes`) for the city borders on the map; looking at the map also looks up a few
  tiles across the view, so nearby cities appear over time. `PLACES=off` turns lookups off;
  `NOMINATIM_URL` picks another server (its base URL, e.g. `https://nominatim.openstreetmap.org`).
- **Countries** (`shared/countries.json`): Natural Earth 1:50m country borders, simplified, built
  with `node scripts/build-countries.mjs ne_50m_admin_0_countries.geojson`. The client draws them;
  the server only sends each country's team counts.
- **Map** (`client/src/canvasMap.ts`): MapLibre GL with the free OpenFreeMap Positron style (no API key),
  in MapLibre's `globe` projection (a globe zoomed out, the flat web-mercator map from zoom 12; the
  pixel grid is the same either way).
  Zoomed out, the map comes from server-rendered PNG tiles (one tile pixel = one cell at z13,
  nearest-neighbour overzoom; an edit re-renders only the tiles that contain it). Zoomed in, the client loads 256×256-cell chunks for the viewport only,
  subscribes to them over Socket.IO and renders live vector pixels, joining cells of one team into
  rectangles (`chunkRects`), so a filled area is a handful of shapes however many pixels it covers.
  A heat map, built from the blocks' pixel counts (`/api/heat`), shows where people draw: a wide glow
  on the globe, fading out between z7.5 and z11 as the pixels themselves come into view. Your
  own position is a dot in your team's color with the pixel you're on outlined (dashed while drawing
  is off) and a dark beam turned to the compass heading (`client/src/useHeading.ts`), shown once the
  globe has flattened into the flat map (from zoom 12).
- **Tour** (`client/src/Tutorial.tsx`, `client/src/tutorialDemo.ts`): the demo is a made-up
  time-lapse plan (trail pixels, then one fill) played with the time-lapse's own layer and flood
  effect, with your dot moved along it; the card's steps play their stretch of it.
- **Phones** (`client/src/pageFix.ts`): the page itself is pinned and never scrolls or zooms (the map
  pans and zooms on its own), and it is put back in place whenever the keyboard closes, the phone
  turns or the browser comes back from the background. Mobile Safari can otherwise leave it shifted,
  with taps landing on the map behind the buttons. If a tap still reaches the map where a button is
  drawn, that button is pressed.
