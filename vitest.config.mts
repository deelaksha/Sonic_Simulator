import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { env: { NEXT_PUBLIC_CLOUD: "off" } }, // tests must never write to the live Firestore project
});
