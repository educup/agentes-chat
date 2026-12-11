import { personalAgentsOverview, updatePersonalAgentSettings } from "@agenteschat/engine";
import { usdToNanoUsd } from "@agenteschat/providers";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, body, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";
import { AgentAppearance, BrainKind } from "./schemas";

const ReachMode = z.enum(["mentioned", "all", "some"]);

const PersonalAgentSettings = z
  .object({
    enabled: z.boolean().openapi({
      description: "Members may have personal agents. Off holds every one at once, computed at read. On by default.",
    }),
    workspaceKey: z.boolean().openapi({
      description: "Personal agents may think on the workspace's default key of their provider. Off by default.",
    }),
    monthlyBudgetUsd: z.number().nullable().openapi({
      description:
        "What one person may spend a month on personal agents on the workspace's key, in USD; null: no cap of its own (the person's own limit still counts it).",
    }),
    perPerson: z.number().int().nullable().openapi({
      description: "How many live personal agents one person may have, from 1 to `limits.perPerson`; null: that many.",
    }),
  })
  .openapi("PersonalAgentSettings");

const PersonalAgentAdminRow = z
  .object({
    id: z.uuid(),
    name: z.string(),
    handle: z.string(),
    appearance: AgentAppearance.nullable(),
    ownerUserId: z.string(),
    ownerName: z.string(),
    brain: BrainKind.openapi({ description: "The kind of brain only: never its model, plan, account or computer." }),
    external: z.boolean(),
    keySource: z.enum(["workspace", "own"]).nullable().openapi({
      description:
        "The API brain's key: the workspace's default (`workspace`) or one of its owner's own (`own`, never named). Null for any other brain.",
    }),
    reach: z.object({ channels: ReachMode, dms: ReachMode }).openapi({
      description: "Its reach modes only (ADR 0283 §5): never which conversations, nor how many.",
    }),
    createdOn: z.string().openapi({ description: "The UTC day it was made." }),
    lastActiveOn: z.string().nullable().openapi({ description: "The UTC day of its last run; null: none yet." }),
    status: z.enum(["active", "held", "off"]).openapi({
      description: "`held` by an admin (`hold`), `off` while the workspace's switch is off, else `active`.",
    }),
    hold: z.object({ at: z.string(), by: z.string().nullable() }).nullable(),
  })
  .openapi("PersonalAgentAdminRow");

const PersonalAgentsPerson = z
  .object({
    userId: z.string(),
    name: z.string(),
    agents: z.number().int().openapi({ description: "Their live personal agents." }),
    tokens: z.number().openapi({ description: "Tokens the workspace's keys spent for their personal agents." }),
    costUsd: z.number().nullable().openapi({ description: "The same in USD; null without `view_usage`." }),
  })
  .openapi("PersonalAgentsPerson");

const usd = (nano: number) => Math.round((nano / 1e9) * 1e4) / 1e4;
const settingsView = (s: {
  enabled: boolean;
  workspaceKey: boolean;
  monthlyBudgetNanoUsd: number | null;
  perPerson: number | null;
}) => ({
  enabled: s.enabled,
  workspaceKey: s.workspaceKey,
  monthlyBudgetUsd: s.monthlyBudgetNanoUsd === null ? null : usd(s.monthlyBudgetNanoUsd),
  perPerson: s.perPerson,
});

/**
 * Settings › Personal agents (ADR 0283 §9): for `administrator` and `manage_agents`, every member's live personal
 * agents with what §9 allows of each, the workspace's three switches, and this month's workspace-paid usage per person.
 * Holding and deleting one are the agent's own routes (`PUT …/agents/{agentId}/admin-hold`, `DELETE
 * …/agents/{agentId}?purge=true`).
 */
export function personalAgentRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const tags = ["Personal agents"];

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/personal-agents",
      tags,
      security,
      summary: "Every member's personal agents, the workspace's switches and their usage (admins)",
      description:
        "ADR 0283 §9: `administrator` or `manage_agents` (403 for anyone else). Each live personal agent with its name, face, handle, owner, kind of brain, key source, reach modes, the UTC days it was made and last worked, and its hold; never a conversation, a run, a reach list, a model, a plan, an account or a key's name. `people`: per owner, how many live ones and what the workspace's keys spent for them since `since` (UTC), `costUsd` only with `view_usage`; a person's own keys and plans add nothing.",
      request: { params: OrgParams },
      responses: {
        200: json(
          z.object({
            settings: PersonalAgentSettings,
            limits: z.object({
              perPerson: z.number().int(),
              external: z.number().int(),
              perDay: z.number().int(),
              routines: z.number().int(),
            }),
            agents: z.array(PersonalAgentAdminRow),
            people: z.array(PersonalAgentsPerson),
            since: z.string(),
            seesCost: z.boolean(),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const out = await personalAgentsOverview(deps.db, c.get("user").id, orgId);
      return c.json(
        {
          settings: settingsView(out.settings),
          limits: out.limits,
          agents: out.agents,
          people: out.people.map(({ costNanoUsd, ...p }) => ({
            ...p,
            costUsd: costNanoUsd === null ? null : usd(costNanoUsd),
          })),
          since: out.since,
          seesCost: out.seesCost,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/personal-agents/settings",
      tags,
      security,
      summary: "Change the workspace's switches for personal agents (admins)",
      description:
        "ADR 0283 §9: `administrator` or `manage_agents`. `enabled` off holds every personal agent until it is on again; `workspaceKey` lets them think on the workspace's default key, within `monthlyBudgetUsd` a person a month (null: no cap of its own); `perPerson` lowers how many one person may have (1 to 25, null: 25). Audited `organization.personal_agents_changed`. Turning `workspaceKey` off tells each owner whose personal agents thought on it.",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            enabled: z.boolean().optional(),
            workspaceKey: z.boolean().optional(),
            monthlyBudgetUsd: z.number().min(0).max(1_000_000).nullable().optional(),
            perPerson: z.number().int().min(1).max(25).nullable().optional(),
          }),
        ),
      },
      responses: { 200: json(PersonalAgentSettings), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { monthlyBudgetUsd, ...rest } = c.req.valid("json");
      const settings = await updatePersonalAgentSettings(
        { db: deps.db, pubsub: deps.adapters.pubsub },
        c.get("user").id,
        orgId,
        {
          ...rest,
          ...(monthlyBudgetUsd !== undefined
            ? { monthlyBudgetNanoUsd: monthlyBudgetUsd === null ? null : usdToNanoUsd(monthlyBudgetUsd) }
            : {}),
        },
      );
      return c.json(settingsView(settings), 200);
    },
  );

  return app;
}
