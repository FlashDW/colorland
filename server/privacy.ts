/**
 * The privacy policy, at /privacy: what the game keeps about players, why, and who else sees it.
 * Served by the server (not the built client) so it works on its own, and so it can name the
 * contact address set in CONTACT_EMAIL. Keep it true to what the code does when that changes.
 */

const UPDATED = 'December 18, 2026';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function privacyPage({ contact }: { contact?: string }): string {
  const reach = contact
    ? `email <a href="mailto:${esc(contact)}">${esc(contact)}</a>`
    : 'contact the person who runs this game';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Privacy policy · paper.irl</title>
<style>
  :root { color-scheme: light; font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color: #141414; }
  body { margin: 0; background: #f4f4f3; }
  main { max-width: 680px; margin: 0 auto; padding: 32px 20px 64px; line-height: 1.6; font-size: 16px; }
  h1 { font-size: 28px; letter-spacing: -0.01em; margin: 8px 0 4px; }
  h2 { font-size: 18px; margin: 32px 0 6px; }
  p, li { color: #333; }
  ul { padding-left: 20px; }
  li { margin: 6px 0; }
  .updated { color: #777; margin: 0 0 24px; font-size: 14px; }
  a { color: #141414; text-underline-offset: 3px; }
  .back { font-weight: 600; font-size: 15px; }
</style>
</head>
<body>
<main>
<a class="back" href="/">← Back to paper.irl</a>
<h1>Privacy policy</h1>
<p class="updated">Last updated ${UPDATED}</p>

<p>paper.irl is a game played on a map of the whole world: with drawing on, the places you go turn
your team's color. This page explains what the game keeps about you, why, and who else sees it.
There are no ads and no tracking, and nothing about you is sold or shared for marketing.</p>

<h2>What other players see</h2>
<ul>
  <li>Your username, team and level, and how many pixels you hold (on the leaderboards and your profile).</li>
  <li>The map shows each pixel's team, never who colored it. The time-lapse replays how an area was
    colored, in team colors, without names.</li>
  <li>Other players never see your dot or your name on the map. While you draw, the pixels you pass
    turn your team's color on everyone's map as you go, so someone looking at that place sees them
    change, but not who changed them.</li>
</ul>

<h2>Your location</h2>
<p>While the game is open and you've allowed location, your device sends its location to the game's
server. It is used to show the leaderboards for where you are and, while drawing is on, to color the
pixels you pass. It is kept only in the server's memory, while the game is connected and, while you
draw, the last place drawn for up to a day after, so the trip can carry on from there: it is never
saved and never shown to anyone. If the connection drops while you draw, the places you pass are kept
on your device until it's back (for up to a day), so they can still be drawn.</p>
<p>In the iPhone app, drawing also carries on with the screen locked or while you use other apps.
While drawing is on, the app keeps using your location in the background (your iPhone shows that it
does) and sends the places you pass to the game's server as you go, about every 10 seconds, where
they are used the same way: the pixels you pass are colored as you walk. Without a connection, it
keeps them on your phone and sends them once it can, or when you open paper.irl again. It stops when
you tap Stop, after an hour without moving, or after 10 hours in the background. With drawing off,
the app doesn't use your location in the background.</p>

<h2>What the game keeps</h2>
<ul>
  <li><strong>Your account:</strong> username, team, when you joined, and your password, stored only
    as a scrambled hash (scrypt), never the password itself.</li>
  <li><strong>Your email, if you add one:</strong> once you confirm it, so you can log in with it and
    reset a forgotten password. The links we email are stored only as hashes and stop working after a
    day (confirming) or an hour (resetting a password).</li>
  <li><strong>Google or Apple, if you sign in with them:</strong> the ID they give your account, so
    they can open it again, and the email they say is verified (which becomes your account's email if
    it doesn't have one). The name they share is only used to suggest a username, and isn't kept.</li>
  <li><strong>Your devices:</strong> one login token per device, stored only as a hash.</li>
  <li><strong>What you draw:</strong> the pixels you color, with your account and the time, and how
    many pixels you hold in each area of about 1 km by the hour you colored them. This is how your
    pixels are counted for the leaderboards and the time-lapse; it means the game's records include
    the trails you drew while drawing was on. They are never shown to anyone with your name.</li>
  <li><strong>Your progress:</strong> counts for levels and achievements, such as pixels colored,
    distance, loops closed and the days you played.</li>
  <li><strong>Reports:</strong> if you report a player, who you reported, why, your note and when,
    for whoever looks after the game to read. The player you report isn't told who sent it. Reports
    are deleted once they have been dealt with, or with either account.</li>
</ul>
<p>Your IP address is used briefly, in memory, to limit repeated sign-up, log-in and email attempts.
It isn't saved with your account.</p>

<h2>On your device</h2>
<p>Your browser (or, on iPhone, the paper.irl app) keeps your login token, a few settings, the players
you've blocked and the drawing trip in progress in its local storage. While you draw with the screen
locked, the app also keeps the places you pass in a file on your phone, until it sends them. The game
sets no tracking cookies.</p>

<h2>Other services the game uses</h2>
<ul>
  <li><strong>Railway</strong> hosts the game and stores its database.</li>
  <li><strong>Google and Apple</strong>, only if you choose to sign in with them. When those buttons
    are shown, the sign-up screen loads them from Google and Apple, which may set their own cookies.
    Their privacy policies apply to what they handle.</li>
  <li><strong>Resend</strong> sends the game's emails, so it handles your email address and those emails.</li>
  <li><strong>OpenStreetMap</strong> (Nominatim and Overpass): the server asks it for the names and
    borders of neighbourhoods, cities and countries where players have been or drawn. These requests
    contain map coordinates, never who you are.</li>
  <li><strong>OpenFreeMap</strong> provides the background map, so your browser or the app loads map
    images from it, like any website or app showing a map.</li>
</ul>

<h2>Keeping and deleting your data</h2>
<p>Your account and what you've drawn are kept while your account exists. You can remove your email
and disconnect Google or Apple at any time in your profile, under Logging in.</p>
<p>You can delete your account yourself, at the bottom of your profile ("Delete account"). That erases
it straight away: your username, password, email, Google and Apple sign-ins, signed-in devices,
achievements and counts are deleted, your pixels come off the map (pixels other players have drawn
over since are theirs), and your trips leave the time-lapse. The game's backup copies of its data
are replaced as they age: what was deleted is gone from them within 30 days. To ask about your data,
${reach}.</p>

<h2>Children</h2>
<p>paper.irl is not meant for children under 13, and doesn't knowingly keep data about them. If you
think a child under 13 has made an account, ${reach} and it will be deleted.</p>

<h2>Changes</h2>
<p>If this policy changes, this page is updated and the date at the top changes with it.</p>
</main>
</body>
</html>
`;
}
