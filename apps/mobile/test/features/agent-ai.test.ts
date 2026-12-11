import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentBrain, Credential, MachineAccount, PlanUsage } from "@agenteschat/client";
import { newAgentStart } from "@agenteschat/client/lib/agent-setup";
import { accountTitle, ownSignInTitle } from "@agenteschat/client/lib/ai-accounts";
import { setupPlanQuestion } from "@agenteschat/client/lib/audience";
import { effortLevelsFor } from "@agenteschat/client/lib/brain-advanced";
import { CURSOR_KEY_PLAN, geminiPersonal, planOf, planReplies, signInKey } from "@agenteschat/client/lib/plans";
import { markOf } from "@agenteschat/ui/brand/marks";
import type { TFunction } from "i18next";
import {
  accountInput,
  accountKindOf,
  accountRow,
  accountRowAct,
  accountSaved,
  advancedResetInput,
  agentAccounts,
  agentChain,
  agentEffortModel,
  chosenAi,
  existingNotes,
  existingRows,
  flowStep,
  haveLayout,
  modelInput,
  modelRows,
  modelSections,
  newAgentAi,
  newAgentChoice,
  orderMoves,
  ownAccountRows,
  pickedAi,
  setupWords,
  takenFrom,
  thinkingUsage,
} from "../../src/features/ai/logic";
import { translator } from "./fixtures";

const usage = (used: number): PlanUsage => ({
  windows: [{ kind: "five_hour", usedPercent: used }],
  source: "turn",
  at: "2026-10-27T12:00:00.000Z",
});

const account = (id: string, over: Partial<MachineAccount> = {}): MachineAccount => ({
  id,
  kind: "claude_code",
  label: id,
  email: null,
  plan: "max",
  status: "active",
  ownerId: "u1",
  ownerName: "Walter Nogueira",
  mine: true,
  usedBy: [],
  usage: null,
  provider: null,
  keyHint: null,
  ...over,
});

type View = Pick<AgentBrain, "accounts" | "account" | "ownSignIn" | "ownUsage">;

describe("the agent's AI", () => {
  test("only a plan brain has accounts to pick", () => {
    expect(accountKindOf("claude_code")).toBe("claude_code");
    expect(accountKindOf("codex")).toBe("codex");
    expect(accountKindOf("model")).toBeNull();
    expect(accountKindOf(undefined)).toBeNull();
  });

  test("its page lists its owner's accounts of that kind, to an admin too, and someone else's only while it's this agent's", () => {
    const view: View = {
      account: "theirs-now",
      ownSignIn: false,
      ownUsage: {},
      accounts: [
        account("mine"),
        account("codex", { kind: "codex" }),
        account("theirs", { mine: false, ownerId: "u2" }),
        account("theirs-now", { mine: false, ownerId: "u2" }),
      ],
    };
    const owner = { ...view, canUsePlans: true };
    expect(agentAccounts(owner, "claude_code", "u1").map((a) => a.id)).toEqual(["mine", "theirs-now"]);
    expect(agentAccounts(owner, "codex", "u1").map((a) => a.id)).toEqual(["codex"]);
    // An admin of u1's agent: u1's, never their own.
    const admin = { ...view, account: null, canUsePlans: false };
    expect(agentAccounts(admin, "claude_code", "u1").map((a) => a.id)).toEqual(["mine"]);
  });

  test("who may use other people's plans sees a teammate's too, never one another agent has (ADR 0059 §3)", async () => {
    const t = await translator("pt-BR");
    const view = {
      account: null,
      ownSignIn: false,
      ownUsage: {},
      canUsePlans: false,
      canUseOthersPlans: true,
      accounts: [
        account("owners"),
        account("bias", { mine: false, ownerId: "u2", ownerName: "Bia" }),
        account("busy", { mine: false, ownerId: "u3", usedBy: ["Theo"] }),
        account("all", { mine: false, ownerId: "u3", usedBy: ["Theo"], shared: true }),
        account("out", { mine: false, ownerId: "u3", status: "signed_out" }),
      ],
    };
    expect(agentAccounts(view, "claude_code", "u1", "Ada").map((a) => a.id)).toEqual(["owners", "bias", "all"]);
    expect(agentAccounts({ ...view, canUseOthersPlans: false }, "claude_code", "u1", "Ada").map((a) => a.id)).toEqual([
      "owners",
    ]);
    // Connect an AI's first rows: Bia's in one tap, its plan in its title and whose it is under it; the two only their
    // owner can give leave the list, one line under that person's group.
    const rows = existingRows(t, view, [], "Ada", "pt-BR").map((r) => [
      r.row.kind === "key" ? "key" : r.row.act,
      r.label,
      r.sub,
    ]);
    expect(rows).toContainEqual(["use", "bias · Max", "De Bia"]);
    expect(rows.filter(([act]) => act === "locked")).toHaveLength(0);
    expect(existingNotes(t, view, [])).toEqual([
      { key: "owner:u3", text: "Mais 2 contas de Walter que só Walter pode dar." },
    ]);
  });

  test("the usage shown is its account's, or the computer's own sign-in's only where that thinks for it", () => {
    const base: View = { account: "a1", ownSignIn: true, ownUsage: { claude_code: usage(40) }, accounts: [] };
    expect(thinkingUsage({ ...base, accounts: [account("a1", { usage: usage(90) })] }, "claude_code")).toEqual(
      usage(90),
    );
    expect(thinkingUsage({ ...base, accounts: [account("a1")] }, "claude_code")).toBeUndefined();
    expect(thinkingUsage({ ...base, account: null }, "claude_code")).toEqual(usage(40));
    expect(thinkingUsage({ ...base, account: null, ownSignIn: false }, "claude_code")).toBeUndefined();
    expect(thinkingUsage({ ...base, account: null }, "codex")).toBeUndefined();
  });

  test("picking an account another agent thinks with takes it from that one, unless it is for all of them", () => {
    expect(takenFrom(account("a", { usedBy: ["Infra"] }), "Dev")).toEqual(["Infra"]);
    expect(takenFrom(account("a", { usedBy: ["Dev"] }), "Dev")).toEqual([]);
    expect(takenFrom(account("a", { usedBy: ["Infra"], shared: true }), "Dev")).toEqual([]);
  });

  test("the line under Atende outras pessoas follows the switch: its key by state, for one agent or all of them", () => {
    const keyOf = ((key: string) => key) as unknown as TFunction;
    const line = (on: boolean, agent: string | null) => planReplies(keyOf, { on, agent, brain: "claude_code" }).line;
    expect([line(false, "Ada"), line(true, "Ada"), line(false, null), line(true, null)]).toEqual([
      "aiAccounts.share.line.off",
      "aiAccounts.share.line.on",
      "aiAccounts.share.line.offAll",
      "aiAccounts.share.line.onAll",
    ]);
  });

  test("its words: whom the agent answers in each state and on which plan, the plan's terms behind the ⓘ", async () => {
    const en = await translator("en");
    const pt = await translator("pt-BR");
    const says = (t: TFunction, on: boolean, over: Partial<Parameters<typeof planReplies>[1]> = {}) =>
      planReplies(t, { on, agent: "Ada", brain: "claude_code", plan: "max", ...over });
    expect(says(en, false)).toEqual({
      line: "Ada answers only you, on your Claude plan.",
      about: "About the plan's terms",
      text: "Claude plans are for personal use. Letting other people use yours is a gray area in Claude's terms.",
    });
    expect(says(en, true).line).toBe("Ada answers anyone who can talk to her, on your Claude plan.");
    expect(says(pt, false)).toEqual({
      line: "A Ada só atende você, pelo seu plano do Claude.",
      about: "Sobre os termos do plano",
      text: "Os planos do Claude são para uso pessoal. Deixar outras pessoas usarem o seu é uma zona cinzenta nos termos do Claude.",
    });
    expect(says(pt, true).line).toBe("A Ada atende quem pode falar com ela, pelo seu plano do Claude.");
    // A Grok plan (ADR 0142): the same note, in Grok's name.
    expect(says(en, false, { brain: "grok", plan: null })).toEqual({
      line: "Ada answers only you, on your Grok plan.",
      about: "About the plan's terms",
      text: "Grok plans are for personal use. Letting other people use yours is a gray area in Grok's terms.",
    });
    expect(says(pt, false, { brain: "grok", plan: null }).text).toBe(
      "Os planos do Grok são para uso pessoal. Deixar outras pessoas usarem o seu é uma zona cinzenta nos termos do Grok.",
    );
    // A Gemini Enterprise seat (ADR 0143): a seat's usual words; a personal plan has Google's warning, said plainly.
    expect(says(en, false, { brain: "antigravity", plan: "enterprise" }).line).toBe(
      "Ada answers only you, on your Gemini seat.",
    );
    expect(pt("connectAi.plan.gemini.warning")).toBe(
      "O Google diz que usar um plano pessoal do Gemini dentro de outros apps pode suspender a conta. Para não correr esse risco, use uma chave de API do Gemini ou o Gemini Enterprise.",
    );
    expect(geminiPersonal({ provider: "enterprise" })).toBe(false);
    expect(geminiPersonal(undefined)).toBe(true);
    expect(says(pt, true, { agent: "Theo" }).line).toBe(
      "O Theo atende quem pode falar com ele, pelo seu plano do Claude.",
    );
    // Every agent of a plan's panel.
    expect([false, true].map((on) => says(en, on, { agent: null }).line)).toEqual([
      "They answer only you, on your Claude plan.",
      "They answer anyone who can talk to them, on your Claude plan.",
    ]);
    expect([false, true].map((on) => says(pt, on, { agent: null }).line)).toEqual([
      "Só atendem você, pelo seu plano do Claude.",
      "Atendem quem pode falar com eles, pelo seu plano do Claude.",
    ]);
    // ChatGPT's plan, a seat, a coding plan by its name in its maker's words.
    expect(says(en, false, { brain: "codex", plan: null }).line).toBe("Ada answers only you, on your ChatGPT plan.");
    expect(says(en, false, { plan: "Team" })).toMatchObject({
      line: "Ada answers only you, on your Claude seat.",
      text: "Each Claude seat is for one person. Letting other people use yours is a gray area in Claude's terms.",
    });
    expect(says(pt, false, { plan: "team" }).line).toBe("A Ada só atende você, pelo seu assento do Claude.");
    const glm = planOf("zai");
    expect(says(en, true, { coding: glm })).toMatchObject({
      line: "Ada answers anyone who can talk to her, on your GLM Coding plan.",
      text: "Z.ai says the plan is for its subscriber only. Letting other people use yours is a gray area in Z.ai's terms.",
    });
    expect(says(pt, false, { coding: glm }).line).toBe("A Ada só atende você, pelo seu plano GLM Coding.");
    // The phone's header over it.
    expect([en("mobile.ai.audience", { context: "female" }), pt("mobile.ai.audience", { context: "female" })]).toEqual([
      "Who she answers",
      "Quem ela atende",
    ]);
  });

  test("the new agent's AI step: Conectar uma IA opens the same sheet as Settings, for the agent being made", async () => {
    // The screens are components the tests can't render: what they wire in, as text.
    const read = (path: string) => Bun.file(new URL(`../../src/features/${path}`, import.meta.url).pathname).text();
    const [screen, sheet] = await Promise.all([read("agents/NewAgentScreen.tsx"), read("ai/ConnectAi.tsx")]);
    expect(screen).toContain('label={t("aiAccounts.page.connect")}');
    expect(screen).toContain('openConnectAi({ forNew: "1" });');
    // The plan it connects is what the agent thinks with once it shows up, over a pick made before; nothing new keeps it.
    expect(screen).toContain("newPlanAccountOption(brainOptions, optionsBefore)");
    expect(screen).toContain("const pick = connectedHere ? null : aiPick;");
    // For the agents I create: none of mine is offered, so a plan signs in for the new one.
    expect(sheet).toMatch(/ask\.forNew === "1" \|\| more\s*\? \[\]/);
    expect(sheet).toContain("queryKey: keys.brainMachines(orgId)");
  });

  test("Conectar uma IA opens under the team's scene, and a new agent's app shows its account under its name", async () => {
    const read = (path: string) => Bun.file(new URL(`../../src/features/${path}`, import.meta.url).pathname).text();
    const [sheet, scene, screen] = await Promise.all([
      read("ai/ConnectAi.tsx"),
      read("ai/ConnectScene.tsx"),
      read("agents/NewAgentScreen.tsx"),
    ]);
    // Over the first page only: the steps after it keep the screen for their own fields.
    expect(sheet).toContain('const home = view.page === "home" && !done;');
    expect(sheet.indexOf("<ConnectScene ")).toBeGreaterThan(sheet.indexOf("  if (home)\n"));
    expect(sheet.match(/<ConnectScene /g)).toHaveLength(1);
    // Decoration, as every sky is: asleep until an AI is there, hidden from screen readers.
    expect(scene).toContain('accessibilityElementsHidden importantForAccessibility="no-hide-descendants"');
    expect(scene).toContain('mode="sleep"');
    expect(scene).toContain("sceneTeam(agents, lead).slice(0, 2)");
    // No team yet: no trail ending in the air beside the computer.
    expect(scene).toContain("{team.length > 0 ? trail : null}");
    expect(screen).toContain("{...(i.account ? { sub: i.account } : {})}");
  });

  test("Uso lists no plan accounts, so it holds no plan card to say a hold on: AI accounts does", async () => {
    // The screens are components the tests can't render: what they wire in, as text.
    const read = (path: string) => Bun.file(new URL(`../../src/features/${path}`, import.meta.url).pathname).text();
    const [usage, accounts] = await Promise.all([read("usage/UsageScreen.tsx"), read("ai/AiAccountsScreen.tsx")]);
    expect(usage).not.toContain("<PlanHoldNote");
    expect(usage).not.toContain('place="ai"');
    expect(accounts).toContain("<PlanHoldNote");
  });

  test("the agent's AI and a plan's page draw the same switch, line and ⓘ, and nothing asks to accept the terms", async () => {
    // The screens are components the tests can't render: what they wire in, as text.
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    // The agent's switch is in its advanced settings (ADR 0086).
    const [screen, connect, parts] = await Promise.all([
      read("AgentAdvancedScreen.tsx"),
      read("ConnectAiSteps.tsx"),
      read("parts.tsx"),
    ]);
    for (const source of [screen, connect]) {
      expect(source).toMatch(/import \{[^}]*\bPlanReplies\b[^}]*\} from "\.\/parts"/);
      expect(source).toContain("<PlanReplies");
      expect(source).not.toMatch(/acceptPlanTerms|share\.title|share\.accept|connectAi\.onlyYou|own\.note/);
    }
    // One switch, its line under it saying what its state does, with the ⓘ, the plan's words behind it.
    expect(parts).toContain('label={t("aiAccounts.share.switch")}');
    expect(parts).toContain("planReplies(t, { on, agent, owner, brain, plan, coding })");
    expect(parts).toMatch(
      /<InfoHint\s+name=\{t\("common\.about", \{ label: t\("aiAccounts\.share\.terms\.about"\) \}\)\}\s+text=\{says\.text\}[^>]*>\s*<Text[^>]*>\s*\{says\.line\}/,
    );
    // The line names the agent.
    expect(screen).toMatch(/<PlanReplies\s+agent=\{name\}/);
    expect(connect).toMatch(/<PlanReplies\s+agent=\{done\?\.agent \?\? agent\?\.name \?\? ""\}/);
    // An admin who isn't the plan's owner gets the same switch, its line naming whose plan it is.
    expect(screen).toContain("owner={view.canUsePlans ? undefined : ownerFirst}");
    expect(screen).not.toContain("PlanRepliesOf");
    // On a plan's page: under its steps or the account cards, and on the page that says it's done.
    expect(connect).toContain("{steps || ownable ? repliesRow : null}");
    expect(connect).toContain("<View style={styles.doneReplies}>{repliesRow}</View>");
    // Both say the plan of what the agent thinks with, the computer's own sign-in's included (`signInPlan`).
    expect(screen).toContain("plan={signInPlan(view, row, kind)}");
    expect(connect).toContain("signInPlan(view, gates.row, kind)");
    expect(connect).toContain("plan={replies.plan}");
  });

  test("Claude's sign-in asks for no address: Claude's page picks the account, an account already there is offered", async () => {
    // The flow is a component the tests can't render: what it wires in, as text.
    const flow = await Bun.file(new URL("../../src/features/ai/AddAccount.tsx", import.meta.url).pathname).text();
    expect(flow).not.toMatch(/TextInput|emailAddress|aiAccounts\.add\.email/);
    // The hint (the account's own email, signing in again) goes through the shared start the client tests pin.
    expect(flow).toMatch(/beginLogin\(\s*\(input\) => api\.machines\.beginAccountLogin\(/);
    expect(flow).toMatch(/\{\s*again,\s*provider,\s*hint,\s*\}/);
    expect(flow).toContain("freeDuplicate(result)");
    expect(flow).toContain('t("connectAi.useAnyway"');
    // "Usar" only where an agent is in view (`onUse`); signing in again as someone else says both addresses.
    expect(flow).toContain("onPress={() => onUse(reuse)}");
    expect(flow).toContain("const otherEmail = other?.email ?? (hint ? result?.signedInAs : undefined);");
    expect(flow).toMatch(/otherEmail\s*\?\s*t\(`connectAi\.otherAccount\.\$\{kind\}`/);
    // A new login that comes back as another account than its hint never thinks by itself: Usar or Tentar de novo.
    expect(flow).toMatch(/if \(otherThanHint\(hint, result\.account\)\) setOther\(result\.account\);\s+else onAdded/);
    expect(flow).toContain("onPress={() => onAdded(other)}");
    expect(flow).toMatch(/if \(other && !again\) void api\.machines\.removeAccount\(orgId, machineId, other\.id\)/);
    // Signing in again as an account nobody has here: Usar keeps it for the account's agents, pending while it goes.
    expect(flow).toContain("const keepAs = keptSignIn(again, result);");
    expect(flow).toContain("api.machines.keepSignedInAccount(orgId, machineId, again, email)");
    expect(flow).toMatch(/loading=\{keeping\}\s+disabled=\{keeping\}\s+onPress=\{\(\) => void keep\(keepAs\)\}/);
    const t = await translator("pt-BR");
    expect(t("agentPage.work.brain.add.duplicate.claude_code", { account: "ana@acme.com" })).toBe(
      "O Claude entrou como ana@acme.com, uma conta que você já conectou. Para usar outra, saia na página do Claude e tente de novo.",
    );
    expect(t("connectAi.otherAccount.claude_code", { email: "walt@gmail.com", account: "walt@acme.com" })).toBe(
      "O Claude entrou como walt@gmail.com, não como walt@acme.com. Saia na página do Claude e tente de novo.",
    );
    expect(t("connectAi.own.one", { context: "female", name: "Ada" })).toBe("Uma conta só para a Ada");
    expect(t("connectAi.own.shared")).toBe("A conta que os seus agentes dividem");
  });

  test("a Gemini sign-in the computer can't share with every agent says so and what to use instead, no Tentar de novo", async () => {
    // The flow is a component the tests can't render: what it wires in, as text.
    const flow = await Bun.file(new URL("../../src/features/ai/AddAccount.tsx", import.meta.url).pathname).text();
    expect(flow).toContain("const notShared = geminiNotShared(kind, result);");
    expect(flow).toMatch(/: notShared\s+\? t\("agentPage\.work\.brain\.add\.geminiNotShared", \{ computer \}\)/);
    expect(flow).toMatch(/\{notShared \? null : \(\s*<Button[^>]*?label=\{t\("common\.retry"\)\}/s);
    const t = await translator("pt-BR");
    expect(t("agentPage.work.brain.add.geminiNotShared", { computer: "MacBook" })).toBe(
      "O Gemini entrou, mas o MacBook não consegue compartilhar esse login com todos os agentes. Use uma chave de API do Gemini.",
    );
  });

  test("signing in again sends the account's own email as the hint, from Settings and from Connect an AI", async () => {
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const settings = await read("AiAccountsScreen.tsx");
    const connect = await read("ConnectAiSteps.tsx");
    // Settings signs that exact login in again on its plan's page of Connect an AI, with its own email.
    expect(settings).toMatch(/again: a\.id,\s+\.\.\.\(a\.email \? \{ email: a\.email \} : \{\}\),/);
    expect(connect).toMatch(
      /again=\{hint \? hint\.again : signedOut\?\.id\}\s+email=\{hint \? hint\.email : signedOut\?\.email\}/,
    );
    // One more login of another agent's account (`email`, or a row of what the person has) is never the agent's own
    // signed-out login again.
    expect(connect).toContain("= login ?? (email ? { email } : undefined);");
    expect(connect).toContain('const signedOut = !hint && current?.status === "signed_out" ? current : undefined;');
    // Nor an account made for all of the person's agents: the sign-in asked for goes straight to its steps; an agent's
    // own "Add account" (`fresh`) offers none of what the person has, its list already shows them.
    expect(connect).toMatch(/const existing =\s+ready && !hint && !fresh\s+\? groupPlans\(/);
    // An account already connected thinks for an agent only where one is in view: Connect an AI, never Settings.
    expect(connect).toContain("onUse={(a) => void assign(a)}");
    expect(settings).not.toContain("onUse=");
  });

  test("Settings' Sign in again and a new key open Connect an AI on that login's plan, the same login signed in", async () => {
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [settings, sheet, connect, card, flow] = await Promise.all([
      read("AiAccountsScreen.tsx"),
      read("ConnectAi.tsx"),
      read("ConnectAiSteps.tsx"),
      read("NoAiCard.tsx"),
      read("connect-flow.ts"),
    ]);
    // The key is checked for whom the flow is now through `keyChecker` (ADR 0283 §8), on every page and on save.
    expect(sheet).toContain("const keyFor = keyChecker(org, (id) => dir.agentById.get(id), ask.agentId);");
    expect(sheet).toContain("const mayAddKey = keyFor(flow.pickedAgent);");
    expect(sheet).toMatch(/onSaveKey=\{\(\) =>\s*\/\/[^\n]*\n\s*keyFor\(flow\.pickedAgent\) &&/);
    expect(sheet).not.toContain("mayAddKeyFor(");
    expect(connect).toContain("const keyHere = props.keyFor ? props.keyFor(agentId) : props.mayAddKey;");
    expect(connect).toMatch(/<PlanPage\s+\{\.\.\.props\}\s+mayAddKey=\{keyHere\}/);
    expect(connect).toContain("<KeyPage {...props} mayAddKey={keyHere}");
    // No sign-in drawn under the list (it never scrolled to it, and the keyboard covered it): its plan's page.
    expect(settings).not.toContain("<AddAccount");
    expect(settings).toContain("plan: planOfAccount(a),");
    // For one of the person's agents that thinks with it, else on its own.
    expect(settings).toContain("ownsAgentMe(agent, meId) || isRightHand(agent)");
    // Its address carries that login: Connect's ask, which `openConnectAi` takes as it is.
    expect(card).toContain("export const openConnectAi = (request: ConnectAiAsk = {}) =>");
    expect(flow).toMatch(/forNew\?: string;\s+\/\*\*[^/]*\*\/\s+again\?: string;/);
    // The page signs that login in again: for an agent, as a row's own sign-in; with none, by itself on its computer.
    expect(sheet).toContain("ask.again && againChoice ? { id: ask.again, choice: againChoice");
    expect(sheet).toContain('bare && !again && !more && view.page === "plan"');
    expect(connect).toContain(
      "props.login ?? (again ? { choice, from: again.id, again: again.id, email: again.email } : undefined);",
    );
    expect(connect).toContain(
      "const has = added ?? (again || more ? undefined : freePlanAccount(gates.accounts, choice));",
    );
    expect(connect).toContain('machineId={againAccount?.machineId ?? computer?.machineId ?? ""}');
  });

  test("Rename is a screen of its own and Replace the key asks in the app's own sheet, on Android as on iOS", async () => {
    const settings = await Bun.file(
      new URL("../../src/features/ai/AiAccountsScreen.tsx", import.meta.url).pathname,
    ).text();
    expect(settings).not.toMatch(/Alert\.prompt|Platform\.OS/);
    // Renaming is pushed (screens, not sheets), its field waiting for a tap and Save in the bar.
    expect(settings).not.toContain("<PromptForm");
    // Its opener is shared: every list that shows an account (its pencil) pushes the same screen.
    const parts = await Bun.file(new URL("../../src/features/ai/parts.tsx", import.meta.url).pathname).text();
    expect(parts).toContain('router.push({ pathname: "/ai-account-rename", params: { machineId, accountId } });');
    expect(settings).toContain('action={{ label: t("common.save"), disabled: !ready, onPress: () => void save() }}');
    expect(settings).not.toContain("autoFocus");
    expect(settings).toMatch(/sheet\.open\(\s*<KeyPrompt\s+title=\{t\("settings\.rotateTitle"/);
    // The key never shows as it is typed or pasted, and the button waits for the save.
    expect(settings).toMatch(/<PasteField[^>]*\bsecret\b/);
    expect(settings).toMatch(/label=\{submitLabel\}\s+loading=\{busy\}/);
    expect(settings).toContain('{ label: t("aiAccounts.page.rename"), onPress: () => rename(a) },');
    expect(settings).toContain('...(held ? [] : [{ label: t("settings.rotate"), onPress: () => rotate(k) }]),');
  });

  test("Claude's code goes by itself however it lands in the field; anything else waits for Enviar, with a line", async () => {
    // The flow and its field are components the tests can't render: what they wire in, as text.
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [flow, parts] = await Promise.all([read("AddAccount.tsx"), read("parts.tsx")]);
    // Typed, pasted with the keyboard or by Colar: one path, and only this sign-in's code sends with no tap.
    expect(flow).toMatch(
      /const take = \(text: string\) => \{[^}]*if \(!plan && login && ready && !loading && isSignInCode\(text, login\.url\)\) void send\(text\);/,
    );
    expect(flow).toContain("onChangeText={take}");
    expect(flow).toContain("onPasted={take}");
    expect(flow).toMatch(
      /key && !isSignInCode\(key, login\.url\) \? \(\s*<Note icon="x">\s*\{t\(\s*isEmailVerificationCode\(key\)\s*\? "agentPage\.work\.brain\.add\.notCodeEmail"\s*: "agentPage\.work\.brain\.add\.notCode",/,
    );
    // Claude's email verification code is never sent (Claude Code's login refuses it too), and the step says so first.
    expect(flow).toContain("key.length > 0 && !isEmailVerificationCode(key),");
    expect(flow).toContain('hint={t("agentPage.work.brain.add.codeHint")}');
    // No code minutes after Claude's page opened: the line about that code, and Tentar de novo starts over.
    expect(flow).toMatch(
      /\{stalled && !busy && !key \? \([\s\S]*?\{t\("agentPage\.work\.brain\.add\.stalled"\)\}[\s\S]*?label=\{t\("common\.retry"\)\} onPress=\{onRetry\}/,
    );
    // Colar only while the field is empty, the text's edge then the same on both sides.
    expect(parts).toMatch(/const empty = !value\.trim\(\);/);
    expect(parts).toMatch(/\{empty \? \(\s*<View style=\{styles\.insetAction\}>/);
    expect(parts).toContain("!empty && styles.insetFull");
    const t = await translator("pt-BR");
    expect(t("agentPage.work.brain.add.notCode")).toBe("Isso não parece o código do Claude.");
    expect(t("agentPage.work.brain.add.notCodeEmail")).toBe(
      "Esse é o código de verificação de 6 dígitos do Claude. Digite-o na página do Claude que abriu daqui e cole o código longo que ela mostrar. Se essa página sumiu, escolha “Sign in here instead” e termine por lá.",
    );
  });

  test("a sign-in that ended on the computer says why by its code; Google's code field refuses its page's address", async () => {
    // The flow is a component the tests can't render: what it wires in, as text. The codes' lines are the client's
    // `loginFailureLine` (its tests pin them).
    const flow = await Bun.file(new URL("../../src/features/ai/AddAccount.tsx", import.meta.url).pathname).text();
    expect(flow).toContain("const failure = loginFailureLine(result?.code);");
    expect(flow).toMatch(
      /: t\(failure\.key \?\? "agentPage\.work\.brain\.add\.failed", \{\s+brand: plan\?\.label \?\? t\(/,
    );
    // The CLI's own words only under the two lines they explain, whole and selectable.
    expect(flow).toContain(
      "const said = byCode && !notShared && failure.detail ? result?.message?.trim() || null : null;",
    );
    expect(flow).toMatch(/<Text variant="small" tone="muted" selectable style=\{\[styles\.said,/);
    expect(flow).not.toMatch(/styles\.said[^>]*numberOfLines/);
    // Canceled is no failure: no line, the sign-in starts over.
    expect(flow).toMatch(/if \(canceled\) onRetry\(\);/);
    expect(flow).toContain('(!canceled && (result?.state === "failed" || result?.state === "expired"))');
    // Google's page takes the code out of its address: said behind the step's ⓘ, and that address is never sent.
    expect(flow).toContain('hint={t("agentPage.work.brain.add.codeHintGoogle")}');
    expect(flow).toContain("key.length > 0 && !isUrlWithoutCode(key),");
    expect(flow).toMatch(
      /!busy && isUrlWithoutCode\(key\) \? \(\s*<Note icon="x">\{t\("agentPage\.work\.brain\.add\.notCodeGoogle"\)\}<\/Note>/,
    );
    const t = await translator("pt-BR");
    expect(t("agentPage.work.brain.add.why.bad_code", { brand: "Gemini", computer: "MacBook" })).toBe(
      "O Gemini recusou o código. Tente de novo e cole só o código que a página mostrar.",
    );
    expect(t("agentPage.work.brain.add.why.network", { brand: "Gemini", computer: "MacBook" })).toBe(
      "O MacBook não conseguiu falar com o Gemini. Tente de novo.",
    );
    expect(t("agentPage.work.brain.add.codeHintGoogle")).toBe(
      "Cole o código que a página do Google mostra, não o endereço da página.",
    );
    expect((await translator("en"))("agentPage.work.brain.add.notCodeGoogle")).toBe(
      "That's an address with no code in it. Paste the code Google's page shows.",
    );
  });

  test("while the code or the key goes and the computer signs in, the orbit and a line stand in for the field and Enviar", async () => {
    // The flow is a component the tests can't render: what it wires in, as text.
    const flow = await Bun.file(new URL("../../src/features/ai/AddAccount.tsx", import.meta.url).pathname).text();
    expect(flow).toContain("const busy = (sending || sent) && !ended;");
    // Claude's code, Gemini's, Devin's and a plan's key: the line in place of the field and its button, never beside them.
    expect(flow.match(/\{busy\s+\? busyLine\s+: pasteRow\(/g)).toHaveLength(4);
    expect(flow).toMatch(/<Note icon=\{<InkOrbit size=\{15\} \/>\} live>\s*\{busyText\}/);
    // A failed send brings the field back with what was in it: only a code that went clears it.
    expect(flow).toMatch(/setSent\(true\);\s+setCode\(""\);/);
    const t = await translator("pt-BR");
    expect(t("agentPage.work.brain.add.sending", { computer: "MacBook" })).toBe("Enviando o código ao MacBook…");
    expect(t("aiAccounts.add.keySent", { computer: "MacBook" })).toBe(
      "Chave enviada. O MacBook está terminando de entrar.",
    );
  });

  test("an account other agents think with, where it may have a login per agent: one row, signed in again for this one", async () => {
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [screen, sheet, connect] = await Promise.all([
      read("AgentAiScreen.tsx"),
      read("ConnectAi.tsx"),
      read("ConnectAiSteps.tsx"),
    ]);
    // One row per account (the one choice), its login for this agent picked as the web picks it (`accountChoices`):
    // the one it thinks with, else one free to take; none, one more login for it (`also`).
    expect(screen).toContain("const pick = accountChoices(logins, [view.account])[0];");
    expect(screen).toContain("also: pick.also,");
    // That account's email goes along as Claude's hint, on Claude's page only, whatever the agent's own login is.
    expect(screen).toContain('...(how === "again" ? { again: a.id } : a.email ? { email: a.email } : {}),');
    expect(sheet).toContain("{...(ask.email ? { email: ask.email } : {})}");
    expect(connect).toContain('{...(choice === "claude" && props.email ? { email: props.email } : {})}');
    const t = await translator("pt-BR");
    const theo = account("t", { usedBy: ["Theo"] });
    expect(accountRow(t, { login: theo, usedBy: ["Theo", "Lia"], also: true }, "Ada", "pt-BR").sub).toBe(
      "Max · Também usada por Theo e Lia",
    );
  });

  test("an account at its limit says so on its own line, in the usage words; picked, the agent's AI says it waits", async () => {
    const t = await translator("pt-BR");
    const row = (u: PlanUsage | null) =>
      accountRow(t, { login: account("c", { usage: u }), usedBy: [], also: false }, "Ada", "pt-BR");
    expect(row(usage(100)).below).toBe("No limite");
    expect("below" in row(usage(10))).toBe(false);
    expect("below" in row(null)).toBe(false);
    expect(t("agentPage.work.brain.v2.fullWait", { name: "Ada", context: "female" })).toBe(
      "Nesta conta a Ada espera até o plano renovar.",
    );
    const screen = await Bun.file(new URL("../../src/features/ai/AgentAiScreen.tsx", import.meta.url).pathname).text();
    expect(screen).toContain('? t("agentPage.work.brain.v2.fullWait", g)');
  });

  test("Connect an AI starts with what the person already has: the free account, those other agents use, a workspace key, someone else's locked", async () => {
    const t = await translator("pt-BR");
    const key = (id: string, revokedAt: string | null = null): Credential => ({
      id,
      provider: "anthropic",
      label: "Claude da Acme",
      keyHint: "7f2a",
      createdAt: "2026-10-01T00:00:00.000Z",
      revokedAt,
    });
    const view = {
      account: "ada",
      accounts: [
        account("pessoal", { label: "Claude Pessoal", named: true, email: "walter@acme.com.br", usedBy: ["Atlas"] }),
        account("plus", {
          kind: "codex",
          label: "ChatGPT Plus",
          plan: "plus",
          email: "walt@gmail.com",
          usedBy: ["Atlas"],
        }),
        account("team", { label: "Claude Team", plan: "team", email: "team@example.com" }),
        // Her own login, signed out: its plan's page signs it in again, not this list.
        account("ada", { email: "ada@acme.com", status: "signed_out", usedBy: ["Ada"] }),
        account("joao", { label: "Claude Max", ownerId: "u2", ownerName: "João Silva", mine: false }),
      ],
    };
    const rows = existingRows(t, view, [key("k1"), key("k2", "2026-10-20T00:00:00.000Z")], "Ada", "pt-BR");
    expect(
      rows.map((r) => [r.row.kind === "key" ? "key" : r.row.act, r.label, r.sub, "below" in r ? r.below : null]),
    ).toEqual([
      // Each by the name its owner gave it, else its email; the email under a given name, then the plan.
      ["use", "team@example.com", "Team", null],
      ["also", "Claude Pessoal", "walter@acme.com.br · Max · Também usada por Atlas", null],
      ["also", "walt@gmail.com", "Plus · Também usada por Atlas", null],
      ["key", "Claude da Acme", "Claude · termina em 7f2a", "Pago por uso. Conta no orçamento da Ada."],
    ]);
    expect(existingNotes(t, view, [])).toEqual([
      { key: "owner:u2", text: "Mais 1 conta de João que só João pode dar." },
    ]);
    // The first page lists them before the plans, drawn as the agent's AI draws its accounts.
    const connect = await Bun.file(
      new URL("../../src/features/ai/ConnectAiSteps.tsx", import.meta.url).pathname,
    ).text();
    const home = connect.slice(connect.indexOf("function Home("));
    expect(home.indexOf('t("connectAi.have.pickLine"')).toBeGreaterThan(-1);
    expect(home.indexOf('t("connectAi.have.pickLine"')).toBeLessThan(home.indexOf('t("mobile.ai.planRow")'));
    expect(home).toContain("<AiRow");
    // "Ver as N contas" opens every row, not the three, and the line over the list only when there is one to pick.
    expect(connect).toContain("haveLayout(have, haveNotes, true)");
    // "Todas as contas" draws each row as the first page does: what tells it apart on its line, the room word under it,
    // grouped by owner (never by a first name two owners share), each owner's line of accounts they can't give under it.
    const all = connect.slice(connect.indexOf("function AllHave("), connect.indexOf("function Plans("));
    expect(all).toContain("...(r.sub ? { description: r.sub } : {}),");
    expect(all).toContain("...(r.below ? { below: r.below } : {}),");
    expect(all).toContain("groupKey: r.group.key,");
    expect(all).not.toContain('join(" · ")');
    expect(connect).toContain("haveNotes={haveNotes}\n        dims={dims}");
    const pick = await Bun.file(new URL("../../src/features/shared/PickList.tsx", import.meta.url).pathname).text();
    expect(pick).toContain("{...(o.below ? { belowText: o.below } : {})}");
    expect(pick).toContain("<GroupedFooter key={n.key}>{n.text}</GroupedFooter>");
    expect(home).toContain("agentName && have.length > 0 ?");
    // A plan or a key, one row each; whose is one searched list, the plan's page and the key's steps as before.
    expect(home).toContain('onView({ page: "plans" })');
    expect(home).toContain('onView({ page: "key" })');
    const plans = connect.slice(connect.indexOf("function Plans("), connect.indexOf("function Makers("));
    expect(plans).toContain("<PickList");
    expect(plans).toContain("options={PLAN_CHOICES.map(");
    expect(plans).toContain("onPick={(o) => onPlan(o.value)}");
    const makers = connect.slice(connect.indexOf("function Makers("));
    expect(makers).toContain("<PickList");
    expect(makers).toContain("...PROVIDERS.map(");
    expect(connect.slice(connect.indexOf("function KeyPage("))).toContain("onPress={onMakers}");
    expect(connect).toContain("existingRows(t, lists.view, credentials.data ?? [], lists.name, i18n.language)");
    // An agent that already has an AI lists nothing there: no rows, and no line counting someone else's accounts.
    expect(connect).toContain("const haveNotes = lists ? existingNotes(");
    // "Todas as contas" after a pick: the list it was picked from with the pick checked, not the next agent's.
    expect(connect).toContain("have={picked?.have ?? have}");
    expect(connect).toContain("value={picked ?? (busy ? tapped : undefined)}");
    // The workspace's keys, for who may add them, on the flow's one screen: no sheet or inline variant is left.
    expect(connect).toContain("useCredentials(orgId, keyHere && forAgent !== undefined)");
    expect(connect).not.toContain("sheetTitle");
    expect(connect).not.toContain("keyButton");
  });

  test("a card whose plan's sign-in ended: the agent says so, and Entrar de novo opens on its own plan", async () => {
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [card, sheet] = await Promise.all([read("NoAiCard.tsx"), read("ConnectAi.tsx")]);
    expect(card).toContain("t(noAiLineKey(card), { ...agentGrammar(name), computer: card.computer })");
    // The plan the client tests pin (`signInAgainPlan`): ChatGPT for a Codex agent, never Claude's page.
    expect(card).toContain("const again = signInAgainPlan(card, agent);");
    expect(card).toContain('t(again ? "agentPage.work.brain.signInAgain" : "noAi.action")');
    expect(card).toContain("...(plan ? { plan } : {}),");
    expect(sheet).toContain("PLAN_CHOICES.find((c) => c === params.plan) ?? choiceOfIntent(");
    const t = await translator("pt-BR");
    expect(t("noAi.signedOut", { name: "Ada", context: "female" })).toBe(
      "Ada não vai responder porque a IA dela saiu da\u00a0conta.",
    );
  });

  test("the computer's own sign-in: listed only where it can think for the agent, and a card that says how when it isn't", async () => {
    // The screens are components the tests can't render: what they wire in, as text.
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [screen, card, connect] = await Promise.all([
      read("AgentAiScreen.tsx"),
      read("NoAiCard.tsx"),
      read("ConnectAiSteps.tsx"),
    ]);
    // Its row only where the client tests say (`ownSignInListed`): never on the workspace's computer, nobody's.
    expect(screen).toContain("const ownRow = view !== undefined && kind !== null && ownSignInListed(view, row, kind);");
    expect(screen).toContain("{ownRow && kind ? (");
    expect(screen).not.toContain("hereNotYours");
    // A plan's page waits for the computer's row for ChatGPT too, not only Claude (`ownSignInFor`).
    expect(connect).toContain("brain: view && (ai.data || !(isPlanId(choice) || view.ownSignIn)) ? view : undefined,");
    // Its card: what isn't signed in and where to connect, and Conectar on that CLI's plan.
    expect(card).toContain("t(noAiLineKey(card), { ...agentGrammar(name), computer: card.computer })");
    expect(card).toContain("const plan = card.own ? planOfKind(card.own) : again;");
    const pt = await translator("pt-BR");
    expect(pt("noAi.notSignedIn.codex", { context: "female", name: "Ada" })).toBe(
      "O Codex está sem login neste computador. Conecte uma conta do ChatGPT na página da Ada.",
    );
    const en = await translator("en");
    expect(en("noAi.notSignedIn.codex", { name: "Ada" })).toBe(
      "Codex isn't signed in on this computer. Connect a ChatGPT account on Ada's page.",
    );
    expect(en("noAi.notSignedIn.claude_code", { name: "Ada" })).toBe(
      "Claude Code isn't signed in on this computer. Connect a Claude account on Ada's page.",
    );
  });

  test("nothing to pick on someone else's computer says who adds sign-ins there; Conectar opens on the agent's plan", async () => {
    const read = (path: string) => Bun.file(new URL(`../../src/${path}`, import.meta.url).pathname).text();
    const [screen, grouped, card, connect, profile] = await Promise.all([
      read("features/ai/AgentAiScreen.tsx"),
      read("ui/Grouped.tsx"),
      read("features/ai/NoAiCard.tsx"),
      read("features/ai/ConnectAiSteps.tsx"),
      read("features/agents/AgentProfileScreen.tsx"),
    ]);
    // No own row, no account of the owner's, no Adicionar conta: who adds sign-ins there, and no empty card.
    expect(screen).toContain(
      "const lockedHere = view !== undefined && kind !== null && !ownRow && choices.length === 0 && !adds;",
    );
    // On the groups' footer edge, under the list it stands for.
    expect(screen).toMatch(/\{lockedHere \? \(\s*<Note icon="lock" inset>\s*\{t\("connectAi\.accountsLocked", \{/);
    expect(grouped).toContain("if (items.length === 0) return null;");
    // Still waiting, a waiting pill (its sentence wraps to two or three lines on a phone): the breathing mark and
    // Connect tinted for who may connect, a quiet bolt and who can for anyone else.
    expect(card).toContain(
      '<AskWaiting forMe={action !== null} mark="bolt" words={title} actions={action} below={action ? null : locked} />',
    );
    // No kit button in the pill: the only ones in the file are the kept card's, a house note (the plan hold), where
    // Conectar is again only for who may connect and anyone else reads who can.
    const [pill = "", kept = ""] = card.split("\nfunction KeptCard(");
    expect(pill).not.toContain("<Button");
    expect(kept).not.toContain("<AskWaiting");
    expect(kept).toContain("const mine = mayConnectAi(agent, meId, org);");
    expect(kept).toContain('text={mine ? t("noAi.kept.activeLine", { name }) : t("noAi.lockedAdmins")}');
    expect(kept).toMatch(
      /foot=\{\s*mine \? \(\s*<AskFoot>\s*<AskButtons\s*primary=\{\s*<Button[^>]*label=\{t\("noAi\.action"\)\}/,
    );
    // "Ada's page": its Conectar opens on the plan she thinks with (`agentPlan`), ChatGPT for Codex.
    expect(profile).toContain("openConnectAi({ agentId: id, plan: agentPlan(agent) ?? undefined })");
    // A plan's page asks the computers for their own sign-ins again: Codex's is known by a usage read with it.
    expect(connect).toContain("if (asks) void api.machines.refreshAccountUsage(orgId).catch(() => undefined);");
    const pt = await translator("pt-BR");
    expect(pt("connectAi.accountsLocked", { name: "Theo", computer: "MacBook" })).toBe(
      "Só Theo conecta um plano no MacBook.",
    );
    // The line above the card, and the conversation lists' preview: never "saiu da conta" where nobody signed in.
    expect(pt("chat.body.no_ai_not_signed_in", { brain: "Codex" })).toBe(
      "Ainda não consigo responder: o Codex está sem login no meu computador.",
    );
    const en = await translator("en");
    expect(en("chat.body.no_ai_not_signed_in", { brain: "Claude Code" })).toBe(
      "I can't answer yet: Claude Code isn't signed in on my computer.",
    );
  });

  test("on the Cloud the account's sign-in says the computer, never its name; its being ready is a card of its own", async () => {
    const connect = await Bun.file(
      new URL("../../src/features/ai/ConnectAiSteps.tsx", import.meta.url).pathname,
    ).text();
    expect(connect).toMatch(/computer=\{edition === "cloud" \? t\("connectAi\.theComputer"\) : computer\}/);
    // Where the wait's card was: never read as the head of the account choice under it.
    expect(connect).toMatch(/<InfoCard icon="check" live>\s*\{t\("connectAi\.wait\.ready"\)\}/);
    const said = {
      "pt-BR": [
        "Enviar ao computador",
        "Pedindo ao computador…",
        "Código enviado. O computador está terminando de entrar.",
        "O computador não respondeu. Tente de novo em instantes.",
      ],
      en: [
        "Send to the computer",
        "Asking the computer…",
        "Code sent. Finishing the sign-in on the computer.",
        "No answer from the computer. Try again in a moment.",
      ],
    };
    for (const lang of ["pt-BR", "en"] as const) {
      const t = await translator(lang);
      const computer = t("connectAi.theComputer");
      expect(
        ["send", "starting", "sent", "startFailed"].map((k) => t(`agentPage.work.brain.add.${k}`, { computer })),
      ).toEqual(said[lang]);
    }
  });

  test("an account reads by its email or the name its owner gave it, and a computer's own sign-in by its maker", async () => {
    const pt = await translator("pt-BR");
    expect(accountTitle(pt, account("Claude 2", { email: "ana@acme.com" }))).toBe("ana@acme.com");
    expect(accountTitle(pt, account("Trabalho", { named: true, email: "ana@acme.com" }))).toBe("Trabalho");
    expect(accountTitle(pt, account("Claude"))).toBe("Conta sem nome");
    expect(accountTitle(pt, account("GLM Coding", { plan: null, provider: "zai", keyHint: "MnOp" }))).toBe(
      "GLM Coding",
    );
    // The agent's AI and Connect an AI (their rows), Contas de IA and Você name accounts so, and a computer's own
    // sign-in by its maker the same way ("Claude · Max").
    expect(ownSignInTitle(await translator("pt-BR"), { kind: "claude_code", plan: "max" })).toBe("Claude · Max");
    const read = (file: string) => Bun.file(new URL(`../../src/features/${file}`, import.meta.url).pathname).text();
    expect(await read("ai/logic.ts")).toContain("label: accountTitle(t, choice.login),");
    // AI accounts' grouped rows take a `label`, the Me page's rows a `title`.
    for (const [screen, row, prop] of [["ai/AiAccountsScreen.tsx", "a", "label"]]) {
      const source = await read(screen);
      expect(source).toContain(`${prop}={accountTitle(t, ${row})}`);
      expect(source).toContain(`${prop}={ownSignInTitle(t, o)}`);
      expect(source).not.toContain("planWordOf(o.plan)");
    }
    expect((await translator("pt-BR"))("connectAi.plan.claude.tiers")).toBe("Pro, Max, Ultra, Team ou Enterprise");
    expect((await translator("en"))("connectAi.plan.claude.tiers")).toBe("Pro, Max, Ultra, Team or Enterprise");
  });

  test("its model: Automático, then every model of its plan with what it's sold as, the one it runs checked", async () => {
    const t = await translator("pt-BR");
    const claude: AgentBrain["options"][number] = {
      kind: "claude_code",
      available: true,

      models: [
        { value: "opus", label: "Opus 5.5" },
        { value: "sonnet", label: "Sonnet 5.5", recommended: true },
        { value: "haiku", label: "Haiku 5.5" },
      ],
      defaultModel: "sonnet",
    };
    const view = (effectiveModel: string) => ({ brain: "claude_code" as const, effectiveModel, options: [claude] });
    const go = modelRows(t, view("deepseek-v4.1-flash"), planOf("opencode"));
    // Automatic and the 32 models of Go's list.
    expect(go).toHaveLength(33);
    expect(go[0]).toEqual({
      value: "auto",
      label: "Automático",
      sub: "Escolhe o modelo e o esforço para cada tarefa",
      checked: false,
    });
    expect(go.slice(1, 4).map((r) => [r.value, r.label, r.maker])).toEqual([
      ["sonnet", "MiniMax M3", "minimax"],
      ["minimax-m3.1-flash", "MiniMax M3.1 Flash", "minimax"],
      ["haiku", "Claude Haiku 5.5", "anthropic"],
    ]);
    // What it's sold as, and what the plan's account must allow first (read out with its name).
    expect(go.filter((r) => r.checked)).toEqual([
      {
        value: "deepseek-v4.1-flash",
        label: "DeepSeek V4.1 Flash",
        sub: "Econômico",
        note: "Precisa da região Global no OpenCode.",
        needs: "globalRegion",
        maker: "deepseek",
        checked: true,
      },
    ]);
    // A list per maker after Automático's, as the web groups them.
    const sections = modelSections(go);
    expect(sections.map((s) => s.maker ?? null)).toEqual([
      null,
      "minimax",
      "anthropic",
      "zai",
      "moonshot",
      "Alibaba",
      "deepseek",
      "Xiaomi",
      "openai",
      "gemini",
      "xAI",
      "Meituan",
      "Tencent",
      "StepFun",
      "Meta",
      "Reflection",
      "OpenCode",
    ]);
    expect(sections[0]?.rows.map((r) => r.label)).toEqual(["Automático"]);
    // Every maker beside its own mark, never a letter.
    expect(sections.slice(1).filter((s) => !markOf(s.maker))).toEqual([]);
    // A model that trains on what it's sent: its provider does, said behind the row's ⓘ.
    expect(go.find((r) => r.value === "iceman-contributor-free")?.note).toBe(
      "Grátis. O provedor pode usar os pedidos para treinar o modelo. Ligue a permissão no OpenCode.",
    );
    expect(sections.flatMap((s) => s.rows)).toEqual(go);
    expect(modelSections(modelRows(t, view("k3-256k"), planOf("kimi")))).toHaveLength(1);
    // On Claude's sign-in: its aliases; a plan's model kept from before runs Sonnet there.
    const own = modelRows(t, view("deepseek-v4.1-flash"), undefined);
    expect(own.map((r) => r.label)).toEqual(["Automático", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]);
    expect(own.find((r) => r.checked)?.label).toBe("Sonnet 5.5");
    // An alias the plan leaves out runs its main model.
    expect(modelRows(t, view("opus"), planOf("zai")).find((r) => r.checked)?.label).toBe("GLM-5.3");
    // OpenCode (ADR 0132): the models its CLI listed, the free ones marked Grátis.
    const opencode: AgentBrain["options"][number] = {
      kind: "opencode",
      available: true,
      models: [
        { value: "opencode/big-pickle", label: "Big Pickle", free: true },
        { value: "opencode/glm-5.3", label: "glm-5.3" },
      ],
      defaultModel: null,
    };
    const oc = modelRows(
      t,
      { brain: "opencode", effectiveModel: "opencode/big-pickle", options: [opencode] },
      undefined,
    );
    expect(oc.map((r) => [r.label, r.sub ?? null, r.checked])).toEqual([
      ["Automático", "Escolhe o modelo e o esforço para cada tarefa", false],
      ["Big Pickle", "Grátis", true],
      ["glm-5.3", null, false],
    ]);
    // An OpenCode key: the computer listed its CLI's models with no key (the free tier), so OpenCode Go's models come
    // after them, as its CLI names them with that key. DeepSeek V4.1 Flash is there, with the region it needs.
    const keyed = modelRows(
      t,
      {
        brain: "opencode",
        effectiveModel: "opencode-go/deepseek-v4.1-flash",
        options: [opencode],
        account: "oc",
        accounts: [account("oc", { kind: "opencode", provider: "zen", keyHint: "Q7f2" })],
      },
      undefined,
    );
    expect(keyed.slice(0, 3).map((r) => r.label)).toEqual(["Automático", "Big Pickle", "glm-5.3"]);
    expect(keyed.find((r) => r.checked)).toMatchObject({
      value: "opencode-go/deepseek-v4.1-flash",
      label: "DeepSeek V4.1 Flash",
      maker: "deepseek",
      needs: "globalRegion",
    });
    expect(keyed).toHaveLength(3 + 32);
  });

  test("picking a model saves as the web does: Automático picks the effort too, a fixed one keeps the effort", () => {
    const options: AgentBrain["options"] = [
      { kind: "claude_code", available: true, models: [], defaultModel: "sonnet" },
    ];
    const view = (effort: AgentBrain["effort"]) => ({ brain: "claude_code" as const, options, effort });
    expect(modelInput("auto", view(null))).toEqual({ model: "auto", effort: "auto" });
    expect(modelInput("k3-256k", view("auto"))).toEqual({ model: "k3-256k" });
    expect(modelInput("k3-256k", view("high"))).toEqual({ model: "k3-256k" });
    // The brain's default is stored as none.
    expect(modelInput("sonnet", view("low"))).toEqual({ model: null });
  });

  test("an account of another plan starts on that plan's default model, Automático staying; the same plan, only the account", () => {
    const opencode = account("oc", { provider: "opencode", keyHint: "Ex2b" });
    const claude = account("cl");
    const view = (effectiveModel: string, current: string | null = "oc") => ({
      brain: "claude_code" as const,
      account: current,
      accounts: [opencode, claude, account("oc2", { provider: "opencode" })],
      effectiveModel,
    });
    // OpenCode's DeepSeek doesn't run on Claude: Claude's own default.
    expect(accountInput(view("deepseek-v4.1-flash"), claude)).toEqual({ account: "cl", model: null });
    expect(accountInput(view("deepseek-v4.1-flash"), null)).toEqual({ account: null, model: null });
    expect(accountInput(view("auto"), claude)).toEqual({ account: "cl", model: "auto" });
    // Another key of the same plan keeps the model.
    expect(accountInput(view("deepseek-v4.1-flash"), account("oc2", { provider: "opencode" }))).toEqual({
      account: "oc2",
    });
    expect(accountInput(view("opus", null), claude)).toEqual({ account: "cl" });
  });

  test("an account of another plan says what thinks now, its model changed with it; one of the same plan, the account", async () => {
    const t = await translator("pt-BR");
    const options: AgentBrain["options"] = [
      {
        kind: "claude_code",
        available: true,

        models: [
          { value: "opus", label: "Opus" },
          { value: "sonnet", label: "Sonnet", recommended: true },
        ],
        defaultModel: "sonnet",
      },
    ];
    const opencode = account("oc", { provider: "opencode", label: "Plano", keyHint: "Ex2b" });
    const work = account("cl2", { label: "Trabalho", named: true });
    const opus = {
      brain: "claude_code" as const,
      effectiveModel: "opus",
      options,
      accounts: [account("cl", { label: "Pessoal" }), work, opencode],
      account: "cl",
    };
    // What the save returned: on OpenCode Go, the plan's default model.
    const saved = (account: string | null) => ({ ...opus, account, effectiveModel: "sonnet" });
    expect(accountSaved(t, "pt-BR", "Ada", opencode, accountInput(opus, opencode), saved("oc"))).toBe(
      "A Ada agora pensa com MiniMax M3 pelo OpenCode Go.",
    );
    // Back to the computer's own sign-in: Claude's default.
    expect(accountSaved(t, "pt-BR", "Ada", null, accountInput(saved("oc"), null), saved(null))).toBe(
      "A Ada agora pensa com Sonnet pelo plano do Claude.",
    );
    // The same plan keeps the model: the account, or the computer's own sign-in as the account the agents share.
    expect(accountSaved(t, "pt-BR", "Ada", work, accountInput(opus, work), { ...opus, account: "cl2" })).toBe(
      "A Ada agora usa a conta Trabalho.",
    );
    expect(accountSaved(t, "pt-BR", "Ada", null, accountInput(opus, null), { ...opus, account: null })).toBe(
      "Ada agora pensa com a conta que os seus agentes dividem.",
    );
    const screen = await Bun.file(new URL("../../src/features/ai/AgentAiScreen.tsx", import.meta.url).pathname).text();
    const save = await Bun.file(new URL("../../src/features/ai/useSaveBrain.ts", import.meta.url).pathname).text();
    // A switch is said under the account, with Undo (no toast for it); other saves keep their toast.
    // Someone else's plan: its owner hears it, said with the switch.
    expect(screen).toContain(
      'line: [accountSaved(t, i18n.language, name, a, input, saved), told].filter(Boolean).join(" "),',
    );
    // Said once the server answers, unless a newer pick of the same is on its way (its own toast speaks), with
    // Desfazer where the caller says what goes back.
    expect(save).toContain(
      'if (newest(input) && done !== null)\n        toast({\n          title: typeof done === "string" ? done : done(saved),',
    );
    expect(save).toContain(
      'onPress: () => void save(undo, t("agentPage.work.brain.v2.undone"), undefined, undefined, giveBack),',
    );
  });

  test("a pick on the agent's AI shows on the tap, and only its own row waits for the server", async () => {
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [save, screen, advanced] = await Promise.all([
      read("useSaveBrain.ts"),
      read("AgentAiScreen.tsx"),
      read("AgentAdvancedScreen.tsx"),
    ]);
    // The fields on their way are drawn over what is saved, and each leaves once its own answer comes.
    expect(save).toContain("put({ ...live.current, ...input });");
    expect(save).toContain("!(k in input) || input[k as Field] !== value");
    // No screen-wide busy: the account, the model and the switches show the pick and lock only their own row.
    for (const source of [screen, advanced]) {
      expect(source).toContain("useSaveBrain(agentId");
      expect(source).not.toMatch(/disabled=\{busy|!mayPick|setBusy/);
    }
    expect(screen).toContain("const account = pending.account !== undefined ? pending.account : view?.account;");
    expect(screen).toContain("const ownChecked = tapped === null && account === null;");
    expect(screen).toContain("const checked = tapped === null && logins.some((l) => l.id === account);");
    expect(screen).toContain("const checked = picked !== null ? r.value === picked : r.checked;");
    expect(advanced).toContain("const shown = view && now ? withPending(view, now, pending) : null;");
    expect(advanced).toContain("checked={shown.contextTokens === n}");
    expect(advanced).toContain("if (pending.onlyOwner !== undefined) return;");
    expect(advanced).toContain(
      "pending.accountPinned === undefined && void save({ accountPinned: !shown.accountPinned })",
    );
  });

  test("an AI that didn't load asks again, and the dock and the effort settle on the drawer's spring", async () => {
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const files = ["AgentAiScreen.tsx", "AgentAdvancedScreen.tsx", "AgentSetupScreen.tsx"];
    for (const file of files) {
      const source = await read(file);
      expect([file, source.includes("<LoadFailed")]).toEqual([file, true]);
    }
    const screen = await read("AgentAiScreen.tsx");
    // The dock slides as a drawer (the theme's `motion.sheet`: 300 ms, 0.8), its shared values read and set as worklets
    // want them (`.get()`/`.set()`).
    expect(screen).toContain("withSpring(shown ? 0 : 1, motion.sheet)");
    expect(screen).not.toContain("stiffness");
    expect(screen).not.toMatch(/\b(out|height|pos|step|track|clock)\.value\b/);
  });

  test("its page: the account first (the plan choice), then the model with how to give what it needs, a refused key's own row", async () => {
    // The screens are components the tests can't render: what they wire in, as text.
    const screen = await Bun.file(new URL("../../src/features/ai/AgentAiScreen.tsx", import.meta.url).pathname).text();
    // Conta, Modelo and Esforço as the one choice every picker shares.
    const accountAt = screen.indexOf('<GroupedHeader>{t("agentPage.work.brain.account")}</GroupedHeader>');
    expect(accountAt).toBeGreaterThan(0);
    expect(screen.indexOf('target={{ kind: "agent", agentId, personal: isPersonalAgent(agent) }}')).toBeGreaterThan(
      accountAt,
    );
    // An account of another maker switches what thinks too.
    expect(screen).toContain(
      "const input = { ...(a ? { brain: a.kind } : kind ? { brain: kind } : {}), ...accountInput(view, a) };",
    );
    // A tap takes it at once, another agent's login moved, said under the account with Undo: no line asking first,
    // never an alert.
    expect(screen).toContain("save(others.length > 0 ? { ...input, moveAccount: true } : input, null)");
    expect(screen).not.toContain("setAsking");
    expect(screen).not.toContain("Alert.alert");
    expect(screen).toMatch(/model\?\.needs \? t\(`brain\.modelHow\.\$\{model\.needs\}`\)/);
    // "Add account" at the list's foot opens its own screen; signing in again (a refused key's new key too) opens that
    // account's sign-in for the agent.
    expect(screen).toContain('onPress={() => (signInAgain && current ? signIn(current, "again") : startAdd())}');
    expect(screen).toMatch(/refused\s*\?\s*t\("aiAccounts\.page\.newKey"\)/);
    expect(screen).toContain('brain: ai === "key" ? r.label : thinksWith(t, ai, r.label),');
    // What a model needs is behind the ⓘ at its row's end, not a line of the row.
    expect(screen).toContain('hint: { name: t("common.about", { label: r.label }), text: r.note }');
    expect(screen).not.toContain("belowText: r.note");
    const t = await translator("pt-BR");
    expect(t("brain.modelHow.paidTraining")).toBe(
      "O provedor deste modelo pode usar os pedidos para treiná-lo. No OpenCode, em Settings\u00a0›\u00a0Privacy, ligue a permissão para os modelos pagos. Sem ela, este modelo não responde.",
    );
    expect(t("agentPage.work.brain.account")).toBe("Conta");
    expect(t("brain.modelHow.globalRegion")).toBe(
      "Ligue a região Global no OpenCode, em Settings\u00a0›\u00a0Privacy. Sem ela, este modelo não responde.",
    );
    const refused = account("oc", { provider: "opencode", keyHint: "Ex2b", status: "signed_out" });
    expect(accountRow(t, { login: refused, usedBy: [], also: false }, "Ada", "pt-BR").sub).toBe(
      "A chave foi recusada: troque por uma nova.",
    );
    expect(t("aiAccounts.page.newKey")).toBe("Trocar a chave");
  });

  test("Codex on a Windows computer without MXC: an ⓘ by Conta in every picker and by Codex on the computer's screen, never a line", async () => {
    const read = (file: string) =>
      Bun.file(new URL(`../../src/features/${file}`, import.meta.url).pathname)
        .text()
        .then((text) => text.replace(/\s+/g, " "));
    const [choice, computer] = await Promise.all([read("ai/AiChoice.tsx"), read("settings/MachineScreen.tsx")]);
    // As the web's Conta, in the choice every picker shares (an agent's, a new agent's, a mission's, Lodi's): its ⓘ,
    // from the row picked. Never Lodi's, whose turns run no commands (`sandboxPartial`).
    expect(choice).toContain(
      'active && state.sandboxPartial(active) ? { name: t("common.about", { label: t("mobile.aiHub.choice.account") }), text: t("brain.sandboxPartial") } : null;',
    );
    expect(choice).toContain(
      'label={t("mobile.aiHub.choice.account")} value={extraOn?.option.label ?? account?.label ?? ""} {...(partial ? { hint: partial } : {})}',
    );
    // The computer's Codex row: the same words as the web's ⓘ (`codexSandboxNote`), behind an ⓘ of its own.
    expect(computer).toContain('const note = tool === "codex" ? codexSandboxNote(t, m) : null;');
    expect(computer).toContain('{...(note ? { hint: { name: t("common.about", { label }), text: note } } : {})}');
  });

  test("the agent's AI opens its model on a page of its own, pushed over it", async () => {
    // The screens are components the tests can't render: what they wire in, as text.
    const screen = await Bun.file(new URL("../../src/features/ai/AgentAiScreen.tsx", import.meta.url).pathname).text();
    expect(screen).toContain("router.push(`/agent-model/");
    expect(screen).toContain("void save(modelInput(r.value, view), done);");
    expect(screen).toContain("modelSections(rows).map(");
    expect(screen).toContain("<GroupedHeader>{providerLabel(s.maker)}</GroupedHeader>");
    expect(screen).toContain('hint: { name: t("common.about", { label: r.label }), text: r.note }');
    const route = await Bun.file(
      new URL("../../app/(app)/(main,sheet)/agent-model/[id].tsx", import.meta.url).pathname,
    ).text();
    expect(route).toContain("<AgentModelScreen agentId={id");
  });

  test("a sign-in through a restart or a reconnect: Reconectando while reads fail, the same sign-in kept, then a failure", async () => {
    // The flow and its panel are components the tests can't render: what they wire in, as text. How long reads may
    // fail, and which failures pass, are the client's `loginRead` (its tests pin them).
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [flow, connect] = await Promise.all([read("AddAccount.tsx"), read("ConnectAiSteps.tsx")]);
    expect(flow).toContain("const read = loginRead(status);");
    expect(flow).not.toContain("status.isError");
    expect(flow).toMatch(/read === "reconnecting" \? t\("agentPage\.work\.brain\.add\.reconnecting"\)/);
    // Past the wait, the computer that didn't answer; what the computer says still shows at once.
    expect(flow).toContain('const noAnswer = startFailed !== null || read === "noAnswer";');
    expect(flow).toMatch(
      /: noAnswer\s*\?\s*\(startFailed \?\? t\("agentPage\.work\.brain\.add\.startFailed", \{ computer \}\)\)/,
    );
    expect(flow).toContain('result?.state === "failed" || result?.state === "expired"');
    // Its computer offline mid-sign-in: the steps stay, with no offline card or key over them, and nothing restarts.
    expect(connect).toContain(
      'const steps = ready || gate.state === "preparing" || (gate.state === "offline" && signingIn);',
    );
    expect(connect).toContain('} else if (why && !(gate.state === "offline" && signingIn)) {');
    expect(connect).toContain("offersKeyNow(gate, hold !== null, mayAddKey) && !signingIn");
    expect(connect).toContain("onSigningIn={setSigningIn}");
    expect(flow).toMatch(
      /useEffect\(\(\) => \{\s*onSigningIn\?\.\(begun\);\s*return \(\) => onSigningIn\?\.\(false\);/,
    );
    // Claude's code meanwhile: Reconectando by its field, a code that lands there waits for Enviar (`take` sends only
    // to a ready computer), and one that couldn't go says the computer didn't answer, never to check the code.
    expect(flow).toContain('side={read === "reconnecting" ? waiting : undefined}');
    expect(flow).toContain('setSendFailed(loginReadPasses(error) ? "away" : "refused");');
    expect(flow).toMatch(
      /sendFailed === "away"\s*\?\s*t\("agentPage\.work\.brain\.add\.startFailed", \{ computer \}\)/,
    );
    expect((await translator("pt-BR"))("agentPage.work.brain.add.reconnecting")).toBe("Reconectando…");
    expect((await translator("en"))("agentPage.work.brain.add.reconnecting")).toBe("Reconnecting…");
  });

  test("Usar em outros agentes says the setup as the web does: brain, the model it runs, what differs (ADR 0094)", async () => {
    const t = await translator("pt-BR");
    const claude: AgentBrain["options"][number] = {
      kind: "claude_code",
      available: true,

      models: [
        { value: "opus", label: "Opus" },
        { value: "sonnet", label: "Sonnet", recommended: true },
      ],
      defaultModel: "sonnet",
    };
    const view = {
      brain: "claude_code" as const,
      effectiveModel: "opus",
      options: [claude],
      accounts: [],
      account: null,
    };
    const now = {
      effort: "high" as const,
      speed: "standard" as const,
      contextTokens: null,
      onlyOwner: true,
    };
    expect(setupWords(t, "pt-BR", view, { now })).toBe("Opus pelo plano do Claude · Esforço alto");
    expect(setupWords(t, "pt-BR", view, { now: { ...now, speed: "fast" } })).toBe(
      "Opus pelo plano do Claude · Esforço alto · Velocidade rápida",
    );
    // On a coding plan, its own model; everything at its default says nothing more.
    const glm = { ...view, effectiveModel: "sonnet", accounts: [account("glm", { provider: "zai" })], account: "glm" };
    expect(setupWords(t, "pt-BR", glm, { now: { ...now, effort: "medium" } })).toBe("GLM-5.3 pelo GLM Coding");
    // Its Autonomia last, as on the web; one that changes only it can take it, and the toast says so.
    expect(setupWords(t, "pt-BR", { ...view, autonomy: "never" }, { now })).toBe(
      "Opus pelo plano do Claude · Esforço alto · Autonomia: Não pergunta",
    );
    const advanced = await Bun.file(
      new URL("../../src/features/ai/AgentAdvancedScreen.tsx", import.meta.url).pathname,
    ).text();
    // Velocidade as on the web: only where it fits, read-only for who can't edit, saved at once.
    expect(advanced).toContain("{viewSpeedFits(view) ? (");
    expect(advanced).toContain('t("agentPage.work.brain.speedText")');
    expect(advanced).toContain("disabled={!view.canEdit}");
    expect(advanced).toContain('speed: viewSpeedFits(view) ? view.speed : "standard"');
    // No switch to answer through the API or to spend paid extra usage, as on the web.
    expect(advanced).not.toContain("fallback");
    const setup = await Bun.file(
      new URL("../../src/features/ai/AgentSetupScreen.tsx", import.meta.url).pathname,
    ).text();
    expect(setup).toContain("disabled={busy || !changes(r)}");
    expect(setup).toContain('t("agentPage.work.brain.copy.autonomyOnly", { count: autonomyOnly })');
    // "Levar a autonomia" over the agents, as on the web: off, the setup and its words leave it out.
    expect(setup).toContain("toggle={withAutonomy}");
    expect(setup).toContain("brain.data && !withAutonomy ? { ...brain.data, autonomy: undefined } : brain.data");
    expect(t("agentPage.work.brain.copy.withAutonomyLine", { value: t("missions.commandApproval.never") })).toBe(
      "Não pergunta, como neste agente. Desligado, cada um fica com a sua.",
    );
    const screen = await Bun.file(new URL("../../src/features/ai/AgentAiScreen.tsx", import.meta.url).pathname).text();
    // In "More options", as on the web, with the accounts' own screen.
    expect(advanced).toContain("onPress={() => router.push(`/agent-setup/${agentId}` as never)}");
    expect(advanced).toContain('label={t("agentPage.work.brain.copy.row")}');
    expect(advanced).toContain('label={t("aiHub.choice.manage")}');
    // Read for whether the plan's paid usage is its to spend, never a switch.
    expect(screen.match(/extraUsage/g)).toEqual(["extraUsage"]);
    const route = await Bun.file(
      new URL("../../app/(app)/(main,sheet)/agent-setup/[id].tsx", import.meta.url).pathname,
    ).text();
    expect(route).toContain("<AgentSetupScreen agentId={id");
  });

  test("Voltar ao padrão on an API key gives the effort back to the model, Automático too; nothing chosen saves none", () => {
    const base = { effort: null, speed: "standard" as const, contextTokens: null, onlyOwner: true };
    const key = { brain: "model" as const, onlyOwner: true };
    expect(advancedResetInput(key, { ...base, effort: "high", contextTokens: 400_000 }, false)).toEqual({
      contextTokens: null,
      effort: "auto",
    });
    expect(advancedResetInput(key, { ...base, effort: "high" }, true)).toEqual({ contextTokens: null, effort: "auto" });
    expect(advancedResetInput(key, base, false)).toEqual({ contextTokens: null });
    // On a computer, Medium, its default; "Automático" keeps picking its own.
    const plan = { brain: "claude_code" as const, onlyOwner: true };
    expect(advancedResetInput(plan, { ...base, effort: "high" }, false)).toEqual({
      contextTokens: null,
      effort: "medium",
    });
    expect(advancedResetInput(plan, { ...base, effort: "high" }, true)).toEqual({ contextTokens: null });

    // "Só esta conta" on goes back off; off, or not shown, it is left out.
    expect(advancedResetInput(plan, { ...base, accountPinned: true }, true)).toEqual({
      contextTokens: null,
      accountPinned: false,
    });
    expect(advancedResetInput(plan, { ...base, accountPinned: false }, true)).toEqual({ contextTokens: null });
  });

  test("Usar em outros agentes on other people's plans asks once before saving, naming every owner", async () => {
    const t = await translator("pt-BR");
    const claude = { kind: "claude_code" as const, provider: null };
    expect(setupPlanQuestion(t, claude, [])).toBeNull();
    expect(
      setupPlanQuestion(t, claude, [
        { agent: "Ada", owner: "João" },
        { agent: "Atlas", owner: "João" },
        { agent: "Lia", owner: "Bia" },
      ]),
    ).toEqual({
      title: "Usar os planos de João e Bia?",
      description: [
        "As conversas com Ada e Atlas vão usar o plano do Claude de João e os limites dele. João vai receber um email avisando.",
        "As conversas com Lia vão usar o plano do Claude de Bia e os limites dele. Bia vai receber um email avisando.",
      ].join("\n"),
    });
    // Asked before anything saves: Cancelar returns before the one call.
    const setup = await Bun.file(
      new URL("../../src/features/ai/AgentSetupScreen.tsx", import.meta.url).pathname,
    ).text();
    const asked = setup.indexOf("await confirmQuestion(t, setupPlanQuestion(");
    expect(asked).toBeGreaterThan(-1);
    expect(setup.indexOf("api.agents.applySetup(")).toBeGreaterThan(asked);
    expect(setup.match(/api\.agents\.applySetup\(/g)).toHaveLength(1);
  });

  test("Criar agente on the phone thinks with the last setup: the API's model and key, or a plan saved right after", async () => {
    expect(newAgentAi(null)).toEqual({
      model: "auto",
      credentialId: null,
      contextTokens: null,
      plan: null,
      connect: null,
    });
    const api = { brain: "model" as const, model: "claude-opus-5-5", key: "k1", contextTokens: 400_000 };
    expect(newAgentAi(api)).toEqual({
      model: "claude-opus-5-5",
      credentialId: "k1",
      contextTokens: 400_000,
      plan: null,
      connect: null,
    });
    // A model no key runs now starts on Automático, and a key the creator can't see isn't sent, as on the web.
    const runs = { ownerIsMe: true, usable: new Set(["claude-opus-5-5"]), keys: [] };
    expect(newAgentAi(newAgentStart(api, { ...runs, usable: new Set() }))).toMatchObject({
      model: "auto",
      credentialId: null,
    });
    expect(newAgentAi(newAgentStart(api, runs))).toMatchObject({ model: "claude-opus-5-5", credentialId: null });
    const screen = await Bun.file(
      new URL("../../src/features/agents/NewAgentScreen.tsx", import.meta.url).pathname,
    ).text();
    expect(screen).toContain('{ brain: "model", contextTokens: thinks.contextTokens }');
    const input = { brain: "claude_code" as const, account: "a1", model: "opus", effort: "high" as const };
    expect(
      newAgentAi({
        brain: "claude_code",
        machineId: "m1",
        computer: "MacBook",
        account: { id: "a1", label: "Claude" },
        input,
      }),
    ).toEqual({
      model: "auto",
      credentialId: null,
      contextTokens: null,
      plan: { machineId: "m1", input },
      connect: null,
    });
    // The setup's Autonomia goes at creation, with the API's model or a plan.
    expect(newAgentAi({ ...api, autonomy: "never" })).toMatchObject({ model: "claude-opus-5-5", autonomy: "never" });
    const plan = { brain: "claude_code" as const, machineId: "m1", computer: "MacBook", account: null, input };
    expect(newAgentAi({ ...plan, autonomy: "always" })).toMatchObject({ model: "auto", autonomy: "always" });
    expect(newAgentAi(null).autonomy).toBeUndefined();
    expect(screen).toContain("...(thinks.autonomy ? { autonomy: thinks.autonomy } : {})");
  });

  test("Criar agente on the phone: anything Quem pensa offers, as the web's step sends it", async () => {
    expect(pickedAi({ kind: "model", model: "claude-sonnet-5-5" }, [])).toMatchObject({
      model: "claude-sonnet-5-5",
      plan: null,
      connect: null,
    });
    expect(
      pickedAi({ kind: "claude_code", choice: "opencode", machineId: "m1", accountId: "acc-go", model: "glm-5.3" }, []),
    ).toMatchObject({
      model: "auto",
      connect: null,
      plan: { machineId: "m1", input: { brain: "claude_code", account: "acc-go", model: "glm-5.3" } },
    });
    // Automático on a plan is the agent's own already: only the brain is saved. The computer's own ChatGPT sign-in
    // thinks for my agents there: nothing to connect.
    const signedIn = [
      { machineId: "m1", name: "Mac", online: true, mine: true, canAdd: true, keys: true, own: { codex: {} } },
    ] as never;
    const codex = pickedAi({ kind: "codex", choice: "chatgpt", machineId: "m1", model: "auto" }, signedIn);
    expect(codex.plan).toEqual({ machineId: "m1", input: { brain: "codex" } });
    expect(codex.connect).toBeNull();
    // Not signed in there (or not my computer): the plan is saved, then ChatGPT's sign-in opens, as on the web.
    expect(pickedAi({ kind: "codex", choice: "chatgpt", machineId: "m1", model: "auto" }, []).connect).toBe("chatgpt");
    expect(pickedAi({ kind: "claude_code", choice: "claude", machineId: "m1", model: "auto" }, signedIn).connect).toBe(
      "claude",
    );
    // A coding plan with no key yet: made on Automático, Connect opens on that plan once it exists.
    expect(pickedAi({ kind: "connect", choice: "opencode" }, [])).toMatchObject({
      model: "auto",
      plan: null,
      connect: "opencode",
    });
    const screen = await Bun.file(
      new URL("../../src/features/agents/NewAgentScreen.tsx", import.meta.url).pathname,
    ).text();
    expect(screen).toContain("openConnectAi({ agentId: agent.id, plan: thinks.connect })");
    // "Quem pensa" is the one AI choice, for an agent still being made: kept here, applied once it exists.
    expect(screen).toMatch(/<AiChoiceFields\s+target=\{NEW_AGENT\}/);
    expect(screen).toContain("onChange={(next) => editNewAgent({ aiPick: next, optionsBefore: null })}");
    expect(screen).not.toContain('from "./brain-pick"');
    // No last setup: a plan account of mine (one connected before I had an agent) thinks for it, as on the web.
    expect(screen).toContain("(proposed || start ? null : (ownPlan ?? null))");
    expect(screen).toContain("const ownPlan = planAccountOption(brainOptions);");
  });

  test("Criar agente's one AI choice: what it shows first, and what a pick sends, as the web's", () => {
    const plan = {
      kind: "claude_code" as const,
      choice: "claude" as const,
      machineId: "m1",
      accountId: "a1",
      model: "auto",
    };
    expect(newAgentChoice(plan, null, true)).toEqual({
      brain: "claude_code",
      machineId: "m1",
      account: "a1",
      model: null,
    });
    const api = { brain: "model" as const, model: "claude-opus-5-5", key: "k1", contextTokens: null };
    expect(newAgentChoice(undefined, api, true)).toEqual({ brain: "model", model: "claude-opus-5-5", key: "k1" });
    expect(newAgentChoice(undefined, null, true)).toEqual({ brain: "model", model: "auto", key: null });
    // Nothing runs it: no choice, only Conectar uma IA.
    expect(newAgentChoice(undefined, null, false)).toBeNull();
    // A key: its model and key at creation; an effort saved right after, on no computer.
    expect(chosenAi({ brain: "model", model: "claude-sonnet-5-5", key: "k2" }, "never")).toEqual({
      model: "claude-sonnet-5-5",
      credentialId: "k2",
      contextTokens: null,
      plan: null,
      autonomy: "never",
      connect: null,
    });
    expect(chosenAi({ brain: "model", model: null, effort: "high" }, undefined)).toMatchObject({
      model: "auto",
      plan: { machineId: null, input: { effort: "high" } },
    });
    // A plan account: Automático at creation, then its computer and its "Quem pensa".
    expect(
      chosenAi({ brain: "codex", account: "a2", machineId: "m2", model: "gpt-5.5", effort: "low" }, undefined),
    ).toMatchObject({
      model: "auto",
      credentialId: null,
      plan: { machineId: "m2", input: { brain: "codex", account: "a2", model: "gpt-5.5", effort: "low" } },
    });
  });

  test("a plan connected with no agent yet: Criar um agente com este plano opens Criar agente thinking with it", async () => {
    const read = (path: string) => Bun.file(new URL(`../../${path}`, import.meta.url).pathname).text();
    const [sheet, route, screen, steps] = await Promise.all([
      read("src/features/ai/ConnectAi.tsx"),
      read("app/(app)/(main,sheet)/new-agent/index.tsx"),
      read("src/features/agents/NewAgentScreen.tsx"),
      read("src/features/ai/ConnectAiSteps.tsx"),
    ]);
    // For whoever may make agents, never over one being made.
    expect(sheet).toContain('ask.forNew !== "1" && makesAgents(org) ? planAccount');
    expect(sheet).toContain("/new-agent?account=");
    expect(sheet).toContain("encodeURIComponent(makeWith.id)");
    expect(route).toContain('accountId={typeof account === "string" && account ? account : null}');
    // That account wins over the workspace's last setup; a pick made in Quem pensa still wins over it.
    expect(screen).toContain("connectedHere ?? (pick ? null : (askedPlan ??");
    // Someone else's computer: a computer of their own is the way on, for whoever may connect one.
    expect(steps).toContain('elsewhere && can(org, "pair_computers") ?');
    expect(steps).toContain('label={t("connectAi.connectMine")} onPress={onComputer}');
  });
});

test("a Cursor sign-in on the phone: its own steps, or its API key when chosen, never Claude's code", async () => {
  // The flow is a component the tests can't render: what it wires in, as text.
  const flow = await Bun.file(new URL("../../src/features/ai/AddAccount.tsx", import.meta.url).pathname).text();
  expect(flow).toContain('} else if (kind === "cursor") {');
  expect(flow).toContain("agentPage.work.brain.add.cursorFinish");
  expect(flow).toContain("signInKey(planId, kind, cursorKey)");
  expect(signInKey(undefined, "cursor", false)).toEqual({ plan: undefined, provider: undefined });
  expect(signInKey(undefined, "cursor", true)).toEqual({ plan: CURSOR_KEY_PLAN, provider: "cursor" });
  expect(signInKey(undefined, "claude_code", true).plan).toBeUndefined();
  expect(signInKey("zai", "claude_code", false)).toEqual({ plan: planOf("zai") as never, provider: "zai" });
});

describe("Seus planos' rows", () => {
  test("a list row keeps 14 above and below its words and a card's 16 at its sides", () => {
    const row = readFileSync(join(import.meta.dir, "../../src/ui/Row.tsx"), "utf8");
    expect(row).toContain("paddingHorizontal: CARD_PAD,\n          paddingVertical: 14,");
    expect(row).toContain("left: leading ? CARD_PAD + LEAD + 12 : CARD_PAD,");
    // Android: Material's list item, 10 above and below its words, 56 tall with a title alone (72 and 88 with more).
    expect(row).toContain("const M3_ROW = { oneLine: 56, twoLine: 72, threeLine: 88, padY: 10 } as const;");
    expect(row).toContain("paddingVertical: M3_ROW.padY,");
  });
});

describe("Connect an AI's steps line", () => {
  test("the two ways are step 1, every page after them step 2, a page that connected something step 3", () => {
    expect(flowStep({ page: "home" }, false)).toBe(1);
    for (const view of [
      { page: "plans" },
      { page: "plan", choice: "chatgpt" },
      { page: "key" },
      { page: "makers" },
    ] as const)
      expect(flowStep(view, false)).toBe(2);
    expect(flowStep({ page: "key" }, true)).toBe(3);
    expect(flowStep({ page: "home" }, true)).toBe(3);
  });
});

describe("Outro provedor on the phone", () => {
  test("the API under a header across the width, Buscar modelos on the add line's header, + in the field, × per model", async () => {
    // The screen is a component the tests can't render: what it wires in, as text.
    const form = await Bun.file(new URL("../../src/features/ai/EndpointForm.tsx", import.meta.url).pathname).text();
    expect(form).toContain('<GroupedHeader>{t("endpoint.style")}</GroupedHeader>');
    expect(form).toContain('wide="fit"');
    expect(form.indexOf('t("endpoint.style")')).toBeLessThan(form.indexOf('t("endpoint.address")'));
    expect(form).toMatch(
      /<GroupedHeader\s+aside=\{\s*<Button\s+variant="text"\s+size="sm"\s+label=\{t\("endpoint\.fetch"\)\}/,
    );
    expect(form).toContain('<IconButton icon="plus" label={t("endpoint.add")}');
    expect(form).toContain("withoutModel(d, m.id)");
  });
});

describe("the order of use at a limit (ADR 0041 §6)", () => {
  const limited = usage(100);
  const view = (
    over: Partial<
      Pick<AgentBrain, "accounts" | "account" | "accountPinned" | "scope" | "brain" | "ownSignIn" | "ownUsage">
    > = {},
  ) => ({
    brain: "claude_code" as const,
    ownSignIn: false,
    ownUsage: {},
    accounts: [
      account("own", { usage: limited, shared: true, useOrder: 0 }),
      account("next", { usage: usage(20), shared: true, useOrder: 1 }),
    ],
    account: "own" as string | null,
    ...over,
  });
  /** What the screen reads of it: whether it moves on, whether it waits, and with which account meanwhile. */
  const at = (v: ReturnType<typeof view>, owner = "u1") => {
    const chain = agentChain(v, owner);
    return { moves: chain.moves, waits: chain.waits, with: chain.goesOnWith?.id ?? null };
  };

  test("it moves on while another account of its order has room, and waits only when none has or it is pinned", () => {
    expect(at(view())).toEqual({ moves: true, waits: false, with: "next" });
    const full = view({
      accounts: [account("own", { usage: limited, shared: true }), account("next", { usage: limited, shared: true })],
    });
    expect(at(full)).toEqual({ moves: true, waits: true, with: null });
    expect(at(view({ accountPinned: true }))).toEqual({ moves: false, waits: true, with: null });
  });

  test("on its computer's own sign-in, the accounts of its order take its runs at its limit too", () => {
    const own = view({ account: null, ownSignIn: true, ownUsage: { claude_code: limited } });
    expect(at(own)).toEqual({ moves: true, waits: false, with: "next" });
    expect(agentChain(own, "u1").next?.map((a) => a.id)).toEqual(["own", "next"]);
    // A computer's own sign-in that can't think for it (someone else connected the computer): nothing to say.
    expect(agentChain(view({ account: null, ownSignIn: false }), "u1").next).toBeNull();
    expect(at(view({ account: null, ownSignIn: true, ownUsage: { claude_code: usage(10) } }))).toEqual({
      moves: true,
      waits: false,
      with: null,
    });
  });

  test("alone on an added account, its computer's own sign-in first is the way out where it thinks for it with room", () => {
    const alone = view({ accounts: [account("own", { usage: usage(30), shared: true })], ownSignIn: true });
    expect(agentChain(alone, "u1").ownFirst).toBe(true);
    // Something follows it already, the sign-in can't think for it, or it is pinned: never offered.
    expect(agentChain(view({ ownSignIn: true }), "u1").ownFirst).toBe(false);
    expect(agentChain({ ...alone, ownSignIn: false }, "u1").ownFirst).toBe(false);
    expect(agentChain({ ...alone, accountPinned: true }, "u1").ownFirst).toBe(false);
    // At its limit, only while the sign-in has room.
    const atLimit = { ...alone, accounts: [account("own", { usage: limited, shared: true })] };
    expect(agentChain({ ...atLimit, ownUsage: { claude_code: usage(10) } }, "u1").ownFirst).toBe(true);
    expect(agentChain({ ...atLimit, ownUsage: { claude_code: limited } }, "u1").ownFirst).toBe(false);
  });

  test("the right hand: its person's own AI goes on with that person's accounts only, the workspace's waits", () => {
    const theirs = view({
      scope: "mine",
      accounts: [
        account("own", { usage: limited, shared: true, mine: true }),
        account("next", { usage: usage(20), shared: true, mine: false, ownerId: "u2" }),
      ],
    });
    expect(at(theirs)).toEqual({ moves: false, waits: true, with: null });
    expect(at(view({ scope: "mine" }))).toEqual({ moves: true, waits: false, with: "next" });
    expect(at(view({ scope: "workspace" }))).toEqual({ moves: false, waits: true, with: null });
  });

  test("Move up and Move down: none up for the first, none down for the last, nothing for who may not move it", () => {
    const order = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(orderMoves(order, { id: "a", canMove: true })).toEqual([{ step: 1, index: 1 }]);
    expect(orderMoves(order, { id: "b", canMove: true })).toEqual([
      { step: -1, index: 0 },
      { step: 1, index: 2 },
    ]);
    expect(orderMoves(order, { id: "c", canMove: true })).toEqual([{ step: -1, index: 1 }]);
    expect(orderMoves(order, { id: "b", canMove: false })).toEqual([]);
  });

  test("an account signed in once per agent is one row in Contas de IA and one place in the order", () => {
    const team = (id: string, over: Partial<MachineAccount> = {}) =>
      ({
        ...account(id, { email: "walter@example.com", sameAs: "t1", ...over }),
        machineId: "m1",
      }) as MachineAccount & {
        machineId: string;
      };
    const rows = ownAccountRows([
      team("t1", { usedBy: ["Ada"], status: "signed_out" }),
      team("t2", { usedBy: ["Theo"] }),
      team("t3", { usedBy: [] }),
      { ...account("p", { email: "pessoal@example.com", sameAs: "p" }), machineId: "m1" },
    ]);
    expect(rows.map((r) => [r.account.id, r.account.usedBy, r.logins.map((l) => l.id)])).toEqual([
      ["t2", ["Ada", "Theo"], ["t1", "t2", "t3"]],
      ["p", [], ["p"]],
    ]);
    // The row reads every login of it: Ada's ended though the row goes by Theo's.
    expect(rows.map((r) => r.signedOut.map((l) => l.id))).toEqual([["t1"], []]);
    const order = [
      { id: "t1", sameAs: "t1" },
      { id: "p", sameAs: "p" },
      { id: "t2", sameAs: "t1" },
    ];
    expect(orderMoves(order, { id: "t2", canMove: true })).toEqual([{ step: 1, index: 1 }]);
    expect(orderMoves(order, { id: "p", canMove: true })).toEqual([{ step: -1, index: 0 }]);
  });

  test("Connect an AI's first page as the web's list: few rows by owner, many the three with most room and the rest a row away", () => {
    const r = (key: string, group: string, used: number | null) => ({
      key,
      group: { key: group, label: group },
      usage: used === null ? null : usage(used),
    });
    const few = haveLayout(
      [r("w", "owner:u2", 10), r("k", "keys", null), r("m", "mine", 50)],
      [
        { key: "owner:u2", text: "Mais 2" },
        { key: "owner:u3", text: "Mais 1" },
      ],
    );
    expect(few.best).toBeNull();
    expect(few.groups.map((g) => [g.key, g.rows.map((x) => x.key), g.note])).toEqual([
      ["mine", ["m"], null],
      ["keys", ["k"], null],
      ["owner:u2", ["w"], "Mais 2"],
      ["owner:u3", [], "Mais 1"],
    ]);
    const many = haveLayout(
      [r("a", "mine", 90), r("b", "mine", 10), r("c", "owner:u2", 40), r("d", "owner:u2", 20)],
      [{ key: "owner:u2", text: "Mais 1" }],
    );
    expect(many.best?.map((x) => x.key)).toEqual(["b", "d", "c"]);
    expect(many.groups.map((g) => g.note)).toEqual(["Mais 1"]);
    // "Todas as contas": every row, by owner, however many.
    const every = haveLayout(
      [r("a", "mine", 90), r("b", "mine", 10), r("c", "owner:u2", 40), r("d", "owner:u2", 20)],
      [],
      true,
    );
    expect(every.best).toBeNull();
    expect(every.groups.flatMap((g) => g.rows.map((x) => x.key))).toEqual(["a", "b", "c", "d"]);
    // "Todas as contas" is still the first step: the person picks a way there.
    expect(flowStep({ page: "have" }, false)).toBe(1);
  });

  test("an account a run never moves to has no Move up or Move down, and the others step over it", () => {
    const order = [{ id: "a" }, { id: "solo", movable: false }, { id: "b" }];
    expect(orderMoves(order, { id: "solo", canMove: true })).toEqual([]);
    expect(orderMoves(order, { id: "b", canMove: true })).toEqual([{ step: -1, index: 0 }]);
  });

  test("the screens: the order with Move up and Move down, the pin switch, the limit's way out only when it waits", async () => {
    const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
    const [accounts, ai, advanced, note] = await Promise.all([
      read("AiAccountsScreen.tsx"),
      read("AgentAiScreen.tsx"),
      read("AgentAdvancedScreen.tsx"),
      read("UsagePauseCard.tsx"),
    ]);
    // The order numbers the account rows themselves: each account once, never a second list.
    expect(accounts).toContain("rows.filter((a) => !placed.has(a.id)).map((a) => accountRow(a))");
    expect(accounts).toContain("if (mine) return accountRow(mine, g, n);");
    expect(accounts).toContain("...(g && placedAs ? moves(g, placedAs) : []),");
    expect(accounts).toContain("filter((g) => orderAccounts(g.accounts).length > 1)");
    expect(accounts).toContain("{orderAccounts(g.accounts).map((block, i) => {");
    expect(accounts).toContain("const owned = ownAccountRows(ai.data?.accounts ?? []);");
    // The note and "Entrar de novo" of a row come from every login of its account, as the web's.
    expect(accounts).toContain("const note = signInNote(t, ownOf(a), Boolean(plan), i18n.language);");
    expect(accounts).toContain("onPress: () => signInAgain(againLogin(ownOf(a)) ?? a),");
    expect(accounts).toContain("loginsOf(a).some(offersSignInAgain)");
    // Someone else's account in an order reads its newest usage, as the viewer's own rows do.
    expect(accounts).toContain("const usage = newestUsage(block);");
    expect(accounts).toContain("disabled={g !== undefined && moving}");
    // At its limit with nowhere to go, it says the agent waits; the way out is the list over it, each row with how
    // full its plan is, never a second list of offers under it.
    expect(ai).toContain('? t("agentPage.work.brain.v2.fullWait", g)');
    expect(ai).not.toContain("offers.map(");
    expect(ai).toContain("const offers = waits && kind && view ?");
    expect(ai).toContain('t("agentPage.work.brain.limit.now", { account: accountInLine(t, chain.goesOnWith) })');
    expect(ai).toContain("{[accountNote, limitLine]");
    // One more account: at the limit for this agent now, on its own sign-in as "Add account"'s, before it next in its
    // order on the agent's computer (the web's two ways in). Its computer's own sign-in first comes before it where
    // that thinks for it.
    expect(ai).toContain('label={t("usageCard.addAccount")}');
    expect(ai).toContain("router.push(agentSignInHref(agentId, { plan, from }) as never);");
    expect(ai).toContain("...(view?.computer ? { machine: view.computer.machineId } : {}),");
    expect(ai).toContain("const ownFirst = allowed && alone && ownRow && chain.ownFirst;");
    // Its words wrap: in German, French or Russian they are longer than a phone's row.
    expect(ai).toMatch(/label=\{t\("agentPage\.work\.brain\.limit\.ownFirst"\)\}\s+labelLines=\{0\}/);
    // The chat's note at a plan's limit: Connect an AI for that agent, on its plan's page.
    expect(note).toContain(
      'if (fix === "addAccount") openConnectAi({ agentId, ...(plan ? { plan: planOfKind(plan) } : {}) });',
    );
    expect(advanced).toContain("toggle={shown.accountPinned}");
    expect(advanced).toContain("accountPinned: pending.accountPinned ?? now.accountPinned");
  });
});

describe("Thinks with: what a tap on an account's row does", () => {
  const row = (login: MachineAccount, over: Partial<Parameters<typeof accountRowAct>[0]> = {}) =>
    accountRowAct({ now: false, usable: true, also: false, login, agentName: "Ada", signs: true, ...over });

  test("the one it thinks with; a free one is taken at once; another agent's login moves, one for all never", () => {
    expect(row(account("a"), { now: true })).toBe("current");
    expect(row(account("a"))).toBe("use");
    expect(row(account("a", { usedBy: ["Ada"] }))).toBe("use");
    expect(row(account("a", { usedBy: ["Theo"] }))).toBe("move");
    expect(row(account("a", { usedBy: ["Theo"], shared: true }))).toBe("use");
  });

  test("a sign-in first: one more login for this agent, or a signed-out one again, only by who signs in there", () => {
    expect(row(account("a"), { also: true })).toBe("also");
    expect(row(account("a"), { also: true, signs: false })).toBe("locked");
    const out = account("a", { status: "signed_out" });
    expect(row(out, { usable: false, reason: "signed_out" })).toBe("again");
    expect(row(out, { usable: false, reason: "signed_out", signs: false })).toBe("locked");
    // Someone else's signed-out login is theirs to sign in again.
    expect(row(account("a", { status: "signed_out", mine: false }), { usable: false, reason: "signed_out" })).toBe(
      "locked",
    );
    // Another agent's signed-out login thinks for nobody: not listed.
    expect(row(account("a", { status: "signed_out", usedBy: ["Theo"] }), { usable: false, reason: "signed_out" })).toBe(
      null,
    );
  });

  test("one the server says can't think for the agent is listed, dimmed with its reason", () => {
    expect(row(account("a", { mine: false }), { usable: false, reason: "not_allowed" })).toBe("locked");
  });
});

describe("Add account for an agent (the web's add screen on the phone)", () => {
  test("one row per AI, the others folded under Another plan, then the key; each row opens its own step for the agent", async () => {
    const read = (f: string) => Bun.file(new URL(`../../${f}`, import.meta.url).pathname).text();
    const [screen, route] = await Promise.all([
      read("src/features/ai/AgentAddAccountScreen.tsx"),
      read("app/(app)/(main,sheet)/agent-add-account/[id].tsx"),
    ]);
    expect(route).toContain('<AgentAddAccountScreen agentId={id ?? ""} {...(from ? { from } : {})} />');
    expect(screen).toContain('const ADD_FIRST: readonly PlanChoice[] = ["claude", "chatgpt", "gemini"];');
    expect(screen).toContain("{others ? ADD_MORE.map(row) : null}");
    // Every plan's own sign-in (Gemini's, Grok's and the rest too) and the key's page, as steps of the agent's brain
    // screens, never Connect an AI's first page.
    expect(screen).toContain('router.push(brainStepHref(agentId, { at: "plan", plan: c }, from) as never)');
    expect(screen).toContain('router.push(brainStepHref(agentId, { at: "key" }, from) as never)');
    // On a computer someone else connected: who connects a plan there.
    expect(screen).toContain('t("connectAi.accountsLocked"');
    expect(screen).toContain('t("agentPage.work.brain.add.have", { count: n })');
  });

  test("back on its AI, the account a sign-in brought is said with Undo, the others offered with Switch them too", async () => {
    const screen = await Bun.file(new URL("../../src/features/ai/AgentAiScreen.tsx", import.meta.url).pathname).text();
    expect(screen).toContain('line: t("agentPage.work.brain.v2.added", { ...g, account: said }),');
    // Undo, where it can put back what it had (not a key saved over another key: only said).
    expect(screen).toContain(': { action: t("agentPage.work.brain.v2.undo"), onPress: () => void undo() })}');
    expect(screen).toContain('action={t("agentPage.work.brain.v2.alsoSwitch")}');
    // Each change is a row with its button, never a link inside the sentence.
    expect(screen).toContain('<Button size="sm" variant="secondary" label={action} onPress={onPress} />');
  });
});

test("the phone's advanced effort picker distinguishes the stored CLI default from Sol", () => {
  const model = "gpt-6.2-sol";
  const view = { brain: "codex" as const, effectiveModel: model, model: null };
  const options = [
    {
      kind: "codex" as const,
      defaultModel: model,
      models: [{ value: model, label: "GPT-6.2 Sol", efforts: ["high", "ultra"] as ("high" | "ultra")[] }],
    },
  ];
  const levels = (brain: typeof view | (Omit<typeof view, "model"> & { model: string })) =>
    effortLevelsFor(brain.brain, agentEffortModel(brain), options);
  expect(levels(view)).toEqual(["low", "medium", "high"]);
  expect(levels({ ...view, model })).toEqual(["high", "ultra"]);
});

test("the effort is one row everywhere, at one height: Automático first on a plan, kept through model changes; the one choice saves with Desfazer and asks first inline", async () => {
  const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
  const row = await read("EffortRow.tsx");
  expect(row).toContain("const choices = effortChoices(kind, autoModel, levels, value);");
  expect(row).toContain("const shown = effortChoiceOf(kind, autoModel, levels, value);");
  // Against what shows: a stored level above the model's shows as the one under it, and picking that one saves it.
  expect(row).toContain("if (c !== shown) onChange(effortToSave(c, kind));");
  expect(row).not.toContain("numberOfLines");
  for (const file of ["AgentAiScreen.tsx", "AgentAdvancedScreen.tsx"]) {
    const source = await read(file);
    expect(source).toContain("effortLevelsFor(");
    expect(source).toContain("<EffortRow");
  }
  const choice = await read("AiChoice.tsx");
  expect(choice).toContain("state.efforts(active, autoModel ? null : model.value)");
  expect(choice).toContain('label: t("agentPage.work.brain.v2.undo"),');
  // Esforço is never unmounted by the model: no row of agents under it jumps.
  expect(choice).toMatch(
    /target\.kind !== "mission" &&\s+\(models\.length > 0 \|\| efforts === null \|\| efforts\.length > 0 \|\| state\.loading\) \?/,
  );
  expect(choice).not.toContain('"medium"');
  expect(choice).toContain("if (!controlled && aiChoiceAsks(row, agentId)) return setAsking(row);");
});

test("Desfazer after taking a login from another agent gives it back to that agent; an account at its limit says so on its row", async () => {
  const read = (file: string) => Bun.file(new URL(`../../src/features/ai/${file}`, import.meta.url).pathname).text();
  const screen = await read("AgentAiScreen.tsx");
  // What the agents losing it thought with is read before the move; Undo under the account puts it back after this one.
  expect(screen).toContain(
    "a && others.length > 0 ? await giveBackLogin(api.agents, orgId, loginHolders(a, agentId)) : undefined;",
  );
  expect(screen).toContain("...(giveBack ? { giveBack } : {}),");
  expect(screen).toMatch(/t\("agentPage\.work\.brain\.v2\.undone"\),\s*undefined,\s*undefined,\s*giveBack,/);
  const hook = await read("useSaveBrain.ts");
  expect(hook).toContain(
    'onPress: () => void save(undo, t("agentPage.work.brain.v2.undone"), undefined, undefined, giveBack),',
  );
  // Given back once this agent let go of it, before "Desfeito" is said; a failure says it failed.
  expect(hook.indexOf("await then?.();")).toBeGreaterThan(hook.indexOf("qc.setQueryData("));
  expect(hook.indexOf("await then?.();")).toBeLessThan(hook.indexOf("if (newest(input) && done !== null)"));
  // The other pickers (Lodi's) take it the same way.
  const choice = await read("AiChoice.tsx");
  expect(choice).toContain(
    "const giveBack = await giveBackLogin(api.agents, orgId, loginHolders(row.account, agentId));",
  );
  expect(choice).toMatch(/\.save\(before\)\s*\.then\(\(\) => giveBack\?\.\(\)\)\s*\.then\(\(\) => toast\(/);
  // Its button goes at once: a second tap while the agents losing it are read doesn't take it twice.
  const take = choice.slice(choice.indexOf("const take = async (row: AiChoiceRow, moves: boolean) => {"));
  expect(take.indexOf("setAsking(null);")).toBeGreaterThan(-1);
  expect(take.indexOf("setAsking(null);")).toBeLessThan(take.indexOf("await giveBackLogin("));
  // At its limit the agent would wait there: its row says how full it is in amber, before any tap.
  expect(screen).toContain(
    'const full = (a: MachineAccount) => a.usage != null && planState(a.usage, Date.now(), !lentTo(a)).state === "limited";',
  );
  expect(screen).toContain("...(r.usable && !out && text.value ? { value: text.value, full: full(a) } : {}),");
  expect(screen).toContain(
    '{...(r.value ? { value: r.value, ...(r.full ? { valueTone: "amber" as const } : {}) } : {})}',
  );
  expect(choice).toContain(
    '<Text variant="small" accessibilityRole="link" style={styles.link} onPress={link.onPress}>',
  );
});
