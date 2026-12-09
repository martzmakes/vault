import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VaultPathError, vaultKey } from "../../src/core/paths.js";
import { DestinationExists, PreconditionFailed, VaultStore } from "../../src/aws/vault-store.js";

vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: vi.fn(async (_c: unknown, cmd: { input: { Key: string } }) => `https://signed.test/${cmd.input.Key}`),
}));

vi.mock("@aws-sdk/s3-presigned-post", () => ({
  createPresignedPost: vi.fn(),
}));

const s3Mock = mockClient(S3Client);

beforeEach(() => {
  s3Mock.reset();
  vi.mocked(createPresignedPost).mockReset();
  process.env.BUCKET = "test-bucket";
});

function store(): VaultStore {
  return new VaultStore("matt", "v1", { s3: new S3Client({}) });
}

// mockClient patches S3Client.prototype.send, so any instance (including the
// one VaultStore builds internally when given `{ s3 }`) is intercepted.

describe("VaultStore.write", () => {
  it("sends PutObject with ContentType text/markdown and no IfMatch when not given", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"abc123"' });

    const result = await store().write("Notes/a.md", "# hello");

    expect(result.etag).toBe("abc123");
    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input).toMatchObject({
      Bucket: "test-bucket",
      Key: "tenants/matt/vaults/v1/vault/Notes/a.md",
      ContentType: "text/markdown; charset=utf-8",
    });
    expect(calls[0]!.args[0].input.IfMatch).toBeUndefined();
  });

  it("sends PutObject with IfMatch when given", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"def456"' });

    await store().write("Notes/a.md", "# hello", "abc123");

    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls[0]!.args[0].input.IfMatch).toBe("abc123");
  });

  it("turns a mocked 412 into PreconditionFailed carrying the current etag from HeadObject", async () => {
    s3Mock.on(PutObjectCommand).rejects(
      Object.assign(new Error("At least one of the pre-conditions you specified did not hold"), {
        name: "PreconditionFailed",
        $metadata: { httpStatusCode: 412 },
      }),
    );
    s3Mock.on(HeadObjectCommand).resolves({ ETag: '"current-etag"' });

    try {
      await store().write("Notes/a.md", "# hello", "stale-etag");
      expect.fail("expected PreconditionFailed to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(PreconditionFailed);
      expect((err as PreconditionFailed).currentEtag).toBe("current-etag");
    }
  });

  it("does not swallow a non-412 error even with ifMatch set", async () => {
    s3Mock.on(PutObjectCommand).rejects(new Error("boom"));

    await expect(store().write("Notes/a.md", "# hello", "abc")).rejects.toThrow("boom");
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  it("rejects a path that escapes the vault before any S3 call", async () => {
    await expect(store().write("../secret.md", "x")).rejects.toThrow(VaultPathError);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  it("writes source-modified metadata when given", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"abc123"' });

    await store().write("Notes/a.md", "x", undefined, { "source-modified": "2026-01-02T03:04:05.000Z" });

    expect(s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input.Metadata).toEqual({
      "source-modified": "2026-01-02T03:04:05.000Z",
    });
  });
});

describe("VaultStore.read", () => {
  it("returns content and a quote-stripped etag", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      ETag: '"read-etag"',
      Body: {
        transformToString: async () => "# hi",
      } as never,
    });

    const result = await store().read("a.md");
    expect(result).toEqual({
      content: "# hi",
      etag: "read-etag",
      size: Buffer.byteLength("# hi", "utf8"),
      lastModified: new Date(0).toISOString(),
      metadata: {},
    });
  });

  it("returns null on NoSuchKey", async () => {
    s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error("not found"), { name: "NoSuchKey" }));
    const result = await store().read("missing.md");
    expect(result).toBeNull();
  });

  it("returns null on a generic 404", async () => {
    s3Mock
      .on(GetObjectCommand)
      .rejects(Object.assign(new Error("not found"), { $metadata: { httpStatusCode: 404 } }));
    const result = await store().read("missing.md");
    expect(result).toBeNull();
  });

  it("returns size, lastModified and user metadata alongside content and etag", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToString: async () => "# Hi" } as never,
      ETag: '"abc"',
      ContentLength: 4,
      LastModified: new Date("2026-10-02T12:00:00.000Z"),
      Metadata: { "source-modified": "2025-01-02T03:04:05.000Z" },
    });
    const result = await store().read("Projects/Hi.md");
    expect(result).toEqual({
      content: "# Hi",
      etag: "abc",
      size: 4,
      lastModified: "2026-10-02T12:00:00.000Z",
      metadata: { "source-modified": "2025-01-02T03:04:05.000Z" },
    });
  });

  it("defaults size to the content byte length and metadata to {} when S3 omits them", async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: { transformToString: async () => "héllo" } as never, ETag: '"e"' });
    const result = await store().read("x.md");
    expect(result?.size).toBe(Buffer.byteLength("héllo", "utf8"));
    expect(result?.metadata).toEqual({});
    expect(typeof result?.lastModified).toBe("string");
  });
});

describe("VaultStore.delete", () => {
  it("sends DeleteObject with the tenant-scoped key", async () => {
    s3Mock.on(DeleteObjectCommand).resolves({});
    await store().delete("Notes/a.md");
    const calls = s3Mock.commandCalls(DeleteObjectCommand);
    expect(calls[0]!.args[0].input).toMatchObject({
      Bucket: "test-bucket",
      Key: "tenants/matt/vaults/v1/vault/Notes/a.md",
    });
  });
});

describe("VaultStore.move", () => {
  it("copies then deletes when the destination does not exist", async () => {
    s3Mock.on(HeadObjectCommand).rejects(Object.assign(new Error("not found"), { name: "NotFound" }));
    s3Mock.on(CopyObjectCommand).resolves({});
    s3Mock.on(DeleteObjectCommand).resolves({});

    await store().move("Notes/a.md", "Notes/b.md");

    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
    const copyCall = s3Mock.commandCalls(CopyObjectCommand)[0]!.args[0].input;
    expect(copyCall.Bucket).toBe("test-bucket");
    expect(copyCall.Key).toBe("tenants/matt/vaults/v1/vault/Notes/b.md");
    expect(copyCall.CopySource).toBe("test-bucket/tenants/matt/vaults/v1/vault/Notes/a.md");

    const deleteCall = s3Mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input;
    expect(deleteCall.Key).toBe("tenants/matt/vaults/v1/vault/Notes/a.md");
  });

  it("throws DestinationExists and never copies or deletes when the destination exists", async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ETag: '"exists"' });

    await expect(store().move("Notes/a.md", "Notes/b.md")).rejects.toThrow(DestinationExists);
    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });
});

describe("VaultStore.exists", () => {
  it("returns true when HeadObject succeeds", async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ETag: '"x"' });
    await expect(store().exists("a.md")).resolves.toBe(true);
  });

  it("returns false on NotFound", async () => {
    s3Mock.on(HeadObjectCommand).rejects(Object.assign(new Error("nf"), { name: "NotFound" }));
    await expect(store().exists("a.md")).resolves.toBe(false);
  });
});

describe("VaultStore.list", () => {
  it("uses Prefix 'tenants/matt/vaults/v1/vault/Projects/' and Delimiter '/'", async () => {
    s3Mock.on(ListObjectsV2Command).resolves({
      CommonPrefixes: [{ Prefix: "tenants/matt/vaults/v1/vault/Projects/Sub/" }],
      Contents: [
        { Key: "tenants/matt/vaults/v1/vault/Projects/a.md", Size: 10, LastModified: new Date("2026-01-01T00:00:00Z") },
        { Key: "tenants/matt/vaults/v1/vault/Projects/image.png", Size: 20, LastModified: new Date("2026-01-01T00:00:00Z") },
      ],
      IsTruncated: false,
    });

    const result = await store().list("Projects");

    const calls = s3Mock.commandCalls(ListObjectsV2Command);
    expect(calls[0]!.args[0].input).toMatchObject({
      Bucket: "test-bucket",
      Prefix: "tenants/matt/vaults/v1/vault/Projects/",
      Delimiter: "/",
    });

    expect(result.folders).toEqual(["Projects/Sub"]);
    expect(result.notes).toEqual([
      { path: "Projects/a.md", size: 10, modified: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  it("lists the vault root when given an empty path", async () => {
    s3Mock.on(ListObjectsV2Command).resolves({
      CommonPrefixes: [{ Prefix: "tenants/matt/vaults/v1/vault/Projects/" }],
      Contents: [],
      IsTruncated: false,
    });

    const result = await store().list("");

    const calls = s3Mock.commandCalls(ListObjectsV2Command);
    expect(calls[0]!.args[0].input.Prefix).toBe("tenants/matt/vaults/v1/vault/");
    expect(result.folders).toEqual(["Projects"]);
  });

  it("rejects a path that traverses above the vault root", async () => {
    await expect(store().list("../other")).rejects.toThrow(VaultPathError);
  });

  it("puts non-.md keys directly in the folder into attachments, ignoring a folder marker key", async () => {
    // A real ListObjectsV2 call with Delimiter "/" never returns a key nested under a
    // subfolder (e.g. "Projects/Sub/nested.png") in Contents -- S3 groups it into
    // CommonPrefixes instead -- so "not a nested one" is covered by relying on that
    // same Delimiter semantics the existing notes-only test above already trusts.
    // The folder-marker key (ending in "/") is the one shape attachments must defend
    // against directly, since a zero-byte "folder" placeholder can appear in Contents.
    s3Mock.on(ListObjectsV2Command).resolves({
      CommonPrefixes: [{ Prefix: "tenants/matt/vaults/v1/vault/Projects/Sub/" }],
      Contents: [
        { Key: "tenants/matt/vaults/v1/vault/Projects/a.md", Size: 10, LastModified: new Date("2026-01-01T00:00:00Z") },
        { Key: "tenants/matt/vaults/v1/vault/Projects/image.png", Size: 20, LastModified: new Date("2026-01-02T00:00:00Z") },
        { Key: "tenants/matt/vaults/v1/vault/Projects/folder-marker/", Size: 0, LastModified: new Date("2026-01-01T00:00:00Z") },
      ],
      IsTruncated: false,
    });

    const result = await store().list("Projects");

    expect(result.notes).toEqual([{ path: "Projects/a.md", size: 10, modified: "2026-01-01T00:00:00.000Z" }]);
    expect(result.attachments).toEqual([
      { path: "Projects/image.png", size: 20, modified: "2026-01-02T00:00:00.000Z" },
    ]);
  });
});

describe("VaultStore object helpers (imports/exports)", () => {
  it("builds import keys and passes tagging through on putObject", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"zip-etag"' });

    const result = await store().putObject("imports", "j.zip", Buffer.from("zip-bytes"), "application/zip", undefined, {
      tagging: "ephemeral=true",
    });

    expect(result.etag).toBe("zip-etag");
    const call = s3Mock.commandCalls(PutObjectCommand).at(-1)!.args[0].input;
    expect(call).toMatchObject({
      Bucket: "test-bucket",
      Key: "tenants/matt/vaults/v1/imports/j.zip",
      ContentType: "application/zip",
      Tagging: "ephemeral=true",
    });
  });

  it("writes metadata on putObject when given", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"e"' });
    await store().putObject("exports", "j.zip", Buffer.from("x"), "application/zip", { "source-modified": "2026-01-02T03:04:05.000Z" });
    const call = s3Mock.commandCalls(PutObjectCommand).at(-1)!.args[0].input;
    expect(call.Key).toBe("tenants/matt/vaults/v1/exports/j.zip");
    expect(call.Metadata).toEqual({ "source-modified": "2026-01-02T03:04:05.000Z" });
  });

  it("getObjectStream returns the body, content type and metadata, or null when missing", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: "stream-placeholder" as never,
      ContentType: "application/zip",
      ContentLength: 42,
      LastModified: new Date("2026-01-01T00:00:00Z"),
      Metadata: { "source-modified": "2026-01-02T03:04:05.000Z" },
    });
    const result = await store().getObjectStream("imports", "j.zip");
    expect(result).toMatchObject({
      contentType: "application/zip",
      size: 42,
      lastModified: "2026-01-01T00:00:00.000Z",
      metadata: { "source-modified": "2026-01-02T03:04:05.000Z" },
    });

    s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error("not found"), { name: "NoSuchKey" }));
    expect(await store().getObjectStream("imports", "missing.zip")).toBeNull();
  });

  it("headObject returns size and etag, or null when missing", async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ETag: '"h"', ContentLength: 7 });
    expect(await store().headObject("imports", "j.zip")).toEqual({ size: 7, etag: "h" });

    s3Mock.on(HeadObjectCommand).rejects(Object.assign(new Error("nf"), { name: "NotFound" }));
    expect(await store().headObject("imports", "missing.zip")).toBeNull();
  });

  it("tagEphemeral sends PutObjectTagging with the ephemeral tag", async () => {
    s3Mock.on(PutObjectTaggingCommand).resolves({});
    await store().tagEphemeral("imports", "j.zip");
    const call = s3Mock.commandCalls(PutObjectTaggingCommand).at(-1)!.args[0].input;
    expect(call).toMatchObject({
      Bucket: "test-bucket",
      Key: "tenants/matt/vaults/v1/imports/j.zip",
      Tagging: { TagSet: [{ Key: "ephemeral", Value: "true" }] },
    });
  });

  it("listObjects lists every key under vault/, including non-note files", async () => {
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [
        { Key: "tenants/matt/vaults/v1/vault/Notes/a.md", Size: 10, LastModified: new Date("2026-01-01T00:00:00Z"), ETag: '"a"' },
        { Key: "tenants/matt/vaults/v1/vault/img.png", Size: 20, LastModified: new Date("2026-01-01T00:00:00Z"), ETag: '"b"' },
      ],
      IsTruncated: false,
    });

    const objects = await store().listObjects();

    const call = s3Mock.commandCalls(ListObjectsV2Command).at(-1)!.args[0].input;
    expect(call.Prefix).toBe("tenants/matt/vaults/v1/vault/");
    expect(call.Delimiter).toBeUndefined();
    expect(objects).toEqual([
      { path: "Notes/a.md", size: 10, lastModified: "2026-01-01T00:00:00.000Z", etag: "a" },
      { path: "img.png", size: 20, lastModified: "2026-01-01T00:00:00.000Z", etag: "b" },
    ]);
  });

  it("presignUpload and presignDownload use a clamped expiry, unclamped with an injected client", async () => {
    const before = Date.now();
    const upload = await store().presignUpload("imports", "j.zip", "application/zip", 1800);
    expect(upload.url).toBe("https://signed.test/tenants/matt/vaults/v1/imports/j.zip");
    const uploadExpiresAt = new Date(upload.expiresAt).getTime();
    expect(uploadExpiresAt).toBeGreaterThanOrEqual(before + 1800 * 1000 - 1000);
    expect(uploadExpiresAt).toBeLessThanOrEqual(before + 1800 * 1000 + 1000);

    const download = await store().presignDownload("exports", "j.zip", 1800);
    expect(download.url).toBe("https://signed.test/tenants/matt/vaults/v1/exports/j.zip");
  });

  it("vaultKey accepts imports and exports kinds", () => {
    expect(vaultKey("t", "v", "imports", "j.zip")).toBe("tenants/t/vaults/v/imports/j.zip");
    expect(vaultKey("t", "v", "exports", "j.zip")).toBe("tenants/t/vaults/v/exports/j.zip");
  });
});

describe("VaultStore.presignPost", () => {
  it("binds the exact key, content type and a content-length-range of 0..maxBytes", async () => {
    vi.mocked(createPresignedPost).mockResolvedValueOnce({
      url: "https://post.test/test-bucket",
      fields: { key: "tenants/matt/vaults/v1/vault/Trips/photo.png", "Content-Type": "image/png" },
    });

    const before = Date.now();
    const result = await store().presignPost("vault", "Trips/photo.png", "image/png", 5_000_000, 3600);

    expect(result.url).toBe("https://post.test/test-bucket");
    expect(result.fields).toEqual({ key: "tenants/matt/vaults/v1/vault/Trips/photo.png", "Content-Type": "image/png" });
    const expiresAtMs = new Date(result.expiresAt).getTime();
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + 3600 * 1000 - 1000);
    expect(expiresAtMs).toBeLessThanOrEqual(before + 3600 * 1000 + 1000);

    expect(createPresignedPost).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(createPresignedPost).mock.calls[0]![1];
    expect(opts.Bucket).toBe("test-bucket");
    expect(opts.Key).toBe("tenants/matt/vaults/v1/vault/Trips/photo.png");
    expect(opts.Conditions).toEqual([
      ["content-length-range", 0, 5_000_000],
      ["eq", "$Content-Type", "image/png"],
      ["eq", "$key", "tenants/matt/vaults/v1/vault/Trips/photo.png"],
    ]);
    expect(opts.Fields).toEqual({ "Content-Type": "image/png" });
    expect(opts.Expires).toBe(3600);
  });

  it("is unclamped with an injected client, same as presignUpload/presignDownload (the real clamp is tested with real tenant credentials in vault-store-presign.test.ts)", async () => {
    vi.mocked(createPresignedPost).mockResolvedValueOnce({ url: "https://post.test/x", fields: {} });

    const before = Date.now();
    const { expiresAt } = await store().presignPost("vault", "a.png", "image/png", 100, 1800);

    const opts = vi.mocked(createPresignedPost).mock.calls.at(-1)![1];
    expect(opts.Expires).toBe(1800);
    const expiresAtMs = new Date(expiresAt).getTime();
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + 1800 * 1000 - 1000);
    expect(expiresAtMs).toBeLessThanOrEqual(before + 1800 * 1000 + 1000);
  });

  it("rejects a path that escapes the vault before calling createPresignedPost", async () => {
    await expect(store().presignPost("vault", "../secret.png", "image/png", 10, 60)).rejects.toThrow(VaultPathError);
    expect(createPresignedPost).not.toHaveBeenCalled();
  });
});
