import { defineConfig, type Plugin } from "vite";
import preact from "@preact/preset-vite";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";

// Stamps a unique build hash into dist/sw.js on production builds so every
// deploy cleanly rolls over the Service Worker precache.
function stampServiceWorker(): Plugin {
  return {
    name: "stamp-service-worker",
    closeBundle() {
      const swPath = path.resolve(__dirname, "dist/sw.js");
      if (!fs.existsSync(swPath)) return;
      const hash = crypto.randomBytes(6).toString("hex");
      const content = fs.readFileSync(swPath, "utf8").replace("__BUILD_HASH__", hash);
      fs.writeFileSync(swPath, content, "utf8");
    },
  };
}

export default defineConfig({
  plugins: [preact(), stampServiceWorker()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  worker: {
    format: "es",
  },
  build: {
    target: "es2020",
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        // Keep vendor libraries cleanly chunked and cacheable across deploys.
        manualChunks(id) {
          if (id.includes("node_modules/hls.js")) return "hls";
          if (id.includes("node_modules/@noble/")) return "noble";
          if (id.includes("node_modules/dompurify")) return "dompurify";
          if (id.includes("node_modules/preact")) return "preact";
          return undefined;
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 3000,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        changeOrigin: false,
        xfwd: true,
      },
      "/identities/lookup": {
        target: "http://127.0.0.1:3001",
        changeOrigin: false,
        xfwd: true,
      },
    },
  },
});
