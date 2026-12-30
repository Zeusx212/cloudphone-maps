import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    target: "es2023",
    outDir: "dist",
    assetsInlineLimit: 4096,
    sourcemap: false,
    minify: "esbuild",
  },
  server: {
    port: 4173,
    strictPort: false,
  },
});
