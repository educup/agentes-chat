import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCENE_FACES, SCENE_LINES } from "@agenteschat/client/lib/purpose-scene";
import { editShowsBrakes } from "../../src/features/agents/edit";
import { startListParts } from "../../src/features/agents/new-agent";
import { pushedByDefault } from "../main-stack";

// A personal workspace's onboarding drawings and agent screens on the phone (ADR 0159 §2, §3): the web's, the same data.
const ROOT = join(import.meta.dir, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the first question's drawings", () => {
  test("two tiles one over the other (B), each a strip of the web's faces, you as your photo or initial", () => {
    expect(read("src/features/onboarding/steps.tsx")).toContain("<PurposeStrip kind={mode} chosen={on} you={you} />");
    expect(read("src/features/onboarding/OnboardingFlow.tsx")).toContain(
      "const photo = usePersonPhoto(me.data?.user.image);",
    );
    const scene = read("src/features/onboarding/PurposeScene.tsx");
    expect(scene).toContain('from "@agenteschat/client/lib/purpose-scene"');
    expect(scene).toContain('<PersonAvatar key="you" name={you.name} size={FACE} photo={you.photo} />');
    expect(scene).toContain('mode={chosen ? "idle" : "sleep"}');
    // You amid six agents, each joined to you; a chart of five lines under you.
    expect(SCENE_FACES.personal.filter((f) => "look" in f)).toHaveLength(6);
    expect(SCENE_LINES.personal).toHaveLength(6);
    expect(SCENE_LINES.team).toHaveLength(5);
  });
});

describe("a personal workspace's agent", () => {
  test("Advanced is a screen of its own, with the brakes, who it reports to, its rules, repositories and deleting it", () => {
    expect(pushedByDefault("agent-more/[id]")).toBe(true);
    const more = read("src/features/agents/AgentMoreScreen.tsx");
    for (const piece of [
      "<BrakesSection",
      "<ReportsToSection",
      "<AlwaysApproved",
      "<MergeReposSection",
      "openAgentDelete",
    ])
      expect(more).toContain(piece);
  });

  test("its edit screen and its access leave those for Advanced, with a row to it", () => {
    const edit = read("src/features/agents/AgentEditScreen.tsx");
    // Its brakes and who it reports to move to Advanced in a personal workspace (and a personal agent has neither).
    expect(editShowsBrakes(true, false)).toBe(false);
    expect(editShowsBrakes(false, false)).toBe(true);
    expect(editShowsBrakes(false, true)).toBe(false);
    // The screen shows them only where `editShowsBrakes` says, with the workspace's mode and the agent's scope.
    expect(edit).toMatch(
      /\{!agent\.external && editShowsBrakes\(personal, personalAgent\) \? \(\s*<>\s*<BrakesSection agent=\{agent\} \/>\s*<ReportsToSection agentId=\{id\} \/>/,
    );
    expect(edit).toContain("const { personal, others } = usePersonalView();");
    expect(edit).toMatch(/const personalAgent = isPersonalAgent\(/);
    expect(edit.match(/<BrakesSection /g)).toHaveLength(1);
    expect(edit).toContain("{admin && !rightHand && !personal ? (");
    expect(edit).toContain("onPress={() => openAgentMore(id)}");
    const profile = read("src/features/agents/AgentProfileScreen.tsx");
    expect(profile).toContain("const personal = isPersonal(org);");
    expect(profile).toContain("onPress={() => openAgentMore(id)}");
  });

  test("creating one by hand starts from the right hand's personal agents, not a company's roles", () => {
    const create = read("src/features/agents/NewAgentScreen.tsx");
    // A personal workspace lists its own starters, never a company's roles, whatever the server offers.
    for (const served of [false, true])
      expect(startListParts({ personalWorkspace: true, served, createsAgents: true })).toMatchObject({
        starters: true,
        roles: false,
        forMe: false,
      });
    expect(startListParts({ personalWorkspace: false, served: false, createsAgents: true })).toMatchObject({
      starters: false,
      roles: true,
    });
    // The screen lists exactly what `startListParts` says, from the workspace's mode, the server and the person.
    expect(create).toMatch(
      /const parts = startListParts\(\{\s*personalWorkspace: personal,\s*served: usePersonalAgentsServed\(\),\s*createsAgents: can\(org, "create_agents"\),\s*\}\);/,
    );
    expect(create).toContain("{parts.forMe ? (");
    expect(create).toContain("{parts.starters ? (");
    expect(create).toContain("{(parts.roles ? ROLE_GROUPS : []).map((group) => (");
    expect(create).not.toMatch(/\{\(personal \? \[\] : ROLE_GROUPS\)/);
    expect(create).toContain("{PERSONAL_STARTERS.map((s) => (");
    expect(create).toContain("onPress={() => open(s.id)}");
  });
});
