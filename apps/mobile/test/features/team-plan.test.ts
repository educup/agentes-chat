import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { answerAfter, answerPicks, managesTeamAgents, replyChipsOf } from "@agenteschat/client/lib/team-plan";

const src = (f: string) => readFileSync(new URL(`../../src/features/${f}`, import.meta.url), "utf8");

test("a conversation draws the team card and the answers to tap under a right hand's question", () => {
  const row = src("chat/MessageRow.tsx");
  expect(row).toContain("{isAgent && teamProposalOf(meta) ? <TeamCard message={m} /> : null}");
  // The chips only under a message that carries them (they read the conversation's messages to know the answer).
  expect(row).toContain("{isAgent && replyChipsOf(meta) ? <ReplyChips message={m} /> : null}");
  // The card, and the templates' pushed screens it shares its rows with.
  const card = src("right-hand/TeamCard.tsx") + src("right-hand/TeamTemplates.tsx");
  for (const key of [
    "teamPlan.card.create",
    "teamPlan.card.map",
    "rightHand.card.dismiss",
    "teamPlan.card.adjustName",
    "teamPlan.firstTask.open",
    "teamPlan.templates.create",
    "teamPlan.templates.import",
    "teamPlan.templates.scratch",
    "agentActions.undo",
  ])
    expect(card).toContain(`"${key}"`);
  // A team card's changes reach the open conversation.
  expect(src("chat/live.ts")).toContain('case "team.proposal.updated":');
});

test("the team card's agents, the first tasks and the map's agents are MediaRows: no face owning a column", () => {
  const card = src("right-hand/TeamCard.tsx");
  // The team: face, name and role on one line; what it does, its channel and Ajustar under them.
  expect(card).toContain(
    "face={<AgentAvatar agent={fullLook(a.appearance)} size={MEDIA_ROW.card.face} name={a.name} live={false} />}",
  );
  expect(card).toMatch(/name=\{a\.name\}\s*meta=\{a\.role\}\s*>\s*<Text variant="small" tone="ink2">\s*\{a\.line\}/);
  // A first task: the task under the name, Abrir com a tarefa under it.
  expect(card).toMatch(/name=\{f\.name\}\s*>\s*<Text variant="small" tone="ink2">\s*\{f\.task\}/);
  // The map: a list row (24), the routines under the name.
  expect(card).toMatch(/<MediaRow\s+key=\{a\.handle\}\s+size="row"/);
  expect(card).toContain(
    "<AgentAvatar agent={fullLook(a.appearance)} size={MEDIA_ROW.row.face} name={a.name} live={false} />",
  );
  expect(card.match(/<MediaRow/g)).toHaveLength(3);
  // No row of a face beside a column of words is left.
  expect(card).not.toContain("agentHead");
  expect(card).not.toContain("size={28}");
});

test("the chips read their answer from the conversation, as on the web", () => {
  const list = [
    { id: "q", createdAt: "2026-11-04T12:00:00.000Z", author: { type: "agent" as const, id: "lodi" }, body: "?" },
    {
      id: "p",
      createdAt: "2026-11-04T12:01:00.000Z",
      author: { type: "person" as const, id: "me" },
      body: "Bugs · Cobrar",
    },
  ];
  const chips = replyChipsOf({ replyChips: { choices: ["Cobrar", "Bugs", "Vender"], multiple: true, step: 2, of: 3 } });
  expect(chips?.step).toBe(2);
  expect(answerPicks(chips?.choices ?? [], answerAfter(list, "q"))).toEqual(["Cobrar", "Bugs"]);
});

test("a personal workspace's row 1 asks about the person, the areas of life saved as one sentence (ADR 0159)", () => {
  const steps = src("agents/setup/SetupStepScreen.tsx");
  // A team's onboarding asked what it does (ADR 0162): only a personal workspace's first run has this screen.
  expect(steps).toContain('const firstRunScreen = known === "apps" || (known === "about" && isPersonal(org));');
  expect(steps).toContain("return <AboutYouStep typed={text ?? null} />;");
  expect(steps).toContain("LIFE_AREAS.map((area) => (");
  expect(steps).toContain('readAboutYou(t, settings.data?.context || typed || "")');
  expect(steps).toContain("openTemplatesAfterAbout(lifeAreaTemplate(picked) ?? undefined)");
  // On the card, the areas are answers to tap; Save keeps them, "Something else" opens the screen with them.
  const run = src("right-hand/FirstRun.tsx");
  expect(run).toContain('{ context: aboutYouContext(t, picked, "") }');
  expect(run).toContain("onSaved(lifeAreaTemplate(picked))");
});

test("an agent with no channel lives in its DM: no bare #, a block of its own, no map when none has one", () => {
  const card = src("right-hand/TeamCard.tsx");
  // Its channel only when it has one, and never in a personal workspace (ADR 0159).
  expect(card).toContain('const channelOf = (a: TeamAgentDraft) => (personal ? "" : a.channel);');
  expect(card).toContain("{channelOf(a) ? (");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the card's own template, read as source text
  expect(card).toContain("`${channelOf(agent) ? `${agent.name}, #${agent.channel}` : agent.name}: ${routine.name}`");
  // The map keys its blocks by `col.key` (two agents in DMs share no channel) and names a channel only when there is
  // one; with every agent in a DM, there is no map to see.
  expect(card).toContain("<View key={col.key}");
  expect(card).toContain("{col.channel ? (");
  expect(card).toContain("const mapButton = teamInDms(plan) ? null : (");
  // The templates and the card in the workspace's words.
  const templates = src("right-hand/TeamTemplates.tsx");
  for (const key of ["teamPlan.templates.title", "teamPlan.templates.lead"])
    expect(templates).toContain(`modeKey(org, "${key}")`);
  expect(card).toContain('modeKey(org, "teamPlan.map.title")');
  // The rows take the mode as a prop: the onboarding draws them with no workspace open.
  expect(card).toContain('t(personal ? "teamPlan.card.weeklyPersonal" : "teamPlan.card.weekly")');
  // No invitation on a personal workspace's first tasks.
  expect(card).toContain("const people = isPersonal(org) ? [] : card.params.invite;");
});

test("Undo on someone else's team: every agent it made managed, archived ones too, never one taken on trust", () => {
  // The server checks each agent the team made, archived ones too (ADR 0085 addendum of 2026-11-17): one missing from
  // the directory is no longer taken as managed.
  const card = src("right-hand/TeamCard.tsx");
  expect(card).toContain("const former = useFormerAgents(orgId).data;");
  expect(card).toContain(
    "const managesTeam = managesTeamAgents(org, card.created?.agentIds ?? [], dir.agents, former);",
  );
  expect(card).not.toContain("return !a || managesAgent(a);");
  expect(card).toContain('teamUndoable(card, { userId: meId ?? "", admin: managesTeam })');
  const editor = { permissions: ["manage_agents"] };
  const admin = { permissions: ["manage_agents", "administrator"] };
  const here = [{ id: "a-nina", canManage: true }];
  const made = ["a-nina", "a-ivo"];
  // Archived since and out of my reach, or not known at all: not mine to undo, unless I reach every agent.
  expect(managesTeamAgents(editor, made, here, [{ id: "a-ivo", deleted: false, canManage: false }])).toBe(false);
  expect(managesTeamAgents(editor, made, here, [])).toBe(false);
  expect(managesTeamAgents(admin, made, here, [])).toBe(true);
  expect(managesTeamAgents(editor, made, here, [{ id: "a-ivo", deleted: false, canManage: true }])).toBe(true);
});
