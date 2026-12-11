import type { Expression } from "@agenteschat/ui/agent/engine";
import type { PushedStep, SignInStep } from "./sign-in-flow";

/*
 * The sign-in on one screen: the first screen's ways in, then the e-mail, then the password (an account that has one)
 * or the name and a new password (a new account), each coming in where the one before was, with the keyboard up from
 * the e-mail on. The rarer answers (an account that signs in with a provider, one with no password, sign-up closed, a
 * forgotten password) are screens of their own pushed over it (`SignInSteps.tsx`). Pure: what the screen decides.
 */

/** Where the sign-in's screen stands. */
export type SignInStage = "cover" | "email" | "password" | "name";

/** Entrar, or Criar conta: the same steps, its own words on the e-mail. */
export type SignInMode = "in" | "up";

/** The stage the screen opens on: the first screen's ways in, or the e-mail when it came for one ("Criar conta", a link). */
export const firstStage = (start: "cover" | SignInMode): SignInStage => (start === "cover" ? "cover" : "email");

/** Where the e-mail's answer goes: the password or the name come in on this screen; any other step is pushed. */
export const stageAfterLookUp = (step: SignInStep): { stage: "password" | "name" } | { push: PushedStep } =>
  step === "password" || step === "name" ? { stage: step } : { push: step };

/**
 * Where back goes from a stage: the e-mail from the password or the name; the first screen from the e-mail, where this
 * screen has it (`cover`: no screen under it, such as an invitation's, that the system's back returns to). Null: the
 * system's back, or none.
 */
export function stageBack(stage: SignInStage, cover: boolean): SignInStage | null {
  if (stage === "password" || stage === "name") return "email";
  if (stage === "email" && cover) return "cover";
  return null;
}

/**
 * The bar's server button ("agentes.chat", or a team's own server): before an address is answered for, on the sign-in
 * of its own (`cover`), not over an invitation's screen, whose server is the invitation's.
 */
export const serverMenuOn = (stage: SignInStage, cover: boolean) => cover && (stage === "cover" || stage === "email");

/** The question each stage asks, by its words' keys: the first screen's, the e-mail's (Entrar or Criar conta). */
export function stageWords(stage: "cover" | "email", mode: SignInMode) {
  if (stage === "cover") return { title: "mobile.auth.cover.title", lead: "mobile.auth.cover.lead" } as const;
  return mode === "up"
    ? ({ title: "mobile.auth.flow.emailUp", lead: "mobile.auth.flow.emailUpLead" } as const)
    : ({ title: "mobile.auth.flow.email", lead: "mobile.auth.flow.emailLead" } as const);
}

/**
 * How the team takes part: they look down at the field an address or a name goes in; over a password the middle one's
 * face (`face`: eyes shut while it is hidden, a wink when it's shown) and a frown at a wrong one.
 */
export function teamLook(stage: SignInStage, face: Expression | undefined, wrong: boolean) {
  if (wrong) return { expression: "cross" as const, gaze: undefined };
  if (face) return { expression: face, gaze: undefined };
  return { expression: undefined, gaze: stage === "email" || stage === "name" ? ("down" as const) : undefined };
}

/** The team's size with the keyboard up, as a share of the first screen's: the steps' own (96 of 112). */
export const TEAM_UP_SCALE = 96 / 112;
