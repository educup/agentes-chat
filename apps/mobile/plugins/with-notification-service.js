const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod, withEntitlementsPlist, withInfoPlist, withXcodeProject } = require("expo/config-plugins");
const brand = require("../../../packages/i18n/src/brand.json");

/**
 * The sender's face on an iPhone push (ADR 0071, addendum of 2026-12-10): a notification service extension that turns
 * a push from someone into their message, a communication notification with their face in place of the app's icon.
 * Its source lives in apps/mobile/notification-service and is never generated; `expo prebuild` adds a
 * `NotificationService` target (`<bundle id>.NotificationService`) that builds it, embedded in the app
 * ("Embed Foundation Extensions"), with its Info.plist and entitlements written here from the app's version, build
 * number and bundle id.
 *
 * The extension reads the faces the app saves (modules/push-faces) from the app group the app and its extensions share
 * (`group.<bundle id>`, the Live Activity's too): both name it in their Info.plist (`AgentesAppGroup`). The app gets
 * the Communication Notifications entitlement and declares the intent it presents (`INSendMessageIntent`, which
 * plugins/with-share-suggestions.js declares as well). Signing is the app's: automatic, with the team from APPLE_TEAM_ID.
 */
const TARGET = "NotificationService";
/** Where the extension's source is, seen from ios/. */
const SOURCE_DIR = "../notification-service";
const SOURCE = "NotificationService.swift";
const INTENT = "INSendMessageIntent";
const COMMUNICATION = "com.apple.developer.usernotifications.communication";
const APP_GROUPS = "com.apple.security.application-groups";
/** The phase that embeds the app's extensions, as expo-widgets and expo-share-intent name it. */
const EMBED = "Embed Foundation Extensions";

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const quote = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The app group the app and its extensions share. */
const appGroupOf = (bundle) => `group.${bundle}`;

function plist(entries) {
  const value = (v) => {
    if (typeof v === "boolean") return v ? "<true/>" : "<false/>";
    if (Array.isArray(v)) return `<array>${v.map(value).join("")}</array>`;
    if (typeof v === "object") {
      const pairs = Object.entries(v).map(([k, x]) => `<key>${k}</key>${value(x)}`);
      return `<dict>${pairs.join("")}</dict>`;
    }
    return `<string>${xml(v)}</string>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${value(entries)}</plist>
`;
}

/** The name people read for the extension: the app's own (`app.config.ts`, with its variant), as the share extension's. */
const displayNameOf = (cfg) => cfg.name || brand.shortName;

/** The extension's Info.plist: a notification service, its principal class, and the app group it reads faces from. */
function extensionInfo(bundle, name = brand.shortName) {
  return {
    CFBundleDevelopmentRegion: "$(DEVELOPMENT_LANGUAGE)",
    CFBundleDisplayName: name,
    CFBundleExecutable: "$(EXECUTABLE_NAME)",
    CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleName: "$(PRODUCT_NAME)",
    CFBundlePackageType: "$(PRODUCT_BUNDLE_PACKAGE_TYPE)",
    CFBundleShortVersionString: "$(MARKETING_VERSION)",
    CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
    AgentesAppGroup: appGroupOf(bundle),
    NSExtension: {
      NSExtensionPointIdentifier: "com.apple.usernotifications.service",
      NSExtensionPrincipalClass: "$(PRODUCT_MODULE_NAME).NotificationService",
    },
  };
}

/** The extension's entitlements: the app group, nothing else. */
const extensionEntitlements = (bundle) => ({ [APP_GROUPS]: [appGroupOf(bundle)] });

/** The app's entitlements with communication notifications and the shared app group, keeping everything else. */
function withCommunication(entitlements, bundle) {
  const groups = Array.isArray(entitlements[APP_GROUPS]) ? entitlements[APP_GROUPS] : [];
  const group = appGroupOf(bundle);
  return {
    ...entitlements,
    [COMMUNICATION]: true,
    [APP_GROUPS]: groups.includes(group) ? groups : [...groups, group],
  };
}

/** The app's Info.plist naming its app group and declaring the intent it presents, keeping what others declared. */
function withAppGroupKey(infoPlist, bundle) {
  const types = Array.isArray(infoPlist.NSUserActivityTypes) ? infoPlist.NSUserActivityTypes : [];
  return {
    ...infoPlist,
    AgentesAppGroup: appGroupOf(bundle),
    NSUserActivityTypes: types.includes(INTENT) ? types : [...types, INTENT],
  };
}

/** The extension target's build settings, from the app's. */
function targetSettings({ bundle, version, build, team, deploymentTarget }) {
  return {
    APPLICATION_EXTENSION_API_ONLY: "YES",
    CLANG_ENABLE_MODULES: "YES",
    CODE_SIGN_ENTITLEMENTS: quote(`${TARGET}/${TARGET}.entitlements`),
    CODE_SIGN_STYLE: "Automatic",
    CURRENT_PROJECT_VERSION: quote(build),
    ...(team ? { DEVELOPMENT_TEAM: team } : {}),
    GENERATE_INFOPLIST_FILE: "NO",
    INFOPLIST_FILE: quote(`${TARGET}/Info.plist`),
    IPHONEOS_DEPLOYMENT_TARGET: deploymentTarget,
    LD_RUNPATH_SEARCH_PATHS: [
      quote("$(inherited)"),
      quote("@executable_path/Frameworks"),
      quote("@executable_path/../../Frameworks"),
    ],
    MARKETING_VERSION: quote(version),
    PRODUCT_BUNDLE_IDENTIFIER: quote(`${bundle}.${TARGET}`),
    PRODUCT_NAME: quote("$(TARGET_NAME)"),
    SDKROOT: "iphoneos",
    SKIP_INSTALL: "YES",
    SWIFT_VERSION: "5.0",
    TARGETED_DEVICE_FAMILY: quote("1,2"),
  };
}

const bundleOf = (cfg) => cfg.ios?.bundleIdentifier ?? "chat.agentes.app";

/** Writes the extension's Info.plist and entitlements into the native project (ios/NotificationService). */
const withExtensionFiles = (config) =>
  withDangerousMod(config, [
    "ios",
    async (cfg) => {
      const dir = path.join(cfg.modRequest.platformProjectRoot, TARGET);
      const bundle = bundleOf(cfg);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "Info.plist"), plist(extensionInfo(bundle, displayNameOf(cfg))));
      fs.writeFileSync(path.join(dir, `${TARGET}.entitlements`), plist(extensionEntitlements(bundle)));
      return cfg;
    },
  ]);

/** Adds the extension's target to the app's project and embeds it in the app. */
const withExtensionTarget = (config) =>
  withXcodeProject(config, (cfg) => {
    const project = cfg.modResults;
    const objects = project.hash.project.objects;
    for (const section of [
      "PBXGroup",
      "PBXFileReference",
      "PBXBuildFile",
      "PBXNativeTarget",
      "PBXSourcesBuildPhase",
      "PBXFrameworksBuildPhase",
      "PBXCopyFilesBuildPhase",
      "PBXTargetDependency",
      "PBXContainerItemProxy",
      "XCBuildConfiguration",
      "XCConfigurationList",
    ])
      objects[section] ??= {};

    const exists = Object.values(objects.PBXNativeTarget).some(
      (t) => typeof t === "object" && t.name && t.name.replace(/"/g, "") === TARGET,
    );
    if (exists) return cfg;

    const bundle = bundleOf(cfg);
    const id = () => project.generateUuid();
    const project0 = project.getFirstProject().firstProject;
    const mainUuid = project.getFirstTarget().uuid;
    const team = process.env.APPLE_TEAM_ID || cfg.ios?.appleTeamId || null;
    const settings = targetSettings({
      bundle,
      version: cfg.version ?? "1.0.0",
      build: cfg.ios?.buildNumber ?? "1",
      team,
      deploymentTarget: cfg.ios?.deploymentTarget ?? "16.4",
    });

    // Its source, in a group of its own: ../notification-service, seen from ios/.
    const sourceRef = id();
    objects.PBXFileReference[sourceRef] = {
      isa: "PBXFileReference",
      lastKnownFileType: "sourcecode.swift",
      name: quote(SOURCE),
      path: quote(SOURCE),
      sourceTree: quote("<group>"),
    };
    objects.PBXFileReference[`${sourceRef}_comment`] = SOURCE;
    const groupUuid = id();
    objects.PBXGroup[groupUuid] = {
      isa: "PBXGroup",
      children: [{ value: sourceRef, comment: SOURCE }],
      name: quote("Notification Service"),
      path: quote(SOURCE_DIR),
      sourceTree: quote("<group>"),
    };
    objects.PBXGroup[`${groupUuid}_comment`] = "Notification Service";
    objects.PBXGroup[project0.mainGroup].children.push({ value: groupUuid, comment: "Notification Service" });

    const buildFile = (ref, name, phaseName, extra) => {
      const key = id();
      objects.PBXBuildFile[key] = { isa: "PBXBuildFile", fileRef: ref, fileRef_comment: name, ...(extra ?? {}) };
      objects.PBXBuildFile[`${key}_comment`] = `${name} in ${phaseName}`;
      return { value: key, comment: `${name} in ${phaseName}` };
    };
    const phase = (isa, name, files, extra = {}) => {
      const key = id();
      objects[isa][key] = { isa, buildActionMask: 2147483647, files, runOnlyForDeploymentPostprocessing: 0, ...extra };
      objects[isa][`${key}_comment`] = name;
      return { value: key, comment: name };
    };

    // The product, among the app's.
    const productName = `${TARGET}.appex`;
    const productRef = id();
    objects.PBXFileReference[productRef] = {
      isa: "PBXFileReference",
      explicitFileType: quote("wrapper.app-extension"),
      includeInIndex: 0,
      path: quote(productName),
      sourceTree: "BUILT_PRODUCTS_DIR",
    };
    objects.PBXFileReference[`${productRef}_comment`] = productName;
    const products = Object.entries(objects.PBXGroup).find(
      ([k, g]) => !k.endsWith("_comment") && typeof g === "object" && String(g.name).replace(/"/g, "") === "Products",
    );
    if (products) products[1].children.push({ value: productRef, comment: productName });

    const configList = project.addXCConfigurationList(
      [
        {
          name: "Debug",
          isa: "XCBuildConfiguration",
          buildSettings: {
            ...settings,
            DEBUG_INFORMATION_FORMAT: "dwarf",
            SWIFT_ACTIVE_COMPILATION_CONDITIONS: quote("DEBUG $(inherited)"),
            SWIFT_OPTIMIZATION_LEVEL: quote("-Onone"),
          },
        },
        {
          name: "Release",
          isa: "XCBuildConfiguration",
          buildSettings: {
            ...settings,
            DEBUG_INFORMATION_FORMAT: quote("dwarf-with-dsym"),
            SWIFT_COMPILATION_MODE: "wholemodule",
            SWIFT_OPTIMIZATION_LEVEL: quote("-O"),
          },
        },
      ],
      "Release",
      `Build configuration list for PBXNativeTarget "${TARGET}"`,
    ).uuid;

    const targetUuid = id();
    objects.PBXNativeTarget[targetUuid] = {
      isa: "PBXNativeTarget",
      buildConfigurationList: configList,
      buildConfigurationList_comment: `Build configuration list for PBXNativeTarget "${TARGET}"`,
      buildPhases: [
        phase("PBXSourcesBuildPhase", "Sources", [buildFile(sourceRef, SOURCE, "Sources")]),
        phase("PBXFrameworksBuildPhase", "Frameworks", []),
      ],
      buildRules: [],
      dependencies: [],
      name: quote(TARGET),
      productName: quote(TARGET),
      productReference: productRef,
      productReference_comment: productName,
      productType: quote("com.apple.product-type.app-extension"),
    };
    objects.PBXNativeTarget[`${targetUuid}_comment`] = TARGET;
    project0.targets.push({ value: targetUuid, comment: TARGET });
    project0.attributes ??= {};
    project0.attributes.TargetAttributes ??= {};
    project0.attributes.TargetAttributes[targetUuid] = {
      CreatedOnToolsVersion: "16.0",
      ...(team ? { DevelopmentTeam: team } : {}),
      ProvisioningStyle: "Automatic",
    };

    // The app builds it first and carries it, in the phase that embeds its other extensions (made here when none has).
    const proxy = id();
    objects.PBXContainerItemProxy[proxy] = {
      isa: "PBXContainerItemProxy",
      containerPortal: project.hash.project.rootObject,
      containerPortal_comment: "Project object",
      proxyType: 1,
      remoteGlobalIDString: targetUuid,
      remoteInfo: quote(TARGET),
    };
    objects.PBXContainerItemProxy[`${proxy}_comment`] = "PBXContainerItemProxy";
    const dependency = id();
    objects.PBXTargetDependency[dependency] = {
      isa: "PBXTargetDependency",
      target: targetUuid,
      target_comment: TARGET,
      targetProxy: proxy,
      targetProxy_comment: "PBXContainerItemProxy",
    };
    objects.PBXTargetDependency[`${dependency}_comment`] = "PBXTargetDependency";
    const main = objects.PBXNativeTarget[mainUuid];
    main.dependencies.push({ value: dependency, comment: "PBXTargetDependency" });

    const embedded = buildFile(productRef, productName, EMBED, { settings: { ATTRIBUTES: ["RemoveHeadersOnCopy"] } });
    const existing = main.buildPhases.find(
      (p) => p.comment === EMBED && objects.PBXCopyFilesBuildPhase[p.value] !== undefined,
    );
    if (existing) objects.PBXCopyFilesBuildPhase[existing.value].files.push(embedded);
    else
      main.buildPhases.push(
        phase("PBXCopyFilesBuildPhase", EMBED, [embedded], {
          dstPath: quote(""),
          dstSubfolderSpec: 13,
          name: quote(EMBED),
        }),
      );
    return cfg;
  });

module.exports = function withNotificationService(config) {
  const withEntitlements = withEntitlementsPlist(config, (mod) => {
    mod.modResults = withCommunication(mod.modResults, bundleOf(mod));
    return mod;
  });
  const withInfo = withInfoPlist(withEntitlements, (mod) => {
    mod.modResults = withAppGroupKey(mod.modResults, bundleOf(mod));
    return mod;
  });
  return withExtensionTarget(withExtensionFiles(withInfo));
};

module.exports.extensionInfo = extensionInfo;
module.exports.displayNameOf = displayNameOf;
module.exports.plist = plist;
module.exports.extensionEntitlements = extensionEntitlements;
module.exports.withCommunication = withCommunication;
module.exports.withAppGroupKey = withAppGroupKey;
module.exports.targetSettings = targetSettings;
