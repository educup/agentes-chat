import { expect, spyOn, test } from "bun:test";
import eas from "../eas.json";
import pkg from "../package.json";

const origin = "https://chat.educup.io";

function appOrigin(env: Record<string, string>) {
  const config = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      'import config from "./app.config"; console.log(config({config: {}}).extra.apiUrl);',
    ],
    { cwd: new URL("..", import.meta.url).pathname, env },
  );
  expect(config.exitCode).toBe(0);
  return config.stdout.toString().trim();
}

test("the app and all EAS profiles default to EducUp", () => {
  expect(appOrigin({})).toBe(origin);
  for (const [name, profile] of Object.entries(eas.build)) {
    const inherited = "extends" in profile ? eas.build[profile.extends as keyof typeof eas.build].env : {};
    const env = { ...inherited, ...profile.env };
    expect(env).toMatchObject({ EXPO_NO_TELEMETRY: "1", DISABLE_EAS_ANALYTICS: "1", EXPO_PUBLIC_API_URL: origin });
    expect(appOrigin(env)).toBe(origin);
    if (name !== "base") expect(env).toMatchObject({ APP_VARIANT: name });
  }
  expect(appOrigin({ EXPO_PUBLIC_API_URL: "https://self-hosted.example" })).toBe("https://self-hosted.example");
  expect(pkg.scripts.start).toMatch(/^EXPO_NO_TELEMETRY=1 /);
  expect(pkg.scripts["build:preview"]).toMatch(/^EXPO_NO_TELEMETRY=1 DISABLE_EAS_ANALYTICS=1 /);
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
