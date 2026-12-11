import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { phoneRail } from "@agenteschat/client/lib/onboarding";
import {
  endOnboarding,
  firstRunReturn,
  isPushedStep,
  isRootPage,
  nextStep,
  ONBOARDING_ROUTE,
  onboardingNow,
  openOnboarding,
  stepHref,
  stepsBetween,
  updateOnboarding,
} from "../../src/features/onboarding/draft";

/*
 * The first run is real navigation (ADR 0162): each step a screen of its own pushed on the native stack, the system's
 * back (its button and the edge swipe) going to the step before, the answers the steps share in a small store. The
 * screens are components the tests can't render: what they wire in, as text.
 */
const ROOT = join(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the first run's steps are screens on the stack", () => {
  test("each step has its own address, and only the phone's steps are pushed", () => {
    expect(stepHref("area")).toBe(`${ONBOARDING_ROUTE}/area`);
    expect(["name", "area", "agent", "plan"].every(isPushedStep)).toBe(true);
    for (const other of ["purpose", "business", "team", "ai", "people", "", undefined, ["agent"]])
      expect({ other, pushed: isPushedStep(other) }).toEqual({ other, pushed: false });
    // The app's start has nothing under it to go back to: only its own param says so.
    expect(isRootPage({ root: "1" })).toBe(true);
    expect(isRootPage({})).toBe(false);
    expect(isRootPage(undefined)).toBe(false);
  });

  test("a visit picked up again has the steps before it under it; Continue pushes the next one", () => {
    const rail = (f: { held: boolean; personal?: boolean }) =>
      phoneRail({
        orgId: "o1",
        standing: f.held ? { state: "hold", reason: "payment" } : undefined,
        billingUrl: null,
        agent: false,
        personal: f.personal ?? false,
      }).steps;
    const team = rail({ held: true });
    expect(team).toEqual(["name", "area", "agent", "plan"]);
    // Left at the agent's step: the work goes over the name, then the agent, so back walks them.
    expect(stepsBetween(team, "name", "agent")).toEqual(["area", "agent"]);
    expect(stepsBetween(team, "name", "plan")).toEqual(["area", "agent", "plan"]);
    // A personal workspace has no name: its first page is the work, the rest over it.
    const personal = rail({ held: true, personal: true });
    expect(personal).toEqual(["area", "agent", "plan"]);
    expect(stepsBetween(personal, "area", "plan")).toEqual(["agent", "plan"]);
    // Nothing to push when it is at its first page, or opens now.
    expect(stepsBetween(team, "name", "name")).toEqual([]);
    expect(stepsBetween(team, "name", "open")).toEqual([]);
    expect(nextStep(team, "name")).toBe("area");
    expect(nextStep(team, "agent")).toBe("plan");
    // No plan to wait for: after the agent, the workspace opens instead of another step.
    expect(nextStep(rail({ held: false }), "agent")).toBeNull();
  });

  test("a sign-in coming back to the first run opens no screen of its own", () => {
    // The mailbox's return has no screen: the browser session hands it to the step, always.
    expect(firstRunReturn("agenteschat://first-run/return?mail=connected&account=a1", false)).toBe(true);
    expect(firstRunReturn("/first-run/return?mail=failed", true)).toBe(true);
    // An app's sign-in is the workspace's screen: swallowed only while a first run is open.
    expect(firstRunReturn("agenteschat://connectors/oauth?state=s&code=c", true)).toBe(true);
    expect(firstRunReturn("agenteschat://connectors/oauth?state=s&code=c", false)).toBe(false);
    // Anything else goes where it goes.
    for (const path of ["agenteschat://chat/c1", "/connectors", "agenteschat://first-run", "/connectors/oauthx"])
      expect({ path, swallowed: firstRunReturn(path, true) }).toEqual({ path, swallowed: false });
  });

  test("the answers live while the flow does: a page ends only its own, and says how it ended", () => {
    const leave = () => {};
    const first = openOnboarding({ another: null, leave });
    updateOnboarding({ name: "Acme", purpose: "team" });
    expect(onboardingNow()).toMatchObject({ id: first.id, name: "Acme", purpose: "team", finishing: false });
    // A flow opened meanwhile (back from one and in again before its page slid away) isn't ended by the old page.
    const second = openOnboarding({ another: "Old", leave: null });
    expect(endOnboarding(first.id)).toBeNull();
    expect(onboardingNow()?.id).toBe(second.id);
    updateOnboarding({ finishing: true });
    expect(endOnboarding(second.id)).toMatchObject({ id: second.id, finishing: true });
    expect(onboardingNow()).toBeNull();
    // Nothing changes once it has ended.
    updateOnboarding({ name: "Late" });
    expect(onboardingNow()).toBeNull();
  });

  test("the flow pushes its steps and never swaps them in place or draws a back of its own", () => {
    const flow = read("src/features/onboarding/OnboardingFlow.tsx");
    for (const fake of ["setPicked", "onBack", "usePreventRemove", "forTeam", 'icon="back"'])
      expect({ fake, found: flow.includes(fake) }).toEqual({ fake, found: false });
    // Continue on each step pushes the next one; a company or team's first question pushes its name.
    expect(flow).toContain("if (next) router.push(stepHref(next));");
    expect(flow).toContain('if (purpose === "team" && !personal) return router.push(stepHref("name"));');
    expect(flow).toContain('if (orgName && !pending) void save(() => advance("name"));');
    // A visit picked up again: its earlier steps pushed in place, each sliding back once it is on screen.
    expect(flow).toContain(
      "for (const later of stepsBetween(steps, firstShown, at)) router.push(stillHref(stepHref(later)));",
    );
    expect(flow).toContain("router.setParams({ [STILL_PARAM]: undefined })");
    // The shared answers are the store's, so a step pushed again finds them.
    expect(flow).not.toMatch(/useState<WorkspaceMode|useState<BusinessType|const \[name, setName\] = useState/);
  });

  test("finishing leaves the whole flow; back from the first page goes where it was opened from", () => {
    const flow = read("src/features/onboarding/OnboardingFlow.tsx");
    // Opening the workspace takes every step down at once, then opens it over where the app starts.
    const open = flow.slice(flow.indexOf("const finish = async ("), flow.indexOf("const open = ("));
    expect(open).toContain("updateOnboarding({ finishing: true });");
    expect(open.indexOf('router.dismissTo("/");')).toBeLessThan(open.indexOf("router.push(chatHref("));
    expect(open).toContain("updateOnboarding({ finishing: false });");
    // The first page ends the answers as it leaves; leaving by back (not by opening) tells where it came from.
    expect(flow).toContain("const ended = endOnboarding(flow.current);");
    expect(flow).toContain("if (ended && !ended.finishing) ended.leave?.();");
    // The app's start: Android's back leaves the app, as on any first screen.
    expect(flow).toContain("BackHandler.exitApp();");
    // A step's address with no first run under way goes back.
    expect(flow).toContain("if (orphan) goBack();");
  });

  test("the root layout pushes the first run over the app, with the system's bar, and takes it down", () => {
    const layout = read("app/_layout.tsx");
    expect(layout).not.toContain("<OnboardingFlow");
    expect(layout).not.toContain("StyleSheet.absoluteFill");
    // Inside the signed-in group: signing out takes the steps down with the app.
    const signedIn = layout.slice(
      layout.indexOf("<Stack.Protected guard={inApp}"),
      layout.indexOf("<Stack.Protected guard={!inApp}"),
    );
    expect(signedIn).toContain('<Stack.Screen name="onboarding/index" options={firstRunOptions} />');
    expect(signedIn).toContain('<Stack.Screen name="onboarding/[step]" options={firstRunOptions} />');
    // The system's back over the sky, none on the app's start.
    expect(layout).toContain("...coverBarOptions,");
    expect(layout).toContain("...(isRootPage(route.params) ? { gestureEnabled: false, headerBackVisible: false");
    expect(layout).toContain("openOnboarding({ another: anotherName, leave: fresh ? newWorkspaceDone : null });");
    expect(layout).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the layout's source
      "router.push(fresh ? ONBOARDING_ROUTE : stillHref(`${ONBOARDING_ROUTE}?${ROOT_PARAM}=1`));",
    );
    // A workspace that opened some other way takes the steps down; the flow's own opening does it itself.
    expect(layout).toMatch(
      /!firstRun && flowId !== null && !finishing && signedIn\) \{\s+endOnboarding\(flowId\);\s+router\.dismissTo\("\/"\);/,
    );
    // The steps are screens under the same accessibility as the app: nothing hides them.
    expect(layout).toContain("const covered = suspendedShown || down !== null || !!accountDeletion;");
    expect(read("app/onboarding/index.tsx")).toContain("<OnboardingPage />");
    expect(read("app/onboarding/[step].tsx")).toContain("<OnboardingPage step={isPushedStep(step) ? step : null} />");
  });
});
