import { describe, expect, test } from "bun:test";
import { resources } from "@agenteschat/i18n";
import i18next from "i18next";
import type { Artifact, ArtifactAuthor } from "../src/api/types";
import { whoSees } from "../src/lib/drive";

const translate = (lng: string) => {
  const instance = i18next.createInstance();
  void instance.init({ lng, fallbackLng: "en", resources, initAsync: false, interpolation: { escapeValue: false } });
  return instance.t;
};
const pt = translate("pt-BR");
const en = translate("en");

const ME = "u-me";
const ada: ArtifactAuthor = { type: "agent", id: "a-ada" };
const bento: ArtifactAuthor = { type: "person", id: "u-bento" };
const names: Record<string, string> = { "a-ada": "Ada", "u-bento": "Bento" };
const nameOf = (who: ArtifactAuthor) => names[who.id] ?? "?";

const file = (over: Partial<Pick<Artifact, "audience" | "sharing" | "createdBy">>) => ({
  audience: { kind: "dm" as const, with: ada },
  sharing: { mode: "conversation" as const, userIds: [], roleIds: [] },
  createdBy: ada,
  ...over,
});

describe("who sees a private file, in the words its card says it with", () => {
  test("a DM's, a private channel's, one between others, one of my own Drive, one shared further", () => {
    const said = (t: typeof pt) => [
      whoSees(t, file({}), nameOf, ME),
      whoSees(t, file({ audience: { kind: "channel", name: "vendas", private: true } }), nameOf, ME),
      whoSees(t, file({ audience: { kind: "dm", with: null, between: [ada, bento] } }), nameOf, ME),
      whoSees(t, file({ audience: { kind: "workspace" }, createdBy: { type: "person", id: ME } }), nameOf, ME),
      whoSees(t, file({ audience: { kind: "workspace" }, createdBy: bento }), nameOf, ME),
      whoSees(t, file({ sharing: { mode: "people", userIds: ["u-x", "u-y"], roleIds: [] } }), nameOf, ME),
    ];
    // A file of the Drive itself: its maker and the administrators, who always see it.
    expect(said(pt)).toEqual([
      "Só você e Ada",
      "Membros de #vendas",
      "Só Ada e Bento",
      "Só você e administradores",
      "Só Bento e administradores",
      "Compartilhado com mais 2",
    ]);
    expect(said(en)).toEqual([
      "Only you and Ada",
      "Members of #vendas",
      "Only Ada and Bento",
      "Only you and admins",
      "Only Bento and admins",
      "Shared with 2 more",
    ]);
  });

  test("nothing for what the whole workspace sees", () => {
    expect(whoSees(pt, file({ audience: { kind: "channel", name: "geral", private: false } }), nameOf, ME)).toBeNull();
    expect(whoSees(pt, file({ sharing: { mode: "everyone", userIds: [], roleIds: [] } }), nameOf, ME)).toBeNull();
    expect(whoSees(pt, file({ audience: { kind: "workspace" }, sharing: undefined }), nameOf, ME)).toBeNull();
  });
});
