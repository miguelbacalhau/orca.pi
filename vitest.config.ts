import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    passWithNoTests: true,
    setupFiles: ["tests/setup.ts"],
    exclude: [...defaultExclude, "**/.pi/**"],
  },
});
