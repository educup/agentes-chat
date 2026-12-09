import { describe, expect, test } from "bun:test";
import {
  readWidgetMessage,
  savedSupportToken,
  supportChatHello,
  supportChatLocale,
  supportChatUrl,
  supportTokenToSave,
  widgetCloses,
  widgetToken,
} from "../src/lib/support-chat";

const CHAT = { url: "https://chat.example.com", websiteToken: "site token" };
const IDENTITY = { identifier: "u_1", identifierHash: "abc123", name: "Ana Souza", email: "ana@example.com" };
const parse = (m: string) => {
  expect(m.startsWith("chatwoot-widget:")).toBe(true);
  return JSON.parse(m.slice("chatwoot-widget:".length));
};

describe("the support chat's contract", () => {
  test("the page's address: token escaped, Chatwoot's locale, the kept conversation only when there is one", () => {
    expect(supportChatUrl(CHAT, "pt-BR")).toBe("https://chat.example.com/widget?website_token=site+token&locale=pt_BR");
    expect(supportChatUrl(CHAT, "zh-Hans", "jwt.x")).toBe(
      "https://chat.example.com/widget?website_token=site+token&locale=zh_CN&cw_conversation=jwt.x",
    );
    expect(supportChatLocale("en")).toBe("en");
  });

  test("framed: settings first, then who it is (signed, with the facts), language, theme, open", () => {
    const sent = supportChatHello({
      identity: IDENTITY,
      locale: "de",
      scheme: "dark",
      workspaceId: "org_1",
      role: "admin",
      appVersion: "2026.12.08.1",
      framed: true,
      timeZone: "America/Sao_Paulo",
    }).map(parse);
    expect(sent.map((m) => m.event)).toEqual([
      "config-set",
      "set-user",
      "set-locale",
      "set-color-scheme",
      "toggle-open",
    ]);
    expect(sent[0]).toMatchObject({ locale: "de", hideMessageBubble: true, darkMode: "dark" });
    expect(sent[1]).toEqual({
      event: "set-user",
      identifier: "u_1",
      user: {
        name: "Ana Souza",
        email: "ana@example.com",
        identifier_hash: "abc123",
        custom_attributes: {
          workspace_id: "org_1",
          role: "admin",
          app_version: "2026.12.08.1",
          timezone: "America/Sao_Paulo",
        },
      },
    });
    expect(sent[4]).toEqual({ event: "toggle-open", isOpen: true });
  });

  test("in a WebView: no frame settings, and facts it doesn't know are left out", () => {
    const sent = supportChatHello({
      identity: IDENTITY,
      locale: "en",
      scheme: "light",
      workspaceId: null,
      role: null,
      appVersion: "1.0.0",
      framed: false,
      timeZone: null,
    }).map(parse);
    expect(sent.map((m) => m.event)).toEqual(["set-user", "set-locale", "set-color-scheme"]);
    expect(sent[0].user.custom_attributes).toEqual({ app_version: "1.0.0" });
  });

  test("the device's time zone goes with the facts unless the caller says otherwise", () => {
    const [user] = supportChatHello({
      identity: IDENTITY,
      locale: "en",
      scheme: "light",
      workspaceId: null,
      role: null,
      appVersion: "1.0.0",
      framed: false,
    })
      .map(parse)
      .filter((m) => m.event === "set-user");
    expect(user.user.custom_attributes.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  test("what the page says: its token, a new one after sign-in, its close; anything else is not ours", () => {
    const loaded = readWidgetMessage('chatwoot-widget:{"event":"loaded","config":{"authToken":"t1"}}');
    expect(loaded && widgetToken(loaded)).toBe("t1");
    const renewed = readWidgetMessage('chatwoot-widget:{"event":"setAuthCookie","data":{"widgetAuthToken":"t2"}}');
    expect(renewed && widgetToken(renewed)).toBe("t2");
    const close = readWidgetMessage('chatwoot-widget:{"type":"close-widget"}');
    expect(close && widgetCloses(close)).toBe(true);
    expect(readWidgetMessage("chatwoot-widget:{broken")).toBeNull();
    expect(readWidgetMessage({ event: "loaded" })).toBeNull();
    expect(readWidgetMessage("other:{}")).toBeNull();
  });

  test("the kept token is the same person's only", () => {
    const saved = supportTokenToSave("u_1", "t1");
    expect(savedSupportToken(saved, "u_1")).toBe("t1");
    expect(savedSupportToken(saved, "u_2")).toBeNull();
    expect(savedSupportToken("not json", "u_1")).toBeNull();
    expect(savedSupportToken(null, "u_1")).toBeNull();
  });
});
