import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    exclude: ["@sparkjsdev/spark"],
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "esnext",
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
      },
      "/ply": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
      },
      "/sog": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
      },
      "/spz": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
      },
      "/image": {
        target: "http://127.0.0.1:8000",
        changeOrigin: true,
      },
    },
  },
});
