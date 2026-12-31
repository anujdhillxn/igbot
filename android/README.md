# igbot for Android

The phone app for the igbot inbox, review actions, media, notifications and
live view. The PC Remote app on the phone connects it to the desktop. Keep the
igbot server on loopback; there is no app-specific SSH server to install.

## Build

Use JDK 17 and Android SDK 34. Check out pc-remote alongside igbot, or pass
`-PpcRemoteDir=/path/to/pc-remote` to Gradle. The composite build resolves
`com.pcremote:core:local` to that repository's Android library.

From the igbot repository root:

```sh
cd android
./gradlew testDebugUnitTest assembleDebug
```

## Connect

Run igbot on its default port, 5000. Install the PC Remote app from its
repository, signed with the same key as this one, then `app/build/outputs/apk/debug/app-debug.apk`
on the phone. To update an existing installation of `com.igbot.mobile`,
use the same signing key and install without clearing app data.

Open it: the first connection pairs the phone, unless PC Remote already is.
Match the code on both devices before approving on the desktop. Check the
inbox, media previews and live view.
