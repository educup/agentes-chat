/**
 * Expo config plugin: a Baseline Profile for the Android app, so Android compiles the code that runs at launch and
 * while a list scrolls ahead of time instead of interpreting it and compiling it as it goes (the first launches after
 * an install or an update are the slow ones without it).
 *
 * - `android/app/src/main/baseline-prof.txt`: the rules. The Android Gradle plugin reads this file next to the main
 *   manifest, merges it with the profiles libraries ship in their AARs, expands its wildcards against the app's
 *   classes before R8 renames them, and puts the compiled profile in the APK (`assets/dexopt/baseline.prof`) and in
 *   the bundle Google Play turns into install-time compilation.
 * - `androidx.profileinstaller`: writes that profile for ART on installs that don't come from Google Play (the
 *   preview APK) and on older Android versions.
 *
 * The rules are written by hand, broad on purpose: every method and class of the packages that run at launch and on
 * the chat's scroll path (React Native and Hermes's Java side, Expo's modules, the animation, gesture, screen, sheet
 * and keyboard libraries, storage, networking, images and coroutines). No device was at hand to record a profile of
 * the real paths; a recorded one (Macrobenchmark's Baseline Profile generator) is narrower, so it costs less storage
 * on the phone, and can replace this list when one is made.
 */
const fs = require("node:fs");
const path = require("node:path");
const { AndroidConfig, withAppBuildGradle, withDangerousMod } = require("expo/config-plugins");

/** The latest stable release (October 2024); it asks for compileSdk 34 or later and minSdk 21. */
const PROFILE_INSTALLER = "androidx.profileinstaller:profileinstaller:1.4.1";
const MARK = "// agentes: installs the baseline profile outside Google Play (plugins/with-android-baseline-profile.js)";

/**
 * The packages compiled ahead of time, as class-name paths. The app's own package is added from the config, so the
 * preview and development variants (another package each) are covered too.
 */
const PACKAGES = [
  // React Native: the renderer, the bridgeless host, events, text, scroll views and their native helpers.
  "com/facebook/react",
  "com/facebook/hermes",
  "com/facebook/jni",
  "com/facebook/yoga",
  "com/facebook/soloader",
  "com/facebook/fbreact",
  // Expo's core and every Expo module (expo-image, expo-router's native side, notifications, splash…).
  "expo/modules",
  // Reanimated, worklets, Gesture Handler and react-native-screens.
  "com/swmansion",
  // Storage (react-native-mmkv) and Nitro, which it runs on.
  "com/margelo",
  // The chat's keyboard handling and the sheets.
  "com/reactnativekeyboardcontroller",
  "com/lodev09/truesheet",
  // expo-image draws through Glide on Android.
  "com/bumptech/glide",
  // Every request (the app's API calls and the images) goes through OkHttp.
  "okhttp3",
  "okio",
  "kotlinx/coroutines",
];

/** A package name as a JVM class-name path. */
function packagePath(name) {
  if (!/^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)*$/.test(name)) {
    throw new Error(`with-android-baseline-profile: "${name}" isn't a Java package name`);
  }
  return name.replace(/\./g, "/");
}

/**
 * The file's text: for each package, one rule that marks every method in it (and its subpackages) hot, used at
 * startup and after it (`HSP`), and one that loads its classes at startup. The syntax is the one the Android Gradle
 * plugin parses (a `**` matches any run of characters, `/` and `;` included); `#` starts a comment line.
 */
function baselineProfile(appPackage) {
  const packages = [packagePath(appPackage), ...PACKAGES];
  const lines = [
    "# Written by apps/mobile/plugins/with-android-baseline-profile.js at prebuild; edit the plugin, not this file.",
    "# A hand-written, broad profile (no recorded one yet): every method and class of the packages below.",
  ];
  for (const pkg of packages) {
    lines.push(`HSPL${pkg}/**->**(**)**`, `L${pkg}/**;`);
  }
  return `${lines.join("\n")}\n`;
}

/** The app's build.gradle with profileinstaller among its dependencies, next to React Native's. */
function withProfileInstaller(gradle) {
  if (gradle.includes(MARK)) return gradle;
  const anchor = /^([ \t]*)implementation\("com\.facebook\.react:react-android"\)[ \t]*$/m;
  const match = gradle.match(anchor);
  if (!match) {
    throw new Error("with-android-baseline-profile: React Native's dependency wasn't found in app/build.gradle");
  }
  const indent = match[1];
  return gradle.replace(anchor, (line) => `${line}\n${indent}${MARK}\n${indent}implementation("${PROFILE_INSTALLER}")`);
}

module.exports = (config) => {
  config = withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== "groovy") {
      throw new Error("with-android-baseline-profile: expected a Groovy build.gradle");
    }
    cfg.modResults.contents = withProfileInstaller(cfg.modResults.contents);
    return cfg;
  });
  return withDangerousMod(config, [
    "android",
    async (cfg) => {
      const appPackage = AndroidConfig.Package.getPackage(cfg);
      if (!appPackage) throw new Error("with-android-baseline-profile: the config has no android.package");
      const file = path.join(cfg.modRequest.platformProjectRoot, "app", "src", "main", "baseline-prof.txt");
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, baselineProfile(appPackage));
      return cfg;
    },
  ]);
};

module.exports.PACKAGES = PACKAGES;
module.exports.PROFILE_INSTALLER = PROFILE_INSTALLER;
module.exports.baselineProfile = baselineProfile;
module.exports.withProfileInstaller = withProfileInstaller;
