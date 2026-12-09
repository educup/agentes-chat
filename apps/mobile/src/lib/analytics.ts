import { createAnalytics } from "@agenteschat/analytics";
import {
  createNativeTracker,
  forgetNativeVisitor,
  type NativeKey,
  type NativeStorage,
} from "@agenteschat/analytics/native";
import { type ApiClient, useAnalyticsPerson, useApi, useAuthConfig } from "@agenteschat/client";
import { FORK_PRIVACY } from "@agenteschat/client/lib/fork-privacy";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { useGlobalSearchParams, useSegments } from "expo-router";
import { useEffect } from "react";
import { AppState, Dimensions, Platform } from "react-native";
import { screenPath } from "./screen-path";
import { readValueSync, STORED, writeValue, writeValueSync } from "./storage";

/**
 * The phone app's product analytics (`@agenteschat/analytics`, ADR 0274), apart from the installation's usage report:
 * its tracker posts to the server the app is on, which forwards to where it collects. What the screens call.
 */
export const analytics = createAnalytics();

const KEYS: Record<NativeKey, string> = {
  visitor: STORED.analyticsVisitor,
  session: STORED.analyticsSession,
  "session-at": STORED.analyticsSessionAt,
  queue: STORED.analyticsQueue,
};

const storage: NativeStorage = {
  read: (key) => readValueSync(KEYS[key]),
  // A removal is synchronous on the preferences' file too (`writeValue` removes before it awaits anything).
  write: (key, value) => (value === null ? void writeValue(KEYS[key], null) : writeValueSync(KEYS[key], value)),
};

/** The server the app is on now: the tracker sends there, whichever it was made on. */
let api: ApiClient | null = null;

function makeTracker() {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  return createNativeTracker({
    send: (call, body) => (api ? api.account.track(call, body) : Promise.reject(new Error("no server"))),
    storage,
    device: {
      platform: Platform.OS,
      osVersion: String(Platform.Version),
      ...(Constants.expoConfig?.version ? { appVersion: Constants.expoConfig.version } : {}),
      ...(Device.modelName ? { deviceModel: Device.modelName } : {}),
      screen: () => Dimensions.get("screen"),
    },
  });
}

/**
 * Product analytics at the app's root (ADR 0274), only where the server collects: runs the tracker for whoever is here
 * unless the signed-in person turned it off or the law asks first and they didn't say yes, identifies who signs in, starts a new visitor on signing out, says each
 * screen by its route's template (`screenPath`), and tells the tracker when the app goes to the background and back.
 */
export function useAnalytics() {
  const current = useApi();
  useEffect(() => {
    api = current;
  }, [current]);
  const config = useAuthConfig().data;
  const collects = FORK_PRIVACY ? false : config ? Boolean(config.analytics) : undefined;
  const asks = config?.analytics?.asks === true;
  const { personId, allows, unasked } = useAnalyticsPerson();
  useEffect(() => {
    if (collects === undefined || personId === undefined) return;
    const person = personId ? { id: personId, allows, unasked } : null;
    analytics.settle({ collects, asks, person }, makeTracker, () => forgetNativeVisitor(storage));
  }, [collects, asks, personId, allows, unasked]);

  const segments = useSegments();
  const params = useGlobalSearchParams();
  const path = screenPath(segments, params);
  useEffect(() => {
    if (collects) analytics.view(path);
  }, [collects, path]);

  useEffect(() => {
    let state = AppState.currentState;
    const sub = AppState.addEventListener("change", (next) => {
      const tracker = analytics.tracker();
      if (state === "active" && next !== "active") tracker?.hidden();
      if (state !== "active" && next === "active") tracker?.shown();
      state = next;
    });
    return () => sub.remove();
  }, []);
}
