import { beforeEach, describe, expect, it } from "vitest";
import { getTasksView, getVaultView, resetVaultViewCache } from "../../src/mcp/vault-cache.js";
import { createFakeDeps } from "./fakes.js";

const SEED = { "A.md": "# A\n\n- [ ] one\n- [x] two\n", "B.md": "# B\n\nprose\n" };

describe("getTasksView", () => {
  beforeEach(() => resetVaultViewCache());

  it("loads the tasks index once and reuses it until the etag changes", async () => {
    const { index } = createFakeDeps(SEED);
    const first = await getTasksView("t", index);
    expect(first.notes["A.md"]).toHaveLength(2);
    expect(first.notes["B.md"]).toBeUndefined();
    const second = await getTasksView("t", index);
    expect(second).toBe(first);
  });

  it("is independent of the graph view", async () => {
    const { index } = createFakeDeps(SEED);
    await getVaultView("t", index);
    expect(index.tasksLoads).toBe(0);
    await getTasksView("t", index);
    expect(index.tasksLoads).toBe(1);
  });
});
