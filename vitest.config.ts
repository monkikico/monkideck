import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: false,
    passWithNoTests: true,
    include: ["{apps,packages}/**/*.{test,spec}.{ts,tsx}"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/target/**"],
    setupFiles: ["./vitest.setup.ts"],
  },
});
