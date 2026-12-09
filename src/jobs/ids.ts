// Job id format: a sortable timestamp prefix (so a JOB# query with
// ScanIndexForward: false lists newest first) plus 8 hex characters for
// uniqueness within the same second.
import { randomUUID } from "node:crypto";

const JOB_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

export function newJobId(now: Date = new Date()): string {
  const timestamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
  return `${timestamp}-${suffix}`;
}

export function isJobId(value: string): boolean {
  return JOB_ID_RE.test(value);
}
