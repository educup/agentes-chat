import { z } from "zod";

const label = z.string().trim().min(1).max(80);
const title = z.string().trim().min(1).max(240);
const tag = label.max(48);
const tags = z.array(tag).max(32);
const priority = z.enum(["normal", "high"]);
const status = z.enum(["open", "in_progress", "resolved"]);
const user = z.string().min(1).max(256).nullable();
const unique = (items: { id: string }[]) => new Set(items.map((i) => i.id)).size === items.length;
const field = z.strictObject({ id: label, label, required: z.boolean() });
const template = z.strictObject({ id: label, name: label, fields: z.array(field).max(24).refine(unique) });
const action = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("tag"), tag }),
  z.strictObject({ type: z.literal("priority"), priority }),
  z.strictObject({ type: z.literal("assign"), userId: user }),
  z.strictObject({ type: z.literal("status"), status }),
  z.strictObject({ type: z.literal("ai"), agentId: z.uuid() }),
]);
const rule = z.strictObject({
  id: label,
  name: label,
  enabled: z.boolean(),
  event: z.enum(["created", "updated", "resolved", "replied"]),
  conditions: z.strictObject({ tag, status, priority, templateId: label }).partial(),
  actions: z.array(action).min(1).max(8),
});
export const ForumSettingsSchema = z.strictObject({
  layout: z.enum(["chat", "forum"]),
  tags: z.array(tag).max(128),
  templates: z.array(template).max(20).refine(unique),
  rules: z.array(rule).max(32).refine(unique),
});
export const ForumCreateSchema = z.strictObject({
  title,
  content: z.string().trim().min(1).max(100000),
  tags: tags.optional(),
  priority: priority.optional(),
  templateId: label.optional(),
  fields: z.record(label, z.string().trim().max(2000)).optional(),
});
export const ForumPatchSchema = z
  .strictObject({
    title,
    tags,
    priority,
    status,
    pinned: z.boolean(),
    assigneeId: user,
    solutionId: z.uuid().nullable(),
  })
  .partial();
export const ForumImportSchema = z.strictObject({
  title,
  content: z.string().trim().min(1).max(8000),
  tags,
  priority,
  status: z.enum(["open", "resolved"]),
  external_url: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .refine((value) => {
      const u = new URL(value);
      return !u.username && !u.password;
    }),
});
export type ForumSettings = z.infer<typeof ForumSettingsSchema>;
export type ForumPost = Required<z.infer<typeof ForumPatchSchema>> & {
  templateId: string | null;
  fields: Record<string, string>;
  externalId?: string;
  externalUrl?: string;
  resolvePending?: boolean;
  requestId?: string;
  sourceDigest?: string;
};
export type ForumEvent = z.infer<typeof rule>["event"];
