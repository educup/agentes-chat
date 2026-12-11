import { fileURLToPath } from "node:url";
import appConfig from "../apps/mobile/app.config";

/** The package Expo builds with the current APP_ID and APP_VARIANT. */
export function androidPackage(): string {
  const name = appConfig({
    config: {},
    projectRoot: fileURLToPath(new URL("../apps/mobile/", import.meta.url)),
    staticConfigPath: null,
    packageJsonPath: fileURLToPath(new URL("../apps/mobile/package.json", import.meta.url)),
  }).android?.package;
  if (!name || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(name)) {
    throw new Error("Expo config has no valid Android package");
  }
  return name;
}

if (import.meta.main) console.log(androidPackage());
