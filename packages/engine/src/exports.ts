import type { BlobStore } from "@agenteschat/adapters";
import { and, arrayContained, asc, type Database, desc, eq, inArray, isNull, ne, or, schema } from "@agenteschat/db";
import { agentImageData } from "./agent-image";
import { managesAgent } from "./audience";
import { standingReadableSql } from "./context/standing";
import { ValidationError } from "./errors";
import { IMPORT_LIMITS } from "./import-limits";
import { type BundleRoutine, type BundleRule, type MigrationBundle, NOTE_KINDS } from "./imports";
import { requirePermission } from "./organizations";
import { RIGHT_HAND } from "./right-hand";
import { WEBHOOK_EVENT } from "./routine-hooks";
import type { RoutineTarget } from "./routines";
import { workspaceSkillSql } from "./skills";

const { organizations, agents, skills, skillFiles, agentSkills, channels, channelMembers, routines, contextItems } =
  schema;

/** A stored skill as a `SKILL.md`: name, description and the rest of its frontmatter, then the body. */
export function skillMarkdown(s: {
  name: string;
  description: string;
  body: string;
  metadata: Record<string, unknown>;
}) {
  const frontmatter = Bun.YAML.stringify({ name: s.name, description: s.description, ...s.metadata }, null, 2);
  return `---\n${frontmatter.trimEnd()}\n---\n\n${s.body}\n`;
}

type RoutineRow = typeof routines.$inferSelect;

/** An agent's look as a bundle carries it: the drawn parts, and its image's bytes in place of this server's address. */
function lookOut(look: (typeof agents.$inferSelect)["appearance"], picture: string | undefined) {
  const { image: _, ...drawn } = look ?? {};
  return picture ? { ...drawn, image: picture } : drawn;
}

/** How large an export may grow: what an import takes, less room for the request around it. */
const bundleBudget = () => IMPORT_LIMITS.bodyBytes - 1024 * 1024;

/** The bytes one more entry of a JSON array takes: itself and its comma. */
const entryBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;

/** The bytes the bundle takes as the export sends it. */
const bundleBytes = (bundle: MigrationBundle) => Buffer.byteLength(JSON.stringify(bundle));

/** Why a routine stays behind, in the bundle's `leftOut`. */
type RoutineLeftOut =
  | "private_or_archived_channel"
  | "reminder"
  | "widget"
  | "drive_file"
  | "mail_trigger"
  | "webhook_trigger"
  | "event_trigger"
  | "no_schedule";

/**
 * A routine as the bundle carries it, or why it can't move. One asked in a DM (or that posts in the person's DM)
 * posts in the importer's DM with its agent; one asked in a thread of a public channel that comes posts in that
 * channel. A private channel stays (an import would show what it is about), and so do triggers that need this
 * workspace's own mailbox, address or connected app.
 */
function bundleRoutine(r: RoutineRow, publicChannels: Set<string>, dms: Set<string>): BundleRoutine | RoutineLeftOut {
  const target = r.target as unknown as RoutineTarget;
  if (target.type === "widget") return "widget";
  if (target.type === "artifact") return "drive_file";
  if (target.type === "conversation" && target.reminder) return "reminder";
  const channel =
    target.type === "dm" || (target.type === "conversation" && dms.has(target.channelId))
      ? null
      : publicChannels.has(target.channelId)
        ? target.channelId
        : undefined;
  if (channel === undefined) return "private_or_archived_channel";
  if (r.triggerType === "event") {
    return r.event === "email.received"
      ? "mail_trigger"
      : r.event === WEBHOOK_EVENT
        ? "webhook_trigger"
        : "event_trigger";
  }
  const trigger =
    r.triggerType === "schedule"
      ? r.rule
        ? { rule: r.rule as unknown as BundleRule }
        : r.cron
          ? { cron: r.cron, timezone: r.timezone }
          : null
      : r.triggerType === "once" && r.nextRunAt
        ? { at: r.nextRunAt.toISOString() }
        : null;
  if (!trigger) return "no_schedule";
  return {
    key: r.id,
    name: r.name,
    agent: r.agentId,
    prompt: r.prompt,
    channel,
    trigger,
    ...(r.active ? {} : { paused: true }),
  };
}

/**
 * This workspace as a migration bundle (ADR 0055; `GET …/export`, admins),
 * importable into another one (self-host ↔ Cloud) through `applyImport`.
 * Keys are our ids. Agents with their look and the skills they have on,
 * only the ones the person manages (`managesAgent`: owners and administrators
 * every one, ADR 0085 addendum of 2026-11-17), so a private agent's
 * instructions never leave with who merely holds "Editar qualquer agente";
 * the right hand too, marked (an import lands what it brings on that
 * workspace's own, ADR 0137); skills as `SKILL.md` (their other files are
 * listed as left out); public channels with their agents; scheduled routines,
 * each one that stays listed with why;
 * memory everyone here can see, up to the import limit, most relevant
 * first. Never credentials, connections or their tokens, computers, runs,
 * usage, audit or messages. The whole bundle stays within what an import takes (`IMPORT_LIMITS.bodyBytes`, less
 * room for the request around it): past that, the least relevant memory goes first, then skills from the newest,
 * then routines from the newest, each listed in `leftOut` as `too_large`. An agent's own image (ADR 0282) rides in its
 * look as a `data:` URL when `images` (the platform's store) is given and it fits; one that doesn't, or whose file is
 * gone, can't be read or no longer has the bytes its name hashes, is listed in `leftOut` (a `picture`: `too_large`,
 * `missing` or `unreadable`). Each line in `leftOut` carries the id of what it names (`key`), so two of the same name
 * stay two. The bundle is measured as it is sent, `leftOut` included: when its agents, channels and those lines alone
 * are past the limit, no file is made (`export.too_large`, which says what to do).
 */
export async function exportBundle(
  db: Database,
  actorId: string,
  orgId: string,
  images?: BlobStore,
  /** The most the bundle may weigh, in bytes of JSON (tests make it small). */
  maxBytes = bundleBudget(),
): Promise<MigrationBundle> {
  const membership = await requirePermission(db, actorId, orgId, "manage_agents");
  const [org] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId));
  const [allAgents, skillRows, channelRows] = await Promise.all([
    db
      .select()
      .from(agents)
      // Personal agents are their owners', whoever exports (ADR 0283 §4).
      .where(and(eq(agents.orgId, orgId), eq(agents.scope, "workspace"), isNull(agents.archivedAt)))
      .orderBy(asc(agents.createdAt)),
    db
      .select()
      .from(skills)
      // Personal skills are their people's: they stay, as private channels do.
      .where(and(eq(skills.orgId, orgId), isNull(skills.deletedAt), workspaceSkillSql))
      .orderBy(asc(skills.createdAt)),
    // Private channels stay: an import would make them public, with what they're about.
    db
      .select({ id: channels.id, name: channels.name, topic: channels.topic })
      .from(channels)
      .where(
        and(
          eq(channels.orgId, orgId),
          eq(channels.kind, "channel"),
          eq(channels.visibility, "public"),
          isNull(channels.archivedAt),
        ),
      )
      .orderBy(asc(channels.createdAt)),
  ]);
  const agentRows = allAgents.filter((a) => managesAgent(a, actorId, membership));
  const agentIds = agentRows.map((a) => a.id);
  const skillIds = skillRows.map((s) => s.id);
  const channelIds = new Set(channelRows.map((c) => c.id));
  const [skillsOn, files, members, routineRows, noteRows] = await Promise.all([
    agentIds.length > 0 && skillIds.length > 0
      ? db
          .select({ agentId: agentSkills.agentId, skillId: agentSkills.skillId })
          .from(agentSkills)
          .where(
            and(
              eq(agentSkills.orgId, orgId),
              eq(agentSkills.enabled, true),
              inArray(agentSkills.agentId, agentIds),
              inArray(agentSkills.skillId, skillIds),
            ),
          )
      : [],
    skillIds.length > 0
      ? db
          .select({ skillId: skillFiles.skillId, version: skillFiles.version, path: skillFiles.path })
          .from(skillFiles)
          .where(
            and(eq(skillFiles.orgId, orgId), inArray(skillFiles.skillId, skillIds), ne(skillFiles.status, "ignored")),
          )
      : [],
    agentIds.length > 0 && channelIds.size > 0
      ? db
          .select({
            channelId: channelMembers.channelId,
            agentId: channelMembers.agentId,
            autoReply: channelMembers.autoReply,
          })
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.orgId, orgId),
              inArray(channelMembers.channelId, [...channelIds]),
              inArray(channelMembers.agentId, agentIds),
            ),
          )
          .orderBy(asc(channelMembers.createdAt))
      : [],
    agentIds.length > 0
      ? db
          .select()
          .from(routines)
          .where(and(eq(routines.orgId, orgId), isNull(routines.deletedAt), inArray(routines.agentId, agentIds)))
          .orderBy(asc(routines.createdAt))
      : [],
    // What a person would stand behind: kept, verified, undisputed knowledge (an import stores it as theirs).
    // Learned in a private channel or a DM, it stays: the other workspace would show it to everyone.
    db
      .select({
        id: contextItems.id,
        agentId: contextItems.agentId,
        kind: contextItems.kind,
        title: contextItems.title,
        content: contextItems.content,
      })
      .from(contextItems)
      .where(
        and(
          eq(contextItems.orgId, orgId),
          eq(contextItems.status, "active"),
          eq(contextItems.trust, "high"),
          eq(contextItems.verified, true),
          eq(contextItems.disputed, false),
          inArray(contextItems.kind, [...NOTE_KINDS]),
          inArray(contextItems.scopeType, ["org", "agent"]),
          agentIds.length > 0
            ? or(isNull(contextItems.agentId), inArray(contextItems.agentId, agentIds))
            : isNull(contextItems.agentId),
          arrayContained(contextItems.channelIds, [...channelIds]),
          // A shared one by the standing-context read predicate (R12, thirty-first round).
          standingReadableSql(),
        ),
      )
      .orderBy(desc(contextItems.pinned), desc(contextItems.relevance), desc(contextItems.updatedAt))
      .limit(IMPORT_LIMITS.notes),
  ]);

  const asked = routineRows.flatMap((r) => {
    const target = r.target as unknown as RoutineTarget;
    return target.type === "conversation" ? [target.channelId] : [];
  });
  const dms =
    asked.length > 0
      ? await db
          .select({ id: channels.id })
          .from(channels)
          .where(and(eq(channels.orgId, orgId), eq(channels.kind, "dm"), inArray(channels.id, asked)))
      : [];
  const dmIds = new Set(dms.map((c) => c.id));
  const leftOut: MigrationBundle["leftOut"] = [];
  const bundleRoutines: BundleRoutine[] = [];
  for (const r of routineRows) {
    const entry = bundleRoutine(r, channelIds, dmIds);
    if (typeof entry !== "string") bundleRoutines.push(entry);
    // A paused or finished one-off has no moment left to bring.
    else if (r.triggerType !== "once") leftOut.push({ kind: "routine", key: r.id, label: r.name, reason: entry });
  }
  const versionOf = new Map(skillRows.map((s) => [s.id, s.version]));
  const nameOf = new Map(skillRows.map((s) => [s.id, s.name]));
  for (const f of files) {
    if (versionOf.get(f.skillId) === f.version)
      leftOut.push({
        kind: "file",
        key: `${f.skillId}/${f.path}`.slice(0, 500),
        label: `${nameOf.get(f.skillId)}/${f.path}`.slice(0, 500),
        reason: "skill_file",
      });
  }
  // What doesn't fit stays out, listed: memory from the least relevant, then skills and routines from the newest, then
  // pictures.
  let notesOut = noteRows;
  let skillsOut = skillRows;
  let routinesOut = bundleRoutines;
  const pictures = new Map<string, string>();
  const bundle = (kept = new Set(skillsOut.map((s) => s.id))): MigrationBundle => ({
    format: "agenteschat.bundle",
    version: 1,
    source: { app: "agenteschat", ref: orgId, name: org?.name ?? "", files: [] },
    agents: agentRows.map((a) => ({
      key: a.id,
      ...(a.builtin === RIGHT_HAND ? { builtin: RIGHT_HAND } : {}),
      name: a.name,
      handle: a.handle,
      role: a.role,
      instructions: a.instructions,
      model: a.model,
      appearance: lookOut(a.appearance, pictures.get(a.id)),
      // A skill left out for room is no agent's either.
      skills: skillsOn.filter((s) => s.agentId === a.id && kept.has(s.skillId)).map((s) => s.skillId),
    })),
    skills: skillsOut.map((s) => ({ key: s.id, markdown: skillMarkdown(s) })),
    channels: channelRows.map((c) => ({
      key: c.id,
      name: c.name,
      topic: c.topic,
      agents: members
        .filter((m) => m.channelId === c.id && m.agentId !== null)
        .map((m) => ({ key: m.agentId as string, autoReply: m.autoReply })),
    })),
    routines: routinesOut,
    notes: notesOut.map((n) => ({
      key: n.id,
      agent: n.agentId,
      kind: n.kind as MigrationBundle["notes"][number]["kind"],
      title: n.title,
      content: n.content,
    })),
    todo: [],
    leftOut,
  });
  let room = maxBytes - bundleBytes(bundle());
  if (room < 0) {
    const whole = bundle();
    // From the end of each list, each one out freeing itself (never counted as more: the list's last entry has no
    // comma) and taking its own line in `leftOut` (counted with one).
    const shed = <T>(rows: T[], entries: unknown[], line: (row: T) => MigrationBundle["leftOut"][number]) => {
      let keep = rows.length;
      while (room < 0 && keep > 0) {
        keep -= 1;
        const out = line(rows[keep] as T);
        leftOut.push(out);
        room += entryBytes(entries[keep]) - 1 - entryBytes(out);
      }
      return rows.slice(0, keep);
    };
    notesOut = shed(noteRows, whole.notes, (n) => ({
      kind: "notes",
      key: n.id,
      label: (n.title || n.content).slice(0, 80),
      reason: "too_large",
    }));
    skillsOut = shed(skillRows, whole.skills, (s) => ({
      kind: "skill",
      key: s.id,
      label: s.name.slice(0, 500),
      reason: "too_large",
    }));
    routinesOut = shed(bundleRoutines, whole.routines, (r) => ({
      kind: "routine",
      key: r.key,
      label: r.name.slice(0, 500),
      reason: "too_large",
    }));
  }
  for (const a of agentRows) {
    if (!images || !a.appearance?.image) continue;
    const label = a.name.slice(0, 500);
    const read = await agentImageData(images, a).then(
      (bytes) => bytes ?? ("missing" as const),
      () => "unreadable" as const,
    );
    // Each line in `leftOut` takes its room too.
    const left = (reason: string) => {
      const entry = { kind: "picture", key: a.id, label, reason };
      leftOut.push(entry);
      room -= entryBytes(entry);
    };
    if (typeof read === "string") {
      left(read);
      continue;
    }
    const url = `data:image/webp;base64,${Buffer.from(read).toString("base64")}`;
    // The field's own quotes and name beside the address.
    if (url.length + 16 <= room) {
      pictures.set(a.id, url);
      room -= url.length + 16;
    } else left("too_large");
  }
  const out = bundle();
  // Measured whole, as it is sent: what is left once memory, skills and routines are out may still be past it.
  if (bundleBytes(out) > maxBytes) {
    const maxMb = Math.floor(maxBytes / 1024 / 1024);
    throw new ValidationError(
      `This workspace doesn't fit in one export file (max ${maxMb} MB), even without its memory, skills and routines. Archive the agents you no longer use, or shorten their instructions, and export again.`,
      "export.too_large",
      { maxMb },
    );
  }
  return out;
}
