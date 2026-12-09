// Shared CloudFormation stack-output lookup. Extracted so reindex.ts,
// tenants.ts and migrate-layout.ts don't each keep their own copy.
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";

export async function stackOutputs(stackName = "ObsidianMcpStack"): Promise<Record<string, string>> {
  const cfn = new CloudFormationClient({});
  const res = await cfn.send(new DescribeStacksCommand({ StackName: stackName }));
  const out: Record<string, string> = {};
  for (const o of res.Stacks?.[0]?.Outputs ?? []) if (o.OutputKey && o.OutputValue) out[o.OutputKey] = o.OutputValue;
  return out;
}
