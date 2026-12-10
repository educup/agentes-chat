import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type appConfig from "../app.config";
import eas from "../eas.json";
import pkg from "../package.json";

const origin = "https://chat.educup.io";

function readAppConfig(env: Record<string, string>): ReturnType<typeof appConfig> {
  const config = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      'import config from "./app.config"; console.log(JSON.stringify(config({config: {}})));',
    ],
    { cwd: new URL("..", import.meta.url).pathname, env },
  );
  expect(config.exitCode).toBe(0);
  return JSON.parse(config.stdout.toString());
}

test("the app and all EAS profiles default to EducUp", () => {
  const identity = "io.educup.chat";
  const assertIdentity = (env: Record<string, string>, id: string) => {
    const config = readAppConfig(env);
    expect(config.extra?.apiUrl).toBe(origin);
    expect(config.android?.package).toBe(id);
    expect(config.ios?.bundleIdentifier).toBe(id);
  };
  assertIdentity({}, identity);
  for (const [name, profile] of Object.entries(eas.build)) {
    const inherited = "extends" in profile ? eas.build[profile.extends as keyof typeof eas.build].env : {};
    const env = { ...inherited, ...profile.env };
    expect(env).toMatchObject({ EXPO_NO_TELEMETRY: "1", DISABLE_EAS_ANALYTICS: "1", EXPO_PUBLIC_API_URL: origin });
    if (name !== "base") expect(env).toMatchObject({ APP_VARIANT: name });
    assertIdentity(env, name === "development" || name === "preview" ? `${identity}.${name}` : identity);
    expect(env).not.toHaveProperty("APP_ID");
  }
  assertIdentity({ APP_ID: "org.example.chat", APP_VARIANT: "preview" }, "org.example.chat.preview");
  expect(readAppConfig({ EXPO_PUBLIC_API_URL: "https://self-hosted.example" }).extra?.apiUrl).toBe(
    "https://self-hosted.example",
  );
  expect(pkg.scripts.start).toMatch(/^EXPO_NO_TELEMETRY=1 /);
});

test.skipIf(process.platform === "win32")("the EAS build command disables analytics before launching the CLI", () => {
  const bin = mkdtempSync(join(tmpdir(), "educup-eas-"));
  try {
    writeFileSync(join(bin, "eas"), '#!/bin/sh\nprintf "%s\\n" "$DISABLE_EAS_ANALYTICS" "$EXPO_NO_TELEMETRY" "$@"\n', {
      mode: 0o755,
    });
    const cli = Bun.spawnSync([process.execPath, "run", "eas:build", "--profile", "development"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        DISABLE_EAS_ANALYTICS: "0",
        EXPO_NO_TELEMETRY: "0",
      },
    });
    expect(cli.exitCode).toBe(0);
    expect(cli.stdout.toString().trim().split("\n")).toEqual(["1", "1", "build", "--profile", "development"]);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("an upgrade with saved Expo registration cannot upload a native token", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  try {
    // No native bridge runs under Bun. The module must load without touching the bridge on import.
    const expo = await import("expo-notifications/build/DevicePushTokenAutoRegistration.fx.js");
    const saved = JSON.stringify({ isEnabled: true });
    await expo.__handlePersistedRegistrationInfoAsync(saved);
    await expo.setAutoServerRegistrationEnabledAsync(true);
    await expo.__handlePersistedRegistrationInfoAsync(saved);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});
