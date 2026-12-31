import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5174,
    proxy: {
      "/api": { target: process.env.KH_GATEWAY_URL ?? "http://127.0.0.1:8080", changeOrigin: true },
    },
  },
});
