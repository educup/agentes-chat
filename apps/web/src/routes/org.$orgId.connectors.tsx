import { createFileRoute } from "@tanstack/react-router";
import { ConnectorStorePage } from "@/components/ConnectorStore";
import { Main } from "@/components/Main";

/** The connectors store, a page of its own: `?service=` opens a service's page; `?connected` and `?outcome` come back from a service's sign-in. */
export const Route = createFileRoute("/org/$orgId/connectors")({
  validateSearch: (search: Record<string, unknown>): { service?: string; connected?: string; outcome?: string } => ({
    service: typeof search.service === "string" ? search.service : undefined,
    connected: typeof search.connected === "string" ? search.connected : undefined,
    outcome: typeof search.outcome === "string" ? search.outcome : undefined,
  }),
  component: function ConnectorsRoute() {
    const { service, connected, outcome } = Route.useSearch();
    return (
      <Main>
        <ConnectorStorePage service={service} connected={connected} outcome={outcome} />
      </Main>
    );
  },
});
