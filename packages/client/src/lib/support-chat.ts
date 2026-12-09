import type { AuthConfig, SupportChatIdentity } from "../api/types";
import { browserTimezone } from "./routines";

/**
 * The support chat (`AuthConfig.supportChat`): a Chatwoot-compatible server's chat page (`/widget`), framed on the web
 * and in a WebView on the phone, spoken to with the messages its own SDK sends (Chatwoot v4.20.3,
 * `app/javascript/sdk/IFrameHelper.js` and the page's `app/javascript/widget/App.vue`): each a string, this prefix and
 * then JSON with an `event`. Its script never runs on our pages.
 */
const PREFIX = "chatwoot-widget:";

export type SupportChat = NonNullable<AuthConfig["supportChat"]>;

/** How long the chat's page has to say it loaded, and be told who the person is, before the apps offer Try again. */
export const SUPPORT_CHAT_LOAD_MS = 20_000;

/** What the chat's page sends that the apps act on. */
export interface WidgetMessage {
  event?: string;
  /** The phone's close button (`close-widget`): the page sends `type`, not `event`, there. */
  type?: string;
  config?: { authToken?: string };
  data?: { widgetAuthToken?: string };
}

/** Chatwoot's name for an app locale: `pt-BR` is `pt_BR`, Simplified Chinese `zh_CN`. */
export const supportChatLocale = (locale: string) => (locale === "zh-Hans" ? "zh_CN" : locale.replace("-", "_"));

/**
 * The chat's page. `token`: the conversation token the page handed out last time (`widgetToken`), so it opens the same
 * contact instead of making a new one on every open.
 */
export function supportChatUrl(chat: SupportChat, locale: string, token?: string | null): string {
  const url = new URL("/widget", chat.url);
  url.searchParams.set("website_token", chat.websiteToken);
  url.searchParams.set("locale", supportChatLocale(locale));
  if (token) url.searchParams.set("cw_conversation", token);
  return url.toString();
}

export const widgetMessage = (event: string, fields: Record<string, unknown> = {}) =>
  `${PREFIX}${JSON.stringify({ event, ...fields })}`;

/** The page's message, or null for anything else posted to the window. */
export function readWidgetMessage(data: unknown): WidgetMessage | null {
  if (typeof data !== "string" || !data.startsWith(PREFIX)) return null;
  try {
    const message: unknown = JSON.parse(data.slice(PREFIX.length));
    return message && typeof message === "object" ? (message as WidgetMessage) : null;
  } catch {
    return null;
  }
}

/** A conversation token to keep for the next open: the page's first (`loaded`) and any new one after sign-in. */
export function widgetToken(message: WidgetMessage): string | null {
  const token = message.event === "loaded" ? message.config?.authToken : message.data?.widgetAuthToken;
  return message.event === "loaded" || message.event === "setAuthCookie" ? token || null : null;
}

/** The page asks to be closed (its own close button). */
export const widgetCloses = (message: WidgetMessage) =>
  message.event === "closeWindow" || message.event === "closeChat" || message.type === "close-widget";

/**
 * What the page is told once it says `loaded`, in order: who the person is (the server's signed identity) with the
 * facts the support team sees beside the conversation (the workspace's id is the app's word, not verified; the time
 * zone is the device's, for greeting the person by their time of day), then the language and theme. `framed`: the web's iframe, whose page also waits for its settings (`config-set`) before it
 * reads its conversations, and is told it is open.
 */
export function supportChatHello(input: {
  identity: SupportChatIdentity;
  locale: string;
  scheme: "light" | "dark";
  workspaceId: string | null;
  role: string | null;
  appVersion: string;
  framed: boolean;
  timeZone?: string | null;
}): string[] {
  const { identity, scheme, framed, timeZone = browserTimezone() } = input;
  const locale = supportChatLocale(input.locale);
  const attributes = Object.fromEntries(
    Object.entries({
      workspace_id: input.workspaceId,
      role: input.role,
      app_version: input.appVersion,
      timezone: timeZone,
    }).filter(([, v]) => v),
  );
  return [
    ...(framed
      ? [
          widgetMessage("config-set", {
            locale,
            position: "right",
            hideMessageBubble: true,
            showPopoutButton: false,
            showUnreadMessagesDialog: false,
            widgetStyle: "standard",
            darkMode: scheme,
          }),
        ]
      : []),
    widgetMessage("set-user", {
      identifier: identity.identifier,
      // With the user, not as `set-custom-attributes`: that would reach the contact the page made before it knew who.
      user: {
        name: identity.name,
        email: identity.email,
        identifier_hash: identity.identifierHash,
        custom_attributes: attributes,
      },
    }),
    widgetMessage("set-locale", { locale }),
    widgetMessage("set-color-scheme", { darkMode: scheme }),
    ...(framed ? [widgetMessage("toggle-open", { isOpen: true })] : []),
  ];
}

/** The kept token for this person (saved by `supportTokenToSave`), or null for anyone else's or none. */
export function savedSupportToken(saved: string | null, userId: string): string | null {
  try {
    const value = JSON.parse(saved ?? "null") as { userId?: unknown; token?: unknown } | null;
    return value?.userId === userId && typeof value.token === "string" ? value.token : null;
  } catch {
    return null;
  }
}

export const supportTokenToSave = (userId: string, token: string) => JSON.stringify({ userId, token });
