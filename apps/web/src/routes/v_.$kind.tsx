import { createFileRoute } from "@tanstack/react-router";
import { ViewRoute, viewSearch } from "@/pages/view/view-route";

/**
 * Where a link sent on the outside chat lands (ADR 0187 §12): one view of ours (`/v/connect-ai`), with no sign-in. The
 * link's secret is after the `#`, which no server sees, and stays there: a reload, back and another tab open it again.
 */
export const Route = createFileRoute("/v_/$kind")({ validateSearch: viewSearch, component: ViewRoute });
