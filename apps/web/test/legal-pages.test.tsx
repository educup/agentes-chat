import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { legalDocument } from "@agenteschat/i18n/legal";
import { cleanup } from "@testing-library/react";
import { LegalPage } from "@/pages/LegalPage";
import { createFakeApi, seedState } from "./fake-api";
import { renderApp, renderPage, screen } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const SOURCE = "https://github.com/educup/agentes-chat/tree/example-revision";
const signedOut = () => createFakeApi(seedState({ me: null }));
const OWN = { termsUrl: "https://example.com/terms", privacyUrl: "https://example.com/privacy" };
/** A server that isn't EducUp Chat's, with these legal links of its own. */
const ownServer = (authConfig: Partial<typeof OWN> = {}) =>
  createFakeApi(
    seedState({ me: null, instance: { cloud: false, url: "https://chat.example.com", sourceUrl: SOURCE }, authConfig }),
  );
/** agentes.chat Cloud, with the legal links its servers set by default: on another address than this browser's. */
const cloud = () =>
  createFakeApi(
    seedState({
      me: null,
      authConfig: { termsUrl: "https://app.agentes.chat/terms", privacyUrl: "https://app.agentes.chat/privacy" },
    }),
  );

test("the tab reads a legal page's title while it shows, and what it read before once it's left", async () => {
  document.title = "EducUp Chat";
  await renderPage(<LegalPage kind="terms" />, { api: signedOut() });
  expect(document.title).toBe(`${legalDocument("terms", "en").title} · EducUp Chat`);
  cleanup();
  expect(document.title).toBe("EducUp Chat");
});

test("sign-in offers the source of the deployed server before signing in", async () => {
  await renderApp("/login", { api: ownServer() });
  const link = screen().getByRole("link", { name: "Código-fonte" });
  expect(link.getAttribute("href")).toBe(SOURCE);
  expect(link.getAttribute("rel")).toContain("noreferrer");
});

describe("the Terms and the Privacy Policy", () => {
  test("agentes.chat Cloud's, where the server says it is the Cloud, whatever the browser's address", async () => {
    expect(window.location.origin).toBe("http://localhost:3000");
    const replace = spyOn(window.location, "replace").mockImplementation(() => {});
    try {
      for (const kind of ["terms", "privacy"] as const) {
        await renderApp(`/${kind}`, { api: cloud() });
        expect(screen().getByRole("heading", { level: 1, name: legalDocument(kind, "en").title })).toBeTruthy();
        cleanup();
      }
      const { router } = await renderApp("/termos", { api: cloud() });
      expect(router.state.location.pathname).toBe("/terms");
      expect(screen().getByRole("heading", { level: 1, name: legalDocument("terms", "en").title })).toBeTruthy();
      expect(replace).not.toHaveBeenCalled();
    } finally {
      replace.mockRestore();
    }
  });

  test("any other server sends each to its own page, and shows none of the Cloud's", async () => {
    const replace = spyOn(window.location, "replace").mockImplementation(() => {});
    try {
      await renderApp("/terms", { api: ownServer(OWN) });
      expect(replace.mock.calls.map(([url]) => String(url))).toEqual([OWN.termsUrl]);
      expect(screen().queryByRole("heading", { level: 1 })).toBeNull();
      cleanup();
      await renderApp("/privacidade", { api: ownServer(OWN) });
      expect(replace.mock.calls.map(([url]) => String(url))).toEqual([OWN.termsUrl, OWN.privacyUrl]);
      expect(screen().queryByRole("heading", { level: 1 })).toBeNull();
    } finally {
      replace.mockRestore();
    }
  });

  test("without a page of its own it says so, and where to ask", async () => {
    const replace = spyOn(window.location, "replace").mockImplementation(() => {});
    try {
      await renderApp("/terms", { api: ownServer({ privacyUrl: OWN.privacyUrl }) });
      expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Este servidor não tem página de termos");
      expect(screen().getByText("Precisa de ajuda? Fale com quem cuida deste servidor.")).toBeTruthy();
      expect(screen().getByRole("link", { name: "Código-fonte" }).getAttribute("href")).toBe(SOURCE);
      cleanup();
      await renderApp("/privacy", { api: ownServer({ termsUrl: OWN.termsUrl }) });
      expect(screen().getByRole("heading", { level: 1 }).textContent).toBe(
        "Este servidor não tem página de privacidade",
      );
      cleanup();
      // An address of this same server would only come back here.
      await renderApp("/terms", { api: ownServer({ termsUrl: "http://localhost:3000/terms" }) });
      expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Este servidor não tem página de termos");
      expect(replace).not.toHaveBeenCalled();
    } finally {
      replace.mockRestore();
    }
  });
});
