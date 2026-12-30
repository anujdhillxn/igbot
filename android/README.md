# igbot for Android

The phone app for the igbot inbox, review actions, media, notifications and
live view. It uses PC Remote for discovery, pairing and transport. Keep the
igbot server on loopback; there is no app-specific SSH server to install.

## Build

Use JDK 17 and Android SDK 34. Check out pc-remote alongside igbot, or pass
`-PpcRemoteDir=/path/to/pc-remote` to Gradle. The composite build resolves
`com.pcremote:core:local` to that repository's Android library. It packages
the desktop's public CA from `~/.local/share/pc-remote/ca.pem` or
`PC_REMOTE_CA_FILE`. Never supply a private key.

From the igbot repository root:

```sh
cd android
./gradlew testDebugUnitTest assembleDebug
```

## Connect

Run igbot and configure the PC Remote gateway's `igbot` service to point at
`http://127.0.0.1:5000`. Install `app/build/outputs/apk/debug/app-debug.apk`
on the phone. To update an existing installation of `com.igbot.mobile`,
use the same signing key and install without clearing app data.

On first connection, match the pairing code on both devices and approve
only the igbot grant. Check the inbox, media previews and live view.
