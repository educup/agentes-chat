import {
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { CardMore, useCardCut } from "../components/CardMore";
import { CloseButton } from "../components/CloseButton";
import { Menu, MenuRadioGroup } from "../components/Menu";
import { cx } from "../cx";
import { useDarkTheme } from "../hooks/useDarkTheme";
import { Icon } from "../icons/Icon";
import { DitherLine } from "./ChartPieces";
import { formatWidgetNumber, seriesTip } from "./format";
import { type KpiWidgetSpec, kpiText, noteOfSpec, type WidgetSpec, type WidgetStatus } from "./spec";
import { widgetTileVars } from "./tiles";
import { WidgetBody, type WidgetWords } from "./WidgetBody";
import { WidgetSizeGlyph } from "./WidgetGlyph";

/** "Organize" on a board: the size menu, remove, and the grip to drag (or move with the arrow keys). */
export interface WidgetOrganize {
  /** "Size". */
  sizeLabel: string;
  /** The size now (`sizes`' `value`). */
  size: string;
  /** The size now as it reads on the button: "4 × 3". */
  sizeText: string;
  /** Every size it can take, in the board's cells (ADR 0135 §23), each drawn on the board in its menu. */
  sizes: { value: string; label: string; w: number; h: number }[];
  removeLabel: string;
  /** "Drag to move". */
  dragLabel: string;
  onSize: (size: string) => void;
  onRemove: () => void;
  /** The grip's arrow keys: one place earlier (-1) or later (1). Without it (or `grip`), only for the pointer. */
  onMove?: (delta: -1 | 1) => void;
  /** The board's drag on the grip (its keys, `data-grip`), in place of `onMove`'s arrows. */
  grip?: ButtonHTMLAttributes<HTMLButtonElement> & { "data-grip"?: string };
}

export type WidgetCardProps = {
  title: string;
  spec: WidgetSpec | null;
  status: WidgetStatus;
  /** The agent who looks after it: its color, as `AgentAvatar` takes it. */
  color: string;
  /** Its size in the board's cells (ADR 0135 §23): `w` of 8 columns, `h` rows. */
  size: { w: number; h: number };
  locale: string;
  /**
   * Who looks after it: its face in its tile (an `AgentAvatar` 16 high, `xs` and framed, wearing its aura while it
   * works on the widget), in the balloon of what it says or, with nothing to say, beside its name at the card's foot.
   * `peek`: the agent alone, with no tile, as it peeks over the card's top edge.
   */
  agent: { face: ReactNode; peek?: ReactNode; name: string };
  /** When its data was read ("54 min ago"), in the head's corner; the head's buttons take its place under the pointer. */
  when?: string | undefined;
  /** While it builds or updates: what its agent is doing now ("reading GitHub"), after its name in the foot. */
  step?: string | undefined;
  /** The foot's words while it works and no step is known. */
  working?: { building: string; updating: string };
  /** In the foot in place of the agent's line: what its update waits on (and what ends the wait sooner). */
  footer?: ReactNode;
  /**
   * After a failure, the agent's word in its balloon (ADR 0135 §22): a short line (`line`, "I couldn't update this"),
   * why on hover (`detail`, the whole reason: the panel's history says it too), and the way out beside the balloon
   * (`action`: Resolve, Connect), never wrapping. `footer` wins over it.
   */
  failure?: { line: string; detail?: string; action?: ReactNode } | undefined;
  /** The words a few kinds draw with (a funnel's "went on", the days' key). */
  words?: WidgetWords;
  /** The head's own buttons (Update now, its menu), shown on hover and focus. */
  actions?: ReactNode;
  /** The title opens the widget (its panel). */
  onOpen?: () => void;
  /** On a board in Organize: its controls in place of `actions`. */
  organize?: WidgetOrganize | null;
  /**
   * On a board: the card is as tall as its rows (its cell's height, ADR 0135 §23) and content past it fades out under
   * "See more", which opens the widget (`onOpen`).
   */
  board?: CardBoardLabels;
  className?: string;
} & Omit<HTMLAttributes<HTMLElement>, "title" | "color">;

/** A card on a board: "See more" and what it hides, for screen readers ("5 more"). */
export interface CardBoardLabels {
  seeMore: string;
  hidden: (count: number) => string;
}

const FLASH_MS = 1200;

/**
 * A widget on a board (ADR 0135): a neutral card with the cut corner, its title with when its data was read, the
 * block it shows, what its agent says about the data, and a number's trend edge to edge down to the card's bottom.
 * What the agent says is a balloon right after the block (under a number and how it moved), its face inside, one line
 * (the whole sentence on hover); with nothing to say, its face and name close the card (§22). Building or updating, a
 * light in the agent's tone runs round the card's edge and the balloon says what the agent is doing, its face in its
 * aura; the last data stays readable. New data flashes once in the agent's tone and a number counts up to it. Under the
 * pointer the card stays put and its agent, on its own with no tile, peeks over the top edge. A failure greys the last
 * data out and the agent says why in its balloon, the way out (Resolve, Connect) beside it.
 */
export function WidgetCard({
  title,
  spec,
  status,
  color,
  size,
  locale,
  agent,
  when,
  step,
  working,
  footer,
  failure,
  words,
  actions,
  onOpen,
  organize,
  board,
  className,
  style,
  onPointerEnter,
  ...rest
}: WidgetCardProps) {
  const dark = useDarkTheme();
  const flash = useFlash(spec);
  const body = useRef<HTMLDivElement>(null);
  const capped = Boolean(board) && !organize;
  const cut = useCardCut(body, capped && Boolean(onOpen));
  // The peeking face is drawn once the pointer first comes (a frame later, so its first rise animates too).
  const [peek, setPeek] = useState<"none" | "mounted" | "on">("none");
  useEffect(() => {
    if (peek !== "mounted") return;
    const frame = requestAnimationFrame(() => setPeek("on"));
    return () => cancelAnimationFrame(frame);
  }, [peek]);
  const busy = status === "building" || status === "updating";
  // After a failure the agent says why in place of its note (ADR 0135 §22); a wait's foot says it instead.
  const failed = !footer && failure ? failure : null;
  const line = failed
    ? failed.line
    : busy
      ? (step ?? (status === "building" ? working?.building : working?.updating))
      : noteOfSpec(spec);
  const grip = (e: KeyboardEvent<HTMLButtonElement>) => {
    const delta =
      e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : 0;
    if (!delta || !organize?.onMove) return;
    e.preventDefault();
    organize.onMove(delta);
  };
  return (
    <article
      className={cx("ac-card wg", className)}
      data-state={status}
      data-kind={spec?.kind}
      data-w={size.w}
      data-h={size.h}
      data-organize={organize ? "" : undefined}
      data-capped={capped || undefined}
      data-cut={cut.cut || undefined}
      data-peek={peek === "on" || undefined}
      aria-label={title}
      aria-busy={busy || undefined}
      style={{ ...widgetTileVars(color, dark), ...style }}
      onPointerEnter={(e) => {
        if (peek === "none" && !organize && e.pointerType === "mouse") setPeek("mounted");
        onPointerEnter?.(e);
      }}
      {...rest}
    >
      {peek !== "none" && !organize && (
        <span className="wg__peek" aria-hidden="true">
          <span>{agent.peek ?? agent.face}</span>
        </span>
      )}
      <div className="wg__head">
        {onOpen && !organize ? (
          <button type="button" className="wg__title" onClick={onOpen}>
            {title}
          </button>
        ) : (
          <span className="wg__title">{title}</span>
        )}
        {when && status === "ok" && !organize && <span className="wg__time">{when}</span>}
        {organize ? (
          <span className="wg__arr">
            <Menu
              label={organize.sizeLabel}
              align="end"
              className="wg-sizes"
              trigger={
                <button
                  type="button"
                  className="wg__size"
                  aria-label={`${organize.sizeLabel}: ${organize.sizeText}`}
                  title={organize.sizeLabel}
                >
                  {organize.sizeText}
                </button>
              }
            >
              <MenuRadioGroup
                label={organize.sizeLabel}
                value={organize.size}
                onValueChange={organize.onSize}
                options={organize.sizes.map((s) => ({
                  value: s.value,
                  label: s.label,
                  leading: <WidgetSizeGlyph w={s.w} h={s.h} />,
                }))}
              />
            </Menu>
            <CloseButton label={organize.removeLabel} onClick={organize.onRemove} />
            {organize.onMove || organize.grip ? (
              <button
                type="button"
                className="wg__grip"
                aria-label={organize.dragLabel}
                title={organize.dragLabel}
                {...organize.grip}
                onKeyDown={organize.grip?.onKeyDown ?? grip}
              >
                <Icon name="grip" size={16} />
              </button>
            ) : (
              <span className="wg__grip" title={organize.dragLabel}>
                <Icon name="grip" size={16} />
              </span>
            )}
          </span>
        ) : (
          actions && <span className="wg__acts">{actions}</span>
        )}
      </div>
      <div ref={body} className={cx("wg__body", flash && "wg__flash")}>
        <WidgetBody
          spec={spec}
          status={status}
          color={color}
          size={size}
          locale={locale}
          sparkApart
          label={title}
          withNote={false}
          words={words}
        />
        {board && cut.cut && onOpen && (
          <CardMore
            label={board.seeMore}
            hiddenLabel={cut.hidden ? board.hidden(cut.hidden) : undefined}
            hidden={cut.hidden}
            onOpen={onOpen}
          />
        )}
      </div>
      {!footer && line ? (
        <div className="wg__say" role={busy || failed ? "status" : undefined} data-busy={busy || undefined}>
          <p className="wg__saybub" title={failed ? (failed.detail ?? failed.line) : busy ? undefined : line}>
            <span className="wg__sayface">{agent.face}</span>
            <span className="ac-visually-hidden">{`${agent.name}: `}</span>
            <span className="wg__line">{line}</span>
          </p>
          {failed?.action ? <span className="wg__sayact">{failed.action}</span> : null}
        </div>
      ) : null}
      <WidgetBleed spec={status === "building" ? null : spec} color={color} size={size} locale={locale} label={title} />
      {footer ? (
        <div className="wg__foot wg__foot--note">{footer}</div>
      ) : line ? null : (
        <div className="wg__foot wg__rest">
          <span className="wg__sayface">{agent.face}</span>
          <b className="wg__name">{agent.name}</b>
        </div>
      )}
    </article>
  );
}

/** A number whose trend line is drawn apart from its body (`sparkApart`): null for anything else. */
function sparkOf(spec: WidgetSpec | null): (KpiWidgetSpec & { spark: number[] }) | null {
  return spec?.kind === "kpi" && spec.spark && spec.spark.length > 1 ? { ...spec, spark: spec.spark } : null;
}

/**
 * A number's trend edge to edge over the agent's foot (or at a preview's bottom): as tall as the card's free height,
 * so no empty band stands between the number and its line, its dither fading out a little over the foot's hairline,
 * its last point's square inside the card. Hover, tap or the arrow keys show a point's value (and its date, given
 * `sparkLabels`) in the chat's tip. Null for any other kind.
 */
export function WidgetBleed({
  spec,
  color,
  size,
  locale,
  label,
}: {
  spec: WidgetSpec | null;
  color: string;
  size: { w: number; h: number };
  locale: string;
  /** The widget's title: the trend's name for a screen reader. */
  label?: string;
}) {
  const kpi = sparkOf(spec);
  if (!kpi) return null;
  return (
    <div className="wg__bleed">
      <DitherLine
        className="wk-spark"
        values={kpi.spark}
        color={color}
        // At the least: what a 2-row card has left under a number, its balloon and a two-line wait (ADR 0135 §23).
        height={size.h >= 4 ? 120 : 40}
        bleed
        dot
        fill
        tip={seriesTip(kpi.sparkLabels, kpi.spark, (v) => kpiText(kpi, formatWidgetNumber(v, locale)))}
        label={label}
      />
    </div>
  );
}

/** True for a moment after the data changed (not on the first draw). */
function useFlash(spec: WidgetSpec | null): boolean {
  const key = spec ? JSON.stringify(spec) : "";
  const before = useRef(key);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (before.current === key) return;
    const had = before.current !== "";
    before.current = key;
    if (!had || !key) {
      setOn(false);
      return;
    }
    setOn(true);
    const timer = setTimeout(() => setOn(false), FLASH_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return on;
}
