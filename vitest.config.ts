import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      include: ["src/core/**/*.ts"],
      exclude: ["src/**/*.generated.ts", "src/**/*.d.ts"],
      reporter: ["text", "json-summary"],
      // Measured baseline on 2026-12-15: statements 82.74%, branches 72.26%,
      // functions 88.14%, lines 85.68% across src/core. Keep a few points of
      // headroom below baseline so focused refactors do not fail on noise.
      thresholds: {
        statements: 80,
        branches: 68,
        functions: 85,
        lines: 82,
      },
    },
  },
})
