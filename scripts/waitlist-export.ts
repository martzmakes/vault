#!/usr/bin/env node
// Prints every waitlist signup as CSV (email,createdAt,source) to stdout.
//
// Usage:
//   npm run waitlist:export                 (table name from the stack output)
//   npm run waitlist:export -- --table my-waitlist-table
//   npm run waitlist:export > signups.csv
//
// Only the CSV goes to stdout; progress goes to stderr so redirecting
// stdout produces a clean file. Scans the table paginated, filtering to
// `WAITLIST#` rows (the table also holds `RATE#` rate-limit counters).

import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";

const STACK_NAME = "ObsidianMcpStack";
const OUTPUT_KEY = "WaitlistTableName";

interface Args {
  table: string | null;
}

function parseArgs(argv: string[]): Args {
  let table: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--table") table = argv[++i] ?? null;
  }
  return { table };
}

async function resolveTableName(explicit: string | null): Promise<string> {
  if (explicit) return explicit;

  const region = process.env.AWS_REGION ?? "us-east-1";
  const cfn = new CloudFormationClient({ region });
  const res = await cfn.send(new DescribeStacksCommand({ StackName: STACK_NAME }));
  const stack = res.Stacks?.[0];
  const output = stack?.Outputs?.find((o) => o.OutputKey === OUTPUT_KEY);
  if (!output?.OutputValue) {
    throw new Error(
      `Could not find output ${OUTPUT_KEY} on stack ${STACK_NAME}. Pass --table explicitly, or deploy the stack first.`,
    );
  }
  return output.OutputValue;
}

/** Quotes a CSV field only when it needs it (contains a comma, quote, or newline). */
function csvField(value: string): string {
  if (/[",\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

interface WaitlistRow {
  email: string;
  createdAt: string;
  source: string;
}

async function* scanWaitlistRows(client: DynamoDBDocumentClient, tableName: string): AsyncGenerator<WaitlistRow> {
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await client.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: "begins_with(pk, :prefix)",
        ExpressionAttributeValues: { ":prefix": "WAITLIST#" },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of res.Items ?? []) {
      yield {
        email: String(item.email ?? ""),
        createdAt: String(item.createdAt ?? ""),
        source: String(item.source ?? ""),
      };
    }
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
}

async function main() {
  const { table: explicitTable } = parseArgs(process.argv.slice(2));
  const tableName = await resolveTableName(explicitTable);

  const region = process.env.AWS_REGION ?? "us-east-1";
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

  console.error(`Scanning ${tableName} for WAITLIST# rows...`);

  console.log("email,createdAt,source");
  let count = 0;
  for await (const row of scanWaitlistRows(client, tableName)) {
    console.log([csvField(row.email), csvField(row.createdAt), csvField(row.source)].join(","));
    count++;
  }

  console.error(`Done. Printed ${count} signups.`);
}

main().catch((err) => {
  console.error(`waitlist-export failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
