# Rowdy Cup iPhone app

The iPhone app is the same React app as the PWA, bundled into a native shell with Capacitor 8 (`rowdy-ui/ios/`). Production Firebase (`rowdy-pwa`) is the backend for both. The app is distributed through TestFlight and App Store Connect (Unlisted).

## What the app adds over the PWA

- **Push notifications through APNs**, with the same categories and preferences as web push. Match and Cup alerts carry player names, a subtitle (Round · Match), and one Lock Screen stack per match or Cup.
- **Notification buttons** (press and hold an alert). Match alerts get **Standings** and **Mute This Match**; muting stops alerts about that match on this phone only. Cup alerts get **My Match** and **Standings**.
- **Native notifications screens**: a full-screen inbox (`/notifications`) and a Settings-style preferences page. iOS owns the on/off switch: push is on exactly when iOS permission is granted.
- **Cup Live Activity** on the Lock Screen and Dynamic Island. The server starts it when a round begins (push-to-start), updates it on every point change, and ends it when the round goes final.
- **"My match" Live Activity**: your own match ("2 UP thru 12"), with hole dots, the next hole, and the Cup line. The server starts it on the match's players' phones at the first score and ends it when the match closes.
- **Widgets** (Home Screen small/medium; Lock Screen rectangular/inline/circular): the Cup score plus your match status or next tee time. While the app is closed, a widget refreshes itself from public Firestore reads: every 15 minutes during a match, hourly otherwise.
- **Apple Watch**: a read-only app (standings and match statuses, relayed from the phone) and a complication that fetches the Cup score from Firestore by itself.
- **Tee-time reminders**: a local, time-sensitive alert 30 minutes before each of your tee times, scheduled on the phone. Turn them off in Settings → Notifications.
- **Home Screen quick actions** (press and hold the app icon): **My Match** (your live match, else the next one, else the last one), **Standings**, **Picks**.
- **Universal links**: an `https://app.rowdycup.com/...` link tapped in Messages, Mail, etc. opens that page in the app.
- **Course GPS (beta, admins only)**: hole maps and live yardages for Torrey Pines North. See "Course GPS" below.
- **Feels native**: haptics on score entry, rubber-band scrolling, swipe-back, a branded launch screen, and no text selection, Copy/Look Up menu or link preview on long-press. Text fields still select normally.

## App Store differences (native only)

Apple's rules shape a few things. These apply to the app only; the PWA is unchanged.

- **Picks, not Sportsbook.** The app shows bets as points only and hides settle-up and money owed (`src/native/picks.ts`). Bet pushes carry separate native copy. Skins and side-event amounts are shown as points too.
- **No chat or match comments.** These were removed from both web and app UI; the backend is dormant.
- The App Review demo login is `appreview@rowdycup.com` (player doc `players/_appReviewer`). Keep it working.

## Identifiers

| | |
|---|---|
| Team | `8954SCC88K` |
| App | `com.rowdycup.app` (Apple ID 6845289228) |
| Live Activity / widgets extension | `com.rowdycup.app.liveactivity` |
| Watch app | `com.rowdycup.app.watchkitapp` |
| Watch complication | `com.rowdycup.app.watchkitapp.widgets` |
| App Group | `group.com.rowdycup.app` |
| Associated domains | `applinks:` and `webcredentials:` `app.rowdycup.com` |
| URL scheme | `rowdycup://` (`rowdycup://standings` opens Home; `rowdycup://<path>` opens that page) |
| Minimum iOS / watchOS | 18.0 / 11.0 |

`rowdy-ui/ios/` is listed in `.git/info/exclude`. Files already tracked there commit normally, but **a new file needs `git add -f`**.

## How push works

```
notify() ──► in-app bell doc + FCM web push (PWA)
        └──► nativePushOutbox doc ──► deliverNativePush ──► APNs alert

rounds/{id} pointTotals change ──► notifyTournamentEvents ──► Cup Live Activity
matches/{id} status change ──────► notifyMatchEvents ───────► "my match" Live Activity
```

- Alerts go through the outbox because `notify()` has many callers and only `deliverNativePush` binds the `APNS_AUTH_KEY` secret. The two Live Activity triggers bind it themselves.
- `nativeDevices/{deviceId}` has one doc per installed app. On first launch the phone creates a random `deviceId` and `deviceSecret`. The signed-in web layer binds them to the player with `registerNativeDevice`. Swift sends tokens that iOS issues later, sometimes in the background, to `reportNativeTokens`. That callable has no Firebase auth: the device secret authorizes it, and the server stores only the secret's hash. "Mute This Match" goes through the same callable and sets `mutedMatches.{matchId}` on the device doc.
- The press-and-hold buttons come from `aps.category`, which `alertActions()` in `functions/src/messaging/apns.ts` picks from the alert's category and link. The button sets are registered in Swift (`NotificationActions` in `RowdyPush.swift`). Keep the two in step.
- `liveActivities` docs carry `kind` (`cup` or `match`, plus `matchId`). Each activity type has its own push-to-start token on the device doc.
- Live Activity auto-start happens once per round per phone for the Cup, and once per match for "my match". If someone dismisses one, it stays dismissed until the next round or match. Players can turn auto-start off in **Settings → Notifications → Live Activities**.
- Live Activity updates carry no alert sound. The match and Cup alerts are separate, preference-filtered notifications.
- Signing out unregisters the phone (`unregisterNativeDevice`) before the session ends.
- These collections have no security rule, so they are server-only: `nativeDevices`, `liveActivities`, `nativePushOutbox`, `notifyMarkers`.

## Universal links

- The association file is `rowdy-ui/public/.well-known/apple-app-site-association`. Hosting serves it as JSON. The file claims every path except Firebase's `/__/*`, static assets, `/privacy.html` and `/pairings-tv*`.
- `firebase.json` must not ignore dotfiles under `.well-known`. A rewrite isn't enough: without a real file, Firebase serves its own empty default.
- Check after a hosting deploy:
  ```sh
  curl -s https://app.rowdycup.com/.well-known/apple-app-site-association
  ```
  Apple's CDN can take a day to pick up a change: `https://app-site-association.cdn-apple.com/a/v1/app.rowdycup.com`.
- In the app, `SceneDelegate` turns the URL into an in-app path. Links to `app.rowdycup.com` tapped inside the app also stay in the app (`NativeProvider`).

## Course GPS

A native SwiftUI/MapKit screen (`CourseGPSView.swift`), opened from the menu through `RowdyNative.openCourseGPS({ courseId })`. It shows a satellite map of the hole, front/center/back yardages, and tap-to-measure with a target you can drag.

- **Maps are bundled**, one file per course: `ios/App/App/CourseMaps/<id>.json`. Each hole has `number`, `par`, `line` (tee first) and `green` (closed outline), with points as `[lat, lon]`. Yardages therefore work offline; Apple's satellite imagery needs signal.
- **Source: OpenStreetMap**, exported 2026-12-30, so the on-screen credit must stay. Torrey Pines North was picked by explicit way ID because the South course overlaps it with the same hole numbers. Hole 9's line was moved to the back tee to match the scorecard. `CourseGeometryTests` checks pars and lengths against the card.
- **Distances on the map**: white labels on the measuring lines (to the target, and target to center); yellow labels at each bunker with **Front** (yards to reach it) and **Clear** (yards to carry its full depth, toward its middle); red **Front** and **Clear** labels where the playing line enters and leaves a canyon. These come from the optional `bunkers`, `carries` and `canyonEdges` in the map file. Canyon edges that only run alongside a hole are drawn without numbers. They are vegetation edges from OSM, not the staked penalty-area line.
- **Location stays on the phone.** It is when-in-use only, runs only while the screen is open, and is never sent, stored or logged. If that changes, update `privacy.html`, `PrivacyInfo.xcprivacy` and the App Store privacy answers.
- **No slope-adjusted yardages**: the Rules of Golf don't allow them.
- `privacy.html` must be live (hosting deploy) before a build with this goes to App Review.

## Setup on a new Mac

The Apple-side setup is done: identifiers, the APNs key (Key ID `65FZMD2W8U`, Sandbox & Production), the `APNS_AUTH_KEY` secret and the app record. On a fresh checkout:

1. Put the team in the ignored `rowdy-ui/ios/Signing.local.xcconfig`:
   ```
   DEVELOPMENT_TEAM = 8954SCC88K
   ```
2. Create the gitignored `functions/.env` (these values aren't secret):
   ```
   APNS_KEY_ID=65FZMD2W8U
   APNS_TEAM_ID=8954SCC88K
   ```
3. Sign in to Xcode with the developer account. Automatic signing with `-allowProvisioningUpdates` handles profiles, including new capabilities.

If the APNs key ever has to be replaced:
```sh
firebase functions:secrets:set APNS_AUTH_KEY < AuthKey_XXXXXXXXXX.p8
```
Then deploy functions.

## Build and run

Capacitor 8 needs Node 22. This Mac defaults to Node 20, so wrap commands:

```sh
cd rowdy-ui
npx --yes --package=node@22 -c 'npm run build:native && ./node_modules/.bin/cap sync ios'
npm run native:open          # opens Xcode
```

In Xcode, pick the **App** scheme and your iPhone, then Run. Debug builds use the APNs **sandbox**; TestFlight and App Store builds use **production**. The server stores each device's environment and sends to the matching gateway.

The web code is bundled at build time. **A hosting deploy does not update the app**: app changes ship only in a new build. Server changes (push copy, Live Activity content, mutes) take effect for every installed build as soon as functions deploy. Older builds ignore content keys they don't know.

## Ship a build

1. Bump `CURRENT_PROJECT_VERSION` (build number) on **all** targets for every upload, and `MARKETING_VERSION` for a new version. The App, Live Activity, Watch and complication targets must match.
2. Run `build:native` + `cap sync` (above).
3. Archive and upload. In Xcode: **Any iOS Device** → Product → Archive → Distribute App → App Store Connect → Upload. Or headless:
   ```sh
   cd rowdy-ui/ios/App
   xcodebuild -project App.xcodeproj -scheme App -configuration Release \
     -destination 'generic/platform=iOS' -archivePath build/App.xcarchive \
     -allowProvisioningUpdates archive
   xcodebuild -exportArchive -archivePath build/App.xcarchive \
     -exportOptionsPlist ExportOptions.plist -exportPath build/export -allowProvisioningUpdates
   ```
   `ExportOptions.plist`: `method` = `app-store-connect`, `destination` = `upload`, `teamID` = `8954SCC88K`, `signingStyle` = `automatic`.
4. In App Store Connect → TestFlight, the build becomes available to testers once processing finishes. External testers need a Beta App Review for the first build of a version.

Export compliance is pre-answered (`ITSAppUsesNonExemptEncryption = NO`). The privacy manifest (`PrivacyInfo.xcprivacy`) declares UserDefaults use only. **TestFlight builds expire after 90 days**, so upload a fresh one before each event.

## Web vs native, in the code

- `isNative()` (`src/native/platform.ts`) gates native-only behavior. `html[data-build="native"]` gates native-only CSS. `vite --mode native` builds to `dist-native/`.
- Native has no service worker, install prompt, web push, web badge calls or device reporting.
- External links open in Safari (`RowdyNative.openExternal`).
- Logins are separate: the app has its own session and Firestore cache.
- `NativeProvider` keeps the widgets, Watch, tee-time reminders and deep links in sync. It also resolves the special `/my-match` link used by the quick action and notification button.

## On-device checklist

- **Push:** sign in and allow notifications. As admin, use **Settings → Notifications → Send Test Notification**, then background the app. The banner should arrive within about 10 s.
- **Notification buttons:** press and hold a match alert to see Standings and Mute This Match; after muting, that match sends no more alerts to this phone. A Cup alert shows My Match and Standings.
- **Quick actions:** press and hold the icon. **My Match** opens your live or next match, from a cold launch too.
- **Universal links:** text yourself `https://app.rowdycup.com/` plus a match path and tap it. It should open the app, not Safari. Deleting and reinstalling the app makes iOS re-read the association file.
- **Long-press:** long-pressing a name, score or link should do nothing. A text field should still let you select and paste.
- **Live Activities:** during a live round, the Cup activity appears after the first point change and ends when the round goes final. "My match" appears at your match's first score.
- **Watch:** open Rowdy Cup on the Watch with the phone app open. The complication updates on its own.
- **Sign out:** no more pushes to that phone.
