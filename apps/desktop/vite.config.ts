import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";

// Set by `tauri dev` when targeting a device on the LAN; unset for local runs.
const host = process.env["TAURI_DEV_HOST"];
const isDebug = Boolean(process.env["TAURI_ENV_DEBUG"]);

export default defineConfig({
  plugins: [react()],

  // Tauri owns the terminal during `tauri dev`; don't wipe its output.
  clearScreen: false,

  server: {
    port: 1420,
    strictPort: true,
    host: host ?? false,
    ...(host
      ? { hmr: { protocol: "ws" as const, host, port: 1421 } }
      : {}),
    // src-tauri churns on every Rust rebuild; watching it causes reload storms.
    watch: { ignored: ["**/src-tauri/**"] },
  },

  envPrefix: ["VITE_", "TAURI_"],

  build: {
    // WebView2 on Windows is evergreen Chromium, so a modern target is safe.
    // Revisit when Linux (WebKitGTK) lands — it is the laggard.
    target: "chrome110",
    // Vite 8 builds with Rolldown + Oxc, not esbuild. The `minify: "esbuild"`
    // idiom carried by most Tauri templates now fails with "Cannot find
    // package 'esbuild'" — `true` selects the bundled Oxc minifier instead.
    minify: !isDebug,
    sourcemap: isDebug,
  },
});
