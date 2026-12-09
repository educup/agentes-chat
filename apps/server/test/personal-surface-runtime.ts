import { COMPOSED_HANDLER } from "hono/utils/constants";
import { createLogger } from "../src/logger";
import { createOperatorApp } from "../src/operator/app";
import { createSurfaceApp } from "../src/surface/app";
import { connectApp, mcp } from "./ai-apps";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

interface MountedRoute {
  method: string;
  path: string;
  handler: RouteHandler;
}

type RouteHandler = ((...args: never[]) => unknown) & { [COMPOSED_HANDLER]?: RouteHandler };

function originalHandler(handler: RouteHandler): RouteHandler {
  return handler[COMPOSED_HANDLER] ? originalHandler(handler[COMPOSED_HANDLER]) : handler;
}

export interface RegisteredSurface {
  surface: "route" | "mcp" | "background-delivery" | "websocket-upgrade";
  entry: string;
  handler?: string;
}

const canonicalPath = (path: string) => path.replace(/:([A-Za-z_][\w-]*)(?![\w-])/g, "{$1}");

function mountedRoutes(routes: readonly MountedRoute[], listener = ""): RegisteredSurface[] {
  return routes.map((route) => ({
    surface: "route",
    entry: `${listener}${route.method} ${canonicalPath(route.path)}`,
    // Hono stores validation middleware and the terminal handler under the same URL.
    handler: originalHandler(route.handler).toString(),
  }));
}

async function registeredTools(t: TestServer, bearer: string, principal: string): Promise<RegisteredSurface[]> {
  const response = await mcp(t, bearer, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const payload = (await response.json()) as { result?: { tools: { name: string }[]; nextCursor?: string } };
  if (!response.ok || !payload.result || payload.result.nextCursor)
    throw new Error(`Could not inventory every MCP tool for ${principal}: ${response.status}`);
  return payload.result.tools.map(({ name }) => ({ surface: "mcp", entry: `${principal}.${name}` }));
}

/** Instantiate the server and ask its routers and MCP endpoint what they actually registered. */
export async function registeredPersonalSurfaces(): Promise<RegisteredSurface[]> {
  const t = await createTestServer();
  try {
    const operator = createOperatorApp(
      { db: t.db, config: t.config, version: "test", log: t.services.log ?? createLogger("error") },
      "operator-inventory",
    );
    const bridge = createSurfaceApp(t.services, "surface-inventory", "test");
    const routes = [
      ...mountedRoutes(t.app.routes),
      ...mountedRoutes(operator.routes, "operator "),
      ...mountedRoutes(bridge.routes, "surface "),
    ];
    const b = browser(t);
    await signUp(b, "inventory@example.test");
    const { orgId, channelId } = await seedOrg(b);
    const person = await connectApp(t, b, orgId, {
      name: "Privacy inventory",
      scope: "read write manage",
      access: "manage",
    });
    const org = `/api/app/organizations/${orgId}`;
    const integration = await b(`${org}/integration-apps`, {
      json: { name: "Inventory integration", color: "teal", channels: [{ channelId, canPost: true }] },
    });
    if (!integration.ok) throw new Error(`Inventory integration: ${integration.status}`);
    const { token } = (await integration.json()) as { token: string };
    const toolLists = [registeredTools(t, person.access, "person"), registeredTools(t, token, "integration")];
    // Upstream's feature branch does not include external agents. Exercise their registry wherever mounted.
    if (routes.some((route) => route.entry === "POST /api/app/organizations/{orgId}/external-agents")) {
      const external = await b(`${org}/external-agents`, {
        json: { name: "Inventory external", handle: "inventory-external" },
      });
      if (!external.ok) throw new Error(`Inventory external agent: ${external.status}`);
      const { token } = (await external.json()) as { token: string };
      toolLists.push(registeredTools(t, token, "external-agent"));
    }

    const jobs: RegisteredSurface[] = Object.entries(t.engine.handlers).map(([name, handler]) => ({
      surface: "background-delivery",
      entry: name,
      handler: handler.toString(),
    }));
    const upgrade: RegisteredSurface = {
      surface: "websocket-upgrade",
      entry: "Bun realtime.fetch",
      handler: t.realtime.fetch.toString(),
    };
    return [...routes, ...(await Promise.all(toolLists)).flat(), ...jobs, upgrade];
  } finally {
    await t.close();
  }
}

if (import.meta.main) console.log(JSON.stringify(await registeredPersonalSurfaces()));
