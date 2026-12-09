import { defineConfig } from "vitest/config";

// A synthetic deployment for the tests: lib/config.ts and lib/tenants.ts read
// these at import time. A test that needs a different value sets it itself.
const env = {
  PARENT_ZONE_NAME: "example.test",
  ALLOWED_EMAILS: "owner@example.com",
  TENANTS: "owner@example.com=11111111-1111-4111-8111-111111111111",
  SES_FROM_ADDRESS: "Vault <no-reply@example.test>",
  BUDGET_ALERT_EMAIL: "owner@example.com",
};

export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node", testTimeout: 30000, env },
});
