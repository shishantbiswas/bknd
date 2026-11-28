import { defineConfig } from "vitest/config";

export default defineConfig({
   test: {
      include: ["**/*.vi-test.ts", "**/*.vitest.ts"],
   },
});
