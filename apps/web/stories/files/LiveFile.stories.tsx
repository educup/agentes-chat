import type { ApiClient } from "@agenteschat/client";
import {
  addShape,
  agentClientId,
  renameSheet,
  SYSTEM,
  setValues,
  sheetIds,
  sheetLocale,
  writeDocument,
} from "@agenteschat/live";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, userEvent, waitFor, within } from "storybook/test";
import { ADA_ID, fakeLiveOf, ORG_ID } from "../../test/fake-api";
import { dialogOpen, keyFocus, openMenu, press } from "../plays";
import { filesScreen as screen } from "./page";

const meta = {
  title: "Web/Files/Live files",
  parameters: {
    covers: {
      route: "/org/$orgId/drive/$fileId",
      files: [
        "components/live/LiveFilePage.tsx",
        "components/live/LiveHeader.tsx",
        "components/live/VersionsPanel.tsx",
        "components/live/FileConversation.tsx",
        "components/live/document/DocumentEditor.tsx",
        "components/live/spreadsheet/Spreadsheet.tsx",
        "components/live/slides/Slides.tsx",
        "components/live/canvas/Canvas.tsx",
        "components/live/document/Toolbar.tsx",
        "components/live/type/TypeMenus.tsx",
        "components/live/type/FileFonts.tsx",
        "components/live/slides/DrivePicker.tsx",
        "components/live/peers.tsx",
        "components/live/slides/Toolbar.tsx",
        "components/live/slides/ChartDialog.tsx",
        "components/live/slides/Rail.tsx",
        "components/live/spreadsheet/Toolbar.tsx",
        "components/live/spreadsheet/SheetTabs.tsx",
        "components/live/canvas/chrome.tsx",
        "components/live/canvas/bars.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const drive = `/org/${ORG_ID}/drive`;

type Kind = "document" | "spreadsheet" | "slides" | "canvas";
const FILES: Record<Kind, string> = {
  document: "Summer campaign brief",
  spreadsheet: "Budget 2027",
  slides: "Board update",
  canvas: "Onboarding flow sketch",
};

/** Adds the four files before the Drive reads its list. */
const addFiles = async (api: ApiClient) => {
  const live = fakeLiveOf.get(api);
  if (!live) throw new Error("no live fake");
  await live.addFile(ORG_ID, {
    kind: "document",
    title: FILES.document,
    init: (doc) =>
      void writeDocument(
        doc,
        [
          { type: "heading", id: "h1aaaaaaaa", level: 1, runs: [{ text: "Summer campaign" }] },
          { type: "paragraph", id: "p1aaaaaaaa", runs: [{ text: "People aged 25 to 40, on mobile." }] },
          { type: "paragraph", id: "p2aaaaaaaa", list: "bullet", runs: [{ text: "Main banner" }] },
        ],
        SYSTEM,
      ),
  });
  await live.addFile(ORG_ID, {
    kind: "spreadsheet",
    title: FILES.spreadsheet,
    init: (doc) => {
      const sheet = sheetIds(doc)[0] as string;
      renameSheet(doc, sheet, "Sheet 1", SYSTEM);
      setValues(
        doc,
        { sheet, row: 0, col: 0 },
        [
          ["Item", "Q1", "Q2", "Q3", "Q4"],
          ["Ads", "12000", "15000", "9000", "18000"],
          ["Events", "4000", "0", "6500", "3000"],
          ["Tools", "2500", "2500", "2600", "2600"],
        ],
        sheetLocale("en-US"),
        SYSTEM,
      );
    },
  });
  await live.addFile(ORG_ID, { kind: "slides", title: FILES.slides });
  await live.addFile(ORG_ID, { kind: "canvas", title: FILES.canvas });
};

/** The file named `title`, opened from its card in the Drive as a person would, once `prepare` has filled the Drive. */
const openedFile = (title: string, prepare: (api: ApiClient) => Promise<void>, after?: StoryObj["play"]) =>
  screen(drive, {
    prepare,
    play: async (context) => {
      await press(title);
      // A file opens on its own page: the Drive's cards go, then the file's placeholder.
      await waitFor(() => expect(document.querySelector(".drive-card, [class*='lf-skel']")).toBeNull(), {
        timeout: 10000,
      });
      await after?.(context);
    },
  });

/** The Drive holds one live file of each kind; the story opens the one it names. */
const opened = (kind: Kind, after?: StoryObj["play"]) => openedFile(FILES[kind], addFiles, after);

/** A document. */
export const Document: StoryObj = opened("document");

/** A spreadsheet with a small budget. */
export const Spreadsheet: StoryObj = opened("spreadsheet");

/** A new presentation: one empty slide, its rail and its notes. */
export const Slides: StoryObj = opened("slides");

/** A blank canvas, with its tools. */
export const Canvas: StoryObj = opened("canvas");

/** The Drive's cards for the live files: each shows a preview of its content. */
export const DriveCards: StoryObj = screen(drive, { prepare: addFiles });

/** A file's versions, beside it. */
export const Versions: StoryObj = opened("document", async () => {
  await press(/^edited/);
  await waitFor(
    () => {
      const panel = document.querySelector(".lf-versions");
      expect(panel).not.toBeNull();
      expect(panel?.querySelector("[class*='skel']")).toBeNull();
    },
    { timeout: 5000 },
  );
});

/** The keyboard shortcuts of a file. */
export const Shortcuts: StoryObj = opened("spreadsheet", async () => {
  await userEvent.keyboard("?");
  await dialogOpen();
});

const menuOpen = () => within(document.body).findByRole("menu", {}, { timeout: 5000 });

/** A document's paragraph styles. */
export const DocumentParagraphStyle: StoryObj = opened("document", async () => {
  await openMenu(/^Text style: /);
});

/** A document's text look: weight, letter spacing, all caps. */
export const DocumentTextLook: StoryObj = opened("document", async () => {
  await openMenu("Text formatting");
});

/** An image from the Drive, picked for a document: the Drive has none yet. */
export const DocumentImageFromDrive: StoryObj = opened("document", async () => {
  await openMenu("Image");
  await userEvent.click(await within(await menuOpen()).findByRole("menuitem", { name: "From the Drive" }));
  await dialogOpen("Pick an image from the Drive");
});

/** The document's fonts, for its headings and its text. */
export const DocumentFonts: StoryObj = opened("document", async () => {
  const [font] = await within(document.body).findAllByRole("combobox", { name: "Font" }, { timeout: 5000 });
  await userEvent.click(font as HTMLElement);
  await press(/^Document fonts/);
  await dialogOpen("Document fonts");
});

/** Who's here: João editing and Ada at work in the document, each with Follow. */
export const WhosHere: StoryObj = openedFile(
  FILES.document,
  async (api) => {
    await addFiles(api);
    const live = fakeLiveOf.get(api);
    const file = (await api.artifacts.list(ORG_ID)).find((a) => a.title === FILES.document);
    if (!live || !file) throw new Error("no document");
    live.server.setPeer(file.id, 7001, { user: { kind: "person", id: "u-joao" }, mode: "editing" });
    live.server.setPeer(file.id, agentClientId("run-1", ADA_ID), {
      user: { kind: "agent", id: ADA_ID },
      mode: "editing",
    });
  },
  async () => {
    await press(/^In this file: /);
    await dialogOpen("Who's here");
  },
);

/** The shapes a slide takes. */
export const SlidesShapes: StoryObj = opened("slides", async () => {
  await openMenu("Shape");
});

/** A new chart for a slide: its type and its data. */
export const SlidesChart: StoryObj = opened("slides", async () => {
  await press("Chart");
  await dialogOpen("New chart");
});

/** The chart's first label from the keys: its data scrolls sideways, and the field's ring shows whole at its edge. */
export const SlidesChartLabelFocused: StoryObj = opened("slides", async () => {
  await press("Chart");
  const dialog = await dialogOpen("New chart");
  await keyFocus(within(dialog).getByRole("textbox", { name: "Label 1" }));
});

/** A slide's ⋯ in the rail. */
export const SlideMenu: StoryObj = opened("slides", async () => {
  await openMenu("More for slide 1");
});

/** A spreadsheet's number formats. */
export const SpreadsheetNumberFormat: StoryObj = opened("spreadsheet", async () => {
  await openMenu("Number format");
});

/** A sheet's tab color, from the tab's right click. */
export const SheetTabColor: StoryObj = opened("spreadsheet", async () => {
  const [tab] = await within(document.body).findAllByRole("tab", { name: /Sheet 1/ }, { timeout: 5000 });
  fireEvent.contextMenu(tab as HTMLElement);
  await userEvent.click(await within(await menuOpen()).findByRole("menuitem", { name: "Color" }));
  await dialogOpen("Color");
});

/** A canvas's zoom: fit, 100% and the steps. */
export const CanvasZoom: StoryObj = opened("canvas", async () => {
  await openMenu(/^Zoom \d/);
});

const BOARD = "Launch board";

/** Three notes on a canvas, all chosen, and the bar's ⋯ open. */
export const CanvasSelectionMenu: StoryObj = openedFile(
  BOARD,
  async (api) => {
    await addFiles(api);
    await fakeLiveOf.get(api)?.addFile(ORG_ID, {
      kind: "canvas",
      title: BOARD,
      init: (doc) => {
        const notes = ["Write the launch email", "Record the demo", "Tell the partners"];
        notes.forEach((text, i) => {
          addShape(doc, { type: "note", x: i * 240, y: 0, w: 200, h: 200, text }, SYSTEM);
        });
      },
    });
  },
  async () => {
    const plane = await within(document.body).findByRole("application", {}, { timeout: 5000 });
    plane.focus();
    await userEvent.keyboard("{Control>}a{/Control}");
    const bar = await waitFor(
      () => {
        const found = document.querySelector<HTMLElement>(".cnv-bar");
        expect(found).not.toBeNull();
        return found as HTMLElement;
      },
      { timeout: 5000 },
    );
    await userEvent.click(await within(bar).findByRole("button", { name: "More" }, { timeout: 5000 }));
    await menuOpen();
  },
);
