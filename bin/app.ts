#!/usr/bin/env node
// CDK app entry point (`cdk.json` runs this via `npx tsx bin/app.ts`).
//
// Before the stack is constructed we build the vault viewer's bundled HTML
// (`src/mcp/viewer.html.ts`, imported by `src/mcp/server.ts`) so the copy
// the MCP Lambda bundles is fresh. We deliberately do this here rather than
// in a `commandHooks.beforeBundling` hook on the MCP NodejsFunction: those
// hooks run with the esbuild asset-staging directory as cwd, not the
// project root, which makes `npm run build:app` (a project-relative
// script) unreliable there. Running it once, up front, in the project
// root is simpler and has the same effect since `viewer.html.ts` is a
// regular committed source file that esbuild bundles like any other.
import { execFileSync } from "node:child_process";
import { App } from "aws-cdk-lib";
import { config } from "../lib/config.js";
import { ObsidianMcpEventsProbeStack } from "../lib/events-probe-stack.js";
import { ObsidianMcpStack } from "../lib/stack.js";

execFileSync("npm", ["run", "build:app"], { stdio: "inherit" });
// `lib/stack.ts`'s WebAssetsImmutable/WebAssetsFresh BucketDeployments read
// `dist/web` as a CDK asset at synth time (Source.asset), so it must exist
// (and be fresh) before the stack is constructed, for the same reason as
// build:app above.
execFileSync("npm", ["run", "build:web"], { stdio: "inherit" });

const app = new App();

new ObsidianMcpStack(app, "ObsidianMcpStack", {
  env: { account: config.account, region: config.region },
});

// Optional webhook receiver for the live events check (docs/deploy.md,
// "Verifying events live"). `npm run deploy` names ObsidianMcpStack
// explicitly, so this stack is only deployed by `npm run deploy:probe`.
new ObsidianMcpEventsProbeStack(app, "ObsidianMcpEventsProbeStack", {
  env: { account: config.account, region: config.region },
});
