import { useRouter } from "@tanstack/react-router";
import type { MouseEvent, ReactNode } from "react";

/**
 * A link in someone's words to a page of this app (`path`, from `inAppPath`): a click moves this tab there, as the
 * sidebar would; ⌘/Ctrl/Shift or the middle button still open a new tab. A new tab for it would load a second copy of
 * the app, which greets the person with where they were. A path the app has no page for (a file the server serves)
 * stays a link out.
 */
export function AppLink({
  path,
  className,
  title,
  children,
}: {
  path: string;
  className: string;
  title?: string;
  children: ReactNode;
}) {
  const router = useRouter({ warn: false });
  const page = router && router.matchRoutes(new URL(path, window.location.origin).pathname).length > 1;
  if (!page)
    return (
      <a href={path} target="_blank" rel="noopener noreferrer" className={className} title={title}>
        {children}
      </a>
    );
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    router.history.push(path);
  };
  return (
    <a href={path} className={className} title={title} onClick={onClick}>
      {children}
    </a>
  );
}
