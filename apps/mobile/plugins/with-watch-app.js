const shippedLocales = require("../../../packages/i18n/src/shipped-locales.json");
const brand = require("../../../packages/i18n/src/brand.json");
const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod, withInfoPlist, withXcodeProject } = require("expo/config-plugins");

/**
 * The Apple Watch app (ADR 0279): a SwiftUI watchOS app embedded in the iPhone app, with its complications (a WidgetKit
 * extension inside it). Its sources live in apps/mobile/watch and are never generated; `expo prebuild` adds two targets
 * to the iPhone project that point at them:
 * - `AgentesWatch` (`<bundle id>.watchkitapp`): the app, its sources in watch/AgentesWatch and watch/Shared, its
 *   pictures in watch/AgentesWatch/Assets.xcassets, its words in watch/AgentesWatch/Localizable.xcstrings (and its
 *   Info.plist's in InfoPlist.xcstrings), the two
 *   brand fonts from assets/fonts. Embedded in the iPhone app ("Embed Watch Content"), which depends on it.
 * - `AgentesWatchWidgets` (`<bundle id>.watchkitapp.widgets`): the complications and the Smart Stack card, from
 *   watch/AgentesWidgets and watch/Shared, embedded in the watch app.
 * Their Info.plist and entitlements are written here, from the app's version, build number and bundle id, so a store
 * build and a preview build each carry their own. The two share a keychain group (`<bundle id>.watch`): the session the
 * iPhone hands over (WatchConnectivity, modules/watch-link) and the last snapshot, which the complications draw.
 * Signing is the iPhone app's: automatic, with the team from APPLE_TEAM_ID.
 */
const APP = "AgentesWatch";
const WIDGETS = "AgentesWatchWidgets";
const WIDGET_SOURCES = "AgentesWidgets";
/** The oldest watchOS the app runs on: vertical pages, Observation and the widgets' container background. */
const WATCHOS = "10.0";
const FONTS = ["FunnelDisplay-Light.ttf", "Doto-Rond100-SemiBold.ttf"];
/** An embedded product's copy settings. */
const EMBED = { ATTRIBUTES: ["RemoveHeadersOnCopy"] };

const quote = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Files under `dir` (recursively), as paths relative to `root`; an asset catalog counts as one file. */
function listFiles(root, dir) {
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && !entry.name.endsWith(".xcassets")) walk(child);
      else out.push(child);
    }
  };
  walk(dir);
  return out.sort();
}

const FILE_TYPES = {
  ".swift": "sourcecode.swift",
  ".xcassets": "folder.assetcatalog",
  ".xcstrings": "text.json.xcstrings",
  ".ttf": "file",
};

function plist(entries) {
  const value = (v) => {
    if (typeof v === "boolean") return v ? "<true/>" : "<false/>";
    if (Array.isArray(v)) return `<array>${v.map(value).join("")}</array>`;
    if (typeof v === "object") {
      const pairs = Object.entries(v).map(([k, x]) => `<key>${k}</key>${value(x)}`);
      return `<dict>${pairs.join("")}</dict>`;
    }
    return `<string>${v}</string>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${value(entries)}</plist>
`;
}

const BASE_PLIST = {
  CFBundleDevelopmentRegion: "es",
  CFBundleDisplayName: brand.shortName,
  CFBundleExecutable: "$(EXECUTABLE_NAME)",
  CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
  CFBundleInfoDictionaryVersion: "6.0",
  CFBundleName: "$(PRODUCT_NAME)",
  CFBundlePackageType: "$(PRODUCT_BUNDLE_PACKAGE_TYPE)",
  CFBundleShortVersionString: "$(MARKETING_VERSION)",
  CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
  CFBundleLocalizations: shippedLocales,
  // The keychain group the app and its complications share: the team prefix comes from signing.
  AgentesKeychainGroup: "$(AppIdentifierPrefix)$(AGENTES_KEYCHAIN_GROUP)",
};

/** Writes the two targets' Info.plist and entitlements into the native project (ios/AgentesWatch…). */
const withWatchFiles = (config) =>
  withDangerousMod(config, [
    "ios",
    async (cfg) => {
      const ios = cfg.modRequest.platformProjectRoot;
      const root = path.join(cfg.modRequest.projectRoot, "watch");
      const catalogs = [APP, WIDGET_SOURCES]
        .flatMap((target) => listFiles(root, target))
        .filter((file) => file.endsWith(".xcstrings"));
      for (const file of catalogs) {
        const source = path.join(root, file);
        const catalog = JSON.parse(fs.readFileSync(source, "utf8"));
        for (const entry of Object.values(catalog.strings)) {
          if (entry.localizations) {
            entry.localizations = Object.fromEntries(
              Object.entries(entry.localizations).filter(([code]) => shippedLocales.includes(code)),
            );
          }
        }
        const target = path.join(ios, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, JSON.stringify(catalog));
      }
      const bundle = cfg.ios?.bundleIdentifier ?? "chat.agentes.app";
      const entitlements = plist({ "keychain-access-groups": [`$(AppIdentifierPrefix)${bundle}.watch`] });
      const write = (dir, name, text) => {
        fs.mkdirSync(path.join(ios, dir), { recursive: true });
        fs.writeFileSync(path.join(ios, dir, name), text);
      };
      write(
        APP,
        "Info.plist",
        plist({
          ...BASE_PLIST,
          WKApplication: true,
          WKCompanionAppBundleIdentifier: bundle,
          // Voice messages recorded on the watch (its words in watch/AgentesWatch/InfoPlist.xcstrings).
          NSMicrophoneUsageDescription: "Para grabar mensajes de voz para tus agentes y conversaciones.",
          // The two brand fonts, bundled (the big count in Doto, the wordmark's Funnel Display).
          UIAppFonts: FONTS,
        }),
      );
      write(APP, `${APP}.entitlements`, entitlements);
      write(
        WIDGETS,
        "Info.plist",
        plist({
          ...BASE_PLIST,
          UIAppFonts: FONTS,
          NSExtension: { NSExtensionPointIdentifier: "com.apple.widgetkit-extension" },
        }),
      );
      write(WIDGETS, `${WIDGETS}.entitlements`, entitlements);
      return cfg;
    },
  ]);

/** Adds the watch app and its complications to the iPhone project. */
const withWatchTargets = (config) =>
  withXcodeProject(config, (cfg) => {
    const project = cfg.modResults;
    const objects = project.hash.project.objects;
    const project0 = project.getFirstProject().firstProject;
    project0.developmentRegion = "es";
    for (const section of [
      "PBXGroup",
      "PBXFileReference",
      "PBXBuildFile",
      "PBXNativeTarget",
      "PBXSourcesBuildPhase",
      "PBXResourcesBuildPhase",
      "PBXFrameworksBuildPhase",
      "PBXCopyFilesBuildPhase",
      "PBXTargetDependency",
      "PBXContainerItemProxy",
      "XCBuildConfiguration",
      "XCConfigurationList",
    ])
      objects[section] ??= {};

    const exists = Object.values(objects.PBXNativeTarget).some(
      (t) => typeof t === "object" && t.name && t.name.replace(/"/g, "") === APP,
    );
    if (exists) return cfg;

    const mobile = cfg.modRequest.projectRoot;
    const watchRoot = path.join(mobile, "watch");
    const bundle = cfg.ios?.bundleIdentifier ?? "chat.agentes.app";
    const version = cfg.version ?? "1.0.0";
    const build = cfg.ios?.buildNumber ?? "1";
    const team = process.env.APPLE_TEAM_ID || cfg.ios?.appleTeamId || null;
    const id = () => project.generateUuid();

    // The iPhone app: the project's first target (the watch's two are added after it).
    const mainTarget = project.getFirstTarget();
    const mainUuid = mainTarget.uuid;

    // One group for everything the watch builds from: ../watch, seen from ios/.
    const groupUuid = id();
    objects.PBXGroup[groupUuid] = {
      isa: "PBXGroup",
      children: [],
      name: quote("Apple Watch"),
      path: quote("../watch"),
      sourceTree: quote("<group>"),
    };
    objects.PBXGroup[`${groupUuid}_comment`] = "Apple Watch";
    objects.PBXGroup[project0.mainGroup].children.push({ value: groupUuid, comment: "Apple Watch" });

    const refs = new Map();
    /** A file under watch/ (or `../assets/fonts/…`), referenced once however many targets build it. */
    const fileRef = (rel) => {
      if (refs.has(rel)) return refs.get(rel);
      const key = id();
      const name = path.basename(rel);
      const reference = rel.endsWith(".xcstrings")
        ? path.relative(watchRoot, path.join(cfg.modRequest.platformProjectRoot, rel))
        : rel;
      if (!fs.existsSync(path.resolve(watchRoot, reference))) {
        throw new Error(`Missing Watch project resource: ${reference}`);
      }
      objects.PBXFileReference[key] = {
        isa: "PBXFileReference",
        lastKnownFileType: FILE_TYPES[path.extname(rel)] ?? "text",
        name: quote(name),
        path: quote(reference),
        sourceTree: quote("<group>"),
      };
      objects.PBXFileReference[`${key}_comment`] = name;
      objects.PBXGroup[groupUuid].children.push({ value: key, comment: name });
      refs.set(rel, key);
      return key;
    };
    const buildFile = (ref, name, phase, settings) => {
      const key = id();
      const extra = settings ? { settings } : {};
      objects.PBXBuildFile[key] = { isa: "PBXBuildFile", fileRef: ref, fileRef_comment: name, ...extra };
      objects.PBXBuildFile[`${key}_comment`] = `${name} in ${phase}`;
      return { value: key, comment: `${name} in ${phase}` };
    };
    const phase = (isa, name, files, extra = {}) => {
      const key = id();
      objects[isa][key] = {
        isa,
        buildActionMask: 2147483647,
        files,
        runOnlyForDeploymentPostprocessing: 0,
        ...extra,
      };
      objects[isa][`${key}_comment`] = name;
      return { value: key, comment: name };
    };
    const product = (name, fileType) => {
      const key = id();
      objects.PBXFileReference[key] = {
        isa: "PBXFileReference",
        explicitFileType: quote(fileType),
        includeInIndex: 0,
        path: quote(name),
        sourceTree: "BUILT_PRODUCTS_DIR",
      };
      objects.PBXFileReference[`${key}_comment`] = name;
      const products = Object.entries(objects.PBXGroup).find(
        ([k, g]) => !k.endsWith("_comment") && typeof g === "object" && String(g.name).replace(/"/g, "") === "Products",
      );
      if (products) products[1].children.push({ value: key, comment: name });
      return key;
    };
    const settings = (target, dir, extra) => {
      const common = {
        ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME: "AccentColor",
        AGENTES_KEYCHAIN_GROUP: quote(`${bundle}.watch`),
        CLANG_ENABLE_MODULES: "YES",
        CODE_SIGN_ENTITLEMENTS: quote(`${dir}/${dir}.entitlements`),
        CODE_SIGN_STYLE: "Automatic",
        CURRENT_PROJECT_VERSION: quote(build),
        ...(team ? { DEVELOPMENT_TEAM: team } : {}),
        DEVELOPMENT_LANGUAGE: "es",
        GENERATE_INFOPLIST_FILE: "NO",
        INFOPLIST_FILE: quote(`${dir}/Info.plist`),
        LOCALIZATION_PREFERS_STRING_CATALOGS: "YES",
        MARKETING_VERSION: quote(version),
        PRODUCT_NAME: quote("$(TARGET_NAME)"),
        SDKROOT: "watchos",
        SKIP_INSTALL: "YES",
        SUPPORTED_PLATFORMS: quote("watchos watchsimulator"),
        SWIFT_EMIT_LOC_STRINGS: "YES",
        SWIFT_VERSION: "5.0",
        TARGETED_DEVICE_FAMILY: "4",
        WATCHOS_DEPLOYMENT_TARGET: WATCHOS,
        ...extra,
      };
      return project.addXCConfigurationList(
        [
          {
            name: "Debug",
            isa: "XCBuildConfiguration",
            buildSettings: {
              ...common,
              DEBUG_INFORMATION_FORMAT: "dwarf",
              SWIFT_ACTIVE_COMPILATION_CONDITIONS: quote("DEBUG $(inherited)"),
              SWIFT_OPTIMIZATION_LEVEL: quote("-Onone"),
            },
          },
          {
            name: "Release",
            isa: "XCBuildConfiguration",
            buildSettings: {
              ...common,
              DEBUG_INFORMATION_FORMAT: quote("dwarf-with-dsym"),
              SWIFT_COMPILATION_MODE: "wholemodule",
              SWIFT_OPTIMIZATION_LEVEL: quote("-O"),
            },
          },
        ],
        "Release",
        `Build configuration list for PBXNativeTarget "${target}"`,
      ).uuid;
    };
    const nativeTarget = (name, productRef, productFile, productType, configList, buildPhases) => {
      const key = id();
      objects.PBXNativeTarget[key] = {
        isa: "PBXNativeTarget",
        buildConfigurationList: configList,
        buildConfigurationList_comment: `Build configuration list for PBXNativeTarget "${name}"`,
        buildPhases,
        buildRules: [],
        dependencies: [],
        name: quote(name),
        productName: quote(name),
        productReference: productRef,
        productReference_comment: productFile,
        productType: quote(productType),
      };
      objects.PBXNativeTarget[`${key}_comment`] = name;
      project0.targets.push({ value: key, comment: name });
      project0.attributes ??= {};
      project0.attributes.TargetAttributes ??= {};
      project0.attributes.TargetAttributes[key] = {
        CreatedOnToolsVersion: "16.0",
        ...(team ? { DevelopmentTeam: team } : {}),
        ProvisioningStyle: "Automatic",
      };
      return key;
    };
    const depend = (on, target) => {
      const proxy = id();
      objects.PBXContainerItemProxy[proxy] = {
        isa: "PBXContainerItemProxy",
        containerPortal: project.hash.project.rootObject,
        containerPortal_comment: "Project object",
        proxyType: 1,
        remoteGlobalIDString: target,
        remoteInfo: quote(objects.PBXNativeTarget[target].name.replace(/"/g, "")),
      };
      objects.PBXContainerItemProxy[`${proxy}_comment`] = "PBXContainerItemProxy";
      const dep = id();
      objects.PBXTargetDependency[dep] = {
        isa: "PBXTargetDependency",
        target,
        target_comment: objects.PBXNativeTarget[target].name.replace(/"/g, ""),
        targetProxy: proxy,
        targetProxy_comment: "PBXContainerItemProxy",
      };
      objects.PBXTargetDependency[`${dep}_comment`] = "PBXTargetDependency";
      objects.PBXNativeTarget[on].dependencies.push({ value: dep, comment: "PBXTargetDependency" });
    };

    const shared = listFiles(watchRoot, "Shared").filter((f) => f.endsWith(".swift"));
    const fonts = FONTS.map((f) => `../assets/fonts/${f}`);

    // The complications.
    const widgetFiles = listFiles(watchRoot, WIDGET_SOURCES);
    const widgetSources = [...shared, ...widgetFiles.filter((f) => f.endsWith(".swift"))];
    const widgetResources = [...widgetFiles.filter((f) => !f.endsWith(".swift")), ...fonts];
    const widgetProduct = product(`${WIDGETS}.appex`, "wrapper.app-extension");
    const widgetTarget = nativeTarget(
      WIDGETS,
      widgetProduct,
      `${WIDGETS}.appex`,
      "com.apple.product-type.app-extension",
      settings(WIDGETS, WIDGETS, {
        APPLICATION_EXTENSION_API_ONLY: "YES",
        LD_RUNPATH_SEARCH_PATHS: [
          quote("$(inherited)"),
          quote("@executable_path/Frameworks"),
          quote("@executable_path/../../Frameworks"),
        ],
        PRODUCT_BUNDLE_IDENTIFIER: quote(`${bundle}.watchkitapp.widgets`),
      }),
      [
        phase(
          "PBXSourcesBuildPhase",
          "Sources",
          widgetSources.map((f) => buildFile(fileRef(f), path.basename(f), "Sources")),
        ),
        phase("PBXFrameworksBuildPhase", "Frameworks", []),
        phase(
          "PBXResourcesBuildPhase",
          "Resources",
          widgetResources.map((f) => buildFile(fileRef(f), path.basename(f), "Resources")),
        ),
      ],
    );

    // The app.
    const appFiles = listFiles(watchRoot, "AgentesWatch");
    const appSources = [...shared, ...appFiles.filter((f) => f.endsWith(".swift"))];
    const appResources = [...appFiles.filter((f) => !f.endsWith(".swift")), ...fonts];
    const appProduct = product(`${APP}.app`, "wrapper.application");
    const appTarget = nativeTarget(
      APP,
      appProduct,
      `${APP}.app`,
      "com.apple.product-type.application",
      settings(APP, APP, {
        ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon",
        LD_RUNPATH_SEARCH_PATHS: [quote("$(inherited)"), quote("@executable_path/Frameworks")],
        PRODUCT_BUNDLE_IDENTIFIER: quote(`${bundle}.watchkitapp`),
      }),
      [
        phase(
          "PBXSourcesBuildPhase",
          "Sources",
          appSources.map((f) => buildFile(fileRef(f), path.basename(f), "Sources")),
        ),
        phase("PBXFrameworksBuildPhase", "Frameworks", []),
        phase(
          "PBXResourcesBuildPhase",
          "Resources",
          appResources.map((f) => buildFile(fileRef(f), path.basename(f), "Resources")),
        ),
        phase(
          "PBXCopyFilesBuildPhase",
          "Embed Foundation Extensions",
          [buildFile(widgetProduct, `${WIDGETS}.appex`, "Embed Foundation Extensions", EMBED)],
          { dstPath: quote(""), dstSubfolderSpec: 13, name: quote("Embed Foundation Extensions") },
        ),
      ],
    );
    depend(appTarget, widgetTarget);

    // The iPhone app carries the watch app.
    objects.PBXNativeTarget[mainUuid].buildPhases.push(
      phase(
        "PBXCopyFilesBuildPhase",
        "Embed Watch Content",
        [buildFile(appProduct, `${APP}.app`, "Embed Watch Content", EMBED)],
        { dstPath: quote("$(CONTENTS_FOLDER_PATH)/Watch"), dstSubfolderSpec: 16, name: quote("Embed Watch Content") },
      ),
    );
    depend(mainUuid, appTarget);
    return cfg;
  });

module.exports = (config) =>
  withWatchTargets(
    withWatchFiles(
      withInfoPlist(config, (cfg) => {
        cfg.modResults.CFBundleDevelopmentRegion = "es";
        const { ios: spanishPermissions } = require("../assets/locales/es.json");
        Object.assign(cfg.modResults, spanishPermissions);
        return cfg;
      }),
    ),
  );
