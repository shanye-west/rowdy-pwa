# Rowdy Cup iPhone app

The iPhone app is the same React app as the PWA, bundled into a native shell with Capacitor 8 (`rowdy-ui/ios/`). Native additions:

- **Push notifications via APNs**: chat, bets, match and tournament alerts. These are the same categories and preferences as web push.
- **Live Activity**: Cup standings on the Lock Screen and Dynamic Island. The server starts it when a round begins (push-to-start), updates it on every point change, and ends it when the round goes final.
- **"My match" Live Activity**: your own match ("2 UP thru 12 · vs Alex & Garret") on the Lock Screen and Dynamic Island. The server starts it on the match's players' phones when the match gets its first score, updates it on every status change, and ends it when the match closes.
- **Widgets** (Home Screen small/medium, Lock Screen rectangular/inline/circular): the Cup score, plus your match status or next tee time. The app shares data through the App Group `group.com.rowdycup.app`. While the app is closed, the widget refreshes the score itself from public Firestore reads (rounds and your match), every 15 minutes during a match and hourly otherwise.
- **Tee-time reminders**: a local, time-sensitive alert 30 minutes before each of your tee times. They're scheduled on the phone from your matches, with no server involved, and can be turned off in Settings → Notifications.
- **Apple Watch companion**: read-only standings and match statuses, relayed from the phone.
- **Haptics** on score entry.

Distribution is TestFlight. Production Firebase (`rowdy-pwa`) is the backend for both the app and the PWA.

| | |
|---|---|
| App bundle id | `com.rowdycup.app` |
| Live Activity extension | `com.rowdycup.app.liveactivity` |
| Watch app | `com.rowdycup.app.watchkitapp` |
| URL scheme | `rowdycup://` (`rowdycup://standings` opens Home) |
| Minimum iOS / watchOS | 18.0 / 11.0 |

## How push works

```
notify() ──► in-app bell doc + FCM web push (PWA)                 [unchanged]
        └──► nativePushOutbox doc ──► deliverNativePush ──► APNs alert

rounds/{id} pointTotals change ──► notifyTournamentEvents ──► APNs Cup Live Activity
matches/{id} status change ──────► notifyMatchEvents ───────► APNs "my match" Live Activity
                                                              (start / update / end)
```

- `nativeDevices/{deviceId}` has one doc per installed app. The phone creates a random `deviceId` and `deviceSecret` on first launch. The signed-in web layer binds them to the player with `registerNativeDevice`. Tokens that iOS issues later, sometimes while the app is in the background (push-to-start and per-activity tokens), are sent from Swift to `reportNativeTokens`. That callable has no Firebase auth; the device secret authorizes it, and the server stores only the secret's hash.
- Debug builds from Xcode use the APNs **sandbox**. TestFlight and App Store builds use **production**. The server stores each device's environment and sends to the matching gateway.
- `liveActivities` docs carry `kind` (`cup` or `match`, plus `matchId`). Each activity type has its own push-to-start token on the device doc (`pushToStartToken`, `matchPushToStartToken`).
- Live Activity auto-start happens once per round per phone for the Cup score, and once per match for "my match". If someone dismisses it mid-round, it stays dismissed until the next round. Players can turn auto-start off in **Settings → Notifications → Live standings on Lock Screen**.
- Signing out unregisters the phone (`unregisterNativeDevice`) before the session ends.

## One-time setup (Apple)

1. **Register the identifiers.** In the developer portal (Certificates, Identifiers & Profiles → Identifiers), Xcode's automatic signing creates the three bundle ids above on the first build. Then open `com.rowdycup.app` and confirm **Push Notifications** is ticked.
2. **Create an APNs key.** Go to Keys → **+** → enable **Apple Push Notifications service (APNs)**, choose **Sandbox & Production**, and download `AuthKey_XXXXXXXXXX.p8`. You can download it only once, so keep it safe. Note the **Key ID**, and your **Team ID** (top right of the portal).
3. **Create the app record.** In App Store Connect, go to Apps → **+** → New App, choose iOS, name it "Rowdy Cup", and pick bundle id `com.rowdycup.app`.

## One-time setup (this repo)

1. Set your **paid** team in the ignored `rowdy-ui/ios/Signing.local.xcconfig`:
   ```
   DEVELOPMENT_TEAM = YOURTEAMID
   ```
   (It still contains the old Personal Team id from the prototype.)
2. Create `functions/.env`. It is gitignored, and these two values aren't secret:
   ```
   APNS_KEY_ID=XXXXXXXXXX
   APNS_TEAM_ID=YOURTEAMID
   ```
3. Store the key as a secret:
   ```sh
   firebase functions:secrets:set APNS_AUTH_KEY < ~/Downloads/AuthKey_XXXXXXXXXX.p8
   ```
4. Deploy the functions. The new callables, the `deliverNativePush` trigger, and the secret binding on `notifyTournamentEvents` all go out together:
   ```sh
   cd functions && npm run build && cd .. && firebase deploy --only functions
   ```
   No rules or index changes are needed: the new collections have no rule, so they are server-only, and every query is single-field.
5. Optional: add a Firestore TTL policy on `nativePushOutbox.expireAt` as a safety net. Delivered entries are deleted right away.

## Build and run

Capacitor 8 needs Node 22. This Mac defaults to Node 20, so wrap commands:

```sh
cd rowdy-ui
npx --yes --package=node@22 -c 'npm run build:native && ./node_modules/.bin/cap sync ios'
npm run native:open          # opens Xcode
```

In Xcode, pick the **App** scheme and your iPhone, then Run. Debug builds use APNs sandbox, so push works from Xcode once the functions are deployed.

## Ship to TestFlight

1. Bump `CURRENT_PROJECT_VERSION` (build number) for each upload, and `MARKETING_VERSION` for releases. Set both on the App target, and keep the Live Activity and Watch targets matching.
2. Run `build:native` + `cap sync` (above), so the app bundles the current web code.
3. In Xcode, set the destination to **Any iOS Device**, then **Product → Archive**. In the Organizer, choose **Distribute App → App Store Connect → Upload**.
4. In App Store Connect → TestFlight:
   - **Internal testing** (you, up to 100 App Store Connect users): available as soon as processing finishes.
   - **External testing** (the group): create a group, add testers by email or enable a public link. The first build goes through a short Beta App Review. Provide a **demo login** (a test player account) in Test Information.
   - Builds expire after 90 days. Upload a new one before each event.

Export compliance is pre-answered (`ITSAppUsesNonExemptEncryption = NO`). The privacy manifest (`PrivacyInfo.xcprivacy`) declares UserDefaults use only.

## Web vs native differences

- Native has no service worker, install prompt, web push, web badge calls, or device reporting. App updates ship through TestFlight. The web code is bundled at build time, so **a hosting deploy does not update the iPhone app.**
- Rules Official runs in-app (App Check is gone, so the callable works natively).
- External links open in Safari. `app.rowdycup.com` links stay in the app.
- Logins are separate: the app has its own session and Firestore cache.

## Verification checklist (on device)

- Sign in, turn on notifications, then use **Settings → Notifications → Send test to me** (admin). Background the app; the banner should arrive within about 10 s.
- Tap a chat notification: the app should open on `/chat`.
- During a live round, the Live Activity should appear on its own after the first score change, update as holes are entered, and end when the round goes final. To try it without touching real scores, wait for real play or use the emulators.
- Watch: open Rowdy Cup on the Watch with the phone app open.
- Sign out: no more pushes to that phone.
