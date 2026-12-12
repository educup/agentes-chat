import { Ajv2020 } from "ajv/dist/2020";
import { RE2JS } from "re2js";
import { z } from "zod";
import { ValidationError } from "../errors";

export const hubLimit = 1048576;
export const extensionUri = "https://agentes.chat/extensions/manifest/v1";
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !!v.trim() && !v.includes("\0"));
const events = z
  .array(z.enum(["agent.wake", "approval.decided"]))
  .min(1)
  .max(2)
  .refine((v) => v.includes("agent.wake") && new Set(v).size === v.length);
export const hubUrl = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine((value) => {
    const u = new URL(value);
    return !u.username && !u.password && !u.hash;
  });
const descriptor = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_.-]{0,95}$/),
  title: text(200),
  description: text(5000),
  effect: z.enum(["read", "write", "destructive"]),
  inputSchema: z.record(z.string(), z.unknown()),
});
export const hubManifest = z.strictObject({
  version: z.literal("1"),
  revision: z.int().positive().max(2147483647),
  display_name: text(200),
  delivery: z.union([
    z.strictObject({ mode: z.literal("webhook"), url: hubUrl, events }),
    z.strictObject({ mode: z.enum(["poll", "mcp_events"]), events }),
  ]),
  authorization: z.literal("chat-v1"),
  tools: z.array(descriptor).max(500),
});
export type Manifest = z.infer<typeof hubManifest>;
export const invalid = () => new ValidationError("Invalid agent manifest", "invalid_manifest");

// Schemas come from outside. Bound nesting and reject dynamic/recursive reference graphs.
// A local reference can only target a named definition and must be acyclic.
function inspect(value: unknown, depth = 0) {
  if (depth > 32) throw invalid();
  if (typeof value === "string" && value.includes("\0")) throw invalid();
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (key.includes("\0") || ["__proto__", "$id", "$async", "$dynamicRef", "$recursiveRef"].includes(key))
      throw invalid();
    if (
      key === "$ref" &&
      (typeof item !== "string" ||
        !/^#\/\$defs\/[a-zA-Z0-9_-]+$/.test(item) ||
        (depth >= 1 && Object.hasOwn(value, "$defs")))
    )
      throw invalid();
    inspect(item, depth + 1);
  }
}
function compile(input: Record<string, unknown>, ajv: Ajv2020) {
  if (input.type !== "object") throw invalid();
  inspect(input);
  let remaining = 50000;
  const refs = (value: unknown, seen: Set<string>) => {
    if (--remaining < 0) throw invalid();
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (key === "$ref") {
        const name = String(item).slice(8);
        if (seen.has(name) || seen.size > 12) throw invalid();
        refs((input.$defs as Record<string, unknown>)?.[name], new Set([...seen, name]));
      } else refs(item, seen);
    }
  };
  refs(input, new Set());
  return ajv.compile(input);
}
const validator = () =>
  new Ajv2020({
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
    validateFormats: false,
    ownProperties: true,
    addUsedSchema: false,
    code: {
      regExp: Object.assign(
        (pattern: string) => {
          const re = RE2JS.compile(pattern);
          // Ajv keys its shared pattern cache by toString(), including the meta-schema.
          return { toString: () => pattern, test: (s: string) => re.matcher(s).find() };
        },
        { code: "RE2JS" },
      ),
    },
  });
export function validArguments(schema: Record<string, unknown>, args: Record<string, unknown>) {
  try {
    return compile(schema, validator())(args) === true;
  } catch {
    return false;
  }
}
export function parseManifest(input: unknown) {
  try {
    if (Buffer.byteLength(JSON.stringify(input)) > hubLimit) throw invalid();
    const manifest = hubManifest.parse(input);
    const names = new Set<string>();
    const ajv = validator();
    for (const tool of manifest.tools) {
      if (names.has(tool.name)) throw invalid();
      names.add(tool.name);
      compile(tool.inputSchema, ajv);
    }
    return manifest;
  } catch {
    throw invalid();
  }
}

export async function readDocument(response: Response, limit = hubLimit) {
  if (response.status !== 200 || !response.body) throw invalid();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw invalid();
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
  } finally {
    await reader.cancel();
  }
}

export async function discoverManifest(fetcher: typeof fetch, url: string) {
  const get = (target: string) =>
    fetcher(hubUrl.parse(target), { redirect: "error", signal: AbortSignal.timeout(5000) }).then((r) =>
      readDocument(r),
    );
  try {
    const doc = await get(url);
    const card = z
      .object({ capabilities: z.object({ extensions: z.array(z.object({ uri: z.string(), params: z.unknown() })) }) })
      .safeParse(doc);
    if (!card.success) return parseManifest(doc);
    const matches = card.data.capabilities.extensions.filter((ext) => ext.uri === extensionUri);
    if (matches.length !== 1) throw invalid();
    const params = z.object({ manifest_url: hubUrl }).parse(matches[0]?.params);
    return parseManifest(await get(params.manifest_url));
  } catch {
    throw invalid();
  }
}
