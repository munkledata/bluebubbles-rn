import type { ExpoConfig } from 'expo/config';

import pkg from './package.json';

const DEVELOPMENT_ANDROID_ARCHITECTURES = 'arm64-v8a,x86_64';
const androidArchitectures =
  process.env.GATOR_ANDROID_ARCHITECTURES ?? DEVELOPMENT_ANDROID_ARCHITECTURES;
const rnFetchEscapeHatch = process.env.EXPO_PUBLIC_USE_RN_FETCH?.trim().toLowerCase();
const googleMapsAndroidApiKey = process.env.GOOGLE_MAPS_ANDROID_API_KEY?.trim();
const googleMapsAndroidApiKeyPattern = /^AIza[0-9A-Za-z_-]{35}$/;

if (rnFetchEscapeHatch === '1' || rnFetchEscapeHatch === 'true') {
  throw new Error(
    'EXPO_PUBLIC_USE_RN_FETCH must remain disabled so authenticated redirects fail before a follow-up request',
  );
}

if (process.env.EAS_BUILD_PROFILE && !googleMapsAndroidApiKey) {
  throw new Error(
    'GOOGLE_MAPS_ANDROID_API_KEY is required for every EAS build so Find My never ships with an unauthenticated map',
  );
}

if (googleMapsAndroidApiKey && !googleMapsAndroidApiKeyPattern.test(googleMapsAndroidApiKey)) {
  throw new Error('GOOGLE_MAPS_ANDROID_API_KEY must have a valid Google API key shape');
}

/**
 * Expo app config (Android-only target, iOS-styled UI).
 *
 * Native modules are added incrementally per the phased roadmap; each installed
 * one that needs native config is registered in `plugins` below.
 */
const config: ExpoConfig = {
  name: 'Gator',
  slug: 'bluegreengatorappsmessages',
  // EAS account/org that owns the build/project (matches the app package + Firebase
  // project naming; your personal `bluegreengator` account is the alternative).
  owner: 'bluegreengatorapps',
  // Single source of truth for the user-visible version is package.json. The release runner applies
  // the chosen version only inside an isolated Git worktree; it never mutates the shared checkout.
  // The Play versionCode is managed remotely by EAS (autoIncrement).
  version: pkg.version,
  orientation: 'portrait',
  icon: './assets/icon.png',
  // THEME-01A: the shipped product is dark-only. Keep native Android surfaces on the
  // same appearance before React mounts instead of following the phone's light setting.
  userInterfaceStyle: 'dark',
  backgroundColor: '#000000',
  // Deep-link / protocol activation scheme (mirrors the Flutter app's imessage:// handling).
  scheme: ['gator', 'imessage'],
  assetBundlePatterns: ['**/*'],
  android: {
    package: 'com.bluegreengatorapps.messages',
    // FCM (Firebase Cloud Messaging): the Firebase Android config. Place
    // `google-services.json` (from the Firebase console, package
    // com.bluegreengatorapps.messages) in the repo root, or set GOOGLE_SERVICES_JSON to
    // a file secret for EAS builds. The native build FAILS without this file.
    googleServicesFile: process.env.GOOGLE_SERVICES_JSON ?? './google-services.json',
    // Opt into Android's current back dispatcher. Route-level authored-data guards use
    // Expo Router's native-stack prevention so protected authored-data routes do not silently
    // drop work on a committed Back.
    // Interactive preview/progress still depends on the installed RN/Router native stack and
    // remains an exact-device verification item (ANDROID-02).
    predictiveBackGestureEnabled: true,
    // No adb or cloud backups (SEC-6). On Android 12+ this does not stop a phone-to-phone
    // transfer: expo-secure-store's data-extraction rules let one copy plain SharedPreferences,
    // never its SecureStore file and no database. The SQLCipher key lives in the Android Keystore
    // and never leaves the device, so a copied database would be undecryptable anyway. This must
    // be the top-level Expo android option; expo-build-properties has no allowBackup setting.
    allowBackup: false,
    // RECORD_AUDIO + MODIFY_AUDIO_SETTINGS: the composer records voice messages; CAMERA is
    // declared by expo-camera for setup QR scanning and composer photo capture.
    // All need a native rebuild to take effect.
    permissions: [
      // Keep the API 33+ runtime notification permission as an explicit product contract even
      // though the current notify-kit version also merges it transitively.
      'android.permission.POST_NOTIFICATIONS',
      'android.permission.RECORD_AUDIO',
      'android.permission.MODIFY_AUDIO_SETTINGS',
      // Requested only after the user confirms "Send Current Location" in an eligible chat.
      'android.permission.ACCESS_COARSE_LOCATION',
      'android.permission.ACCESS_FINE_LOCATION',
    ],
    // Keep permissions that transitive config plugins may merge out of the final manifest.
    // Contacts are read-only; the attachment tray browses photos/videos, never the music library.
    blockedPermissions: [
      'android.permission.WRITE_CONTACTS',
      'android.permission.READ_MEDIA_AUDIO',
      // Current-location sharing is foreground-only. Never allow a dependency to add background
      // collection or a location foreground service.
      'android.permission.ACCESS_BACKGROUND_LOCATION',
      'android.permission.FOREGROUND_SERVICE_LOCATION',
      // FaceTime calling is retired. Never let a notification dependency restore automatic
      // full-screen launch for this or any other notification.
      'android.permission.USE_FULL_SCREEN_INTENT',
      // Dev tooling and notify-kit merge these special permissions transitively. Production
      // Gator never draws over other apps or requests Do Not Disturb policy access.
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.ACCESS_NOTIFICATION_POLICY',
      // Gator reminders deliberately use SET_AND_ALLOW_WHILE_IDLE (inexact). The notification
      // library declares exact-alarm access transitively, but no app flow needs that special grant.
      'android.permission.SCHEDULE_EXACT_ALARM',
      'android.permission.USE_EXACT_ALARM',
    ],
    adaptiveIcon: {
      backgroundColor: '#193154',
      foregroundImage: './assets/android-icon-foreground.png',
      backgroundImage: './assets/android-icon-background.png',
      monochromeImage: './assets/android-icon-monochrome.png',
    },
  },
  plugins: [
    // Keep this first: Expo runs edits to MainApplication in reverse registration order, so this
    // inspector runs after other declared plugins. Socket.IO carries account credentials; a 3xx
    // WebSocket handshake must fail at the configured origin instead of being followed by OkHttp.
    './plugins/withNoWebSocketRedirects',
    // Contain propagated library-load exceptions before Expo's privacy lifecycle listener runs.
    // The wrapper composes in either order with the first WebSocket policy plugin.
    './plugins/withStartupPrivacy',
    // Freeze HTTPS trust at Android's built-in system CAs. User-installed CAs stay excluded, while
    // the OS-level cleartext allowance remains available only for TLS-00's separately consented
    // HTTP path. The plugin owns the generated manifest reference and res/xml policy.
    './plugins/withSystemCaNetworkSecurity',
    'expo-router',
    // Android 16's three-button contrast scrim can follow the phone's light mode at a cold
    // start, even though Gator itself is dark-only. Keep the bar transparent and its buttons
    // light before React mounts; native changes require a fresh build.
    ['expo-navigation-bar', { enforceContrast: false, style: 'light' }],
    'expo-secure-store',
    'expo-image',
    [
      'expo-location',
      {
        isAndroidBackgroundLocationEnabled: false,
        isAndroidForegroundServiceEnabled: false,
      },
    ],
    // Native Google Maps replaces the retired Leaflet/WebView path. The key is restricted in
    // Google Cloud to this package + reviewed signing certificates + Maps SDK for Android only;
    // it is supplied by local/EAS environment and is never committed.
    [
      'react-native-maps',
      googleMapsAndroidApiKey ? { androidGoogleMapsApiKey: googleMapsAndroidApiKey } : {},
    ],
    // Cold-start splash: black background (matches the default oled-dark theme + the welcome
    // screen) with the gator icon, so launching a closed app no longer flashes white. Same
    // color in OS light + dark. The config plugin is the SDK 57 way (legacy `splash` keys are
    // deprecated); backgroundColor controls res/values/colors.xml `splashscreen_background`.
    // Android 12+ masks windowSplashScreenAnimatedIcon into a circle (inner ~2/3 safe zone),
    // so `splash-icon.png` is a safe-zone-padded CIRCULAR gator badge (the gator sits within
    // ~64% of the canvas with transparent margins) — a full-bleed icon gets clipped on all four
    // sides. imageWidth = 288 (the full A12 icon canvas dp) renders the already-padded source
    // 1:1 so the baked padding is preserved on a clean rebuild.
    [
      'expo-splash-screen',
      {
        backgroundColor: '#000000',
        image: './assets/splash-icon.png',
        imageWidth: 288,
        resizeMode: 'contain',
        dark: { backgroundColor: '#000000', image: './assets/splash-icon.png' },
      },
    ],
    // Injects the dedicated Android notification status-bar icon (ic_stat_gator) into the
    // regenerated native res/ folders at prebuild. See plugins/withNotificationIcon.js.
    './plugins/withNotificationIcon',
    // notify-kit exports its notification tap activity; keep it private so no other app can
    // forge Reply / Mark-as-read / Love actions. See plugins/withPrivateNotificationActivity.js.
    './plugins/withPrivateNotificationActivity',
    // Lets Android Auto show message notifications, read them aloud and take a voice reply.
    // See plugins/withAndroidAuto.js.
    './plugins/withAndroidAuto',
    // Owned Android share intake. This adds generic ACTION_SEND/ACTION_SEND_MULTIPLE filters and
    // Direct Share metadata; the local native module streams provider content into bounded,
    // app-private batches before JavaScript receives filenames or file:// URIs. Do not replace it
    // with expo-share-intent or any JavaScript-side provider-copy path.
    './plugins/withShareTargets',
    // Keep production arm64-v8a-only to bound the release compile, but retain x86_64 in
    // development/preview so the supported emulator path actually exists. EAS profile `env`
    // values are available while this dynamic config is evaluated; a plain local prebuild has no
    // selected profile and deliberately defaults to the development list above.
    ['./plugins/withArm64Only', { architectures: androidArchitectures }],
    // React Native is compiled from the patched source below. Keep bounded Gradle heap and
    // Metaspace allowances for its release D8 merge and Gradle/Kotlin classes whenever Expo
    // regenerates the ignored native project.
    './plugins/withGradleJvmMemory',
    // FCM push: the firebase plugin wires google-services.json + the messaging SDK
    // into the native build (the receive pipeline is already in JS).
    '@react-native-firebase/app',
    '@react-native-firebase/messaging',
    // react-native-notify-kit is autolinked (no config plugin needed here — the plugin is
    // only for iOS extensions / Android foregroundService, neither of which this app uses;
    // the native core compiles from source). POST_NOTIFICATIONS is also declared explicitly in
    // android.permissions above rather than relying only on the library merge. No Google Play
    // Services required.
    // Background catch-up sync (WorkManager).
    'expo-task-manager',
    'expo-background-task',
    [
      'expo-camera',
      {
        // Setup QR scanning and composer photo capture; no microphone.
        cameraPermission:
          'Gator uses the camera to scan your server’s setup QR code and take photos for conversations.',
        recordAudioAndroid: false,
      },
    ],
    [
      'expo-image-picker',
      {
        photosPermission:
          'Gator needs access to your photos so you can send images in your conversations.',
      },
    ],
    [
      'expo-video',
      {
        // In-bubble + fullscreen video playback only; no background/PiP.
        supportsBackgroundPlayback: false,
        supportsPictureInPicture: false,
      },
    ],
    'expo-sharing',
    [
      'expo-audio',
      {
        // Voice-memo recording (the in-bubble player needs no permission).
        microphonePermission: 'Gator uses the microphone to record voice messages.',
      },
    ],
    [
      'expo-media-library',
      {
        // Save-to-gallery AND the inline attachment tray, which browses recent photos/videos
        // (getAssetsAsync). The plugin adds the Android READ_MEDIA_IMAGES/VIDEO perms by default.
        savePhotosPermission:
          'Gator needs permission to save photos and videos from your conversations to your gallery.',
        photosPermission:
          'Gator needs access to your photos so you can attach them to conversations.',
        isAccessMediaLocationEnabled: false,
        granularPermissions: ['photo', 'video'],
      },
    ],
    [
      'expo-contacts',
      {
        // Requested only by explicit contact actions (Sync Contacts or Send Contact); adds
        // READ_CONTACTS. Automatic startup sync checks an existing grant without prompting.
        contactsPermission:
          'Gator uses your contacts to show names and photos for your conversations.',
      },
    ],
    '@react-native-community/datetimepicker',
    [
      'expo-build-properties',
      {
        android: {
          // React Native is consumed prebuilt (D-6, 2026-11-06). The from-source build existed for a
          // ReactEditText patch that handed modules/gator-paste-input the API 31+ IME permission
          // token; the module now accepts token-less keyboard commits and lets the platform release
          // that read grant, and the JS exception-privacy boundary in index.js owns release error
          // containment, so no patched React Native source remains.
          // Cleartext HTTP is permitted at the OS level so the app CAN reach a direct-LAN
          // server over http:// (Android API 28+ blocks cleartext by default, which made
          // direct-LAN connections impossible). It is NOT used blindly: connect() default-DENIES
          // http:// origins and only proceeds when the user explicitly enables the per-connection
          // "Allow insecure connection" toggle (services/index.ts + the manual-setup screen).
          // HTTPS / a tunnel remains the recommended path, especially for remote access.
          usesCleartextTraffic: true,
          // Product policy: support the current Android major and the immediately previous one.
          // Android 17 is current as of 2026-09-17, so Android 16 / API 36 is the floor.
          minSdkVersion: 36,
          // SDK 58 turns R8 minification on for release builds by default. It stays off for the
          // SDK 58 move itself so the release artifact changes one thing at a time; turning it on
          // is its own reviewed change (Firebase, op-sqlite and libsodium use reflection and
          // would need keep rules plus a device pass).
          enableMinifyInReleaseBuilds: false,
          // react-native-notify-kit needs no extraMavenRepos: since 9.2.0 the native
          // core compiles from source (autolinked), so the old notifee local-AAR maven
          // repo workaround is gone.
        },
      },
    ],
  ],
  experiments: {
    // Disabled until the dev server generates route types; we use string hrefs.
    typedRoutes: false,
  },
  extra: {
    eas: {
      projectId: '1acb4aee-0769-4d59-81e9-ffe0c302af94',
    },
  },
};

export default config;
