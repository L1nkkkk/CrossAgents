import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  define: { __PWA_VERSION__: JSON.stringify(process.env.npm_package_version ?? "dev") },
  plugins: [react()],
  build: {
    target: "es2022",
    outDir: "dist",
    sourcemap: false,
  },
  server: {
    port: 5178,
  },
});
