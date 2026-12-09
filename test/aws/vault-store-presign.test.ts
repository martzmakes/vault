// Presigned URLs against the REAL @aws-sdk/s3-request-presigner (unlike
// test/aws/vault-store.test.ts, which mocks getSignedUrl and so cannot see
// what the URL actually carries). A browser PUT of an import zip must succeed
// with nothing but the URL and a Content-Type header, and a download link
// must stay valid long enough to be clicked.
import { S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTenantClients, resetTenantClientCache } from "../../src/aws/tenant-creds.js";
import { VaultStore } from "../../src/aws/vault-store.js";

vi.mock("@aws-sdk/s3-presigned-post", () => ({
  createPresignedPost: vi.fn(async (_c: unknown, opts: { Key: string }) => ({
    url: `https://post.test/${opts.Key}`,
    fields: { key: opts.Key },
  })),
}));

const stsMock = mockClient(STSClient);

beforeEach(() => {
  process.env.BUCKET = "test-bucket";
  process.env.AWS_REGION = "us-east-1";
  process.env.DATA_ROLE_ARN = "arn:aws:iam::123456789012:role/VaultDataRole";
  stsMock.reset();
  resetTenantClientCache();
  stsMock.on(AssumeRoleCommand).callsFake(() => ({
    Credentials: {
      AccessKeyId: "AKIAEXAMPLE",
      SecretAccessKey: "secret",
      SessionToken: "token",
      Expiration: new Date(Date.now() + 60 * 60 * 1000),
    },
  }));
});

afterEach(() => {
  vi.useRealTimers();
  resetTenantClientCache();
});

function queryOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

describe("VaultStore presigned upload URL", () => {
  it("carries no precomputed body checksum, so S3 accepts the browser's PUT of the real zip", async () => {
    const s3 = new S3Client({ region: "us-east-1", credentials: { accessKeyId: "AKIA", secretAccessKey: "s", sessionToken: "t" } });
    const store = new VaultStore("matt", "v1", { s3 });
    const { url } = await store.presignUpload("imports", "20261003T140000Z-0000aaaa.zip", "application/zip", 600);
    const q = queryOf(url);
    // SDK >= 3.729 defaults to flexible checksums and bakes the CRC32 of an
    // EMPTY body (AAAAAA==) into a presigned PutObject URL; S3 then rejects
    // any non-empty upload with a checksum mismatch.
    expect(q.get("x-amz-checksum-crc32")).toBeNull();
    expect(q.get("x-amz-sdk-checksum-algorithm")).toBeNull();
    expect(new URL(url).pathname).toContain("tenants/matt/vaults/v1/imports/20261003T140000Z-0000aaaa.zip");
    // Only host is signed: the browser's Content-Type header cannot break the signature.
    expect(q.get("X-Amz-SignedHeaders")).toBe("host");
  });
});

describe("VaultStore presigned attachment download URL", () => {
  it("signs response-content-type / response-content-disposition overrides into the GET, still signing only host", async () => {
    const s3 = new S3Client({ region: "us-east-1", credentials: { accessKeyId: "AKIA", secretAccessKey: "s", sessionToken: "t" } });
    const store = new VaultStore("matt", "v1", { s3 });
    const { url } = await store.presignDownload("vault", "Docs/logo.svg", 900, { contentType: "image/svg+xml", disposition: "attachment" });
    const q = queryOf(url);
    expect(q.get("response-content-type")).toBe("image/svg+xml");
    expect(q.get("response-content-disposition")).toBe("attachment");
    expect(q.get("X-Amz-SignedHeaders")).toBe("host");
    expect(q.get("X-Amz-Security-Token")).toBe("t");
    expect(new URL(url).pathname).toContain("tenants/matt/vaults/v1/vault/Docs/logo.svg");
  });
});

describe("VaultStore presign lifetime with cached tenant credentials", () => {
  it("re-assumes the data role instead of handing out a download link that dies within minutes", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-03T12:00:00Z") });
    const store = new VaultStore("matt", "v1");
    await getTenantClients("matt"); // warm the per-container credential cache (expires 13:00)
    vi.setSystemTime(new Date("2026-10-03T12:50:00Z")); // cached creds still outside the 5-minute refresh window
    const { url, expiresAt } = await store.presignDownload("exports", "20261003T140000Z-0000aaaa.zip", 3600);
    const lifetimeMs = new Date(expiresAt).getTime() - Date.now();
    expect(lifetimeMs).toBeGreaterThanOrEqual(30 * 60 * 1000);
    expect(Number(queryOf(url).get("X-Amz-Expires"))).toBeGreaterThanOrEqual(30 * 60);
  });
});

describe("VaultStore presignPost lifetime with cached tenant credentials", () => {
  it("re-assumes the data role instead of handing out an upload policy that dies within minutes", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-03T12:00:00Z") });
    const store = new VaultStore("matt", "v1");
    await getTenantClients("matt"); // warm the per-container credential cache (expires 13:00)
    vi.setSystemTime(new Date("2026-10-03T12:50:00Z")); // cached creds still outside the 5-minute refresh window
    const { expiresAt } = await store.presignPost("vault", "20261003T140000Z-0000aaaa.png", "image/png", 10, 3600);
    const lifetimeMs = new Date(expiresAt).getTime() - Date.now();
    expect(lifetimeMs).toBeGreaterThanOrEqual(30 * 60 * 1000);
    const opts = vi.mocked(createPresignedPost).mock.calls.at(-1)![1] as { Expires: number };
    expect(opts.Expires).toBeGreaterThanOrEqual(30 * 60);
  });
});

describe("VaultStore streamed upload with cached tenant credentials", () => {
  it("starts a long streamed upload (an export zip) with credentials that outlive the 15-minute job", async () => {
    const { PutObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand } = await import("@aws-sdk/client-s3");
    const { Readable } = await import("node:stream");
    const s3Mock = mockClient(S3Client);
    try {
      s3Mock.on(PutObjectCommand).resolves({ ETag: '"e"' });
      s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u" });
      s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
      s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"e"' });
      vi.useFakeTimers({ now: new Date("2026-10-03T12:00:00Z"), toFake: ["Date"] });
      await getTenantClients("matt"); // cached credentials expire at 13:00
      vi.setSystemTime(new Date("2026-10-03T12:48:00Z")); // 12 minutes left: outside the 5-minute window, inside a job's 15
      const store = new VaultStore("matt", "v1");
      await store.putObject("exports", "20261003T140000Z-0000aaaa.zip", Readable.from([Buffer.from("zip")]), "application/zip");
      expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    } finally {
      s3Mock.restore();
    }
  });
});
