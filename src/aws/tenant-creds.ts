// Tenant-scoped AWS credentials. The Lambda's own execution role has no data
// permissions; every data operation goes through a set of clients built from
// temporary credentials returned by STS AssumeRole, tagged with the tenant id
// so the data role's resource-based policy (see docs/security-multitenancy.md)
// can scope access to that tenant's prefix and vector index.
import { S3Client } from "@aws-sdk/client-s3";
import { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";

export interface TenantClients {
  s3: S3Client;
  vectors: S3VectorsClient;
  expiresAt: number;
}

const REFRESH_WINDOW_MS = 5 * 60 * 1000; // refresh within 5 minutes of expiry
const SESSION_DURATION_SECONDS = 3600;

const cache = new Map<string, TenantClients>();

let stsClient: STSClient | undefined;

function sts(): STSClient {
  if (!stsClient) stsClient = new STSClient({});
  return stsClient;
}

/**
 * Return cached S3 and S3 Vectors clients for `tenantId`, assuming
 * `process.env.DATA_ROLE_ARN` with a `TenantID` session tag when there is no
 * cached entry or the cached one is within 5 minutes of expiring -- or, when
 * the caller passes a larger `minValidityMs` (presigned URLs, whose lifetime
 * is capped by these credentials), within that many milliseconds.
 */
export async function getTenantClients(tenantId: string, minValidityMs: number = REFRESH_WINDOW_MS): Promise<TenantClients> {
  const now = Date.now();
  const cached = cache.get(tenantId);
  if (cached && cached.expiresAt - now > Math.max(REFRESH_WINDOW_MS, minValidityMs)) {
    return cached;
  }

  const roleArn = process.env.DATA_ROLE_ARN;
  if (!roleArn) {
    throw new Error("DATA_ROLE_ARN is not set");
  }

  const response = await sts().send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: `tenant-${tenantId}`,
      Tags: [{ Key: "TenantID", Value: tenantId }],
      DurationSeconds: SESSION_DURATION_SECONDS,
    }),
  );

  const creds = response.Credentials;
  if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
    throw new Error(`AssumeRole for tenant ${tenantId} did not return usable credentials`);
  }

  const credentials = {
    accessKeyId: creds.AccessKeyId,
    secretAccessKey: creds.SecretAccessKey,
    sessionToken: creds.SessionToken,
  };

  const expiresAt = creds.Expiration ? creds.Expiration.getTime() : now + SESSION_DURATION_SECONDS * 1000;

  const clients: TenantClients = {
    s3: new S3Client({ credentials }),
    vectors: new S3VectorsClient({ credentials }),
    expiresAt,
  };

  cache.set(tenantId, clients);
  return clients;
}

/** Test-only: clear the module-scope client cache. */
export function resetTenantClientCache(): void {
  cache.clear();
}
