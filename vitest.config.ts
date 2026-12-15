import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
    ],
    environment: "node",
    // Keep provider discovery and writes inside each test's temporary home.
    env: {
      XDG_CONFIG_HOME: "",
      XDG_DATA_HOME: "",
      QUOTANERF_CONFIG_DIR: "",
      QUOTANERF_DATA_DIR: "",
      CODEX_HOME: "",
      CLAUDE_CONFIG_DIR: "",
      GEMINI_CLI_HOME: "",
      AGY_HOME: "",
    },
    testTimeout: 15_000,
  },
});
