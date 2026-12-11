import { lazy, Suspense } from "react";

/**
 * The page comes apart from this route's own chunk, which sits in the app's first load with the list of every chunk
 * its page needs: this page's list is long, and a page apart keeps it out of the first load.
 */
const ViewRoutePage = lazy(() => import("@/pages/view/ViewPage").then((m) => ({ default: m.ViewRoutePage })));

/** `task`: the task a board's page has open; `paid`: the billing service sent the person back to a plan's page. */
export const viewSearch = (search: Record<string, unknown>): { task?: string; paid?: boolean } => ({
  task: typeof search.task === "string" ? search.task : undefined,
  // `1` as the billing service writes it; `true` as the router writes it back.
  paid: ["1", "true"].includes(String(search.paid)) ? true : undefined,
});

export function ViewRoute() {
  // Hooks and the compiler's memo would pull their runtimes into this chunk, splitting the shared chunks they sit in.
  "use no memo";
  return (
    <Suspense fallback={null}>
      <ViewRoutePage />
    </Suspense>
  );
}
