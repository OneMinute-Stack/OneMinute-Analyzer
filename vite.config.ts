import { defineConfig } from "vite";
export default defineConfig({
  root: "dashboard",
  base: "./",
  build: { outDir: "../dist/dashboard", emptyOutDir: true },
});
