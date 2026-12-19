# igbot for Android

A native Wi-Fi companion for the existing igbot server. It uses Android views and a recycled review list, not a WebView. Android 8.0 or newer is required.

## Install and connect

1. Build and restart the igbot server: `npm run build && npm start` from the repository root.
2. Install `android/app/build/outputs/apk/debug/app-debug.apk` on your phone. This is a signed development APK for personal sideloading, not a Play Store release.
3. Join the same Wi-Fi as the server. Open **igbot**. It connects automatically, checking the saved address first and scanning Wi-Fi if needed. **Swipe down to connect/retry** or refresh the inbox. If automatic discovery fails, an optional manual address is available in Settings, for example `http://192.168.1.20:5000`.
4. Allow notifications when Android asks. Set your desired notification threshold (default: 10).

The server must accept incoming LAN connections on its configured port (5000 by default). Discovery checks the phone's local IPv4 subnet, limited to /24, on port 5000. For another subnet or port, enter the address manually. This is a trusted-LAN companion to the existing server: it does not add Saambha's certificate pairing, public hosting, Firebase, or cloud accounts. The current igbot HTTP endpoints have no login; do not forward this port to the internet.

All app API requests select a Wi-Fi network and reject public server addresses. They do not fall back to mobile data. Instagram/source links open in your normal browser. Videos use Android's native player. Each account also includes a native **Live** tab streaming the browser over WebSocket with tap-to-click, drag-to-scroll, keyboard input, and one-tap account start.

## Reviews

The inbox shows each account's pending posts, pending comments, follow suggestions, and security checks. Pending and uncertain posts/comments count; approved/publishing/completed work and already-queued follows do not.

Open an account to review **Posts**, **Comments**, and **Follows** in separate tabs (with per-tab counts and quick jumps from inbox category pills), inspect images and video thumbnails, play videos, ask Claude to edit posts/reels into modified versions, choose original/modified media, edit a caption/comment, approve/reject, follow/dismiss, or resolve an uncertain result after checking Instagram. Approvals retain the existing server version checks and posting schedules. Following queues the follow immediately, just as in the web monitor. Schedules and notes remain available in the web monitor.

Draft text and variant selection survive list recycling and activity recreation. Swipe down at the top of the list to reconnect and refresh; the Refresh button provides the same action. Refresh is explicit while reviewing, so background updates do not interrupt typing. On a first connection failure, the app shows an error and swipe-down retry instead of a setup form. A network error preserves drafts; refresh before retrying a decision because a request may have reached the server before its response was lost.

## Notifications

- One combined notification covers all accounts.
- First alert when the total reaches the configured threshold.
- Subsequent alerts after **1h → 2h → 4h → 8h → 8h…** from the last successful notification.
- More incoming items do not reset the backoff or produce a burst of alerts.
- A successful check below the threshold resets the backoff and removes the notification. Changing server, threshold, or reminder enablement also resets it.
- The deadline is saved on the phone and survives process death and reboot.
- Offline/failed checks do not claim the queue is empty or advance/reset the backoff.
- Reminders are suppressed while the app is foregrounded and when Android notifications or the channel are disabled.
- Tapping the notification opens the inbox. It never approves or publishes anything.

WorkManager checks roughly every 15 minutes with network connectivity; the worker itself requires Wi-Fi. Android Doze/battery restrictions may delay checks and alerts. Force-stopping the app stops scheduled work until it is opened again. There are no exact alarms or constantly running foreground services. See [Android's background work documentation](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work) and [notification permission guidance](https://developer.android.com/develop/ui/views/notifications/notification-permission).

## Build and checks

Use JDK 17, Android SDK platform 34, and the checked-in Gradle wrapper:

```sh
cd android
# Set ANDROID_HOME to your SDK, or set sdk.dir in an untracked local.properties.
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
```

The APK is `app/build/outputs/apk/debug/app-debug.apk`. With a connected phone and USB debugging enabled, install using `adb install -r app/build/outputs/apk/debug/app-debug.apk`.

From the repository root, `npm test` includes the mobile discovery/inbox HTTP contract tests. Android unit tests cover saved-server connection, first-launch discovery, stale-address recovery, retry after failure, threshold decisions, the backoff sequence/cap, saved deadlines, clock rollback, and address syntax. Lint and APK compilation do not replace a phone test: verify discovery, notification permission, review actions, and a background reminder on your device. For quick manual notification testing, use a threshold below your current queue, grant permission, leave the app, and allow the next background check to run.
