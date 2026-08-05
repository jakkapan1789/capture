import { readFileSync } from "node:fs";

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

/**
 * The product name, taken from the one file that decides it.
 *
 * The frontend has to say the app's name in a few places - the entry the user
 * has to tick in macOS's Screen Recording list, the About button in Settings -
 * and those are exactly the strings a rename forgets. Reading `productName` here
 * means the backend, the bundle and the UI cannot disagree about what this app is
 * called. Compiled in rather than fetched: it is a constant of the build, and a
 * dialog should not need an IPC round trip to know its own app's name.
 */
const productName: string =
  JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).productName ?? "Crab";

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  define: {
    __PRODUCT_NAME__: JSON.stringify(productName),
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
