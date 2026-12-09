import "./deployment-env.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as route53 from "aws-cdk-lib/aws-route53";
import { beforeAll, describe, expect, it } from "vitest";
import { buildWeb } from "../../scripts/build-web.js";
import { config } from "../../lib/config.js";
import { ObsidianMcpStack } from "../../lib/stack.js";
import { TENANT_IDS } from "../../lib/tenants.js";

describe("ObsidianMcpStack", () => {
  let template: Template;

  beforeAll(async () => {
    // lib/stack.ts's BucketDeployments read `dist/web` as a CDK asset at
    // synth time (Source.asset). `bin/app.ts` builds it before constructing
    // the stack normally; this test constructs the stack directly, so build
    // it here if a prior `npm run build:web` hasn't already produced it.
    const webOutDir = path.join(process.cwd(), "dist/web");
    if (!existsSync(path.join(webOutDir, "index.html"))) {
      await buildWeb({ outDir: webOutDir, host: "test.example" });
    }

    const app = new App();
    // `HostedZone.fromLookup` makes a real AWS context-provider call at
    // synth time. `fromHostedZoneAttributes` is a plain attribute import
    // (no CloudFormation resource, no lookup) that the stack accepts via
    // its optional `zone` prop, keeping this test hermetic.
    const zone = route53.HostedZone.fromHostedZoneAttributes(app, "ImportedZone", {
      hostedZoneId: "Z1234567890ABC",
      zoneName: "example.test",
    });
    const stack = new ObsidianMcpStack(app, "TestStack", {
      env: { account: "123456789012", region: "us-east-1" },
      zone,
    });
    template = Template.fromStack(stack);
  }, 60_000);

  it("provisions no EC2 resources", () => {
    const json = template.toJSON();
    const resourceTypes = Object.values(json.Resources as Record<string, { Type: string }>).map(
      (r) => r.Type,
    );
    expect(resourceTypes.some((t) => t.startsWith("AWS::EC2::"))).toBe(false);
  });

  it("creates five arm64 application functions plus the Lambda@Edge function", () => {
    // 9 = OAuth + MCP + Indexer + Jobs + Waitlist (arm64, nodejs22.x) + the
    // RestoreWwwAuthenticate edge function (x86_64, required by
    // Lambda@Edge) + CDK's own `BucketNotificationsHandler` custom-resource
    // Lambda (python, for VaultBucket's event notifications) + CDK's
    // `BucketDeploymentSingletonFunction` custom-resource Lambda (python,
    // arm64) shared by the two `BucketDeployment`s that publish dist/web +
    // CDK's `CustomS3AutoDeleteObjectsCustomResourceProviderHandler`
    // (nodejs, from WebBucket's `autoDeleteObjects: true`).
    template.resourceCountIs("AWS::Lambda::Function", 9);
    const appFunctions = template.findResources("AWS::Lambda::Function", {
      Properties: { Architectures: ["arm64"], Runtime: "nodejs22.x" },
    });
    expect(Object.keys(appFunctions)).toHaveLength(5);
    const edgeFunctions = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "restore-www-authenticate.handler", Runtime: "nodejs22.x" },
    });
    expect(Object.keys(edgeFunctions)).toHaveLength(1);
  });

  it("wires the edge function to origin-response on the OAuth/MCP behaviors only", () => {
    const dists = template.findResources("AWS::CloudFront::Distribution");
    const config = (Object.values(dists)[0] as any).Properties.DistributionConfig;
    const cacheBehaviors = (config.CacheBehaviors ?? []) as any[];
    expect(cacheBehaviors.length + 1).toBe(6); // default + 5 additional behaviors

    const apiBehaviors = cacheBehaviors.filter((b) =>
      ["/mcp*", "/oauth/*", "/.well-known/*"].includes(b.PathPattern),
    );
    expect(apiBehaviors).toHaveLength(3);
    for (const behavior of apiBehaviors) {
      const assoc = behavior.LambdaFunctionAssociations ?? [];
      expect(assoc.map((a: any) => a.EventType)).toEqual(["origin-response"]);
    }

    // The static-site behaviors (default + "/app/*") are served straight
    // from S3 and carry no Lambda@Edge association.
    const staticBehaviors = [
      config.DefaultCacheBehavior,
      ...cacheBehaviors.filter((b) => b.PathPattern === "/app/*"),
    ];
    expect(staticBehaviors).toHaveLength(2);
    for (const behavior of staticBehaviors) {
      expect(behavior.LambdaFunctionAssociations ?? []).toEqual([]);
    }

    // The waitlist endpoint (/api/*) needs no Lambda@Edge fix-up either —
    // it's a plain JSON API, not an OAuth/MCP discovery response.
    const waitlistBehavior = cacheBehaviors.find((b) => b.PathPattern === "/api/*");
    expect(waitlistBehavior).toBeDefined();
    expect(waitlistBehavior.LambdaFunctionAssociations ?? []).toEqual([]);
  });

  it("sets a 60 s origin read timeout on every Function URL origin (I7)", () => {
    const dists = template.findResources("AWS::CloudFront::Distribution");
    const origins = (Object.values(dists)[0] as any).Properties.DistributionConfig.Origins as any[];
    // Four origins total: the S3 web-bucket origin (OAC, no
    // CustomOriginConfig) plus the OAuth, MCP, and waitlist Function URL
    // origins.
    expect(origins).toHaveLength(4);
    const functionUrlOrigins = origins.filter((origin) => origin.CustomOriginConfig);
    expect(functionUrlOrigins).toHaveLength(3);
    for (const origin of functionUrlOrigins) {
      expect(origin.CustomOriginConfig.OriginReadTimeout).toBe(60);
    }
  });

  it("routes /api/* to a Function URL origin with caching disabled", () => {
    const dists = template.findResources("AWS::CloudFront::Distribution");
    const config = (Object.values(dists)[0] as any).Properties.DistributionConfig;
    const origins = config.Origins as any[];
    const behavior = (config.CacheBehaviors as any[]).find((b) => b.PathPattern === "/api/*");
    expect(behavior).toBeDefined();
    // CachingDisabled managed policy id.
    expect(behavior.CachePolicyId).toBe("4135ea2d-6df8-44a3-9df3-4b5a84be39ad");
    const origin = origins.find((o) => o.Id === behavior.TargetOriginId);
    expect(origin?.CustomOriginConfig).toBeDefined();
  });

  it("serves the static site from an S3 bucket behind an origin access control", () => {
    template.resourceCountIs("AWS::S3::Bucket", 2);
    template.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
  });

  it("associates the SPA rewrite CloudFront Function with the web behaviors", () => {
    template.hasResourceProperties("AWS::CloudFront::Function", {
      AutoPublish: true,
      FunctionConfig: Match.objectLike({ Runtime: "cloudfront-js-2.0" }),
    });

    const dists = template.findResources("AWS::CloudFront::Distribution");
    const config = (Object.values(dists)[0] as any).Properties.DistributionConfig;
    const s3Origin = (config.Origins as any[]).find((origin) => !origin.CustomOriginConfig);
    expect(s3Origin).toBeDefined();
    expect(config.DefaultCacheBehavior.TargetOriginId).toBe(s3Origin.Id);
    expect(config.DefaultCacheBehavior.FunctionAssociations ?? []).toHaveLength(1);

    const appBehavior = (config.CacheBehaviors as any[]).find((b) => b.PathPattern === "/app/*");
    expect(appBehavior).toBeDefined();
    expect(appBehavior.FunctionAssociations ?? []).toHaveLength(1);
  });

  it("lists exactly the expected additional cache behaviors", () => {
    const dists = template.findResources("AWS::CloudFront::Distribution");
    const config = (Object.values(dists)[0] as any).Properties.DistributionConfig;
    const patterns = (config.CacheBehaviors as any[]).map((b) => b.PathPattern).sort();
    expect(patterns).toEqual(["/.well-known/*", "/api/*", "/app/*", "/mcp*", "/oauth/*"].sort());
  });

  it("uses the managed CachingOptimized policy for the /app/* behavior", () => {
    const dists = template.findResources("AWS::CloudFront::Distribution");
    const config = (Object.values(dists)[0] as any).Properties.DistributionConfig;
    const appBehavior = (config.CacheBehaviors as any[]).find((b) => b.PathPattern === "/app/*");
    expect(appBehavior.CachePolicyId).toBe("658327ea-f89d-4fab-a63d-7e88639e58f6");
  });

  it("deploys the static site with immutable and no-cache object groups, pruning neither", () => {
    template.resourceCountIs("Custom::CDKBucketDeployment", 2);

    template.hasResourceProperties("Custom::CDKBucketDeployment", {
      SystemMetadata: Match.objectLike({
        "cache-control": "public, max-age=31536000, immutable",
      }),
      Prune: false,
    });

    template.hasResourceProperties("Custom::CDKBucketDeployment", {
      SystemMetadata: Match.objectLike({ "cache-control": "no-cache" }),
      Prune: false,
      DistributionPaths: ["/*"],
    });
  });

  it("caps the MCP function timeout at the origin read timeout (60 s)", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Architectures: ["arm64"],
      Timeout: 60,
      Environment: { Variables: Match.objectLike({ EMBED_MODEL_ID: Match.anyValue() }) },
    });
  });

  it("keeps the MCP function role free of direct bucket access (data access is only via the assumed VaultDataRole)", () => {
    const json = template.toJSON();
    const resources = json.Resources as Record<string, any>;

    const mcpRoleLogicalId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("McpFunctionRole"),
    );
    const bucketLogicalId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::S3::Bucket" && id.startsWith("VaultBucket"),
    );
    expect(mcpRoleLogicalId).toBeDefined();
    expect(bucketLogicalId).toBeDefined();

    const policiesForMcpRole = Object.values(resources).filter((r: any) => {
      if (r.Type !== "AWS::IAM::Policy") return false;
      const roles = r.Properties?.Roles ?? [];
      return roles.some((ref: any) => ref?.Ref === mcpRoleLogicalId);
    });

    for (const policy of policiesForMcpRole) {
      const doc = JSON.stringify(policy.Properties.PolicyDocument);
      expect(doc.includes(bucketLogicalId as string)).toBe(false);
    }
  });

  it("scopes every data-resource ARN in the VaultDataRole policy to the caller's TenantID session tag", () => {
    const json = template.toJSON();
    const resources = json.Resources as Record<string, any>;

    const dataRoleLogicalId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("VaultDataRole"),
    );
    expect(dataRoleLogicalId).toBeDefined();

    const dataRolePolicies = Object.values(resources).filter((r: any) => {
      if (r.Type !== "AWS::IAM::Policy") return false;
      const roles = r.Properties?.Roles ?? [];
      return roles.some((ref: any) => ref?.Ref === dataRoleLogicalId);
    });
    expect(dataRolePolicies.length).toBeGreaterThan(0);

    const combined = JSON.stringify(dataRolePolicies.map((p: any) => p.Properties.PolicyDocument));
    // The literal IAM policy variable must survive CDK's string handling
    // (it is not a CDK token, so nothing should have tried to interpolate
    // it) and must appear once per data-resource statement: S3 object
    // access, S3 ListBucket condition, and the S3 Vectors index ARN.
    const occurrences = combined.split("${aws:PrincipalTag/TenantID}").length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(3);
  });

  it("lets the data role tag and abort the import/export zips it writes, on the tenant prefix only (import/export jobs)", () => {
    const json = template.toJSON();
    const resources = json.Resources as Record<string, any>;
    const dataRoleLogicalId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("VaultDataRole"),
    );
    const statements = Object.values(resources)
      .filter((r: any) => r.Type === "AWS::IAM::Policy" && (r.Properties?.Roles ?? []).some((ref: any) => ref?.Ref === dataRoleLogicalId))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[]);
    const objects = statements.find((st) => st.Sid === "TenantObjects");
    expect(objects).toBeDefined();
    const actions = [objects.Action].flat();
    // tagEphemeral (PutObjectTagging) and the export's tagged PutObject /
    // CreateMultipartUpload need s3:PutObjectTagging; lib-storage aborts a
    // failed export's multipart upload with s3:AbortMultipartUpload.
    expect(actions).toEqual(expect.arrayContaining(["s3:PutObjectTagging", "s3:AbortMultipartUpload"]));
    expect(JSON.stringify(objects.Resource)).toContain("/tenants/${aws:PrincipalTag/TenantID}/*");
  });

  it("creates a 512-dimension S3 Vectors index per tenant", () => {
    template.hasResourceProperties("AWS::S3Vectors::Index", {
      Dimension: 512,
      DataType: "float32",
      DistanceMetric: "cosine",
      IndexName: `t-${TENANT_IDS[0]}`,
    });
  });

  it("notifies on .md changes under tenants/ for both create and remove", () => {
    template.hasResourceProperties("Custom::S3BucketNotifications", {
      NotificationConfiguration: {
        QueueConfigurations: Match.arrayWith([
          Match.objectLike({
            Events: ["s3:ObjectCreated:*"],
            Filter: {
              Key: {
                FilterRules: Match.arrayWith([
                  Match.objectLike({ Name: "suffix", Value: ".md" }),
                  Match.objectLike({ Name: "prefix", Value: "tenants/" }),
                ]),
              },
            },
          }),
          Match.objectLike({
            Events: ["s3:ObjectRemoved:*"],
            Filter: {
              Key: {
                FilterRules: Match.arrayWith([
                  Match.objectLike({ Name: "suffix", Value: ".md" }),
                  Match.objectLike({ Name: "prefix", Value: "tenants/" }),
                ]),
              },
            },
          }),
        ]),
      },
    });
  });

  it("emits the outputs the ops scripts read", () => {
    template.hasOutput("VaultBucketName", {});
    template.hasOutput("WebBucketName", {});
    template.hasOutput("VectorBucketName", {});
    template.hasOutput("IndexQueueUrl", {});
    template.hasOutput("DistributionDomain", {});
    template.hasOutput("PublicUrl", {});
    template.hasOutput("McpFunctionUrl", {});
    template.hasOutput("OAuthFunctionUrl", {});
    template.hasOutput("WaitlistTableName", {});
  });

  it("gives the OAuth, MCP, and waitlist functions a Function URL with no auth", () => {
    template.resourceCountIs("AWS::Lambda::Url", 3);
    template.hasResourceProperties("AWS::Lambda::Url", { AuthType: "NONE" });
  });

  it("sizes the indexer queue visibility timeout as 6x the indexer's 300s timeout", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      VisibilityTimeout: 1800,
    });
  });

  it("creates four SQS queues (index + its DLQ, jobs + its DLQ)", () => {
    template.resourceCountIs("AWS::SQS::Queue", 4);
  });

  it("sizes the jobs queue visibility timeout at 16 minutes with a 2-receive DLQ redrive policy", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      VisibilityTimeout: 960,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 2 }),
    });
  });

  it("configures the jobs Lambda with 4 GB ephemeral storage and a 15-minute timeout", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Architectures: ["arm64"],
      MemorySize: 2048,
      Timeout: 900,
      EphemeralStorage: { Size: 4096 },
      Environment: {
        Variables: Match.objectLike({ TENANTS_TABLE: Match.anyValue(), DATA_ROLE_ARN: Match.anyValue() }),
      },
    });
  });

  it("gives the MCP function the jobs queue URL and lets it send messages", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Architectures: ["arm64"],
      Timeout: 60,
      Environment: { Variables: Match.objectLike({ JOBS_QUEUE_URL: Match.anyValue() }) },
    });

    const json = template.toJSON();
    const resources = json.Resources as Record<string, any>;
    const mcpRoleLogicalId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("McpFunctionRole"),
    );
    expect(mcpRoleLogicalId).toBeDefined();

    const policiesForMcpRole = Object.values(resources).filter((r: any) => {
      if (r.Type !== "AWS::IAM::Policy") return false;
      const roles = r.Properties?.Roles ?? [];
      return roles.some((ref: any) => ref?.Ref === mcpRoleLogicalId);
    });
    const combined = JSON.stringify(policiesForMcpRole.map((p: any) => p.Properties.PolicyDocument));
    expect(combined).toContain("sqs:SendMessage");
  });

  it("allows a browser to PUT a presigned import zip, or POST a presigned attachment upload, to the vault bucket via CORS", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      CorsConfiguration: {
        CorsRules: Match.arrayWith([
          Match.objectLike({
            AllowedMethods: ["PUT", "POST"],
            AllowedOrigins: [`https://${config.publicHost}`],
            ExposedHeaders: ["ETag"],
          }),
        ]),
      },
    });
  });

  it("expires ephemeral=true tagged objects (import/export zips) after 2 days, keeping the noncurrent-version rule", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: Match.objectLike({
        Rules: Match.arrayWith([
          Match.objectLike({
            TagFilters: [{ Key: "ephemeral", Value: "true" }],
            ExpirationInDays: 2,
          }),
        ]),
      }),
    });
    template.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: Match.objectLike({
        Rules: Match.arrayWith([
          Match.objectLike({
            NoncurrentVersionExpiration: { NoncurrentDays: 30 },
          }),
        ]),
      }),
    });
  });

  it("aborts incomplete multipart uploads after a day (backstop for a hard-killed export, which skips runExport's own cleanup)", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: Match.objectLike({
        Rules: Match.arrayWith([
          Match.objectLike({
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          }),
        ]),
      }),
    });
  });

  it("emits JobsQueueUrl", () => {
    template.hasOutput("JobsQueueUrl", {});
  });

  it("creates the waitlist table with TTL on `ttl` and RemovalPolicy.RETAIN", () => {
    template.hasResource("AWS::DynamoDB::GlobalTable", {
      DeletionPolicy: "Retain",
      UpdateReplacePolicy: "Retain",
      Properties: Match.objectLike({
        KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
        TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      }),
    });
  });

  it("gives the waitlist function read/write access to its table and SES send permissions", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Architectures: ["arm64"],
      Timeout: 10,
      MemorySize: 256,
      Environment: { Variables: Match.objectLike({ WAITLIST_TABLE: Match.anyValue() }) },
    });

    const json = template.toJSON();
    const resources = json.Resources as Record<string, any>;
    const waitlistRoleLogicalId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("WaitlistFunctionServiceRole"),
    );
    expect(waitlistRoleLogicalId).toBeDefined();

    const policiesForWaitlistRole = Object.values(resources).filter((r: any) => {
      if (r.Type !== "AWS::IAM::Policy") return false;
      const roles = r.Properties?.Roles ?? [];
      return roles.some((ref: any) => ref?.Ref === waitlistRoleLogicalId);
    });
    const combined = JSON.stringify(policiesForWaitlistRole.map((p: any) => p.Properties.PolicyDocument));
    expect(combined).toContain("ses:SendEmail");
    expect(combined).toContain("ses:SendRawEmail");
  });

  it("creates a retained TenantsTable (pk/sk, TTL) and hands it to the MCP function", () => {
    const tables = template.findResources("AWS::DynamoDB::GlobalTable", {
      Properties: {
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
        TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      },
      UpdateReplacePolicy: "Retain",
      DeletionPolicy: "Retain",
    });
    const tenantsTableIds = Object.keys(tables).filter((id) => id.startsWith("TenantsTable"));
    expect(tenantsTableIds).toHaveLength(1);

    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          TENANTS_TABLE: { Ref: tenantsTableIds[0] },
          EMBED_MODEL_ID: Match.anyValue(),
        }),
      },
    });
    template.hasOutput("TenantsTableName", {});
  });

  it("passes no CONTACT_EMAIL to any function when the deployment sets none", () => {
    // The vitest deployment sets no CONTACT_EMAIL, SUPPORT_EMAIL or REPO_URL
    // (lib/site.ts): the synth still succeeds and the OAuth pages omit the link.
    const functions = Object.values(template.findResources("AWS::Lambda::Function")) as any[];
    const oauth = functions.filter((f) => f.Properties?.Environment?.Variables?.SES_FROM_ADDRESS && f.Properties.Environment.Variables.OAUTH_TABLE);
    expect(oauth).toHaveLength(1);
    for (const f of functions) expect(f.Properties?.Environment?.Variables?.CONTACT_EMAIL).toBeUndefined();
  });

  it("grants the MCP role read access to the OAuthTable and wires OAUTH_TABLE into the MCP function's environment (list_clients)", () => {
    const tables = template.findResources("AWS::DynamoDB::GlobalTable", {
      Properties: {
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
        TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      },
    });
    const oauthTableIds = Object.keys(tables).filter((id) => id.startsWith("OAuthTable"));
    expect(oauthTableIds).toHaveLength(1);
    const oauthTableId = oauthTableIds[0];

    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          OAUTH_TABLE: { Ref: oauthTableId },
        }),
      },
    });

    const json = template.toJSON();
    const resources = json.Resources as Record<string, any>;
    const mcpRoleLogicalId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("McpFunctionRole"),
    );
    expect(mcpRoleLogicalId).toBeDefined();

    const policiesForMcpRole = Object.values(resources).filter((r: any) => {
      if (r.Type !== "AWS::IAM::Policy") return false;
      const roles = r.Properties?.Roles ?? [];
      return roles.some((ref: any) => ref?.Ref === mcpRoleLogicalId);
    });
    const statements = policiesForMcpRole.flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[]);
    const oauthTableStatements = statements.filter((s: any) => {
      const resourceRefs = JSON.stringify(s.Resource ?? "");
      return resourceRefs.includes(oauthTableId);
    });
    expect(oauthTableStatements.length).toBeGreaterThan(0);
    const actions = oauthTableStatements.flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    expect(actions).toEqual(expect.arrayContaining(["dynamodb:Scan", "dynamodb:GetItem"]));
  });

  it("tags every resource Project=obsidian-mcp and raises a tag-filtered monthly cost budget", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Tags: Match.arrayWith([{ Key: "Project", Value: "obsidian-mcp" }]),
    });
    template.resourceCountIs("AWS::Budgets::Budget", 1);
    template.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: {
        BudgetType: "COST",
        TimeUnit: "MONTHLY",
        BudgetLimit: { Amount: 50, Unit: "USD" },
        CostFilters: { TagKeyValue: ["user:Project$obsidian-mcp"] },
      },
      NotificationsWithSubscribers: [
        {
          Notification: { NotificationType: "ACTUAL", ComparisonOperator: "GREATER_THAN", Threshold: 80, ThresholdType: "PERCENTAGE" },
          Subscribers: [{ SubscriptionType: "EMAIL", Address: "owner@example.com" }],
        },
        {
          Notification: { NotificationType: "ACTUAL", ComparisonOperator: "GREATER_THAN", Threshold: 100, ThresholdType: "PERCENTAGE" },
          Subscribers: [{ SubscriptionType: "EMAIL", Address: "owner@example.com" }],
        },
      ],
    });
  });
});

describe("VaultDataRole trust policy", () => {
  it("allows sts:TagSession so callers can tag the session with TenantID", () => {
    const app = new App();
    const zone = route53.HostedZone.fromHostedZoneAttributes(app, "ImportedZone2", {
      hostedZoneId: "Z1234567890ABC",
      zoneName: "example.test",
    });
    const template = Template.fromStack(
      new ObsidianMcpStack(app, "TestStack2", { env: { account: "123456789012", region: "us-east-1" }, zone }),
    );
    const resources = template.toJSON().Resources as Record<string, any>;
    const roleId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("VaultDataRole"),
    )!;
    const statements = resources[roleId].Properties.AssumeRolePolicyDocument.Statement as any[];
    const actions = statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
    expect(actions).toContain("sts:TagSession");
    expect(actions).toContain("sts:AssumeRole");
  });

  it("trusts exactly the MCP, indexer and jobs function roles (the jobs role is the third)", () => {
    const app = new App();
    const zone = route53.HostedZone.fromHostedZoneAttributes(app, "ImportedZone3", {
      hostedZoneId: "Z1234567890ABC",
      zoneName: "example.test",
    });
    const template = Template.fromStack(
      new ObsidianMcpStack(app, "TestStack3", { env: { account: "123456789012", region: "us-east-1" }, zone }),
    );
    const resources = template.toJSON().Resources as Record<string, any>;
    const roleId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("VaultDataRole"),
    )!;
    const statements = resources[roleId].Properties.AssumeRolePolicyDocument.Statement as any[];
    // CompositePrincipal(mcpRole, indexerRole, jobsRole).withSessionTags()
    // emits one trust statement per principal; each statement's Principal
    // names one of the three function roles (via a {"Fn::GetAtt": [...,
    // "Arn"]} reference, not a literal ARN).
    expect(statements.length).toBe(3);
    const principalRoleIds = statements.map((s) => {
      const arnRef = s.Principal.AWS as { "Fn::GetAtt": [string, string] };
      return arnRef["Fn::GetAtt"][0];
    });
    expect(principalRoleIds.filter((id) => id.startsWith("McpFunctionRole"))).toHaveLength(1);
    expect(principalRoleIds.filter((id) => id.startsWith("IndexerFunctionRole"))).toHaveLength(1);
    expect(principalRoleIds.filter((id) => id.startsWith("JobsFunctionRole"))).toHaveLength(1);
  });
});

describe("owner nudge wiring (docs/adr/0013-owner-nudge.md)", () => {
  function synth(nudgeConfigParam?: string): Record<string, any> {
    const app = new App();
    const zone = route53.HostedZone.fromHostedZoneAttributes(app, "ImportedZone", {
      hostedZoneId: "Z1234567890ABC",
      zoneName: "example.com",
    });
    const stack = new ObsidianMcpStack(app, "NudgeTestStack", {
      env: { account: "123456789012", region: "us-east-1" },
      zone,
      ...(nudgeConfigParam !== undefined ? { nudgeConfigParam } : {}),
    });
    return Template.fromStack(stack).toJSON().Resources as Record<string, any>;
  }

  function indexerFunction(resources: Record<string, any>): any {
    const fn = Object.entries(resources).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && /^IndexerFunction[0-9A-F]{8}$/.test(id),
    );
    expect(fn).toBeDefined();
    return fn![1];
  }

  function indexerPolicies(resources: Record<string, any>): string {
    const roleId = Object.keys(resources).find(
      (id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith("IndexerFunctionRole"),
    );
    expect(roleId).toBeDefined();
    const policies = Object.values(resources).filter(
      (r: any) => r.Type === "AWS::IAM::Policy" && (r.Properties?.Roles ?? []).some((ref: any) => ref?.Ref === roleId),
    );
    return JSON.stringify(policies.map((p: any) => p.Properties.PolicyDocument));
  }

  it("is absent by default: no environment, no parameter grant, no send permission for the indexer", () => {
    expect(config.nudgeConfigParam).toBeUndefined();
    const resources = synth();
    const variables = indexerFunction(resources).Properties.Environment.Variables;
    expect(variables.NUDGE_CONFIG_PARAM).toBeUndefined();
    expect(variables.INDEX_QUEUE_URL).toBeUndefined();
    const policies = indexerPolicies(resources);
    expect(policies).not.toContain("ssm:GetParameter");
    expect(policies).not.toContain("sqs:SendMessage");
  });

  it("when a parameter is named, tells the indexer where to read it and grants exactly that parameter plus its own queue", () => {
    const resources = synth("/example-app/nudge");
    const variables = indexerFunction(resources).Properties.Environment.Variables;
    expect(variables.NUDGE_CONFIG_PARAM).toBe("/example-app/nudge");
    expect(variables.INDEX_QUEUE_URL).toEqual({ Ref: expect.stringMatching(/^IndexQueue[0-9A-F]{8}$/) });

    const policies = indexerPolicies(resources);
    expect(policies).toContain("ssm:GetParameter");
    expect(policies).toContain(":parameter/example-app/nudge");
    expect(policies).not.toContain(":parameter/*");
    expect(policies).toContain("sqs:SendMessage");
    // No new resources: same queues and tables as the default stack.
    const count = (type: string, r: Record<string, any>) => Object.values(r).filter((x: any) => x.Type === type).length;
    const base = synth();
    for (const type of ["AWS::SQS::Queue", "AWS::DynamoDB::GlobalTable", "AWS::Lambda::Function", "AWS::IAM::Role"]) {
      expect(count(type, resources)).toBe(count(type, base));
    }
  });

  it("rejects a parameter name that is not fully qualified", () => {
    expect(() => synth("nudge")).toThrow(/fully qualified/);
  });
});
