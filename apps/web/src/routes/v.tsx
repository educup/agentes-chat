import { createFileRoute } from "@tanstack/react-router";
import { ViewRoute, viewSearch } from "@/pages/view/view-route";

/**
 * Where an older link sent on the outside chat lands (ADR 0187 §12), and where the billing service sends the person
 * back (`/v?paid=1`): the page goes on to its view's own path (`/v/$kind`), keeping what follows the `#`.
 */
export const Route = createFileRoute("/v")({ validateSearch: viewSearch, component: ViewRoute });
