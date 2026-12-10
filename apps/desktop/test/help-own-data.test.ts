import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverText } from "@agenteschat/i18n";
import { HELP, type HelpBlock, helpDocument } from "@agenteschat/i18n/help";
import type { AppLocale } from "@agenteschat/i18n/locale";
import { desktopStrings } from "../src/i18n";

const REPO = join(import.meta.dir, "..", "..", "..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const lines = (b: HelpBlock): string[] => (typeof b === "string" ? [b] : "list" in b ? b.list : [b.code]);

/** The folders the app keeps, as the code names them: a guide to deleting them names each one exactly. */
const FOLDERS = [".agentes", ".agentes-runner", "agentes.chat erased", "chat.agentes.desktop", "agentes.chat.plist"];

describe("the help page on starting over and uninstalling", () => {
  test("the folders it names are the ones the code keeps", () => {
    const local = read("apps/desktop/src-tauri/src/local_server.rs");
    expect(local).toContain('const FOLDER: &str = ".agentes";');
    expect(local).toContain('home.join(format!("agentes.chat erased {date}"))');
    const runners = read("apps/desktop/src-tauri/src/runners.rs");
    expect(runners).toContain('".agentes-runner"');
    expect(runners).toContain('".educup-chat-runner"');
    expect(read("FORK.md")).toContain("~/.educup-chat-runner/orgs");
    expect(JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json")).identifier).toBe("chat.agentes.desktop");
    expect(JSON.parse(read("apps/desktop/src-tauri/tauri.educup.conf.json")).identifier).toBe("io.educup.chat.desktop");
    // The login item is named after the app (`migrate_login_item` in lib.rs).
    expect(JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json")).productName).toBe("EducUp Chat");
    const selfHosting = read("SELF_HOSTING.md");
    expect(FOLDERS.filter((f) => !selfHosting.includes(f))).toEqual([]);
    // A terminal install keeps running as its own service after the app quits.
    const trash = selfHosting.slice(selfHosting.indexOf("**The Trash removes nothing.**"));
    expect(trash.slice(0, trash.indexOf("\n- "))).toContain("service uninstall");
  });

  for (const code of Object.keys(HELP)) {
    test(`${code}: names the app's own buttons and menus, and every folder`, () => {
      const doc = helpDocument("run-on-your-computer", code);
      const linesOf = (id: string) => doc.sections.find((s) => s.id === id)?.blocks.flatMap(lines) ?? [];
      const section = doc.sections.find((s) => s.id === "uninstall");
      const text = linesOf("uninstall").join("\n");
      const d = desktopStrings(code as AppLocale);
      // Erase deletes the agents' homes for that server instead of moving them.
      expect(linesOf("uninstall").find((l) => l.includes(`**${d.server.erase}**`))).toContain("`.agentes-runner`");
      // Deleting an account belongs with signing in, and restoring it takes the screen's button.
      const restore = `**${serverText(code as AppLocale, "accountDeleting.restore")}**`;
      expect(text).not.toContain(restore);
      expect(linesOf("password").join("\n")).toContain(restore);
      // Settings › This computer › …, as the app names each section (ADR 0265), with the help's own word for this
      // computer on every system.
      const fill = (label: string) => label.replaceAll("{{device}}", d.device.linux);
      const at = (section: string) =>
        `**${[d.settings.nav.label, fill(d.settings.nav.thisDevice), fill(section)].join("\u00a0›\u00a0")}**`;
      const names = [
        at(d.settings.nav.server),
        at(d.settings.nav.app),
        `**${d.server.erase}**`,
        `**${d.prefs.general.launchTitle}**`,
        `**${d.tray.quit}**`,
        `**${d.tray.quitTitle}**`,
        `**${d.tray.quitConfirm}**`,
        ...FOLDERS.map((f) => `\`${f}`),
      ];
      expect({ code, missing: names.filter((n) => !text.includes(n)) }).toEqual({ code, missing: [] });
      // How an erased one comes back: its dated folder renamed to the data folder's own name.
      const paragraphs = section?.blocks.filter((b): b is string => typeof b === "string") ?? [];
      expect(paragraphs.filter((l) => l.includes("`agentes.chat erased`") && l.includes("`.agentes`"))).toHaveLength(1);
      // Quitting comes before any deleting.
      const steps = section?.blocks.find((b): b is { list: string[] } => typeof b === "object" && "list" in b);
      expect(steps?.list.findIndex((l) => l.includes(`**${d.tray.quit}**`))).toBe(1);
      // The menu bar icon can be hidden on a Mac; the app menu's Quit (menus.rs) is always there.
      expect(steps?.list[1]).toContain("⌘Q");
      // Folders whose name starts with a dot are hidden in Finder until shown.
      expect(steps?.list.find((l) => l.includes("`.agentes`"))).toContain("⇧⌘.");
    });
  }
});
