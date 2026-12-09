// Engineering limits for import/export jobs. These are not plan
// features -- see lib/plans.ts for entitlements -- just hard caps the jobs
// pipeline enforces regardless of plan.
export const MAX_ZIP_BYTES = 2_000_000_000;
export const MAX_NOTE_BYTES = 50_000_000;
export const JOB_TTL_SECONDS = 7 * 86_400;
export const PRESIGN_SECONDS = 3600;

// Attachments (docs/specs/2026-10-04-m4-attachments-design.md
// section 2): the inline MCP read/write cap (each way) and how long a
// presigned attachment download URL lives. Plan-derived caps (per-file size,
// storage, egress) come from resolveEntitlements, not here.
//
// The inline cap is bounded by the MCP Lambda's Function URL, which is
// BUFFERED: request and response payloads are each capped at 6 MB
// (6_291_456 bytes). Base64 inflates by 4/3, so 5 MB of bytes is ~6.67 MB on
// the wire and S3/Lambda would reject it with an opaque 413/502 long before
// the tool's own TOO_LARGE/INVALID_ARGUMENT could fire. 4 MB is ~5.33 MB of
// base64, leaving ~900 KB for the JSON-RPC envelope and headers.
export const LAMBDA_PAYLOAD_MAX_BYTES = 6_291_456;
export const INLINE_ATTACHMENT_MAX_BYTES = 4_000_000;
export const ATTACHMENT_URL_SECONDS = 900;
