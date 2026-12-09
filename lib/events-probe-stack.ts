// Throwaway stack for verifying `events/subscribe` against the deployed MCP
// server: a public Lambda Function URL (the subscription callback) that
// records every signed delivery in a DynamoDB table, which
// scripts/e2e-events.ts reads back with the SDK. Nothing here is part of
// the product; deploy it with `npm run deploy:probe`, run `npm run
// e2e:events`, and tear it down with `npm run destroy:probe`.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

export class ObsidianMcpEventsProbeStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const table = new dynamodb.TableV2(this, "ProbeTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: "ttl",
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const receiverLogs = new logs.LogGroup(this, "ReceiverFunctionLogs", {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const receiver = new NodejsFunction(this, "ReceiverFunction", {
      entry: path.join(rootDir, "src/probe/receiver.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(5),
      logGroup: receiverLogs,
      bundling: {
        format: OutputFormat.ESM,
        mainFields: ["module", "main"],
        target: "node22",
        banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
        minify: true,
        sourceMap: false,
        externalModules: [],
      },
      environment: { PROBE_TABLE: table.tableName },
    });
    table.grantWriteData(receiver);

    const url = receiver.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    new CfnOutput(this, "ReceiverUrl", { value: url.url });
    new CfnOutput(this, "ProbeTableName", { value: table.tableName });
  }
}
