import { readdirSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";

export const repo = resolve(import.meta.dir, "../../..");
export type Surface = "model" | "event-type" | "event-publisher" | "route" | "mcp";
export interface InventoryEntry {
  surface: Surface;
  entry: string;
  file: string;
}

const runtimeTrees = ["apps/server/src", "packages/engine/src"];
const routesModule = "apps/server/src/app.ts";
const httpMethods = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all"]);
const gatewayMethods = new Set([
  "complete",
  "stream",
  "embed",
  "generateImages",
  "generateImage",
  "countTokens",
  "verifyKey",
]);
const modelHelpers = new Set(["answerOnPlan", "callJev", "embedCall", "streamWithinCap", "sharedQueryEmbedding"]);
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

const callee = (node: ts.CallExpression) =>
  ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();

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

function appRoutes(source: ts.SourceFile) {
  const imports = new Map<string, string>();
  const mounted = new Map<string, Set<string>>();
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node)) continue;
    const path = literal(node.moduleSpecifier);
    if (!path?.startsWith(".")) continue;
    const bindings = node.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const file = `${posix.join(dirname(routesModule), path)}.ts`;
    for (const item of bindings.elements) imports.set(item.name.text, file);
  }
  walk(source, (node) => {
    if (!ts.isCallExpression(node) || callee(node) !== "route" || literal(node.arguments[0]) !== "/app") return;
    const handler = node.arguments[1];
    if (!handler || !ts.isCallExpression(handler))
      throw new Error(`Extend the privacy inventory to discover this app router: ${node.getText()}`);
    const name = callee(handler);
    const file = imports.get(name);
    if (!file) throw new Error(`Unable to resolve the mounted app router ${name}`);
    if (!mounted.has(file)) mounted.set(file, new Set());
    mounted.get(file)?.add(name);
  });
  return mounted;
}

function inAppRouter(node: ts.Node, registrations: ReadonlySet<string> | undefined) {
  for (let cursor = node.parent; cursor && !ts.isSourceFile(cursor); cursor = cursor.parent) {
    if (ts.isFunctionDeclaration(cursor) && cursor.name && registrations?.has(cursor.name.text)) return true;
  }
  return false;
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

function routeValues(node: ts.Expression | undefined): string[] {
  const value = literal(node);
  if (value !== undefined) return [value];
  if (node && ts.isTemplateExpression(node)) return templateTypes(node).filter((path) => path.startsWith("/"));
  return node ? loopValues(node) : [];
}

function mcpSurface(file: string) {
  if (file.startsWith("packages/engine/src/apps/")) return "person";
  if (file.endsWith("/external-agents/mcp.ts")) return "external-agent";
  if (file.endsWith("/integrations/mcp.ts")) return "integration";
  return null;
}

/** Read runtime source, so new declarations and registrations require an explicit privacy review. */
export async function personalSurfaceInventory(): Promise<InventoryEntry[]> {
  const api = new API({ cwd: repo });
  const configs = runtimeTrees.map((dir) => resolve(repo, dir, "../tsconfig.json"));
  try {
    const snapshot = await api.updateSnapshot({ openProjects: configs });
    const sources = runtimeTrees.map((dir) => {
      const config = resolve(repo, dir, "../tsconfig.json");
      const project = snapshot.getProject(config);
      if (!project) throw new Error(`Missing TypeScript project: ${config}`);
      return { files: runtimeSources(dir), program: project.program };
    });
    return await collectInventory(sources, async (file) => {
      const project = sources.find(({ files }) => files.includes(file));
      const source = await project?.program.getSourceFile(resolve(repo, file));
      if (!source) throw new Error(`Missing runtime source from TypeScript project: ${file}`);
      return source;
    });
  } finally {
    await api.close();
  }
}

async function collectInventory(sources: { files: string[] }[], sourceFor: (file: string) => Promise<ts.SourceFile>) {
  const entries = new Map<string, InventoryEntry>();
  const add = (surface: Surface, entry: string, file: string) => {
    const key = `${surface}\0${entry}`;
    if (!entries.has(key)) entries.set(key, { surface, entry, file });
  };
  const registrations = appRoutes(await sourceFor(routesModule));
  const judges = await sourceFor("packages/engine/src/judge.ts");
  const judgeHelpers = judges.statements.flatMap((stmt) =>
    ts.isFunctionDeclaration(stmt) &&
    stmt.name &&
    stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword)
      ? [stmt.name.text]
      : [],
  );
  for (const runtimeFile of sources.flatMap((group) => group.files)) {
    const source = await sourceFor(runtimeFile);
    const file = relative(repo, source.fileName);
    const socket = file.includes("/realtime/") || file.endsWith("/events.ts");
    const seenCalls = new Map<string, number>();
    const localHelpers = new Map([...modelHelpers, ...judgeHelpers].map((name) => [name, name]));
    walk(source, (node) => {
      if (ts.isImportSpecifier(node) && node.propertyName && localHelpers.has(node.propertyName.text))
        localHelpers.set(node.name.text, node.propertyName.text);
      if (ts.isCallExpression(node)) {
        const method = callee(node);
        const called = node.expression.getText();
        const gateway = gatewayMethods.has(method) && /(?:gateway|provider|fallback|^this\.)/i.test(called);
        if (gateway || localHelpers.has(method) || method === "ask") {
          const key = `${file}#${anchor(node)}/${localHelpers.get(method) ?? method}`;
          const number = (seenCalls.get(key) ?? 0) + 1;
          seenCalls.set(key, number);
          add("model", `${key}:${number}`, file);
        }
        if (method === "createRoute" && inAppRouter(node, registrations.get(file))) {
          const config = node.arguments[0];
          const paths = config && ts.isObjectLiteralExpression(config) ? routeValues(prop(config, "path")) : [];
          const methods = config && ts.isObjectLiteralExpression(config) ? routeValues(prop(config, "method")) : [];
          if (paths.length && methods.length) {
            for (const path of paths)
              for (const method of methods) add("route", `${method.toUpperCase()} /api/app${path}`, file);
          } else {
            add(
              "route",
              `${file}#${anchor(node)}/dynamic-route:${config?.getText().slice(0, 110).replace(/\s+/g, " ")}`,
              file,
            );
          }
        } else if (httpMethods.has(method) && /^(?:app|api|router)\./.test(called)) {
          const paths = routeValues(node.arguments[0]);
          if (inAppRouter(node, registrations.get(file))) {
            if (!paths.length)
              add("route", `${file}#${anchor(node)}/dynamic-route:${node.arguments[0]?.getText()}`, file);
            for (const path of paths.filter((path) => path.startsWith("/")))
              add("route", `${method.toUpperCase()} /api/app${path}`, file);
          } else if (file === routesModule) {
            for (const path of paths.filter((path) => path.startsWith("/app/")))
              add("route", `${method.toUpperCase()} /api${path}`, file);
          }
        }
        if (isPublisher(method) || (socket && socketPublishers.has(method))) {
          const sent: string[] = [];
          for (const arg of node.arguments) {
            const frame =
              ts.isCallExpression(arg) && arg.expression.getText() === "JSON.stringify" ? arg.arguments[0] : arg;
            if (!frame || !ts.isObjectLiteralExpression(frame)) continue;
            const type = literal(prop(frame, "type"));
            if (type) {
              sent.push(type);
              add("event-type", type, file);
            }
          }
          const key = `${file}#${anchor(node)}/${method}(${sent.join(",") || "dynamic"})`;
          const number = (seenCalls.get(key) ?? 0) + 1;
          seenCalls.set(key, number);
          add("event-publisher", `${key}:${number}`, file);
        }
        const mcp = mcpSurface(file);
        if (mcp && (method === "tool" || method === "registerTool")) {
          const name = literal(node.arguments[0]);
          if (name) add("mcp", `${mcp}.${name}`, file);
          else {
            const key = `${mcp}.${file}#${anchor(node)}/${method}:${node.arguments[0]?.getText()}`;
            const number = (seenCalls.get(key) ?? 0) + 1;
            seenCalls.set(key, number);
            add("mcp", `${key}:${number}`, file);
          }
        }
      }
      if (ts.isPropertyAssignment(node) && node.name.getText() === "type") {
        const type = literal(node.initializer);
        if (type && (socket || /^[a-z_-]+\.[a-z0-9_.-]+$/i.test(type))) add("event-type", type, file);
        if (ts.isTemplateExpression(node.initializer) && (socket || /\./.test(node.initializer.getText()))) {
          for (const type of templateTypes(node.initializer)) add("event-type", type, file);
        }
      }
      if (socket && ts.isPropertySignatureDeclaration(node) && node.name.getText() === "type" && node.type)
        for (const type of typeValues(node.type)) add("event-type", type, file);
    });
  }
  return [...entries.values()].sort((a, b) => a.surface.localeCompare(b.surface) || a.entry.localeCompare(b.entry));
}

if (import.meta.main) console.log(JSON.stringify(await personalSurfaceInventory()));
