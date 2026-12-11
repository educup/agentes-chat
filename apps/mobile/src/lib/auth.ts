import type { SignInProvider } from "@agenteschat/client";
import { expoClient } from "@better-auth/expo/client";
import { createAuthClient } from "better-auth/react";
import { getRandomBytes } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import i18n from "i18next";
import { useSyncExternalStore } from "react";
import { SCHEME } from "@/config";
import { createCookieCache } from "./cookie-cache";
import { placeKey, prefixOf } from "./server";
import { cookieTo, serverOf } from "./server-choice";
import { challengeOf, newVerifier } from "./sign-in-proof";

/** A sign-out request, by its path. */
const SIGN_OUT = /\/sign-out(?:[?#]|$)/;

/**
 * Better Auth for the app (ADR 0035 §3): the session cookie lives in SecureStore (Expo plugin) and in memory once read
 * (`readCookie`), social sign-in goes through the system browser and comes back on `agenteschat://`. Every request
 * says the app's language in `Accept-Language`, as the web's does: an account made here keeps it, and its first
 * emails come in it.
 */
const createClient = (place: string, server: string, storagePrefix: string) =>
  createAuthClient({
    baseURL: server,
    basePath: "/api/auth",
    fetchOptions: {
      headers: { "X-Agentes-Client": "mobile" },
      onRequest: (request) => {
        if (i18n.language) request.headers.set("accept-language", i18n.language);
        // Signing out: the plugin empties its store as the request starts, and nothing sends the old cookie again.
        if (SIGN_OUT.test(String(request.url))) forgetCookie(place);
      },
    },
    plugins: [expoClient({ scheme: SCHEME, storagePrefix, storage: SecureStore })],
  });

type AuthClient = ReturnType<typeof createClient>;

/**
 * One client per place (a server, or one of its accounts), each with its session under its own prefix (ADR 0154,
 * ADR 0183): every one stays signed in.
 */
const clients = new Map<string, AuthClient>();

/** A place's client (the current one's by default), talking to its server. */
export function authClient(place: string = placeKey()): AuthClient {
  let client = clients.get(place);
  if (!client) {
    client = createClient(place, serverOf(place), prefixOf(place));
    clients.set(place, client);
    // The plugin signals once it stored a new session cookie (a sign-in, a session renewed): read again then. The call
    // a subscription makes as it starts is not one.
    let subscribing = true;
    client.$store.listen("$sessionSignal", () => {
      if (!subscribing) void refreshCookie(place);
    });
    subscribing = false;
    // The place's one read from SecureStore starts now (or is joined), before its first request needs it.
    void readCookie(place);
  }
  return client;
}

/**
 * Forgets the stored cookie and session without asking the server, for leaving a server nobody is signed in
 * to: the Expo plugin clears both as a sign-out starts, and this one's request is cancelled before it is sent.
 */
export async function forgetSession(place: string = placeKey()): Promise<void> {
  const cancelled = new AbortController();
  cancelled.abort();
  await authClient(place)
    .signOut({ fetchOptions: { signal: cancelled.signal } })
    .catch(() => {});
  forgetCookie(place);
}

/**
 * Trades a one-time sign-in for a session (a connect link's token, the claim of an approved request): false when it
 * was refused (expired or already used) or never reached the server. The session arrives a moment after the answer.
 */
export async function signInOneTime(token: string, place: string = placeKey()): Promise<boolean> {
  const res = await authClient(place)
    .$fetch("/sign-in/one-time-token", { method: "POST", body: { token } })
    .catch(() => null);
  return Boolean(res && !res.error);
}

/**
 * A provider's sign-in through the system browser. The app keeps a verifier and sends its challenge with the request;
 * the browser comes back with a code in place of the session, and the two together get the session here. A link that
 * brings a code this app didn't ask for signs in nobody, and the code alone is worth nothing to whoever sees the link.
 * A server from before this sends the session in the link itself, as it always did, and has nothing to trade.
 * `refused`: the refusal's code a declined sign-in brings back the same way, null when nothing came back (the browser
 * was closed), absent when the server didn't say (one from before it did, or no answer).
 */
export async function signInWithBrowser(
  request: {
    provider: SignInProvider;
    callbackURL: string;
    errorCallbackURL?: string;
    additionalData?: Record<string, unknown>;
  },
  place: string = placeKey(),
) {
  const client = authClient(place);
  const verifier = newVerifier(getRandomBytes);
  const res = await client.signIn.social({
    ...request,
    additionalData: { ...request.additionalData, challenge: challengeOf(verifier) },
  });
  const traded = res.error
    ? null
    : await client
        .$fetch<{ refused?: string | null }>("/phone/redeem", { method: "POST", body: { verifier } })
        .catch(() => null);
  return { ...res, refused: traded?.data?.refused };
}

/**
 * Each place's session cookie in memory (`createCookieCache`): read from SecureStore once (the Expo plugin keeps it
 * there), so a request never waits on the Keychain. Read again when the plugin stores a new one (`$sessionSignal`), when
 * a request is refused (a 401) and as a session starts; emptied as a sign-out starts.
 */
const cookies = createCookieCache((place) => authClient(place).getCookie());

/** Reads a place's cookie from SecureStore again and keeps it (the current place's by default). */
export const refreshCookie = (place: string = placeKey()): Promise<string> => cookies.refresh(place);

/** A sign-out started: no request sends the session again. */
const forgetCookie = (place: string) => cookies.forget(place);

/**
 * A place's session cookie (the current one's by default): from memory once read, else the read from SecureStore on
 * its way (started when the place's auth client was made).
 */
export const readCookie = (place: string = placeKey()): Promise<string> => cookies.get(place);

/** The cookie kept for a place, or undefined before its first read: a caller that has it skips a turn. */
export const cookieNow = (place: string = placeKey()): string | undefined => cookies.now(place);

/** The last cookie read for a server (the WebSocket factory is synchronous). */
export const lastCookie = (place: string = placeKey()) => cookies.now(place) ?? "";

/**
 * A place's cookie for what draws with it (people's photos, our server's pictures, voice clips), or undefined until it
 * has been read: a launch now draws from the saved copy before the first request has read it, and a picture asked for
 * without the session is refused and stays empty. Draws again when the cookie arrives or changes.
 */
export function useSessionCookie(place: string = placeKey()): string | undefined {
  return useSyncExternalStore(cookies.subscribe, () => cookies.now(place));
}

/** Headers every app request carries (ADR 0035 §3: no `Origin`, the app header and the cookie). */
export function appHeaders(currentCookie: string): Record<string, string> {
  const headers: Record<string, string> = { "X-Agentes-Client": "mobile" };
  if (currentCookie) headers.Cookie = currentCookie;
  return headers;
}

/**
 * `fetch` with a server's session (the current one's by default): the cookie goes in a header and
 * `credentials: "omit"`, so the platform's own cookie jar never interferes (Better Auth's Expo guide). A session
 * only goes to its own server: an address anywhere else is fetched without it.
 */
export async function authedFetch(
  input: string,
  init: RequestInit = {},
  place: string = placeKey(),
): Promise<Response> {
  const headers = new Headers(init.headers);
  const cookie = cookieTo(input, serverOf(place), await readCookie(place));
  for (const [name, value] of Object.entries(appHeaders(cookie))) headers.set(name, value);
  return fetch(input, { ...init, headers, credentials: "omit" });
}
