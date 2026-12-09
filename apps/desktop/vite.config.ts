import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { brand, brandHtml } from "@agenteschat/i18n/brand";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Source of this binary's own checkout, independent of whichever server it opens. */
function desktopSourceUrl() {
  try {
    const revision = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[a-f0-9]{40}$/.test(revision)) return `${brand.sourceUrl}/tree/${revision}`;
  } catch {
    // Source archives can be built without Git metadata.
  }
  return brand.sourceUrl;
}

// The desktop app's web view (ADR 0036). `bun run dev` serves it in a normal browser against the fake
// runner (src/dev/fake-runner.ts); inside Tauri the same bundle talks to the real runners through the
// Rust shell. `tauri build` runs `vite build` and loads `dist/` from the app bundle (never a remote page).
export default defineConfig({
  define: { "import.meta.env.VITE_DESKTOP_SOURCE_URL": JSON.stringify(desktopSourceUrl()) },
  plugins: [react(), { name: "educup-brand", transformIndexHtml: brandHtml }],
  // Tauri expects a fixed port in development and relative asset paths in the bundle.
  server: { port: 1420, strictPort: true },
  clearScreen: false,
  base: "./",
  build: {
    outDir: "dist",
    target: "safari15",
    sourcemap: false,
    // The windows' app (index.html) and the main window's cover (cover.html, cover.rs), on its own: small,
    // and it opens without the rest.
    rollupOptions: { input: { main: "index.html", cover: "cover.html" } },
  },
});
