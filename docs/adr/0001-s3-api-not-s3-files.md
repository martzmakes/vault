# ADR 0001: Use the S3 API directly, not S3 Files

Status: proposed. Date: 2026-09-27.

## Context

The brief preferred S3 Files where filesystem semantics provide value. S3 Files launched in April 2026 and presents a bucket as an NFS file system built on EFS.

## Findings (verified by two skeptics against AWS documentation)

- Lambda can mount S3 Files only when the function is in the same VPC as a mount target. There is no non-VPC path.
- A VPC-attached Lambda needs a NAT gateway or interface endpoints to reach Bedrock and other AWS APIs. Both are billed hourly.
- Writes through the file system are exported to S3 after 60 seconds of write inactivity, so indexing would lag every write by at least a minute.
- On conflict the bucket wins, and the file system edit is moved to a lost-and-found directory.
- Rename is implemented as copy and delete per object, which is what the S3 API approach does anyway.
- Conditional writes (`If-Match`) are not available through the NFS interface.

## Decision

The MCP and indexer Lambdas call the S3 API directly and run outside a VPC.

## Consequences

- No hourly networking charges and no VPC cold-start overhead.
- Optimistic concurrency through ETags is available to `write_note`.
- S3 events fire immediately on write.
- Move is not atomic. A failure between copy and delete leaves both objects; the tool reports this and is safe to retry.

## Revisit when

Unmodified file-based tools need to mount the vault, for example running Obsidian's own sync tooling against it.
