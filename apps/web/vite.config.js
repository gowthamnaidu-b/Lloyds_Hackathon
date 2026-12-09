import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: true, // reachable from a phone on the same network for mobile testing
    port: 5173,
    proxy: {
      // Browser calls /api/*; Vite forwards to Express so no CORS setup is needed in dev
      "/api": { target: "http://localhost:4000", changeOrigin: true },
    },
  },
});
