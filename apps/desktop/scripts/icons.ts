/**
 * Stage the fork's generated Vilin artwork before `tauri icon` writes the native bundle icons.
 * Source and regeneration instructions are in branding/ and FORK.md.
 */
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("..", import.meta.url));
const artwork = fileURLToPath(new URL("../../../branding/desktop", import.meta.url));
const icons = join(desktop, "src-tauri", "icons");

for (const folder of ["app", "tray"]) {
  const target = join(icons, folder);
  mkdirSync(target, { recursive: true });
  for (const file of readdirSync(join(artwork, folder))) {
    copyFileSync(join(artwork, folder, file), join(target, file));
  }
}

copyFileSync(join(artwork, "master.png"), join(desktop, "app-icon.png"));
copyFileSync(join(artwork, "master-tile.png"), join(desktop, "app-icon-tile.png"));
