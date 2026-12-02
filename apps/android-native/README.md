# Appointment PMS — React Native Android target

This directory is an isolated React Native application. It deliberately coexists with the
root React DOM/Vite application and the current Capacitor project in `/android`.

## Pinned bootstrap toolchain

- React Native: `0.88.1` (stable 0.88 line)
- React: `19.3.0`
- Safe-area module: `react-native-safe-area-context 5.11.1`
- Hermes: enabled; New Architecture enabled
- Node.js: `22.13.0+`
- JDK: `21` in GitHub Actions
- Gradle wrapper: `9.4.1`
- Android compile SDK / Build Tools: `36` / `36.0.0`
- Android target SDK: `36`; minimum SDK: `24`
- Android NDK: `27.1.12297006`
- Kotlin: `2.2.0`

React Native 0.88 uses a newer Android Gradle toolchain, isolated from the existing
Capacitor Gradle build. Metro watches only the shared root `src/` tree and resolves
the native app's React installation before root dependencies to avoid duplicate React.

## Commands

```sh
npm install --legacy-peer-deps
npm run typecheck
npm run start
cd android && ./gradlew assembleDebug
```

The debug application ID is `com.planning.oran.rnbootstrap`, allowing emulator
smoke tests without replacing a production Capacitor installation. The release
application ID remains `com.planning.oran`. No production signing configuration
or keystore is present.

## Migration boundary

This bootstrap is not feature parity and is not a production replacement. It does
not read or write PMS data, IndexedDB, SQLite, Outbox, P2P or membership state.
Do not switch the production entry point until native persistence, lossless legacy
data migration, platform adapters and device acceptance are complete.
