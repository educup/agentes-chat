import { Skeleton, SkeletonGroup } from "@agenteschat/ui";

/** Varied but stable widths, so the rows don't look stamped. */
const WIDTHS = ["62%", "44%", "70%", "52%", "38%", "58%"];

/**
 * A section's first load (the files, the git status): the kit's skeleton of its rows where the rows will be, an icon and
 * a name each on the panel's margin, as every list's first load is. `label` is what a screen reader hears ("Reading the
 * files on the computer…"). Its words in a line are for what stays: nothing there, all committed (`.code-empty`).
 */
export function CodeRowsLoading({ label, count = 5 }: { label: string; count?: number }) {
  return (
    <SkeletonGroup label={label}>
      {WIDTHS.slice(0, count).map((width) => (
        <div key={width} className="code-skel__row">
          <Skeleton shape="block" width={16} height={16} />
          <Skeleton width={width} />
        </div>
      ))}
    </SkeletonGroup>
  );
}
