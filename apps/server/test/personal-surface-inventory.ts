import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import type { RegisteredSurface } from "./personal-surface-runtime";

export const repo = resolve(import.meta.dir, "../../..");
export type Surface =
  | "model"
  | "event-type"
  | "event-publisher"
  | "route"
  | "mcp"
  | "websocket-upgrade"
  | "background-delivery";
export interface InventoryEntry {
  surface: Surface;
  entry: string;
  file: string;
  calls: string[];
  direct?: string[];
  fingerprint: string;
}

const runtimeTrees = ["apps/server/src", "packages/engine/src"];
const gatewayMethods = new Set([
  "complete",
  "stream",
  "embed",
  "generateImages",
  "generateImage",
  "countTokens",
  "verifyKey",
]);
const modelHelpers = new Set([
  "answerOnPlan",
  "callJev",
  "embedCall",
  "streamWithinCap",
  "sharedQueryEmbedding",
  "runQueryText",
  "steerHandling",
  "steerJudgment",
  "triesToChangePermissions",
  "mentionNeedsNothing",
  "personMentionAddressees",
  "everyoneShape",
]);
const isPublisher = (method: string) => method === "publish" || /^(?:publish|broadcast)[A-Z]/.test(method);
const socketPublishers = new Set(["send", "sendEvent", "sendText", "sendJson", "sendFrame"]);

const runtimeSources = (dir: string): string[] =>
  readdirSync(resolve(repo, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    return entry.isDirectory() ? runtimeSources(file) : /\.tsx?$/.test(file) ? [file] : [];
  });

function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

const literal = (node: ts.Node | undefined): string | undefined =>
  node && ts.isStringLiteralLikeNode(node) ? node.text : undefined;

function prop(node: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const part of [...node.properties].reverse()) {
    if ("name" in part && part.name?.getText().replaceAll('"', "") === name) {
      if (ts.isPropertyAssignment(part)) return part.initializer;
      if (ts.isShorthandPropertyAssignment(part) && part.name && ts.isIdentifier(part.name)) return part.name;
    }
    if (ts.isSpreadAssignment(part)) {
      const value = localConstant(part.expression);
      if (ts.isObjectLiteralExpression(value)) {
        const member = prop(value, name);
        if (member) return member;
      }
    }
  }
  return undefined;
}

const callee = ({ expression }: ts.CallExpression) =>
  ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : ts.isElementAccessExpression(expression)
      ? (literal(expression.argumentExpression) ?? expression.getText())
      : expression.getText();

function anchor(node: ts.Node): string {
  for (let cursor = node.parent; cursor && !ts.isSourceFile(cursor); cursor = cursor.parent) {
    if (
      (ts.isFunctionDeclaration(cursor) || ts.isMethodDeclaration(cursor) || ts.isVariableDeclaration(cursor)) &&
      cursor.name
    )
      return cursor.name.getText();
    if (ts.isObjectLiteralExpression(cursor)) {
      const key = literal(prop(cursor, "name"));
      if (key) return key;
    }
  }
  return "(module)";
}

function functionScope(node: ts.Node): string {
  for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name)
      return parent.name.getText();
    if (
      (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) &&
      parent.parent &&
      ts.isVariableDeclaration(parent.parent)
    )
      return parent.parent.name.getText();
  }
  return anchor(node);
}

function typeValues(node: ts.TypeNode): string[] {
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(typeValues);
  const value = ts.isLiteralTypeNode(node) ? literal(node.literal) : undefined;
  return value === undefined ? [] : [value];
}

function withoutAssertion(value: ts.Expression): ts.Expression {
  return ts.isAsExpression(value) ? withoutAssertion(value.expression) : value;
}

function localConstant(expression: ts.Expression): ts.Expression {
  const value = withoutAssertion(expression);
  if (!ts.isIdentifier(value)) return value;
  for (let cursor = value.parent; cursor; cursor = cursor.parent) {
    if (!ts.isBlock(cursor) && !ts.isSourceFile(cursor)) continue;
    for (const statement of cursor.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const binding = statement.declarationList.declarations.find((decl) => decl.name.getText() === value.text);
      if (binding?.initializer) return withoutAssertion(binding.initializer);
    }
  }
  return value;
}

function loopValues(expr: ts.Node): string[] {
  const name = expr.getText();
  for (let scope = expr.parent; scope && !ts.isSourceFile(scope); scope = scope.parent) {
    if (!ts.isForOfStatement(scope) || !ts.isVariableDeclarationList(scope.initializer)) continue;
    const [binding] = scope.initializer.declarations;
    if (!binding) continue;
    const tuple = ts.isArrayBindingPattern(binding.name)
      ? binding.name.elements.findIndex((item) => ts.isBindingElement(item) && item.name?.getText() === name)
      : -1;
    if (binding.name.getText() !== name && tuple === -1) continue;
    const values = localConstant(scope.expression);
    if (ts.isArrayLiteralExpression(values))
      return values.elements.flatMap((element) => {
        const row = ts.isArrayLiteralExpression(element) ? element.elements[tuple] : element;
        const value = literal(row);
        return value === undefined ? [] : [value];
      });
    if (values.getText() === "SCREEN_KINDS") return ["browser", "desktop"];
  }
  return [];
}

/** Connect a mounted route to a handler chosen by a literal loop, such as thread close/reopen. */
function routeLoopHandlers(call: ts.CallExpression) {
  const route = call.arguments[0];
  if (!route || !ts.isObjectLiteralExpression(route)) return [];
  const method = literal(prop(route, "method"));
  const path = prop(route, "path");
  if (!method || !path || !ts.isTemplateExpression(path) || path.templateSpans.length !== 1) return [];
  const span = path.templateSpans[0];
  if (!span || !ts.isIdentifier(span.expression)) return [];
  const callback = ts.isCallExpression(call.parent) ? call.parent.arguments.at(-1) : undefined;
  if (!callback) return [];
  const calls = invokedNames(callback);
  for (let parent = call.parent; parent; parent = parent.parent) {
    if (!ts.isForOfStatement(parent) || !ts.isVariableDeclarationList(parent.initializer)) continue;
    const shape = parent.initializer.declarations[0]?.name;
    if (!shape || !ts.isArrayBindingPattern(shape)) continue;
    const bindings = shape.elements.map((el) => (ts.isBindingElement(el) ? (el.name?.getText() ?? "") : ""));
    const index = bindings.indexOf(span.expression.text);
    if (index < 0) continue;
    const values = localConstant(parent.expression);
    if (!ts.isArrayLiteralExpression(values)) return [];
    return values.elements.flatMap((value) => {
      if (!ts.isArrayLiteralExpression(value)) return [];
      const part = literal(value.elements[index]);
      if (!part) return [];
      return [
        {
          method: method.toUpperCase(),
          path: `${path.head.text}${part}${span.literal.text}`,
          calls: value.elements.flatMap((item, i) =>
            ts.isIdentifier(item) && calls.includes(bindings[i] ?? "") ? [item.text] : [],
          ),
        },
      ];
    });
  }
  return [];
}

function templateTypes(template: ts.TemplateExpression): string[] {
  let variants = [template.head.text];
  for (const span of template.templateSpans) {
    let choices = loopValues(span.expression);
    for (let scope = template.parent; scope && !ts.isSourceFile(scope); scope = scope.parent) {
      if (
        choices.length ||
        (!ts.isFunctionDeclaration(scope) && !ts.isMethodDeclaration(scope) && !ts.isArrowFunction(scope))
      )
        continue;
      const param = scope.parameters.find((parameter) => parameter.name.getText() === span.expression.getText());
      if (!param) continue;
      choices = param.type ? typeValues(param.type) : [];
      break;
    }
    if (!choices.length) return [template.getText()];
    variants = variants.flatMap((prefix) => choices.map((choice) => prefix + choice + span.literal.text));
  }
  return variants;
}

function invokedNames(node: ts.Node, aliases: (call: ts.CallExpression) => string[] = (call) => [callee(call)]) {
  const calls = new Set<string>();
  walk(node, (part) => {
    if (ts.isCallExpression(part)) for (const name of aliases(part)) calls.add(name);
  });
  return [...calls];
}

/** Follow imports, re-exports and local bindings to their original call names. */
function callAliases(exportAliases: ReadonlyMap<string, Set<string>>, source: ts.SourceFile) {
  const resolve = (name: string, aliases: ReadonlyMap<string, Set<string>>): string[] => {
    const seen = new Set([name]);
    const queue = [name];
    for (const current of queue) {
      for (const next of [...(aliases.get(current) ?? []), ...(exportAliases.get(current) ?? [])]) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return queue;
  };
  const aliases = new Map<string, Set<string>>();
  walk(source, (node) => {
    if (ts.isImportSpecifier(node) && node.propertyName) mergeCalls(aliases, node.name.text, [node.propertyName.text]);
    if (ts.isBindingElement(node) && node.name && node.propertyName)
      mergeCalls(aliases, node.name.getText(), [literal(node.propertyName) ?? node.propertyName.getText()]);
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const binding = node.initializer.declarations[0]?.name;
      const candidates = localConstant(node.expression);
      if (binding && ts.isIdentifier(binding) && ts.isArrayLiteralExpression(candidates)) {
        for (const candidate of candidates.elements)
          if (ts.isIdentifier(candidate)) mergeCalls(aliases, binding.text, [candidate.text]);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      const value = withoutAssertion(node.initializer);
      const member = ts.isPropertyAccessExpression(value)
        ? value.name.text
        : ts.isElementAccessExpression(value)
          ? literal(value.argumentExpression)
          : ts.isIdentifier(value)
            ? value.text
            : undefined;
      if (member) mergeCalls(aliases, node.name.text, [member]);
    }
  });
  return (call: ts.CallExpression) => resolve(callee(call), aliases);
}

function mergeCalls(index: Map<string, Set<string>>, scope: string, calls: Iterable<string>) {
  const current = index.get(scope) ?? new Set<string>();
  for (const name of calls) current.add(name);
  index.set(scope, current);
}

/** Follow named calls from the recorded entry point. Only single-definition helpers can extend the chain. */
function reachableCalls(roots: readonly string[], graph: Map<string, Set<string>>, duplicate: ReadonlySet<string>) {
  const visited = new Set(roots);
  const queue = [...visited];
  for (const name of queue) {
    if (duplicate.has(name)) continue;
    for (const next of graph.get(name) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return [...visited].sort();
}

async function runtimeSurfaces(): Promise<RegisteredSurface[]> {
  // Exit the database harness before the AST scan so the two memory peaks do not overlap in CI.
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "personal-surface-runtime.ts")], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (status !== 0) throw new Error(`Could not inventory registered runtime surfaces (exit ${status})`);
  return JSON.parse(output) as RegisteredSurface[];
}

export async function personalSurfaceInventory(): Promise<InventoryEntry[]> {
  const mounted = await runtimeSurfaces();
  const api = new API({ cwd: repo });
  const scratch = mkdtempSync(resolve(tmpdir(), "agentes-privacy-inventory-"));
  const sourcePaths = runtimeTrees.flatMap(runtimeSources).sort();
  try {
    const functions = [...new Set(mounted.flatMap((row) => (row.handler ? [row.handler] : [])))];
    const runtimeFile = resolve(scratch, "handlers.js");
    // Parse actual mounted functions, including Hono middleware. Comments or strings mentioning
    // a guard must never count as a call.
    writeFileSync(
      runtimeFile,
      functions
        .map((source, i) => {
          const body = /^(?:async )?[$\w]+\s*\([^)]*\)\s*\{/.test(source) ? `{${source}}` : source;
          return `const handler${i} = (${body});`;
        })
        .join("\n"),
    );
    // This inventory uses syntax and explicit aliases. Avoid resolving the whole monorepo's libraries.
    const config = resolve(scratch, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: { noResolve: true, noLib: true, allowJs: true, types: [] },
        files: [runtimeFile, ...sourcePaths.map((file) => resolve(repo, file))],
      }),
    );
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    if (!project) throw new Error("Could not load the privacy inventory's source project");
    const handlers = await project.program.getSourceFile(runtimeFile);
    if (!handlers || handlers.statements.length !== functions.length)
      throw new Error("Could not parse all registered runtime handlers");
    const handlerCalls = new Map(
      functions.map((source, i) => [source, invokedNames(handlers.statements[i] as ts.Statement)]),
    );
    const exportAliases = new Map<string, Set<string>>();
    const exportedStrings = new Map<string, Set<string>>();
    for (const file of sourcePaths) {
      const text = readFileSync(resolve(repo, file), "utf8");
      for (const match of text.matchAll(/\bexport\s+const\s+([\w$]+)\s*=\s*(["'])([^"'\n]+)\2\s*;/g)) {
        const [, name, , value] = match;
        if (name && value) mergeCalls(exportedStrings, name, [value]);
      }
      for (const statement of text.matchAll(/\bexport\s*\{([^{}]*)\}/gs)) {
        for (const renamed of (statement[1] ?? "").matchAll(/\b([\w$]+)\s+as\s+([\w$]+)\b/g)) {
          const [, original, alias] = renamed;
          if (original && alias) mergeCalls(exportAliases, alias, [original]);
        }
      }
    }
    const collector = new InventoryCollector();
    for (const [i, file] of sourcePaths.entries()) {
      const source = await project.program.getSourceFile(resolve(repo, file));
      if (!source) throw new Error(`Missing runtime source from TypeScript project: ${file}`);
      collector.scan(source, callAliases(exportAliases, source), exportedStrings);
      if (i % 64 === 63) {
        api.clearSourceFileCache();
        Bun.gc(true);
      }
    }
    for (const row of mounted)
      collector.register(row.surface, row.entry, row.handler, (row.handler && handlerCalls.get(row.handler)) || []);
    return collector.entries();
  } finally {
    await api.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

class InventoryCollector {
  private rows = new Map<string, InventoryEntry>();
  private scopes = new Map<string, Set<string>>();
  private definitions = new Map<string, Set<string>>();
  private routeDelegates: ReturnType<typeof routeLoopHandlers> = [];
  private jobBodies = new Map<string, { calls: string[]; body: string }>();
  private mcpRegistrations: { scope: string; name: string; calls: string[]; body: string }[] = [];
  private judgeSource = new Set<string>();
  private siteScopes = new Map<string, string>();
  private sourceProbes = new Map<string, string[]>();

  private add(surface: Surface, entry: string, file: string, calls: string[] = [], probe = "") {
    const key = `${surface}\0${entry}`;
    const previous = this.rows.get(key);
    if (previous) previous.calls = [...new Set([...previous.calls, ...calls])];
    else this.rows.set(key, { surface, entry, file, calls: [...calls], fingerprint: "" });
    if (probe) {
      const probes = this.sourceProbes.get(key) ?? [];
      probes.push(probe.replace(/\s+/g, " "));
      this.sourceProbes.set(key, probes);
    }
    return key;
  }

  register(
    surface: "route" | "mcp" | "background-delivery" | "websocket-upgrade",
    entry: string,
    handler: string | undefined,
    invoked: string[],
  ) {
    const registered = surface === "background-delivery" ? this.jobBodies.get(entry) : undefined;
    const delegated =
      surface === "route"
        ? this.routeDelegates.filter((route) => entry.includes(`${route.method} `) && entry.endsWith(route.path))
        : [];
    this.add(surface, entry, "(registered)", [...invoked, ...delegated.flatMap((route) => route.calls)], handler);
    if (registered) this.add(surface, entry, "(registered)", registered.calls, registered.body);
  }

  scan(
    source: ts.SourceFile,
    namesOf: (call: ts.CallExpression) => string[],
    exportedStrings: ReadonlyMap<string, Set<string>>,
  ) {
    const file = relative(repo, source.fileName);
    const socket = file.includes("/realtime/") || file.endsWith("/events.ts");
    const calls: ts.CallExpression[] = [];
    walk(source, (node) => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText() === "jobs" &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        for (const candidate of node.initializer.properties) {
          if (!ts.isPropertyAssignment(candidate)) continue;
          const key = ts.isComputedPropertyName(candidate.name) ? candidate.name.expression : candidate.name;
          const original = ts.isComputedPropertyName(candidate.name) ? localConstant(candidate.name.expression) : key;
          const exported = exportedStrings.get(key.getText());
          const name = literal(original) ?? (exported?.size === 1 ? [...exported][0] : undefined);
          if (name)
            this.jobBodies.set(name, {
              calls: ts.isIdentifier(candidate.initializer)
                ? [candidate.initializer.text]
                : invokedNames(candidate.initializer, namesOf),
              body: candidate.initializer.getText(),
            });
        }
      }
      if (ts.isCallExpression(node)) calls.push(node);
      if (ts.isPropertyAssignment(node) && node.name.getText() === "type") {
        const type = literal(node.initializer);
        if (type && (socket || /^[a-z_-]+\.[a-z0-9_.-]+$/i.test(type))) this.add("event-type", type, file);
        if (ts.isTemplateExpression(node.initializer) && (socket || /\./.test(node.initializer.getText())))
          for (const type of templateTypes(node.initializer)) this.add("event-type", type, file);
      }
      if (socket && ts.isPropertySignatureDeclaration(node) && node.name.getText() === "type" && node.type)
        for (const type of typeValues(node.type)) this.add("event-type", type, file);
    });
    const counters = new Map<string, number>();
    const site = (surface: Surface, scope: string, method: string, node: ts.CallExpression) => {
      const prefix = `${file}#${scope}/${method}`;
      const number = (counters.get(prefix) ?? 0) + 1;
      counters.set(prefix, number);
      const key = this.add(surface, `${prefix}:${number}`, file, [method.split("(")[0] ?? method], node.getText());
      this.siteScopes.set(key, `${file}#${functionScope(node)}`);
    };
    for (const node of calls) {
      const names = namesOf(node);
      const method = names[0] ?? callee(node);
      if (names.includes("createRoute")) this.routeDelegates.push(...routeLoopHandlers(node));
      const scope = anchor(node);
      const functionName = functionScope(node);
      const key = `${file}#${functionName}`;
      mergeCalls(this.scopes, key, names);
      mergeCalls(this.definitions, functionName, [key]);
      const model = names.find((name) => gatewayMethods.has(name) || modelHelpers.has(name) || name === "ask");
      if (model) {
        site("model", scope, model, node);
        const input = node.arguments[0];
        if (
          model === "ask" &&
          input &&
          ts.isObjectLiteralExpression(input) &&
          (prop(input, "agentId") || prop(input, "runId"))
        ) {
          const number = counters.get(`${file}#${scope}/ask`);
          this.judgeSource.add(`model\0${file}#${scope}/ask:${number}`);
        }
      }
      const publisher = names.find((name) => isPublisher(name) || (socket && socketPublishers.has(name)));
      if (publisher) {
        const sent: string[] = [];
        for (const arg of node.arguments) {
          const frame =
            ts.isCallExpression(arg) && arg.expression.getText() === "JSON.stringify"
              ? arg.arguments[0]
              : withoutAssertion(arg);
          if (!frame || !ts.isObjectLiteralExpression(frame)) continue;
          const type = literal(prop(frame, "type"));
          if (type) {
            sent.push(type);
            this.add("event-type", type, file);
          }
        }
        site("event-publisher", scope, `${publisher}(${sent.join(",") || "dynamic"})`, node);
      }
      if (names.includes("upgrade")) site("websocket-upgrade", scope, node.expression.getText(), node);
      if (
        (names.includes("fetch") || names.includes("dispatchCallback")) &&
        /\/(integrations|external-agents)\//.test(file)
      )
        site("background-delivery", scope, method, node);
      // Registration presence and names come from tools/list. This locates the handler's calls for named evidence.
      if (names.includes("tool") || names.includes("registerTool")) {
        const name = literal(node.arguments[0]);
        const handler = node.arguments.at(-1);
        if (name && handler)
          this.mcpRegistrations.push({
            scope: functionName,
            name,
            calls: invokedNames(handler, namesOf),
            body: handler.getText(),
          });
      }
    }
  }

  entries() {
    const graph = new Map<string, Set<string>>();
    const duplicate = new Set<string>();
    for (const [name, paths] of this.definitions) {
      if (paths.size !== 1) {
        duplicate.add(name);
        continue;
      }
      const [key] = paths;
      const calls = key ? this.scopes.get(key) : undefined;
      if (calls) graph.set(name, calls);
    }
    const mcpBuilders = {
      person: "buildAppsMcpServer",
      integration: "buildIntegrationMcpServer",
      "external-agent": "buildExternalAgentMcpServer",
    };
    for (const [principal, builder] of Object.entries(mcpBuilders)) {
      const registryScopes = new Set(reachableCalls([builder], graph, duplicate));
      for (const registration of this.mcpRegistrations) {
        const entry = `${principal}.${registration.name}`;
        if (registryScopes.has(registration.scope) && this.rows.has(`mcp\0${entry}`))
          this.add("mcp", entry, "(registered)", registration.calls, registration.body);
      }
    }
    const standingJudgeInstalled = this.scopes.get("apps/server/src/engine.ts#buildEngine")?.has("standingJudge");
    const channelProjectionCalled = [...this.scopes].some(
      ([path, calls]) =>
        path.startsWith("apps/server/src/realtime/ws.ts#") &&
        calls.has("channelActivityForViewers") &&
        calls.has("subscribe"),
    );
    const operatorTokenChecked = this.rows.get("route\0operator ALL /api/operator/v1/*")?.calls.includes("safeEqual");
    return [...this.rows.entries()]
      .map(([key, row]) => {
        const scope = this.siteScopes.get(key);
        const direct = [...new Set([...(scope ? (this.scopes.get(scope) ?? []) : []), ...row.calls])].sort();
        const fingerprint = createHash("sha256")
          .update(JSON.stringify([direct, [...(this.sourceProbes.get(key) ?? [])].sort()]))
          .digest("hex")
          .slice(0, 12);
        const calls = reachableCalls(direct, graph, duplicate);
        // Channel publisher privacy is enforced at the shared subscription fanout, not on the PubSub transport.
        if (channelProjectionCalled && calls.includes("publishChannelEvent")) calls.push("channelActivityForViewers");
        if (standingJudgeInstalled && this.judgeSource.has(key)) calls.push("standingJudge");
        if (operatorTokenChecked && row.surface === "route" && row.entry.startsWith("operator "))
          calls.push("safeEqual");
        return { ...row, direct, calls, fingerprint };
      })
      .sort((a, b) => a.surface.localeCompare(b.surface) || a.entry.localeCompare(b.entry));
  }
}

if (import.meta.main) console.log(JSON.stringify(await personalSurfaceInventory()));
