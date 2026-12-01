import http from "node:http";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

const cesiumSource = path.resolve(__dirname, "node_modules/cesium/Build/Cesium");
const cesiumBaseUrl = "/cesiumStatic";
const proxyAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

export default defineConfig({
  plugins: [
    react(),
    viteStaticCopy({
      targets: [
        { src: `${cesiumSource}/Workers`, dest: "cesiumStatic" },
        { src: `${cesiumSource}/ThirdParty`, dest: "cesiumStatic" },
        { src: `${cesiumSource}/Assets`, dest: "cesiumStatic" },
        { src: `${cesiumSource}/Widgets`, dest: "cesiumStatic" },
      ],
    }),
  ],
  define: {
    CESIUM_BASE_URL: JSON.stringify(cesiumBaseUrl),
  },
  build: {
    // Cesium alone is ~4 MB minified; it is split into its own long-cached chunk below.
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      output: {
        // App releases then do not invalidate the browser cache of the heavy, rarely updated engine.
        manualChunks(id) {
          // Vite's preload helper must not land in the Cesium chunk, otherwise the entry chunk
          // imports it statically and the lazy globe stops being lazy.
          if (id.includes("vite/preload-helper") || id.includes("commonjsHelpers"))
            return "runtime";
          return /node_modules\/(@cesium|cesium)\//.test(id) ? "cesium" : undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8000",
        changeOrigin: true,
        agent: proxyAgent,
      },
      "/tiles": {
        target: "http://localhost:8000",
        changeOrigin: true,
        agent: proxyAgent,
      },
    },
  },
});
