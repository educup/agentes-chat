import { describe, expect, test } from "bun:test";
import type { SignInOptions } from "@agenteschat/client";
import { lookUpStep } from "../../src/features/auth/human-check";
import {
  firstStage,
  serverMenuOn,
  stageAfterLookUp,
  stageBack,
  stageWords,
  TEAM_UP_SCALE,
  teamLook,
} from "../../src/features/auth/sign-in-stages";

/* The sign-in on one screen: which stage comes in where, where back goes, and what the team does on each. */

describe("the sign-in's stages", () => {
  test("it opens on the first screen, or on the e-mail when it came for one", () => {
    expect([firstStage("cover"), firstStage("in"), firstStage("up")]).toEqual(["cover", "email", "email"]);
  });

  test("the e-mail's answer: the password and the name come in on this screen, any other step is pushed", () => {
    expect(stageAfterLookUp("password")).toEqual({ stage: "password" });
    expect(stageAfterLookUp("name")).toEqual({ stage: "name" });
    for (const step of ["social", "noPassword", "emailCode", "closed", "expired", "forgot"] as const)
      expect(stageAfterLookUp(step)).toEqual({ push: step });
  });

  test("a new e-mail goes to the name on every server, the Cloud's included", () => {
    const found: SignInOptions = { account: false, password: false, providers: [], canSignUp: true };
    expect(stageAfterLookUp(lookUpStep(found, true))).toEqual({ stage: "name" });
  });

  test("back goes one stage at a time, and to the first screen only where this screen has it", () => {
    expect(stageBack("password", true)).toBe("email");
    expect(stageBack("name", false)).toBe("email");
    expect(stageBack("email", true)).toBe("cover");
    // Over an invitation's screen: the system's back returns there.
    expect(stageBack("email", false)).toBeNull();
    expect(stageBack("cover", true)).toBeNull();
  });

  test("the server's button only before an address is answered for, and never over another screen", () => {
    expect([serverMenuOn("cover", true), serverMenuOn("email", true)]).toEqual([true, true]);
    expect([serverMenuOn("password", true), serverMenuOn("name", true)]).toEqual([false, false]);
    expect(serverMenuOn("email", false)).toBe(false);
  });

  test("Entrar and Criar conta ask for the e-mail in their own words", () => {
    expect(stageWords("cover", "in")).toEqual({ title: "mobile.auth.cover.title", lead: "mobile.auth.cover.lead" });
    expect(stageWords("email", "in").title).toBe("mobile.auth.flow.email");
    expect(stageWords("email", "up")).toEqual({
      title: "mobile.auth.flow.emailUp",
      lead: "mobile.auth.flow.emailUpLead",
    });
  });

  test("the team looks down at a field, shuts its eyes over a password and frowns at a wrong one", () => {
    expect(teamLook("cover", undefined, false)).toEqual({ expression: undefined, gaze: undefined });
    expect(teamLook("email", undefined, false).gaze).toBe("down");
    expect(teamLook("name", undefined, false).gaze).toBe("down");
    expect(teamLook("password", "closed", false)).toEqual({ expression: "closed", gaze: undefined });
    expect(teamLook("password", "wink", false).expression).toBe("wink");
    expect(teamLook("password", "closed", true).expression).toBe("cross");
    // With the keyboard up it stands at the steps' size, smaller than on the first screen.
    expect(TEAM_UP_SCALE).toBeGreaterThan(0.8);
    expect(TEAM_UP_SCALE).toBeLessThan(1);
  });
});
