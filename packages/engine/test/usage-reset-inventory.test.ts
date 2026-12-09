import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";

const repo = resolve(import.meta.dir, "../../..");
const fields = new Set(["usageWait", "usagePause", "resetsAt", "waitResetsAt"]);

function enclosingFunction(node: ts.Node, source: ts.SourceFile): ts.Node {
  for (let parent = node.parent; parent && parent !== source; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) && parent.name) return parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer && ts.isArrowFunction(parent.initializer)) return parent;
  }
  return source;
}

function writes(node: ts.Node): string | undefined {
  if (
    (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
    node.name &&
    (ts.isIdentifier(node.name) || ts.isStringLiteralLikeNode(node.name))
  )
    return fields.has(node.name.text) ? node.name.text : undefined;
  if (ts.isBinaryExpression(node) && node.operatorToken?.kind === ts.SyntaxKind.EqualsToken) {
    if (ts.isPropertyAccessExpression(node.left) && node.left.name && fields.has(node.left.name.text))
      return node.left.name.text;
  }
  if (ts.isTaggedTemplateExpression(node)) {
    const text = node.template.getText();
    const paths = [
      ...text.matchAll(/jsonb_set\([^,]+, '\{(usageWait|usagePause|waitingForBrain)(?:,(resetsAt))?[,}]/g),
      ...text.matchAll(/jsonb_build_object\('(usageWait|usagePause|resetsAt)'/g),
    ];
    if (paths.length) return paths.map((m) => m[2] ?? m[1]).join("+");
  }
}

// Count sites individually so a second write in an existing function still requires review.
// Raw resets in reads of the run transcript, provider state and wake calculations stay internal.
const reviewed = [
  "agent-status.ts#loadAgentStatuses resetsAt",
  "agent-status.ts#loadAgentStatuses resetsAt",
  "agent-status.ts#loadAgentStatuses resetsAt",
  "ai-accounts-analytics.ts#planReadings resetsAt",
  "brains/select.ts#computerBrainUnavailable resetsAt",
  "brains/select.ts#computerBrainUnavailable resetsAt",
  "brains/select.ts#computerBrainUnavailable resetsAt",
  "brains/select.ts#refusalScope resetsAt",
  "consultations.ts#expireConsultations resetsAt",
  "consultations.ts#expireConsultations resetsAt",
  "dashboards/refresh-fire.ts#widgetRunWaits resetsAt",
  "dashboards/refresh-fire.ts#widgetRunWaits resetsAt",
  "dashboards/refresh-fire.ts#widgetRunWaits resetsAt",
  "dashboards/refresh-fire.ts#widgetRunWaits resetsAt",
  "dashboards/refresh.ts#goOnNow resetsAt",
  "dashboards/service.ts#widgetViews resetsAt",
  "executor.ts#backToOwnBrain resetsAt",
  "executor.ts#brainUnavailable resetsAt",
  "executor.ts#brainUnavailable resetsAt",
  "executor.ts#brainUnavailable resetsAt",
  "executor.ts#executeRunInner resetsAt",
  "executor.ts#executeRunInner resetsAt",
  "executor.ts#postUsagePauseCard resetsAt",
  "executor.ts#postUsagePauseCard resetsAt",
  "executor.ts#postUsagePauseCard usageWait",
  "executor.ts#refusalOf resetsAt",
  "executor.ts#refusalOf resetsAt",
  "executor.ts#refusalOf resetsAt",
  "executor.ts#thinkOnce resetsAt",
  "executor.ts#usageReading resetsAt",
  "executor.ts#waitForUsage resetsAt",
  "executor.ts#waitForUsage resetsAt",
  "executor.ts#waitForUsage resetsAt",
  "executor.ts#waitForUsage resetsAt",
  "executor.ts#waitForUsage resetsAt",
  "executor.ts#waitForUsage usagePause",
  "executor.ts#waitForUsage usagePause",
  "executor.ts#waitForUsage usageWait",
  "executor.ts#waitForUsage usageWait",
  "live-activity.ts#pausedOf resetsAt",
  "message-preview.ts#previewMeta usageWait",
  "operator-runs.ts#- waitResetsAt",
  "operator-runs.ts#runOf resetsAt",
  "operator-runs.ts#runOf waitResetsAt",
  "parked-asks.ts#closeAside usageWait",
  "parked-asks.ts#postClosedNote usageWait",
  "parked-asks.ts#waitWords resetsAt",
  "personal-agents/plan-quotas.ts#publicUsageMeta usageWait",
  "routines.ts#runDetails resetsAt",
  "routines.ts#runDetails resetsAt",
  "routines.ts#views resetsAt",
  "routines.ts#views usagePause",
  "server/operator/analytics.ts#- resetsAt",
  "server/routes/app/agents.ts#agentRoutes resetsAt",
  "server/routes/app/dashboard-schemas.ts#- resetsAt",
  "server/routes/app/management.ts#- resetsAt",
  "server/routes/app/routines.ts#- resetsAt",
  "server/routes/app/routines.ts#- usagePause",
  "server/routes/app/schemas.ts#- resetsAt",
  "spill.ts#nextAccountPlan resetsAt",
  "task-manager.ts#waitOf resetsAt",
  "task-manager.ts#waitOf resetsAt",
  "usage-pause.ts#continueUsagePause resetsAt",
  "usage-pause.ts#joinUsageNote usageWait",
  "usage-pause.ts#lineHeadLooks resetsAt",
  "usage-pause.ts#overrideUsagePause resetsAt",
  "usage-pause.ts#overrideUsagePause usagePause",
  "usage-pause.ts#planReading resetsAt",
  "usage-pause.ts#retimeLine resetsAt",
  "usage-pause.ts#retimeLine waitingForBrain",
  "usage-pause.ts#usageNoteHandOn usageWait",
  "usage-pause.ts#usageWaitCanceled usageWait",
  "usage-pause.ts#usageWaitClosed usageWait",
  "usage-pause.ts#usageWaitNoteEnded resetsAt",
  "usage-pause.ts#usageWaitNoteEnded usageWait",
  "usage-queue.ts#usageQueue resetsAt",
  "usage-queue.ts#usageQueue resetsAt",
  "works.ts#workViews resetsAt",
  "works.ts#workViews resetsAt",
];

const guarded = new Map<string, RegExp>([
  ["agent-status.ts#alive", /await publicReset\(/],
  ["dashboards/refresh.ts#goOnNow", /resetsAt:\s*wait.source\s*\?\s*await publicReset\(/],
  ["dashboards/service.ts#widgetViews", /resetsAt:\s*run.source\s*\?\s*await publicReset\(/],
  ["executor.ts#postUsagePauseCard", /resetsAt:\s*w.publicResetsAt/],
  ["executor.ts#waitForUsage", /const publicResetsAt = await publicReset\([\s\S]*?resetsAt: publicResetsAt/],
  ["live-activity.ts#pausedOf", /await publicReset\(/],
  ["operator-runs.ts#runOf", /waitResetsAt:[\s\S]*?\? await publicReset\(/],
  ["parked-asks.ts#waitWords", /await publicReset\(/],
  ["routines.ts#runDetails", /resetsAt:[\s\S]*?\? await publicReset\(/],
  ["talker-snapshot.ts#waitsOf", /const reset = await publicReset\(/],
  ["task-manager.ts#waitOf", /resetsAt:[\s\S]*?\? await publicReset\(/],
  ["usage-pause.ts#overrideUsagePause", /const publicUntil = await publicReset\([\s\S]*?until: publicUntil/],
  ["usage-pause.ts#usageWaitNoteEnded", /const resetsAt = timing \? await publicReset\(/],
  ["works.ts#workViews", /pausedUntil:[\s\S]*?\? await publicReset\(/],
]);

test("every server usage-wait and reset writer is reviewed", async () => {
  const sites: string[] = [];
  const unchecked = new Set(guarded.keys());
  const files = ["apps/server", "packages/engine"]
    .flatMap((dir) => [...new Bun.Glob(`${dir}/src/**/*.ts`).scanSync(repo)])
    .filter((file) => /\b(?:usageWait|usagePause|resetsAt)\b/.test(readFileSync(resolve(repo, file), "utf8")));
  const scratch = mkdtempSync(resolve(tmpdir(), "agentes-reset-inventory-"));
  const api = new API({ cwd: repo });
  try {
    const config = resolve(scratch, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: { noResolve: true, noLib: true, types: [] },
        files: files.map((file) => resolve(repo, file)),
      }),
    );
    const project = (await api.updateSnapshot({ openProjects: [config] })).getProject(config);
    if (!project) throw new Error("Could not load the reset writers");
    for (const file of files) {
      const name = file.replace(/^packages\/engine\/src\//, "").replace(/^apps\/server\/src\//, "server/");
      const source = await project.program.getSourceFile(resolve(repo, file));
      if (!source) throw new Error(`Missing reset writer source: ${file}`);
      function visit(node: ts.Node) {
        if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name) {
          const key = `${name}#${node.name.getText()}`;
          if (guarded.get(key)?.test(node.getText())) unchecked.delete(key);
        }
        const field = writes(node);
        if (field && source) {
          const scope = enclosingFunction(node, source);
          const where =
            ts.isFunctionDeclaration(scope) || ts.isVariableDeclaration(scope) ? scope.name?.getText() : "-";
          sites.push(`${name}#${where} ${field}`);
        }
        node.forEachChild(visit);
      }
      visit(source);
    }
  } finally {
    await api.close();
    rmSync(scratch, { recursive: true, force: true });
  }
  expect(sites.sort()).toEqual(reviewed);
  expect([...unchecked]).toEqual([]);
});
