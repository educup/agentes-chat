import { describe, expect, test } from "bun:test";
import {
  createFakePushSender,
  createPhonePushSender,
  isPushPhotoAddress,
  PUSH_FROM_LIMITS,
  PushError,
  type PushMessage,
  type PushSender,
  pushFromOf,
} from "../src";

/** An iPhone's APNs device token. */
const apnsToken = (n: number) => String(n).padStart(64, "a");

const msg = (n: number): PushMessage => ({
  to: apnsToken(n),
  platform: "ios",
  title: "Oi",
  body: "Tudo certo?",
  data: { orgId: "o", kind: "mention", notificationId: `n${n}` },
});

describe("who a push is from (ADR 0071, addendum of 2026-12-10)", () => {
  test("only what a phone can draw: an id for a file name, agent or person, a name, a line, an https photo", () => {
    const from = { id: "agent_1-a", kind: "agent" as const, name: " Dev ", line: "Precisa da sua aprovação" };
    expect(pushFromOf({ ...from, extra: "x" })).toEqual({ ...from, name: "Dev" });
    const photo = "https://photos.example.com/ana.png";
    expect(pushFromOf({ id: "u1", kind: "person", name: "Ana", line: " ", photo })).toEqual({
      id: "u1",
      kind: "person",
      name: "Ana",
      photo,
    });
    for (const odd of [
      null,
      "Dev",
      [from],
      { ...from, id: "../agent" },
      { ...from, id: "x".repeat(PUSH_FROM_LIMITS.id + 1) },
      { ...from, kind: "routine" },
      { ...from, name: "  " },
      { ...from, name: "x".repeat(PUSH_FROM_LIMITS.name + 1) },
      { ...from, line: "x".repeat(PUSH_FROM_LIMITS.line + 1) },
      { ...from, line: 3 },
      { ...from, photo: "http://photos.example.com/ana.png" },
      { ...from, photo: "/api/app/avatars/a.png" },
      { ...from, photo: `https://photos.example.com/${"x".repeat(PUSH_FROM_LIMITS.photo)}` },
      { ...from, photo: "https://photos.example.com/a b.png" },
    ])
      expect(pushFromOf(odd)).toBeNull();
    expect(isPushPhotoAddress(photo)).toBe(true);
    expect(isPushPhotoAddress("https://")).toBe(false);
    expect(isPushPhotoAddress("ftp://photos.example.com/a.png")).toBe(false);
  });
});

describe("fake push sender", () => {
  test("records messages and reports unregistered tokens", async () => {
    const fake = createFakePushSender({ unregistered: [apnsToken(2)] });
    const results = await fake.send([msg(1), msg(2)]);
    expect(fake.sent.map((m) => m.to)).toEqual([apnsToken(1)]);
    expect(results).toEqual([
      { token: apnsToken(1), ok: true, unregistered: false },
      { token: apnsToken(2), ok: false, unregistered: true, error: "DeviceNotRegistered" },
    ]);
  });
});

describe("phone push sender", () => {
  const android = (n: number): PushMessage => ({ ...msg(n), to: `fcm-token-${n}`, platform: "android" });

  test("each message goes to its platform's sender, results in order", async () => {
    const fcm = createFakePushSender({ unregistered: ["fcm-token-3"] });
    const apns = createFakePushSender();
    const phones = createPhonePushSender({ android: fcm, ios: apns });
    const results = await phones.send([android(1), msg(2), android(3), msg(4)]);
    expect(results.map((r) => [r.token, r.ok, r.unregistered])).toEqual([
      ["fcm-token-1", true, false],
      [apnsToken(2), true, false],
      ["fcm-token-3", false, true],
      [apnsToken(4), true, false],
    ]);
    expect(fcm.sent.map((m) => m.to)).toEqual(["fcm-token-1"]);
    expect(apns.sent.map((m) => m.to)).toEqual([apnsToken(2), apnsToken(4)]);
  });

  test("a platform without a sender: skipped, the device kept; the other still sends", async () => {
    const apns = createFakePushSender();
    const phones = createPhonePushSender({ android: null, ios: apns });
    const results = await phones.send([android(1), msg(2)]);
    expect(results[0]).toMatchObject({ token: "fcm-token-1", ok: false, unregistered: false, skipped: true });
    expect(results[1]).toMatchObject({ ok: true });
    const onlyAndroid = await createPhonePushSender({ android: createFakePushSender() }).send([msg(1)]);
    expect(onlyAndroid[0]).toMatchObject({ token: apnsToken(1), ok: false, unregistered: false, skipped: true });
  });

  test("one platform failing as a whole never stops the other; only nothing sent throws", async () => {
    const down: PushSender = {
      id: "down",
      send: async () => {
        throw new PushError("push relay refused the request (403)", false, 403);
      },
    };
    const apns = createFakePushSender();
    const phones = createPhonePushSender({ android: down, ios: apns });
    const results = await phones.send([android(1), msg(2)]);
    expect(results[0]).toMatchObject({ token: "fcm-token-1", ok: false, unregistered: false, retryable: false });
    expect(results[1]).toMatchObject({ token: apnsToken(2), ok: true });
    expect(apns.sent.map((m) => m.to)).toEqual([apnsToken(2)]);
    await expect(phones.send([android(1)])).rejects.toMatchObject({ retryable: false, status: 403 });
  });

  test("the fake's failing tokens come back retryable", async () => {
    const fake = createFakePushSender({ failing: ["fcm-token-1"] });
    expect(await fake.send([android(1)])).toEqual([
      { token: "fcm-token-1", ok: false, unregistered: false, retryable: true, error: "unavailable" },
    ]);
    expect(fake.sent).toEqual([]);
  });
});
