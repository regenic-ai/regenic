import { resolve } from "node:path";
import { copyFileSync, mkdirSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), {
      name: "semantic-runtime-assets",
      writeBundle() {
        const output = resolve("out/main/embedding");
        mkdirSync(output, { recursive: true });
        for (const file of ["serve.py", "requirements.txt"]) {
          copyFileSync(resolve("../../packages/embedding-provider/python", file), resolve(output, file));
        }
      },
    }],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/preload/index.ts"),
          extension: resolve("src/preload/extension.ts"),
        },
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
        },
      },
    },
  },
  renderer: {
    optimizeDeps: {
      include: ["@regenic/connector-contract/form"],
    },
    build: {
      commonjsOptions: {
        include: [/node_modules/, /connector-contract\/dist\/form\.js$/],
      },
    },
    resolve: {
      alias: {
        "@renderer": resolve("src/renderer/src"),
      },
    },
    plugins: [react()],
  },
});
