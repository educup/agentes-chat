import type { Dashboard, HomeTile } from "@agenteschat/client";
import { frozenBoard, useHomeBoard } from "@agenteschat/client";
import { Button } from "@agenteschat/ui";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { NewWidgetDialog } from "@/components/dashboards/NewWidgetDialog";
import { useOrg } from "@/components/org-context";
import { useOpenParam } from "@/lib/open-param";
import { BoardActions } from "./parts";
import { BoardTile, type TileOrganize, WidgetBoard } from "./WidgetBoard";
import { WidgetPanel } from "./WidgetPanel";
import "./widgets.css";

/** A fixed tile's content: its title, how many it holds, the action at its head's end, its rows. */
export interface MuralTile {
  title: string;
  count: number;
  action?: ReactNode;
  body: ReactNode;
  /** False when the body draws its own sky (the calm state): no horizon under it. */
  horizon?: boolean;
}

/** Where Home's fixed tiles start, until the person's home board has come (ADR 0135 §9). */
const DEFAULT_TILES: HomeTile[] = [
  { key: "waiting", position: 0, w: 4, h: 3 },
  { key: "working", position: 3, w: 4, h: 3 },
];

/**
 * What Início's mural shows and who may change it (ADR 0135 §9, §18): the person's home board, or the board chosen for
 * Início with the home's fixed tiles among its widgets; Organize, and the new widget's dialog. Início's page header
 * holds its actions (`HomeMuralActions`), the mural its grid (`HomeMural`): one title on the page, the greeting.
 */
export function useHomeMural(orgId: string) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const home = useHomeBoard(orgId);
  const [arranging, setArranging] = useState(false);
  const [adding, setAdding] = useState(false);
  const own = withTiles(frozenBoard(home.own ?? placeholder(orgId), org));
  const chosen = home.chosen && frozenBoard(home.chosen, org);
  const ownEditable = own.canEdit;
  return {
    home,
    own,
    chosen,
    ownEditable,
    editable: chosen ? chosen.canEdit || ownEditable : ownEditable,
    /** The region's name, for whoever reads it aloud: "My Home", or the chosen board's title. */
    title: home.chosenId ? (chosen?.title ?? home.chosenTitle ?? "") : t("widgets.home"),
    arranging,
    setArranging,
    adding,
    setAdding,
  };
}

export type HomeMuralState = ReturnType<typeof useHomeMural>;

/** The mural's actions in Início's page header: Organize and "+ Widget" for whoever may change it, then Dashboards. */
export function HomeMuralActions({ orgId, mural }: { orgId: string; mural: HomeMuralState }) {
  const { t } = useTranslation();
  return (
    <>
      {mural.editable && (
        <BoardActions
          arranging={mural.arranging}
          onArrange={() => mural.setArranging((v) => !v)}
          onAdd={!mural.chosen || mural.chosen.canEdit ? () => mural.setAdding(true) : undefined}
        />
      )}
      <Button asChild size="sm" variant="ghost">
        <Link to="/org/$orgId/dashboards" params={{ orgId }}>
          {t("dashboards.title")}
        </Link>
      </Button>
    </>
  );
}

/**
 * Home as a mural (ADR 0135, on ADR 0108): "Waiting on you" and "Working now" are fixed tiles of the person's home
 * board, among their widgets, in its 4 columns, under no title of its own (the page's greeting is Início's one).
 * "Organize" (in the page header) drags and resizes; "+ Widget" asks an agent for a widget or pins a chart from the
 * chat; a widget opens in its side panel (`?widget=<id>`). With a board chosen for Início ("Use on Home", ADR 0135
 * §18) its widgets follow the fixed tiles; "+" and Organize change that board, when the person edits it.
 */
export function HomeMural({
  orgId,
  mural,
  waiting,
  working,
}: {
  orgId: string;
  mural: HomeMuralState;
  waiting: MuralTile;
  working: MuralTile;
}) {
  const { home, own, chosen, ownEditable, title, arranging, adding, setAdding } = mural;
  const [widgetId, setWidgetId] = useOpenParam("widget");
  // While a chosen board loads, only the own home's fixed tiles; its widgets stay in "My Home".
  const tilesBoard = home.chosenId ? { ...own, widgets: [] } : own;
  const tile = (it: MuralTile) => (organize: TileOrganize | null) => (
    <BoardTile title={it.title} count={it.count} action={it.action} horizon={it.horizon} organize={organize}>
      {it.body}
    </BoardTile>
  );
  const fixed = {
    tiles: { waiting: tile(waiting), working: tile(working) },
    tileNames: { waiting: waiting.title, working: working.title },
  };
  return (
    <section className="home-sec home-mural" aria-label={title}>
      {/* One grid: the fixed tiles among the widgets of what Início shows, so either moves anywhere in it. */}
      {chosen ? (
        <WidgetBoard
          orgId={orgId}
          board={chosen}
          arranging={arranging && (chosen.canEdit || ownEditable)}
          {...fixed}
          homeTiles={{ boardId: own.id, tiles: own.tiles }}
          onOpen={(id) => setWidgetId(id)}
        />
      ) : (
        <WidgetBoard
          orgId={orgId}
          board={tilesBoard}
          arranging={arranging && ownEditable}
          {...fixed}
          onOpen={(id) => setWidgetId(id)}
        />
      )}
      <WidgetPanel orgId={orgId} widgetId={widgetId} onClose={() => setWidgetId(null)} />
      <NewWidgetDialog
        orgId={orgId}
        open={adding}
        onClose={() => setAdding(false)}
        dashboardId={chosen ? chosen.id : null}
      />
    </section>
  );
}

/** A home board always has both fixed tiles: one it lacks takes its default place. */
function withTiles(board: Dashboard): Dashboard {
  const missing = DEFAULT_TILES.filter((d) => !board.tiles.some((x) => x.key === d.key));
  return missing.length ? { ...board, tiles: [...board.tiles, ...missing] } : board;
}

/** The home board before it has come: only its fixed tiles, nothing to edit yet. */
function placeholder(orgId: string): Dashboard {
  const at = new Date(0).toISOString();
  return {
    id: `home:${orgId}`,
    kind: "home",
    title: "",
    about: "",
    audience: "private",
    roleIds: [],
    editPolicy: "owner",
    pinned: false,
    position: 0,
    owner: null,
    ownerUserId: null,
    mine: true,
    widgetCount: 0,
    thumbs: [],
    viewerCount: 1,
    canEdit: false,
    canManage: false,
    proposal: null,
    createdAt: at,
    updatedAt: at,
    widgets: [],
    tiles: DEFAULT_TILES,
  };
}
