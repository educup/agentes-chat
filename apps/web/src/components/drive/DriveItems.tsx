import type { Artifact } from "@agenteschat/client";
import { isLiveFileKind } from "@agenteschat/client";
import type { DriveDrag } from "@agenteschat/client/lib/drive";
import { keepWhole, relativeTime } from "@agenteschat/client/lib/format";
import { Button, Checkbox, cx, Icon } from "@agenteschat/ui";
import type { MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { ArtifactMoreMenu, useArtifactEntries } from "@/components/artifacts/ArtifactActions";
import { itemIcon } from "@/components/artifacts/kind-mark";
import { useAuthorName, useWhoSees } from "@/components/artifacts/viewer-context";
import type { MenuEntry } from "@/lib/context-menu";
import { entityMenu } from "@/lib/entity-menu";
import { dragOut } from "./DriveFolders";
import { DrivePreview } from "./DrivePreview";

/** Shift on a checkbox picks the range from the last pick, as Shift on a title does. */
const shiftRange = (e: MouseEvent<HTMLButtonElement>, a: Artifact, onPick: ItemProps["onPick"]) => {
  if (!e.shiftKey) return;
  e.preventDefault();
  onPick(a, e);
};

export interface ItemProps {
  artifact: Artifact;
  selected: boolean;
  /** Where it came from: "#eng", "DM com Theo", "sem canal". */
  channelName: (a: Artifact) => string;
  /** A click: the file opens, or selection with Shift / ⌘ / while selecting. Shift on a checkbox comes here too. */
  onPick: (a: Artifact, e: MouseEvent) => void;
  onToggle: (a: Artifact) => void;
  /** The viewer, from the menu's "Abrir". */
  onOpen: (a: Artifact) => void;
  /** "Renomear" and "Mover para", and dragging it into a folder: absent for who can't arrange the Drive. */
  onRename?: (a: Artifact) => void;
  onMove?: (a: Artifact) => void;
  /** What dragging it carries: the selection when it is in it, else itself. */
  dragging?: (a: Artifact) => DriveDrag;
  /** The selection's menu when it is part of one (null: its own). */
  selectionMenu?: (kind: "folder" | "file", id: string) => MenuEntry[] | null;
}

/**
 * A grid card: the real preview, the kind (and version, but for a live file, whose versions are checkpoints behind it:
 * ADR 0196 §7) on glass, the title,
 * who made it, where and when; a private file, who sees it under them. The title's button stretches over the card;
 * the checkbox and who sees it sit above it.
 */
export function DriveCard({
  artifact: a,
  selected,
  channelName,
  onPick,
  onToggle,
  onOpen,
  onDelete,
  onRename,
  onMove,
  dragging,
  selectionMenu,
}: ItemProps & { onDelete: (a: Artifact) => void }) {
  const { t, i18n } = useTranslation();
  const authorName = useAuthorName();
  const name = authorName(a.createdBy);
  const who = useWhoSees()(a);
  const menu = useItemMenu(a, { onOpen, onDelete, onRename, onMove }, selectionMenu);
  return (
    <>
      <article
        className={cx("drive-card", selected && "drive-card--selected")}
        data-kind={a.kind}
        {...menu.props}
        {...(dragging ? dragOut(() => dragging(a)) : {})}
      >
        <DrivePreview artifact={a} player />
        <span className="drive-card__kind">
          <Icon name={itemIcon(a)} size={14} />
          <span>
            {t(`artifacts.kind.${a.kind}`)}
            {a.version > 1 && !isLiveFileKind(a.kind) && ` · ${t("artifacts.version", { version: a.version })}`}
          </span>
        </span>
        <div className="drive-card__body">
          <button
            type="button"
            className="drive-card__title drive-hit"
            // A live file opens its own page, the rest the viewer (a dialog).
            aria-haspopup={isLiveFileKind(a.kind) ? undefined : "dialog"}
            onClick={(e) => onPick(a, e)}
          >
            {a.title}
          </button>
          <span className="drive-card__meta">
            <ActorAvatar size="xs" actor={a.createdBy} name={name} />
            <span className="drive-card__name">{name}</span>
            {!who && <span className="drive-card__where">{channelName(a)}</span>}
            <time className="drive-card__when tabular" dateTime={a.updatedAt}>
              {relativeTime(t, i18n.language, a.updatedAt)}
            </time>
          </span>
          {/* A private file: who sees it, on a line of its own so it stays whole, in its where's place. */}
          {who && <WhoSees who={who} className="drive-card__who" onShare={menu.share} />}
        </div>
        <Checkbox
          className="drive-check"
          checked={selected}
          onCheckedChange={() => onToggle(a)}
          onClick={(e) => shiftRange(e, a, onPick)}
          aria-label={t("drive.select", { title: a.title })}
        />
      </article>
      {menu.dialog}
    </>
  );
}

/**
 * A card's or row's right click and menu key: the same actions as its "…", with open and download first. `dialog`
 * (its share dialog) goes beside the item, so the dialog's keys never reach the item's own.
 */
function useItemMenu(
  a: Artifact,
  handlers: Pick<ItemProps, "onOpen" | "onRename" | "onMove"> & { onDelete: (a: Artifact) => void },
  selectionMenu: ItemProps["selectionMenu"],
) {
  const entries = useArtifactEntries();
  const props = entityMenu(
    () =>
      selectionMenu?.("file", a.id) ?? [
        { kind: "header", label: a.title },
        ...entries(a, { ...menuOptions(a, handlers), download: true }),
      ],
  );
  return { props, dialog: entries.dialog, share: () => entries.share(a) };
}

/** Who sees a private file, after a lock (`whoSees`): a press opens Compartilhar, where that changes. */
function WhoSees({ who, className, onShare }: { who: string; className: string; onShare: () => void }) {
  const { t } = useTranslation();
  return (
    <Button
      variant="link"
      icon="lock"
      wrap
      className={cx("ac-link--muted ac-iconline drive-who", className)}
      aria-haspopup="dialog"
      title={t("share.button")}
      onClick={onShare}
    >
      {who}
    </Button>
  );
}

/** The item's handlers as the file menu takes them. */
const menuOptions = (
  a: Artifact,
  h: Pick<ItemProps, "onOpen" | "onRename" | "onMove"> & { onDelete: (a: Artifact) => void },
) => ({
  onOpen: () => h.onOpen(a),
  onDelete: () => h.onDelete(a),
  ...(h.onRename ? { onRename: () => h.onRename?.(a) } : {}),
  ...(h.onMove ? { onMove: () => h.onMove?.(a) } : {}),
});

/** A list row: checkbox, the kind's icon and the title (a folder row's columns), who, where, when, "…". */
export function DriveRow({
  artifact: a,
  selected,
  channelName,
  onPick,
  onToggle,
  onOpen,
  onDelete,
  onRename,
  onMove,
  dragging,
  selectionMenu,
}: ItemProps & { onDelete: (a: Artifact) => void }) {
  const { t, i18n } = useTranslation();
  const authorName = useAuthorName();
  const name = authorName(a.createdBy);
  const who = useWhoSees()(a);
  const when = relativeTime(t, i18n.language, a.updatedAt);
  const menu = useItemMenu(a, { onOpen, onDelete, onRename, onMove }, selectionMenu);
  return (
    <>
      <li
        className={cx("drive-row", selected && "drive-row--selected")}
        data-kind={a.kind}
        {...menu.props}
        {...(dragging ? dragOut(() => dragging(a)) : {})}
      >
        <Checkbox
          className="drive-check"
          checked={selected}
          onCheckedChange={() => onToggle(a)}
          onClick={(e) => shiftRange(e, a, onPick)}
          aria-label={t("drive.select", { title: a.title })}
        />
        <span className="drive-row__name ac-iconline">
          <span className="drive-row__icon" aria-hidden="true">
            <Icon name={itemIcon(a)} size={20} />
          </span>
          <span className="drive-row__text">
            <button
              type="button"
              className="drive-row__title drive-hit"
              aria-haspopup={isLiveFileKind(a.kind) ? undefined : "dialog"}
              onClick={(e) => onPick(a, e)}
            >
              {a.title}
            </button>
            <span className="drive-row__sub">
              <span className="drive-row__subtext">
                {keepWhole(t(`artifacts.kind.${a.kind}`))}
                {a.version > 1 &&
                  !isLiveFileKind(a.kind) &&
                  ` · ${keepWhole(t("artifacts.version", { version: a.version }))}`}
                {/* Where the Where column folds away, who sees a private file stays on this line. */}
                {who && (
                  <span className="drive-row__seen">
                    {" · "}
                    <span>{who}</span>
                  </span>
                )}
                <span className="drive-row__mobile">
                  {(who ? [when] : [name, when]).map((fact) => ` · ${keepWhole(fact)}`).join("")}
                </span>
              </span>
            </span>
          </span>
        </span>
        <span className="drive-row__who">
          <ActorAvatar size="xs" actor={a.createdBy} name={name} />
          <span>{name}</span>
        </span>
        {who ? (
          <WhoSees who={who} className="drive-row__where" onShare={menu.share} />
        ) : (
          <span className="drive-row__where">{channelName(a)}</span>
        )}
        <time className="drive-row__when tabular" dateTime={a.updatedAt}>
          {when}
        </time>
        <span className="drive-row__more">
          <ArtifactMoreMenu artifact={a} {...menuOptions(a, { onOpen, onDelete, onRename, onMove })} />
        </span>
      </li>
      {menu.dialog}
    </>
  );
}
