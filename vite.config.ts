import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": process.env.API_PROXY_TARGET || "http://localhost:3000",
      "/ws": {
        target: (process.env.API_PROXY_TARGET || "http://localhost:3000").replace(/^http/, "ws"),
        ws: true,
      },
    },
  },
});
