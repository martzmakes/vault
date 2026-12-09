import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { ObsidianMcpEventsProbeStack } from "../../lib/events-probe-stack.js";

describe("ObsidianMcpEventsProbeStack", () => {
  let template: Template;

  beforeAll(() => {
    const app = new App();
    const stack = new ObsidianMcpEventsProbeStack(app, "TestProbeStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);
  }, 60_000);

  it("provisions no EC2 resources", () => {
    const types = Object.values(template.toJSON().Resources as Record<string, { Type: string }>).map((r) => r.Type);
    expect(types.some((t) => t.startsWith("AWS::EC2::"))).toBe(false);
  });

  it("creates one arm64 Node 22 receiver function with a public Function URL", () => {
    template.resourceCountIs("AWS::Lambda::Function", 1);
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs22.x",
      Architectures: ["arm64"],
      Environment: { Variables: { PROBE_TABLE: Match.anyValue() } },
    });
    template.resourceCountIs("AWS::Lambda::Url", 1);
    template.hasResourceProperties("AWS::Lambda::Url", { AuthType: "NONE" });
  });

  it("stores deliveries in a pk/sk table that expires rows via ttl", () => {
    template.resourceCountIs("AWS::DynamoDB::GlobalTable", 1);
    template.hasResourceProperties("AWS::DynamoDB::GlobalTable", {
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    });
  });

  it("exports the receiver URL and table name", () => {
    template.hasOutput("ReceiverUrl", {});
    template.hasOutput("ProbeTableName", {});
  });
});
