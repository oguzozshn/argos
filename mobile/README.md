# Argos Mobile (Android)

Android companion app for Argos, built with Capacitor around the existing React renderer (`src/renderer/src`) and Task A's sync client (`src/ortak/sync-client.ts`, reused unchanged).

## Architecture

- **Same UI, phone bridge:** Before React mounts, `mobile/src/main.tsx` sets `<html data-platform="mobile">` and installs a phone implementation of `ArgosApi` on `window.argos`.
- **Virtual data folder:** `mobile/src/virtual-store.ts` backs `window.argos.veri.*` and Task A's `FileStore` with Capacitor `Filesystem` (`Directory.Data/data`), using strictly monotonic version tokens so conflict checks never suffer from 1-second filesystem timestamp granularity.
- **Sync:** `mobile/src/phone-sync.ts` runs `SyncClient` unchanged on launch, on app resume, 5 s after local writes, and every 60 s while in the foreground. Client sync state lives at `Directory.Data/sync-state.json` (outside `data/`).
- **Secrets:** `syncUrl`, `syncToken`, and optional `todoistToken` are stored via the native `ArgosSecureStorage` Capacitor plugin (`mobile/android/app/src/main/java/com/oguzozsahin/argos/ArgosSecureStoragePlugin.java`), encrypted with an AES-256-GCM key in `AndroidKeyStore`.
- **Todoist:** `mobile/src/phone-todoist.ts` runs the shared Electron-free Todoist cores (`src/ortak/todoist-sync-core.ts`, `src/main/todoist-cekirdek.ts`) with a private mirror under `data/sync/` (never synced to the Argos sync server) and native HTTP via `CapacitorHttp` to bypass CORS.

## Setting up the phone token on the server

Follow [Deploying in `sync/README.md`](../sync/README.md#deploying) to generate and upload `SYNC_TOKENS` (a JSON map containing both `pc` and `phone` tokens, each at least 32 characters):

```powershell
node -e "console.log(JSON.stringify({pc: crypto.randomUUID() + crypto.randomUUID(), phone: crypto.randomUUID() + crypto.randomUUID()}))"
npx wrangler secret put SYNC_TOKENS -c sync/wrangler.toml
npm run sync:deploy
```

On first launch of the Android app, enter:
1. **Sunucu adresi:** your deployed Worker URL (e.g. `https://argos-sync.<account>.workers.dev`), or `http://10.0.2.2:8787` when testing a debug build on an Android emulator against `npm run sync:dev`.
2. **Cihaz anahtarı (phone):** the `phone` value from `SYNC_TOKENS`.
3. **Todoist anahtarı (isteğe bağlı):** your Todoist API token (optional; can be added or changed later in Settings).

## Building a debug APK

Prerequisites:
- Node.js 24+ and `npm install` at the repository root
- JDK 21 (or Android Studio's bundled JBR)
- Android SDK (API 35) with `ANDROID_HOME` or `mobile/android/local.properties` (`sdk.dir=...`)

Build the web bundle and sync it into the Android project:

```powershell
npm run mobil:build
```

Build the debug APK from the command line:

```powershell
cd mobile\android
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.12.101-hotspot"
.\gradlew.bat assembleDebug
```

On Linux / macOS:

```bash
cd mobile/android
./gradlew assembleDebug
```

The APK is output to:

```text
mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

To open the Android project in Android Studio instead:

```powershell
npm run mobil:android
```

## Release APK

`npm run mobil:apk` builds the web bundle, syncs it, runs `gradlew assembleRelease`
and copies the signed APK to `mobile/release/argos-<version>.apk`.

The app version follows the root `package.json`: `versionName` is the same string and
`versionCode` is derived from it (`0.4.22` becomes `422`), so every release that bumps the
desktop version can be installed over the previous one.

Signing comes only from environment variables. The keystore file and its passwords must
never be committed (`*.jks`, `*.keystore` and `mobile/release/` are ignored).

Create a keystore once and keep it (and its passwords) outside the repository. Losing it
means future APKs cannot update the installed app:

```powershell
keytool -genkeypair -v -keystore $HOME\argos-release.jks -alias argos -keyalg RSA -keysize 4096 -validity 10000
```

Then, in the same PowerShell window:

```powershell
$env:ARGOS_KEYSTORE = "$HOME\argos-release.jks"
$env:ARGOS_KEYSTORE_PASSWORD = Read-Host "Keystore password"
$env:ARGOS_KEY_ALIAS = "argos"
$env:ARGOS_KEY_PASSWORD = Read-Host "Key password"
npm run mobil:apk
```

Without these variables `mobil:apk` stops and names the missing ones. A plain
`gradlew assembleRelease` without them produces an unsigned APK that Android will not install.

Release builds allow HTTPS only; plain HTTP is enabled in the debug manifest alone.

## Installing on a phone or emulator

Connect an Android phone with USB debugging enabled (or boot an Android emulator), verify `adb devices`, and install:

```powershell
adb install -r mobile/android/app/build/outputs/apk/debug/app-debug.apk
```
