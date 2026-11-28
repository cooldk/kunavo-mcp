import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The stdio and HTTP cases start a child process or a listener; nothing
    // here waits on the network outside 127.0.0.1.
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
