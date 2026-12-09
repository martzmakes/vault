// Tenant-scoped semantic search backed by S3 Vectors. One index per tenant,
// named "t-{tenantId}", isolated by the data role's session-tag-scoped IAM
// policy (see docs/security-multitenancy.md).
import type { S3Client } from "@aws-sdk/client-s3";
import {
  DeleteVectorsCommand,
  PutVectorsCommand,
  QueryVectorsCommand,
  type S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import type { DocumentType } from "@smithy/types";
import { getTenantClients } from "./tenant-creds.js";

const BATCH_SIZE = 100;

export interface VectorMetadata {
  path: string;
  headingPath: string;
  tags: string[];
  excerpt: string;
  vault: string;
}

export interface VectorItem {
  id: string;
  vector: number[];
  metadata: Omit<VectorMetadata, "vault">;
}

export interface VectorMatch {
  id: string;
  score: number;
  metadata: VectorMetadata;
}

function vectorBucketName(): string {
  const bucket = process.env.VECTOR_BUCKET;
  if (!bucket) throw new Error("VECTOR_BUCKET is not set");
  return bucket;
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

// S3 Vectors' PutVectors rejects metadata values that are empty arrays, and
// (defensively) undefined/null/empty-string values are dropped too, since
// S3 Vectors metadata values must be non-empty.
// A lone UTF-16 surrogate (half an emoji, left behind by a UTF-16 slice) is
// not representable in UTF-8; S3 Vectors answers with a SerializationException
// and the record ends up in the dead-letter queue. Strip them from every
// string we send.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE, "");
}

export function sanitizeMetadata(metadata: VectorMetadata): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      const strings = value.map((v) => (typeof v === "string" ? stripLoneSurrogates(v) : v)).filter((v) => v !== "");
      if (strings.length === 0) continue;
      sanitized[key] = strings;
      continue;
    }
    if (typeof value === "string") {
      const clean = stripLoneSurrogates(value);
      if (clean === "") continue;
      sanitized[key] = clean;
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export class VectorStore {
  private readonly tenantId: string;
  private readonly vaultId: string;
  private readonly injectedVectors?: S3VectorsClient;

  constructor(tenantId: string, vaultId: string, clients?: { s3?: S3Client; vectors?: S3VectorsClient }) {
    this.tenantId = tenantId;
    this.vaultId = vaultId;
    this.injectedVectors = clients?.vectors;
  }

  private get indexName(): string {
    return `t-${this.tenantId}`;
  }

  private async client(): Promise<S3VectorsClient> {
    if (this.injectedVectors) return this.injectedVectors;
    const { vectors } = await getTenantClients(this.tenantId);
    return vectors;
  }

  private withPrefix(id: string): string {
    return `${this.vaultId}:${id}`;
  }

  private stripPrefix(key: string): string {
    const prefix = `${this.vaultId}:`;
    return key.startsWith(prefix) ? key.slice(prefix.length) : key;
  }

  async put(items: VectorItem[]): Promise<void> {
    if (items.length === 0) return;
    const vectors = await this.client();

    for (const batch of chunk(items, BATCH_SIZE)) {
      await vectors.send(
        new PutVectorsCommand({
          vectorBucketName: vectorBucketName(),
          indexName: this.indexName,
          vectors: batch.map((item) => ({
            key: this.withPrefix(item.id),
            data: { float32: item.vector },
            metadata: sanitizeMetadata({ ...item.metadata, vault: this.vaultId }) as unknown as DocumentType,
          })),
        }),
      );
    }
  }

  async delete(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const vectors = await this.client();

    for (const batch of chunk(ids, BATCH_SIZE)) {
      await vectors.send(
        new DeleteVectorsCommand({
          vectorBucketName: vectorBucketName(),
          indexName: this.indexName,
          keys: batch.map((id) => this.withPrefix(id)),
        }),
      );
    }
  }

  async query(vector: number[], topK: number, filter?: { path?: string }): Promise<VectorMatch[]> {
    const vectors = await this.client();

    const vaultFilter = { vault: this.vaultId };
    const combinedFilter = filter?.path !== undefined ? { $and: [vaultFilter, { path: filter.path }] } : vaultFilter;

    const res = await vectors.send(
      new QueryVectorsCommand({
        vectorBucketName: vectorBucketName(),
        indexName: this.indexName,
        topK,
        queryVector: { float32: vector },
        returnMetadata: true,
        returnDistance: true,
        filter: combinedFilter as unknown as DocumentType,
      }),
    );

    return (res.vectors ?? []).map((v) => {
      const metadata = (v.metadata ?? {}) as Partial<VectorMetadata>;
      return {
        id: this.stripPrefix(v.key ?? ""),
        score: 1 - (v.distance ?? 0),
        metadata: {
          path: metadata.path ?? "",
          headingPath: metadata.headingPath ?? "",
          tags: metadata.tags ?? [],
          excerpt: metadata.excerpt ?? "",
          vault: metadata.vault ?? this.vaultId,
        },
      };
    });
  }
}
