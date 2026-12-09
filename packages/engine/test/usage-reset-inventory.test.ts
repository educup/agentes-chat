import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";

const repo = resolve(import.meta.dir, "../../..");
const fields = new Set([
  "usageWait",
  "usagePause",
  "resetsAt",
  "waitResetsAt",
  "usedPercent",
  "nextAttemptAt",
  "checkedAt",
]);
const inventoryFile = "docs/adr/0283-usage-writers.tsv";

function enclosingFunction(node: ts.Node, source: ts.SourceFile): string {
  for (let parent = node.parent; parent && parent !== source; parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name)
      return parent.name.getText();
    if (ts.isVariableDeclaration(parent) && parent.initializer && ts.isArrowFunction(parent.initializer))
      return parent.name.getText();
  }
  return "-";
}

function propertyName(name: ts.Node | undefined): string | undefined {
  if (!name) return;
  if (ts.isComputedPropertyName(name)) return literalKey(name.expression);
  if (ts.isIdentifier(name)) return name.text;
  return literalKey(name);
}

function literalKey(name: ts.Node | undefined): string | undefined {
  if (!name) return;
  if (ts.isParenthesizedExpression(name)) return literalKey(name.expression);
  if (ts.isStringLiteralLikeNode(name)) return name.text;
}

function writes(node: ts.Node, scope: string): { field: string; value: ts.Node } | undefined {
  if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    const field = propertyName(node.name);
    const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;
    const pauseField =
      ((scope === "postUsagePauseCard" || scope === "waitOf") && field === "percent") ||
      (scope === "waitForUsage" && field === "used");
    if (field && (fields.has(field) || pauseField) && value) return { field, value };
  }
  if (ts.isBinaryExpression(node) && node.operatorToken?.kind === ts.SyntaxKind.EqualsToken && node.right) {
    const left = node.left;
    const field = ts.isPropertyAccessExpression(left)
      ? propertyName(left.name)
      : ts.isElementAccessExpression(left)
        ? literalKey(left.argumentExpression)
        : undefined;
    if (field && fields.has(field)) return { field, value: node.right };
  }
  if (ts.isTaggedTemplateExpression(node)) {
    const text = node.template.getText();
    const paths = [
      ...text.matchAll(
        /jsonb_set\([^,]+, '\{(usageWait|usagePause|waitingForBrain)(?:,(resetsAt|usedPercent|nextAttemptAt|checkedAt))?[,}]/g,
      ),
      ...text.matchAll(/jsonb_build_object\('(usageWait|usagePause|resetsAt|usedPercent|nextAttemptAt|checkedAt)'/g),
    ];
    if (paths.length) return { field: paths.map((m) => m[2] ?? m[1]).join("+"), value: node };
  }
}

/** Follow local const initializers, including aliases inside callback and object-literal scopes. */
function localValue(id: ts.Identifier): ts.Node | undefined {
  for (let parent = id.parent; parent; parent = parent.parent) {
    if (!ts.isBlock(parent) && !ts.isSourceFile(parent)) continue;
    for (const statement of parent.statements) {
      if (statement.pos > id.pos) break;
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (
          declaration.name &&
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === id.text &&
          declaration.end <= id.pos
        )
          return statement.declarationList.flags & ts.NodeFlags.Const ? declaration.initializer : undefined;
      }
    }
  }
}

type Flow = "publicReset" | "publicPercent" | "empty";
const combine = (left: Flow | undefined, right: Flow | undefined): Flow | undefined =>
  left === "empty" ? right : right === "empty" || left === right ? left : undefined;

function valueFlow(node: ts.Node | undefined, guards: ReadonlyMap<string, Flow>): Flow | undefined {
  if (!node) return;
  if (node.kind === ts.SyntaxKind.NullKeyword) return "empty";
  if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return valueFlow(node.expression, guards);
  if (ts.isIdentifier(node)) return node.text === "undefined" ? "empty" : valueFlow(localValue(node), guards);
  if (ts.isConditionalExpression(node))
    return combine(valueFlow(node.whenTrue, guards), valueFlow(node.whenFalse, guards));
  if (ts.isBinaryExpression(node) && node.operatorToken?.kind === ts.SyntaxKind.QuestionQuestionToken)
    return combine(valueFlow(node.left, guards), valueFlow(node.right, guards));
  if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression)) {
    const name = node.expression.text;
    if (["timeOf", "iso", "Date"].includes(name)) return valueFlow(node.arguments?.[0], guards);
    return guards.get(name);
  }
}

function inspect(source: ts.SourceFile, name: string) {
  const guards = new Map<string, Flow>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !literalKey(statement.moduleSpecifier)?.endsWith("/personal-agents/plan-quotas")
    )
      continue;
    const names = statement.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) continue;
    for (const entry of names.elements) {
      const imported = entry.propertyName?.text ?? entry.name?.text;
      if (entry.name && (imported === "publicReset" || imported === "publicPercent"))
        guards.set(entry.name.text, imported);
    }
  }
  const sites: { id: string; evidence: string }[] = [];
  function visit(node: ts.Node) {
    const scope = enclosingFunction(node, source);
    const write = writes(node, scope);
    if (write) {
      const id = `${name}#${scope} ${write.field}`;
      const value = write.value.getText().replace(/\s+/g, " ");
      const flow = valueFlow(write.value, guards);
      const evidence = flow ?? createHash("sha256").update(value).digest("hex").slice(0, 12);
      sites.push({ id, evidence });
    }
    node.forEachChild(visit);
  }
  visit(source);
  return sites;
}

test("every server quota writer uses a public projection or has a reviewed exception", async () => {
  const files = ["apps/server", "packages/engine"]
    .flatMap((dir) => [...new Bun.Glob(`${dir}/src/**/*.ts`).scanSync(repo)])
    .filter((file) =>
      /\b(?:usageWait|usagePause|resetsAt|waitResetsAt|usedPercent|nextAttemptAt|checkedAt)\b/.test(
        readFileSync(resolve(repo, file), "utf8"),
      ),
    );
  const scratch = mkdtempSync(resolve(tmpdir(), "agentes-reset-inventory-"));
  const api = new API({ cwd: repo });
  try {
    const probe = resolve(scratch, "probe.ts");
    writeFileSync(
      probe,
      `
      import { publicReset as safe, publicPercent } from "./personal-agents/plan-quotas";
      async function example(raw: number) {
        const checked = await safe(db, org, input);
        const unused = await publicPercent(db, org, input);
        const result = { ["resetsAt"]: checked ?? null, "usedPercent": raw, ['nextAttemptAt']: null };
        result["checkedAt"] = raw;
        return result;
      }
    `,
    );
    const config = resolve(scratch, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: { noResolve: true, noLib: true, types: [] },
        files: [probe, ...files.map((file) => resolve(repo, file))],
      }),
    );
    const project = (await api.updateSnapshot({ openProjects: [config] })).getProject(config);
    if (!project) throw new Error("Could not load the quota writers");
    const example = await project.program.getSourceFile(probe);
    if (!example) throw new Error("Could not parse the quota writer test");
    expect(inspect(example, "probe.ts").map(({ id, evidence }) => [id.split(" ").at(-1), evidence])).toEqual([
      ["resetsAt", "publicReset"],
      ["usedPercent", createHash("sha256").update("raw").digest("hex").slice(0, 12)],
      ["nextAttemptAt", "empty"],
      ["checkedAt", createHash("sha256").update("raw").digest("hex").slice(0, 12)],
    ]);
    const actual: ReturnType<typeof inspect> = [];
    for (const file of files) {
      const name = file.replace(/^packages\/engine\/src\//, "").replace(/^apps\/server\/src\//, "server/");
      const source = await project.program.getSourceFile(resolve(repo, file));
      if (!source) throw new Error(`Missing quota writer source: ${file}`);
      actual.push(...inspect(source, name));
    }
    const reviewed = readFileSync(resolve(repo, inventoryFile), "utf8").trimEnd().split("\n");
    expect(reviewed.shift()).toBe("writer\tflow or fingerprint\treason");
    const remaining = reviewed.map((line) => {
      const [id, evidence, reason] = line.split("\t");
      if (!id || !evidence || !reason?.trim()) throw new Error(`Missing quota writer review: ${line}`);
      return `${id}\t${evidence}`;
    });
    expect(actual.map(({ id, evidence }) => `${id}\t${evidence}`).sort()).toEqual(remaining);
  } finally {
    await api.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
