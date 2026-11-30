import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // Cargo rewrites target/ during `tauri dev`; watching it crashes Vite with EBUSY on Windows.
    watch: { ignored: ["**/src-tauri/**"] },
  },
});
