import { createFileRoute } from "@tanstack/react-router";
import { Directory } from "@/components/agent-hub/Directory";
import { Main } from "@/components/Main";

export const Route = createFileRoute("/org/$orgId/agents/")({
  component: () => (
    <Main>
      <Directory />
    </Main>
  ),
});
