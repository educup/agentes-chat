import { Button, cx, Icon, MenuItem, MenuSeparator, MoreMenu } from "@agenteschat/ui";
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { contextMenuHandler, type MenuEntry, openContextMenu } from "@/lib/context-menu";
import { SECTION_HEAD, type Section } from "./layout";
import type { Summary } from "./summaries";

/** One entry of a section's ⋯ menu, which is also its right click and its Shift+F10 (the app's context menu's). */
export type SectionAction = Extract<MenuEntry, { kind: "item" } | { kind: "separator" }>;

/** How far a press moves before it is a drag (the sheet tabs' slop): under it, it stays a click. */
const DRAG_SLOP = 4;

/** Where a header is being dragged to (`y`, the pointer's), then the drag's end: dropped there, or given up. */
export type SectionDrag = { y: number } | { drop: boolean };

/** What a section's body gets from its frame: the header's places for a live screen, and its description's id. */
export interface SectionSlots {
  /** Where a live screen puts its line, in the header (only on an open screen, `live`). */
  sub: HTMLElement | null;
  /** Where the section's own buttons go, in the header. */
  acts: HTMLElement | null;
  /** The id the body's region is described by (`described`): a screen's hidden line takes it. */
  altId: string;
}

/**
 * One section of a session's overview (ADR 0215 §4), with no card around it: a hairline between sections, a header
 * that stays on top as its body scrolls by, and the body under it.
 *
 * The header reads as the sidebar's parts and the conversation's details column: one toggle with its title, its line
 * (`summary`) and the chevron right after them, quiet until pointed at, and beside it the places a live screen puts its
 * line (`sub`) and the section's buttons (`acts`), then its ⋯ menu, all on the panel's 16 margin. The same menu opens
 * on a right click, and on Shift+F10 or the menu key on the toggle; Alt+↑ and Alt+↓ move the section. A press that
 * moves 4 px is a drag (under a finger only from its grip, in the margin before the title, so the rest of the header
 * scrolls the overview); Escape gives it up.
 *
 * Folded, its body goes (a screen holds no stream, a list asks nothing), unless it asks to stay (`stayMounted`: the
 * Terminal's shell lives on), hidden. Open, it takes its share of the height (`section.weight`) and never less than its
 * header and its body's least (`section.min`): the stylesheet reads both from the section's own variables.
 */
export function CodeSection({
  section,
  title,
  summary,
  live = false,
  described = false,
  actions,
  stayMounted = false,
  draggable,
  dragging,
  dropBefore,
  handle,
  onToggle,
  onMove,
  onDrag,
  children,
}: {
  section: Section;
  title: string;
  /** Its line in the header; null for none. */
  summary: Summary | null;
  /** An open screen with a live line of its own (`sub`), which takes the summary's place. */
  live?: boolean;
  /** Its body is described by a hidden line its content draws (`altId`). */
  described?: boolean;
  actions: SectionAction[];
  stayMounted?: boolean;
  /** Its header drags it to another place (not where the window stacks the columns). */
  draggable: boolean;
  dragging: boolean;
  /** A dragged section would land just above this one: the drop line shows on its top edge. */
  dropBefore: boolean;
  /** The line on its top edge that shares the height with the open section above. */
  handle?: ReactNode;
  onToggle: () => void;
  onMove: (by: -1 | 1) => void;
  onDrag: (drag: SectionDrag) => void;
  children: (slots: SectionSlots) => ReactNode;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const bodyId = useId();
  const altId = useId();
  const [sub, setSub] = useState<HTMLElement | null>(null);
  const [acts, setActs] = useState<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // Mounted once open on this page, while it may stay.
  const [opened, setOpened] = useState(section.expanded);
  if (section.expanded && !opened) setOpened(true);
  if (!section.expanded && !stayMounted && opened) setOpened(false);
  const withBody = section.expanded || (stayMounted && opened);

  const press = useRef<{ pointer: number; x: number; y: number; moved: boolean } | null>(null);
  // The click that ends a drag toggles nothing.
  const dragged = useRef(false);
  const dragTo = useRef(onDrag);
  dragTo.current = onDrag;
  // Escape gives a drag up; the press that goes on moves nothing more.
  useEffect(() => {
    if (!dragging) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      press.current = null;
      dragged.current = true;
      dragTo.current({ drop: false });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [dragging]);

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    dragged.current = false;
    if (!draggable || (e.pointerType === "mouse" && e.button !== 0)) return;
    // Under a finger or a pen the header scrolls the overview: only the grip drags it.
    if (e.pointerType !== "mouse" && !(e.target instanceof Element && e.target.closest(".code-sec__grip"))) return;
    press.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    if (!p.moved) {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_SLOP) return;
      p.moved = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    onDrag({ y: e.clientY });
  };
  const finish = (e: PointerEvent<HTMLButtonElement>, drop: boolean) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    press.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!p.moved) return;
    dragged.current = true;
    // The click that may follow is the drag's own; a drag let go away from the toggle has none, so it lapses.
    setTimeout(() => {
      dragged.current = false;
    }, 0);
    onDrag({ drop });
  };

  const menu = (): MenuEntry[] => [{ kind: "header", label: title }, ...actions];
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      onMove(e.key === "ArrowUp" ? -1 : 1);
      // The section moved in the page: the keys stay on its toggle.
      requestAnimationFrame(() => toggleRef.current?.focus());
      return;
    }
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      openContextMenu(r.left, r.bottom, menu());
    }
  };

  return (
    <div
      className={cx("code-sec", dragging && "is-dragging", dropBefore && "is-drop")}
      data-section={section.key}
      data-kind={section.kind}
      data-expanded={section.expanded || undefined}
      style={
        section.expanded
          ? ({
              "--code-sec-grow": section.weight,
              "--code-sec-min": `${SECTION_HEAD + section.min}px`,
            } as CSSProperties)
          : undefined
      }
    >
      {handle}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: right click only; its actions are also in ⋯ */}
      <div className="code-sec__head" onContextMenu={contextMenuHandler(menu)}>
        <Button
          ref={toggleRef}
          size="sm"
          variant="ghost"
          className="code-sec__toggle"
          data-draggable={draggable || undefined}
          aria-expanded={section.expanded}
          aria-controls={withBody ? bodyId : undefined}
          onClick={() => {
            if (dragged.current) {
              dragged.current = false;
              return;
            }
            onToggle();
          }}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => finish(e, true)}
          onPointerCancel={(e) => finish(e, false)}
        >
          {draggable && (
            <span className="code-sec__grip" aria-hidden="true" title={t("codeSessions.section.drag")}>
              <Icon name="grip" size={14} />
            </span>
          )}
          <span className="code-sec__title" id={titleId}>
            {title}
          </span>
          {summary && !live && (
            <span className="code-sec__sum tabular">
              {summary.parts.map((part, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a line's parts never move, so their place is their key
                <span key={i} data-tone={part.tone}>
                  {part.text}
                </span>
              ))}
            </span>
          )}
          <Icon name="chevronDown" size={14} className="code-sec__chev" />
        </Button>
        {live && <span className="code-sec__sub" ref={setSub} />}
        <span className="code-sec__acts" ref={setActs} />
        <MoreMenu label={t("codeSessions.section.more", { name: title })} className="code-sec__more">
          {actions.map((a, i) =>
            a.kind === "separator" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: a separator has nothing else to be known by
              <MenuSeparator key={`sep-${i}`} />
            ) : (
              <MenuItem key={a.id} icon={a.icon} danger={a.danger} disabled={a.disabled} onSelect={a.run}>
                {a.label}
              </MenuItem>
            ),
          )}
        </MoreMenu>
      </div>
      {withBody && (
        <section
          id={bodyId}
          className={cx("code-sec__body", `code-sec__body--${section.kind}`)}
          aria-labelledby={titleId}
          aria-describedby={described ? altId : undefined}
          hidden={!section.expanded}
        >
          {children({ sub, acts, altId })}
        </section>
      )}
    </div>
  );
}
