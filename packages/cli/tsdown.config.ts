import { defineConfig, type UserConfig } from "tsdown";

// Keep the scheduled executable portable when the npx cache is cleared.
export default defineConfig(
  ["bin", "index"].map((name): UserConfig => ({
    entry: { [name]: `src/${name}.ts` },
    format: "esm",
    target: "node22",
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    banner: { js: name === "bin" ? "#!/usr/bin/env node" : "" },
    dts: false,
  })),
);
