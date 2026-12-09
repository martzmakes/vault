// Tenant-scoped credentials: the TenantID session tag is the isolation
// boundary (ADR 0007), and the per-container cache must never hand one
// tenant's credentials to another.
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTenantClients, resetTenantClientCache } from "../../src/aws/tenant-creds.js";

const stsMock = mockClient(STSClient);
const ROLE_ARN = "arn:aws:iam::123456789012:role/VaultDataRole";

function credsFor(tenant: string, expiresInMs: number) {
  return {
    Credentials: {
      AccessKeyId: `AKIA-${tenant}`,
      SecretAccessKey: `secret-${tenant}`,
      SessionToken: `token-${tenant}`,
      Expiration: new Date(Date.now() + expiresInMs),
    },
  };
}

beforeEach(() => {
  stsMock.reset();
  resetTenantClientCache();
  process.env.DATA_ROLE_ARN = ROLE_ARN;
  stsMock.on(AssumeRoleCommand).callsFake((input) => {
    const tenant = (input.Tags ?? []).find((t: { Key?: string }) => t.Key === "TenantID")?.Value ?? "none";
    return credsFor(tenant, 60 * 60 * 1000);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("getTenantClients", () => {
  it("assumes the data role with exactly one TenantID session tag", async () => {
    await getTenantClients("matt");
    const calls = stsMock.commandCalls(AssumeRoleCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]!.args[0].input;
    expect(input.RoleArn).toBe(ROLE_ARN);
    expect(input.Tags).toEqual([{ Key: "TenantID", Value: "matt" }]);
    // sts:TagSession-compatible: plain session tags, none transitive, and a
    // session name that identifies the tenant in CloudTrail.
    expect(input.TransitiveTagKeys).toBeUndefined();
    expect(input.RoleSessionName).toBe("tenant-matt");
    expect(input.DurationSeconds).toBe(3600);
    expect(input.Policy).toBeUndefined();
  });

  it("builds S3 and S3 Vectors clients from the assumed-role credentials", async () => {
    const clients = await getTenantClients("matt");
    const s3Creds = await (clients.s3.config.credentials as () => Promise<{ accessKeyId: string; sessionToken?: string }>)();
    const vecCreds = await (clients.vectors.config.credentials as () => Promise<{ accessKeyId: string; sessionToken?: string }>)();
    expect(s3Creds.accessKeyId).toBe("AKIA-matt");
    expect(s3Creds.sessionToken).toBe("token-matt");
    expect(vecCreds.accessKeyId).toBe("AKIA-matt");
  });

  it("caches per tenant: the same tenant reuses clients, another tenant gets its own", async () => {
    const a1 = await getTenantClients("matt");
    const a2 = await getTenantClients("matt");
    expect(a2).toBe(a1);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);

    const b = await getTenantClients("ghost");
    expect(b).not.toBe(a1);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    const bCreds = await (b.s3.config.credentials as () => Promise<{ accessKeyId: string }>)();
    expect(bCreds.accessKeyId).toBe("AKIA-ghost");

    // Interleaved lookups still return each tenant's own entry.
    expect(await getTenantClients("matt")).toBe(a1);
    expect(await getTenantClients("ghost")).toBe(b);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it("re-assumes the role when the cached credentials are within 5 minutes of expiry", async () => {
    let n = 0;
    stsMock.on(AssumeRoleCommand).callsFake(() => credsFor("matt", n++ === 0 ? 4 * 60 * 1000 : 60 * 60 * 1000));
    const first = await getTenantClients("matt");
    const second = await getTenantClients("matt");
    expect(second).not.toBe(first);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it("keeps using cached credentials until they enter the refresh window", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-30T12:00:00Z") });
    const first = await getTenantClients("matt"); // expires at 13:00
    vi.setSystemTime(new Date("2026-09-30T12:54:00Z"));
    expect(await getTenantClients("matt")).toBe(first);
    vi.setSystemTime(new Date("2026-09-30T12:56:00Z"));
    expect(await getTenantClients("matt")).not.toBe(first);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it("throws when DATA_ROLE_ARN is not set", async () => {
    delete process.env.DATA_ROLE_ARN;
    await expect(getTenantClients("matt")).rejects.toThrow(/DATA_ROLE_ARN/);
  });

  it("throws, and caches nothing, when STS returns no usable credentials", async () => {
    let n = 0;
    stsMock.on(AssumeRoleCommand).callsFake(() => (n++ === 0 ? { Credentials: undefined } : credsFor("matt", 60 * 60 * 1000)));
    await expect(getTenantClients("matt")).rejects.toThrow(/usable credentials/);
    await getTenantClients("matt");
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });
});
