# Putting Colorland on the App Store

Everything here is done in a web browser, on Windows: GitHub builds the app on one of its Macs. It
costs Apple's **$99 a year** for the Apple Developer Program; GitHub's Macs are free for this
(public) repository. Plan an evening for steps 1 to 8, then a day or two for Apple's review.

## What's ready

- **The app** (`ios/`): the game's own pages inside an iPhone app ([Capacitor](https://capacitorjs.com)),
  talking to the live server. iPhone only (iOS 16.4 or later), upright only. It uses the phone's location directly,
  buzzes when a loop closes, and goes on drawing with the screen locked (or in another app) until
  you tap Stop, sending the walk to the server as it goes, so it's drawn live. Its icon and launch
  screen are the Colorland logo.
- **What Apple asks of every app like this**, already in the game: deleting your account in the
  app; a filter for offensive usernames, reporting and blocking players, and tools for you to deal
  with reports; the [privacy policy](https://colorland-production.up.railway.app/privacy),
  [terms of use](https://colorland-production.up.railway.app/terms) and
  [help page](https://colorland-production.up.railway.app/support); the privacy manifest; the text
  iPhones show when asking for location; and the export answer (the app uses no encryption beyond
  HTTPS, so you're never asked about it).
- **Sign-in** in the app is username and password. The Google and Apple buttons are hidden there:
  they'd need to be built natively for the app, and Apple's rules say an app with Google sign-in
  must offer Sign in with Apple too. Someone who made their account with Google on the website can
  give it a password in their profile there, then log in to the app with their username (the app's
  Log in tab says so, with a link to the website, without naming Google or Apple, so the app never
  looks as if it offered them).
- **The build** (`.github/workflows/ios.yml`): every change to the game is built for the iPhone
  simulator on GitHub's Macs and opened there on the biggest iPhone, so an app that doesn't build,
  closes by itself, never finishes drawing its map or doesn't show the sign-up card shows up as a
  red ✗ on GitHub. Each run keeps two screenshots of the app's first screen (open the run →
  **Artifacts** → `simulator`). GitHub's Macs are virtual, with no real GPU, and the simulator's
  graphics often give out there as soon as the map starts drawing; the run then says so in a
  yellow warning and the screenshots come out blank or half drawn. That's GitHub's Mac, not the
  app: older versions of the app do just the same there. Run by hand with **upload** ticked, it
  builds the real, signed app and sends it to Apple.

## 1. Join the Apple Developer Program

Enroll at [developer.apple.com/programs/enroll](https://developer.apple.com/programs/enroll/)
(or in the **Apple Developer** app on an iPhone) as an **Individual**, with your Apple ID (it needs
two-factor authentication). Apple needs the person who enrolls to be an adult (18 in most
countries); if you're younger, a parent or guardian enrolls and the app is published under their
name. The name on the membership is shown as the app's seller. Approval takes from minutes to a
couple of days.

## 2. Register the app's ID

[Certificates, Identifiers & Profiles → Identifiers](https://developer.apple.com/account/resources/identifiers/list)
→ **+** → **App IDs** → **App** → Continue:

- Description: `Colorland`
- Bundle ID: **Explicit**, `io.github.flashdw.colorland`
- Capabilities: leave them all off.

Continue → Register. (This ID can't change once the app is uploaded. To use another one, change
`appId` in `capacitor.config.json` and both `PRODUCT_BUNDLE_IDENTIFIER` lines in
`ios/App/App.xcodeproj/project.pbxproj` first.)

## 3. Create the app in App Store Connect

[App Store Connect → Apps](https://appstoreconnect.apple.com/apps) → **+** → **New App**:

- Platforms: **iOS**
- Name: `Colorland` (names are unique across the whole store; if it's taken, try something like
  `Colorland: Paint the Map`. The name under the icon on the phone stays "Colorland".)
- Primary language: English (U.S.)
- Bundle ID: `io.github.flashdw.colorland` (from step 2)
- SKU: `colorland` (any code you like; players never see it)
- User access: Full Access

## 4. Make an App Store Connect API key

This lets GitHub sign the app in your name and upload it.
[Users and Access → Integrations → App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api)
→ **Team Keys** (the first time, click **Request Access** and accept) → **Generate API Key** (or **+**):

- Name: `GitHub`
- Access: **App Manager**

Then **Download** the key: a file called `AuthKey_XXXXXXXXXX.p8`. It can only be downloaded once,
so keep it somewhere safe. Note the **Key ID** (in the table) and the **Issuer ID** (above it).

## 5. Make the signing key

On your computer, in the Colorland folder (where you run `npm run play`):

```
npm run ios:key
```

It saves `Colorland app signing key.txt` in your user folder (`C:\Users\<you>`) and opens it in
Notepad. GitHub uses it to make the app's distribution certificate with Apple the first time it
uploads, and every time after. Keep the file private.

## 6. Give GitHub the keys

[github.com/FlashDW/colorland → Settings → Secrets and variables → Actions](https://github.com/FlashDW/colorland/settings/secrets/actions)
→ **New repository secret**, four times:

| Name              | Secret                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `ASC_KEY_ID`      | the Key ID from step 4                                                                                   |
| `ASC_ISSUER_ID`   | the Issuer ID from step 4                                                                                |
| `ASC_KEY`         | everything in the `.p8` file (open it with Notepad), from `-----BEGIN PRIVATE KEY-----` to `-----END PRIVATE KEY-----` |
| `IOS_SIGNING_KEY` | everything in `Colorland app signing key.txt`, from `-----BEGIN RSA PRIVATE KEY-----` to the end          |

Secrets can't be read back, even by you (only replaced), never show in the build logs, and copies
of the repository on other accounts don't get them.

## 7. Build and upload

[Actions → iOS app](https://github.com/FlashDW/colorland/actions/workflows/ios.yml) → **Run workflow**:

- Branch: `main`
- Tick **Build for real and upload to TestFlight**
- Version: `1.0`

Then **Run workflow**. It takes about 10 minutes. The first time, it registers a distribution
certificate and an App Store profile for Colorland in your Apple account (you'll see them under
Certificates, Identifiers & Profiles); later runs reuse them. Each run gets a higher build number
on its own.

When it's green, the build appears in App Store Connect under **Colorland → TestFlight** once Apple
has processed it (5 to 30 minutes; Apple emails you). If it's red, click the run, then the step
with the ✗: the red lines say what went wrong.

- *Add these secrets first* → step 6.
- *403*, *FORBIDDEN* or *not allowed* → the API key needs **App Manager** (or Admin) access: make a
  new key in step 4 and replace `ASC_KEY_ID` and `ASC_KEY`.
- *No suitable application records were found* or *bundle* errors → step 3 isn't done, or its
  Bundle ID isn't `io.github.flashdw.colorland`.
- *maximum number of certificates* → in Certificates, Identifiers & Profiles, revoke an old
  **Apple Distribution** certificate you don't use, and run it again.
- *The version should look like…* → type a version like `1.0` or `1.0.1`.
- Grey (cancelled) with *The job was not acquired by Runner…* → GitHub had no Mac free (their
  Macs are sometimes in short supply). Nothing is wrong: open the run and **Re-run all jobs**, or
  try again later.

## 8. Try it on your iPhone

App Store Connect → Colorland → **TestFlight** → **Internal Testing** → **+** → a group called
`Me` → add yourself → add the build to the group. Install **TestFlight** from the App Store on your
iPhone and open the invitation (by email, or it shows in TestFlight). Internal testing needs no
review.

Check: making an account, the location question, drawing on a walk, closing a loop (the phone
buzzes), the leaderboard, Privacy policy / Terms / Help (they open in Safari), and deleting a test
account. Then **drawing with the phone locked**: tap Start drawing, lock the phone and walk for a
few minutes with it in your pocket (the time at the top of the lock screen turns into a blue
bubble or shows a location arrow while Colorland draws). Your trail is drawn as you walk: on a
computer, the website shows it growing every 10 seconds or so. Then unlock the phone: the bar counts
what was drawn meanwhile, and a message sums it up. Tap Stop: the blue bubble goes. Do this once
before submitting, and record it (see the review notes in step 9).

## 9. The App Store page

App Store Connect → Colorland → the **1.0 Prepare for Submission** page (and **App Information**,
**Pricing and Availability**, **App Privacy** on the left).

**Screenshots** (3 to 10, upright): Apple needs the 6.9-inch size, **1320 × 2868** pixels, and
makes the smaller sizes from it. Take screenshots on your iPhone while playing (side button +
volume up), copy them to your computer into one folder, and run

```
npm run ios:screenshots -- "C:\path\to\the\folder"
```

It makes 1320 × 2868 copies of every `.png` in that folder, in a `For the App Store` folder next to
them. Good ones: your trail on a walk, a loop filling in, the leaderboard, your profile with levels
and achievements. (The screenshot each GitHub build keeps is already this size, but it only shows
the sign-up screen.)

**Text** (change anything you like):

- Subtitle: `Walk to paint the world`
- Promotional text: `Every walk paints the map. Join a team, close loops around your neighborhood, and keep the most land.`
- Description:

  ```
  The whole world is the map. Join one of four teams, tap Start drawing, and get moving: wherever
  you walk, run or ride, your trail is drawn in your team's color.

  Come back to your own trail to close a loop, and everything inside fills in for your team. The
  bigger the loop, the more land you take. Other teams can take it back by drawing over it, so keep
  moving.

  • A live map shared by everyone, all over the world
  • Close loops of any size to fill them in
  • Leaderboards for your neighborhood, city, country and the world, by day, week, month or year
  • Levels and achievements as you go
  • Watch the map's history as a time-lapse

  Nobody sees your name on the map: it only shows which team colored each pixel.

  Play safely: watch where you're going, keep to public places, and never play while driving.
  ```

- Keywords: `walk,map,territory,paint,team,steps,outdoor,running,gps,location,pixel,explore`
- Support URL: `https://colorland-production.up.railway.app/support`
- Marketing URL (optional): `https://colorland-production.up.railway.app`
- Copyright: `2026 ` and your name
- **App Information**: Category **Games**, subcategories **Adventure** and **Casual** (or Strategy).
  Privacy Policy URL: `https://colorland-production.up.railway.app/privacy`.
- **Pricing and Availability**: Free. Untick **China mainland**: games there need a government
  license.

**Age rating** (App Information → Age Rating → Edit): answer honestly; for Colorland it's "None"
for the violence, mature themes, gambling and similar questions, and **Yes** for user-generated
content (players' usernames and drawings, which other players see). It has no chat or messaging,
no web browsing, and no ads.

**App Privacy** (Get Started / Edit). Data is collected; nothing is used for tracking. For each
type below, the use is **App Functionality**, it **is linked** to the player, and it's **not used
for tracking**:

- Location → **Precise Location** (drawing where you go)
- Contact Info → **Email Address** (only if a player adds one: sign-in and password reset)
- Identifiers → **User ID** (the account)
- User Content → **Gameplay Content** (what you draw, your scores) and **Other User Content**
  (reports about players)

**App Review Information**:

- Sign-in required: yes. Make an account for Apple on the website, for example `AppReview` with a
  long random password, and enter them here.
- Let that account set its location by hand: in Railway → Variables, set
  `LOCATION_TESTERS` to `wbk2011,AppReview` (a list replaces the default, so keep your own name in
  it). It then gets the **Simulate location** panel described in the README.
- **A video of drawing with the phone locked.** The app uses location in the background (only
  while drawing is on), and Apple looks closely at apps that do: reviewers often ask to see it.
  Record one on your walk from step 8: start a screen recording (Control Center → the record
  button), open Colorland, tap Start drawing, lock the phone, walk for a minute or two, unlock it
  (the recording shows the trail drawn meanwhile), tap Stop, and stop the recording. Add it under
  **App Review Information → Attachment**, or upload it somewhere and put the link in the notes.
- Notes:

  ```
  Colorland is played outdoors: the player's trail is drawn on a shared world map as they walk,
  and closing a loop fills it in for their team.

  Background location: when the player taps Start drawing, drawing carries on with the screen
  locked or in another app, so they can walk with the phone in their pocket, the way a run tracker
  records a run, and their trail appears on the shared map as they go. The app uses the "While
  Using" permission (it never asks for Always), iOS shows
  the location indicator the whole time, and it stops as soon as the player taps Stop (or by
  itself after an hour without moving, or 10 hours). When drawing is off, location is used only
  while the app is open. A video of this is attached.

  The demo account can draw without walking: it has a "Simulate location" panel (top left, marked
  TEST). Tick it, tap "Move here" to put yourself at the center of the map, tap Start drawing, then
  use the arrows to walk one pixel at a time. Going around a square and back to the start closes a
  loop and fills it in.

  Players can report or block another player from their profile (tap a name on the leaderboard).
  The account owner reviews reports daily and can rename or remove players. Account deletion is at
  the bottom of the player's own profile.
  ```

Then choose the build (**Build → +**, the one from step 7), **Add for Review**, and **Submit for
Review**. Apple usually answers within one or two days. If they reject it, their message says
which rule and why; reply in App Store Connect or fix it and send a new build (step 7 with the same
version).

## After it's out

- **The server must stay up:** the app plays on the live server, like the website.
- **Reports:** look at the reports in your profile at least once a day (the terms promise that,
  and Apple expects it).
- **Forgotten passwords:** with no email set up, a player who forgets their password writes to
  you (the help page says to). Once you're sure the account is theirs, type their username into
  the box under Reports in your profile, open them and tap **Password reset link**, then send them
  the link.
- **Updates to the game:** changes to the server go live when Railway deploys, as now. The app
  keeps its own copy of the game's pages, so to bring a change to the app, run step 7 again with a
  higher version (`1.0.1`, `1.1`…), then make that version in App Store Connect (**+** next to
  iOS App), pick the build and submit it. Old versions of the app stay on people's phones for a
  while, so changes to the server should keep working with them.
- **When an old version can't keep up:** if a change to the server would stop older versions of
  the app working, set `MIN_APP_VERSION` in Railway → Variables to the oldest version that works
  with it (for example `1.1`) once that version is out on the App Store. Older apps then show *This
  version of Colorland is out of date* and send the player to update, instead of starting the game
  (one already open switches over when it reconnects, as it does when the server restarts with the
  new setting).
  Set `APP_STORE_URL` too, to the app's address on the App Store (App Store Connect → Colorland →
  App Information → **View on App Store**, starting `https://apps.apple.com/`), so that screen has
  a button to it. Without `MIN_APP_VERSION`, every version plays.
- **Changing the icon or name:** the icon is
  `ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png` (1024 × 1024, no
  transparency); the name under it is `CFBundleDisplayName` in `ios/App/App/Info.plist`.
- **If the signing key is lost or leaked:** revoke the Apple Distribution certificate in
  Certificates, Identifiers & Profiles, make a new key with `npm run ios:key -- --new`, and replace
  `IOS_SIGNING_KEY`. The next upload makes a new certificate.

## For developers

- `npm run app:build` builds the pages for the app (`client/.env.app` points them at the live
  server) into `dist-app/` and copies them into the iOS project (`npx cap sync ios`). Opening
  `ios/App/App.xcodeproj` in Xcode on a Mac runs it in the simulator or on a phone.
- In the app (`client/src/native.ts`), location comes from `@capacitor/geolocation`, the buzz from
  `@capacitor/haptics`, and keeping the screen on (only if it can't draw in the background) from
  `@capacitor-community/keep-awake`; the website keeps using the browser's own.
- **Drawing in the background** is the app's own plugin, `ios/App/App/BackgroundTripPlugin.swift`
  (registered in `ColorlandViewController.swift`, which the scene delegate and storyboard use). It
  runs only between Start drawing and Stop: a `CLLocationManager` with background updates and the
  blue indicator (`UIBackgroundModes` `location` in `Info.plist`, under the "While Using"
  permission), recording fixes to a file only while the app is in the background, since iOS pauses
  the web page then. It sends them to the server itself every 10 seconds or so (`POST /api/trip`,
  with the login the page gave it, kept in memory only; a `URLSession` request in a background
  task, retried with backoff without signal), so the walk is drawn live, and keeps what each upload
  drew. The page takes what's left when it is back (`client/src/backgroundTrip.ts`): what was drawn
  counts toward the trip, and the fixes it couldn't send go as late fixes; after the app was closed
  meanwhile, opening it draws them in and offers to carry on. It stops by itself after an hour
  within about 50 m, 10 hours in the background, or if location access is taken away, and the page
  then says why.
- A Capacitor plugin answers to any method name, `then` too, so a promise must never resolve to one
  (it never settles): use `import('@capacitor/geolocation').then(({ Geolocation }) => …)`, not
  `.then((m) => m.Geolocation)`.
- The server answers the app's origin (`capacitor://localhost`) with CORS headers (`APP_ORIGINS`
  in `server/app.ts`).
- The upload uses [Codemagic's open-source CLI tools](https://github.com/codemagic-ci-cd/cli-tools):
  `app-store-connect fetch-signing-files --create` makes or finds the certificate and profile
  through the API, `xcode-project use-profiles` and `build-ipa` build the signed app, and
  `app-store-connect publish` uploads it. (Xcode's own automatic signing makes a new development
  certificate on every fresh build machine and fails from the second run, so it isn't used.)
