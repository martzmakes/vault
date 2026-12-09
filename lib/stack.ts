// The single CDK stack for Vault (the class and stack id keep the project's
// original name, ObsidianMcpStack: renaming them would replace every
// resource in a live deployment): vault bucket + indexing
// queue, per-tenant S3 Vectors indexes, DynamoDB tables, the tenant-scoped
// data role described in docs/security-multitenancy.md, three Lambda
// functions (OAuth, MCP, indexer) behind one CloudFront distribution, and
// the DNS + certificate for `config.publicHost`.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Size, Stack, type StackProps, Tags } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { type BundlingOptions, NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import { BucketDeployment, CacheControl, Source } from "aws-cdk-lib/aws-s3-deployment";
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
import * as s3vectors from "aws-cdk-lib/aws-s3vectors";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import { config, PROJECT_SLUG } from "./config.js";
import { TENANT_IDS } from "./tenants.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

export interface ObsidianMcpStackProps extends StackProps {
  /** Test seam: pass a pre-built zone to skip the `HostedZone.fromLookup`
   * AWS call (which requires real credentials and network access). */
  readonly zone?: route53.IHostedZone;
  /** Name of the SSM SecureString holding the owner-nudge relay settings
   * (docs/adr/0013-owner-nudge.md). Defaults to `config.nudgeConfigParam`;
   * when neither is set the indexer gets no nudge configuration or grants. */
  readonly nudgeConfigParam?: string;
}

export class ObsidianMcpStack extends Stack {
  constructor(scope: Construct, id: string, props: ObsidianMcpStackProps) {
    super(scope, id, props);

    const region = this.region;
    const account = this.account;

    // -----------------------------------------------------------------
    // Vault bucket + change-notification queue
    // -----------------------------------------------------------------
    const indexerTimeout = Duration.seconds(300);

    const indexDlq = new sqs.Queue(this, "IndexQueueDlq");

    const indexQueue = new sqs.Queue(this, "IndexQueue", {
      visibilityTimeout: Duration.seconds(indexerTimeout.toSeconds() * 6),
      deadLetterQueue: { queue: indexDlq, maxReceiveCount: 3 },
    });

    // Import/export jobs: the jobs Lambda runs a zip
    // import/export per message, up to its 15-minute timeout; the queue's
    // visibility timeout gives it enough room before a retry redelivers
    // the message. A job that fails twice dead-letters (the handler marks
    // the row `failed` on the first failure, so the UI never waits on a
    // dead job -- see src/jobs/handler.ts).
    const jobsDlq = new sqs.Queue(this, "JobsQueueDlq");

    const jobsQueue = new sqs.Queue(this, "JobsQueue", {
      visibilityTimeout: Duration.minutes(16),
      deadLetterQueue: { queue: jobsDlq, maxReceiveCount: 2 },
    });

    const vaultBucket = new s3.Bucket(this, "VaultBucket", {
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      eventBridgeEnabled: false,
      // CORS lets the browser PUT a zip straight to a presigned `imports/`
      // URL (import_begin); the lifecycle rule expires `imports/`
      // and `exports/` zips the jobs Lambda tags `ephemeral=true` after 2
      // days (see docs/specs/2026-10-03-m3b-import-export-design.md
      // section 2). The noncurrent-version rule predates the jobs and is
      // unrelated (it prunes old versions of regular vault notes). POST is
      // for an attachment's presigned POST upload (attachments spec
      // section 3: begin_attachment_upload / the web app's upload button).
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.POST],
          allowedOrigins: [`https://${config.publicHost}`],
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [
        { noncurrentVersionExpiration: Duration.days(30) },
        { tagFilters: { ephemeral: "true" }, expiration: Duration.days(2) },
        // Defense in depth for the jobs Lambda's export multipart upload
        // (src/jobs/handler.ts's runExport, @aws-sdk/lib-storage): the
        // handler aborts it on an application-level failure, but a hard
        // Lambda timeout or OOM kill skips that cleanup entirely, and an
        // incomplete multipart upload's parts are never tagged
        // `ephemeral=true` (that tag only ever lands on a *completed*
        // object), so the tag-filtered rule above can't catch them. This
        // rule is the backstop: abort any multipart upload still
        // incomplete after a day, regardless of why.
        { abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    });

    vaultBucket.addEventNotification(s3.EventType.OBJECT_CREATED, new s3n.SqsDestination(indexQueue), {
      prefix: "tenants/",
      suffix: ".md",
    });
    vaultBucket.addEventNotification(s3.EventType.OBJECT_REMOVED, new s3n.SqsDestination(indexQueue), {
      prefix: "tenants/",
      suffix: ".md",
    });

    // -----------------------------------------------------------------
    // S3 Vectors: one bucket, one index per tenant
    // -----------------------------------------------------------------
    const vectorBucketName = `${PROJECT_SLUG}-vectors-${account}`;
    const vectorBucket = new s3vectors.CfnVectorBucket(this, "VectorBucket", {
      vectorBucketName,
    });

    for (const tenantId of TENANT_IDS) {
      const index = new s3vectors.CfnIndex(this, `VectorIndex-${tenantId}`, {
        vectorBucketName,
        indexName: `t-${tenantId}`,
        dataType: "float32",
        dimension: config.embedDimensions,
        distanceMetric: "cosine",
        metadataConfiguration: { nonFilterableMetadataKeys: ["excerpt"] },
      });
      index.addResourceDependency(vectorBucket);
    }

    // -----------------------------------------------------------------
    // DynamoDB tables
    // -----------------------------------------------------------------
    const oauthTable = new dynamodb.TableV2(this, "OAuthTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: "ttl",
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const subscriptionsTable = new dynamodb.TableV2(this, "SubscriptionsTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: "ttl",
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Waitlist signups: single-key table (`WAITLIST#<email>` rows, plus
    // short-lived `RATE#<ipHash>#<hourBucket>` rate-limit counters — see
    // src/waitlist/handler.ts). RETAIN, unlike every other table here: this
    // one holds real signups, not regenerable state, and must survive a
    // stack update or `cdk destroy` (see docs/deploy.md §5c).
    const waitlistTable = new dynamodb.TableV2(this, "WaitlistTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: "ttl",
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Tenant registry + metering: `TENANT#<id>` / `META` rows (plan,
    // unmetered, overrides), `USAGE#<yyyy-mm>` atomic counters and short-lived
    // `RATE#<client>#<window>` rows (TTL). RETAIN: plan assignments and usage
    // history are not regenerable. See src/aws/tenants-store.ts.
    const tenantsTable = new dynamodb.TableV2(this, "TenantsTable", {
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: "ttl",
      billing: dynamodb.Billing.onDemand(),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // -----------------------------------------------------------------
    // JWT secret: created out of band (see scripts/), referenced here
    // only so the OAuth + MCP roles can be granted read access.
    // -----------------------------------------------------------------
    const jwtSecret = ssm.StringParameter.fromSecureStringParameterAttributes(this, "JwtSecret", {
      parameterName: config.jwtSecretName,
    });

    // -----------------------------------------------------------------
    // Function execution roles, created up front so the data role's
    // trust policy can name them directly instead of trusting the whole
    // account (see docs/security-multitenancy.md).
    // -----------------------------------------------------------------
    const basicExecutionPolicy = iam.ManagedPolicy.fromAwsManagedPolicyName(
      "service-role/AWSLambdaBasicExecutionRole",
    );

    const oauthRole = new iam.Role(this, "OAuthFunctionRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [basicExecutionPolicy],
    });

    const mcpRole = new iam.Role(this, "McpFunctionRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [basicExecutionPolicy],
    });

    const indexerRole = new iam.Role(this, "IndexerFunctionRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [basicExecutionPolicy],
    });

    // Import/export jobs: the jobs Lambda (src/jobs/handler.ts) assumes the data role
    // like the MCP and indexer functions do, to read/write a tenant's vault
    // objects while unpacking an import or packing an export.
    const jobsRole = new iam.Role(this, "JobsFunctionRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [basicExecutionPolicy],
    });

    // -----------------------------------------------------------------
    // Data role: assumed by the MCP, indexer and jobs functions, session-
    // tagged with TenantID, scoped to that tenant's S3 prefix and vector
    // index.
    // -----------------------------------------------------------------
    const bedrockModelArns = [`arn:aws:bedrock:${region}::foundation-model/${config.embedModelId}`];

    const dataRole = new iam.Role(this, "VaultDataRole", {
      assumedBy: new iam.CompositePrincipal(mcpRole, indexerRole, jobsRole).withSessionTags(),
    });

    dataRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "TenantObjects",
        // PutObjectTagging: the jobs Lambda tags import/export zips
        // `ephemeral=true` (tagEphemeral, and the export's tagged
        // PutObject/CreateMultipartUpload) for the lifecycle rule below.
        // AbortMultipartUpload: lib-storage aborts a failed export upload.
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:PutObjectTagging", "s3:AbortMultipartUpload"],
        resources: [`arn:aws:s3:::${vaultBucket.bucketName}/tenants/\${aws:PrincipalTag/TenantID}/*`],
      }),
    );
    dataRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "TenantListBucket",
        actions: ["s3:ListBucket"],
        resources: [vaultBucket.bucketArn],
        conditions: {
          StringLike: { "s3:prefix": "tenants/${aws:PrincipalTag/TenantID}/*" },
        },
      }),
    );
    dataRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "TenantVectors",
        actions: [
          "s3vectors:QueryVectors",
          "s3vectors:GetVectors",
          "s3vectors:PutVectors",
          "s3vectors:DeleteVectors",
          "s3vectors:ListVectors",
        ],
        resources: [
          `arn:aws:s3vectors:${region}:${account}:bucket/${vectorBucketName}/index/t-\${aws:PrincipalTag/TenantID}`,
        ],
      }),
    );
    dataRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: "BedrockInvoke",
        actions: ["bedrock:InvokeModel"],
        resources: bedrockModelArns,
      }),
    );

    // Let the MCP + indexer + jobs functions assume the data role and tag
    // their session with the tenant id they resolved from the verified
    // token (jobs: the tenantId carried on the JobsQueue message).
    for (const role of [mcpRole, indexerRole, jobsRole]) {
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ["sts:AssumeRole", "sts:TagSession"],
          resources: [dataRole.roleArn],
        }),
      );
    }

    // -----------------------------------------------------------------
    // Direct role grants: the functions' own credentials (not the
    // assumed data role) for the SSM secret, their DynamoDB tables, SES,
    // and Bedrock (embedTexts in src/aws/bedrock.ts runs under the
    // function's own identity, not the tenant-scoped session).
    // -----------------------------------------------------------------
    jwtSecret.grantRead(oauthRole);
    jwtSecret.grantRead(mcpRole);

    oauthTable.grantReadWriteData(oauthRole);
    // list_clients (src/aws/oauth-clients.ts) reads REFRESH#/CLIENT# rows to
    // report which AI clients hold a sign-in; it never writes this table.
    oauthTable.grantReadData(mcpRole);
    subscriptionsTable.grantReadWriteData(mcpRole);
    subscriptionsTable.grantReadWriteData(indexerRole);
    tenantsTable.grantReadWriteData(mcpRole);
    // Jobs Lambda: reads the JOB# row's entitlements lookup (getTenant) and
    // writes status/counts (updateJob) directly under its own identity, not
    // the assumed data role (see src/jobs/handler.ts, src/aws/tenants-store.ts).
    tenantsTable.grantReadWriteData(jobsRole);

    oauthRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: ["*"],
      }),
    );

    for (const role of [mcpRole, indexerRole]) {
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ["bedrock:InvokeModel"],
          resources: bedrockModelArns,
        }),
      );
    }

    // -----------------------------------------------------------------
    // Lambda functions
    // -----------------------------------------------------------------
    const commonBundling: BundlingOptions = {
      format: OutputFormat.ESM,
      mainFields: ["module", "main"],
      target: "node22",
      banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
      minify: true,
      sourceMap: false,
      externalModules: [],
      // lib/tenants.ts reads process.env.TENANTS; inlining it here gives every
      // function the tenant list this stack was synthesized with.
      define: { "process.env.TENANTS": JSON.stringify(config.tenants) },
    };

    const oauthLogs = new logs.LogGroup(this, "OAuthFunctionLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const oauthFn = new NodejsFunction(this, "OAuthFunction", {
      entry: path.join(rootDir, "src/oauth/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: Duration.seconds(15),
      role: oauthRole,
      logGroup: oauthLogs,
      bundling: commonBundling,
      environment: {
        PUBLIC_HOST: config.publicHost,
        JWT_SECRET_NAME: config.jwtSecretName,
        OAUTH_TABLE: oauthTable.tableName,
        SES_FROM_ADDRESS: config.sesFromAddress,
        ALLOWED_EMAILS: config.allowedEmails,
      },
    });
    // The sign-in pages' "Request access" link (src/oauth/pages.ts). Optional:
    // unset leaves the variable, and the link, out.
    if (config.site.contactEmail) oauthFn.addEnvironment("CONTACT_EMAIL", config.site.contactEmail);

    const mcpLogs = new logs.LogGroup(this, "McpFunctionLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const mcpFn = new NodejsFunction(this, "McpFunction", {
      entry: path.join(rootDir, "src/mcp/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      // Matches the CloudFront origin read timeout below: a longer Lambda
      // timeout would only let the function keep running (and billing)
      // after CloudFront has already returned a 504 to the client.
      timeout: Duration.seconds(60),
      role: mcpRole,
      logGroup: mcpLogs,
      bundling: commonBundling,
      environment: {
        PUBLIC_HOST: config.publicHost,
        JWT_SECRET_NAME: config.jwtSecretName,
        ALLOWED_EMAILS: config.allowedEmails,
        BUCKET: vaultBucket.bucketName,
        VECTOR_BUCKET: vectorBucketName,
        DATA_ROLE_ARN: dataRole.roleArn,
        SUBSCRIPTIONS_TABLE: subscriptionsTable.tableName,
        TENANTS_TABLE: tenantsTable.tableName,
        OAUTH_TABLE: oauthTable.tableName,
        EMBED_MODEL_ID: config.embedModelId,
        EMBED_DIMENSIONS: String(config.embedDimensions),
        JOBS_QUEUE_URL: jobsQueue.queueUrl,
      },
    });
    jobsQueue.grantSendMessages(mcpRole);

    const indexerLogs = new logs.LogGroup(this, "IndexerFunctionLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const indexerFn = new NodejsFunction(this, "IndexerFunction", {
      entry: path.join(rootDir, "src/indexer/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: indexerTimeout,
      role: indexerRole,
      logGroup: indexerLogs,
      bundling: commonBundling,
      environment: {
        BUCKET: vaultBucket.bucketName,
        VECTOR_BUCKET: vectorBucketName,
        DATA_ROLE_ARN: dataRole.roleArn,
        SUBSCRIPTIONS_TABLE: subscriptionsTable.tableName,
        EMBED_MODEL_ID: config.embedModelId,
        EMBED_DIMENSIONS: String(config.embedDimensions),
      },
    });

    // Owner nudge, opt-in (docs/adr/0013-owner-nudge.md). The indexer reads
    // the relay settings from the named SecureString, keeps its per-tenant
    // window in the subscriptions table it can already write, and queues one
    // delayed follow-up per burst on its own index queue.
    const nudgeConfigParam = props.nudgeConfigParam ?? config.nudgeConfigParam;
    if (nudgeConfigParam) {
      if (!nudgeConfigParam.startsWith("/")) {
        throw new Error("NUDGE_CONFIG_PARAM must be a fully qualified SSM parameter name starting with '/'");
      }
      ssm.StringParameter.fromSecureStringParameterAttributes(this, "NudgeConfig", {
        parameterName: nudgeConfigParam,
      }).grantRead(indexerRole);
      indexQueue.grantSendMessages(indexerRole);
      indexerFn.addEnvironment("NUDGE_CONFIG_PARAM", nudgeConfigParam);
      indexerFn.addEnvironment("INDEX_QUEUE_URL", indexQueue.queueUrl);
    }

    indexerFn.addEventSource(
      new SqsEventSource(indexQueue, {
        batchSize: 5,
        reportBatchItemFailures: true,
        maxConcurrency: 2,
      }),
    );

    // Import/export jobs: unpacks an import zip or packs an export zip in the
    // background (src/jobs/handler.ts). 4 GB ephemeral storage and a
    // 15-minute timeout cover the 2 GB zip cap (MAX_ZIP_BYTES); batchSize 1
    // isolates one job per invocation so a slow job never blocks another
    // tenant's.
    const jobsLogs = new logs.LogGroup(this, "JobsFunctionLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const jobsFn = new NodejsFunction(this, "JobsFunction", {
      entry: path.join(rootDir, "src/jobs/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 2048,
      timeout: Duration.minutes(15),
      ephemeralStorageSize: Size.gibibytes(4),
      role: jobsRole,
      logGroup: jobsLogs,
      bundling: commonBundling,
      environment: {
        BUCKET: vaultBucket.bucketName,
        DATA_ROLE_ARN: dataRole.roleArn,
        TENANTS_TABLE: tenantsTable.tableName,
        PUBLIC_HOST: config.publicHost,
      },
    });

    jobsFn.addEventSource(
      new SqsEventSource(jobsQueue, {
        batchSize: 1,
        reportBatchItemFailures: true,
        maxConcurrency: 2,
      }),
    );

    // Waitlist signup endpoint, served at `/api/*` (see the CloudFront
    // behaviour below). No tenant-scoped data access, so (unlike oauth/mcp/
    // indexer) it gets CDK's default auto-generated execution role rather
    // than one of the up-front roles the data role's trust policy names.
    const waitlistLogs = new logs.LogGroup(this, "WaitlistFunctionLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const waitlistFn = new NodejsFunction(this, "WaitlistFunction", {
      entry: path.join(rootDir, "src/waitlist/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(10),
      logGroup: waitlistLogs,
      bundling: commonBundling,
      environment: {
        WAITLIST_TABLE: waitlistTable.tableName,
        SES_FROM_ADDRESS: config.sesFromAddress,
        PUBLIC_HOST: config.publicHost,
      },
    });
    waitlistTable.grantReadWriteData(waitlistFn);
    waitlistFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendEmail", "ses:SendRawEmail"],
        resources: ["*"],
      }),
    );

    const oauthFnUrl = oauthFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    const mcpFnUrl = mcpFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    const waitlistFnUrl = waitlistFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    // -----------------------------------------------------------------
    // CloudFront + DNS
    // -----------------------------------------------------------------
    const zone =
      props.zone ?? route53.HostedZone.fromLookup(this, "Zone", { domainName: config.parentZoneName });

    const certificate = new acm.Certificate(this, "Cert", {
      domainName: config.publicHost,
      validation: acm.CertificateValidation.fromDns(zone),
    });

    // -----------------------------------------------------------------
    // Static web app: landing page + SPA, served from a private S3 bucket
    // behind CloudFront via an origin access control. A CloudFront
    // Function rewrites the site root and the SPA shell root to their
    // index.html objects so a client-side router boots on a fresh load
    // (see lib/cloudfront/spa-rewrite.js). `/oauth/*`, `/.well-known/*`
    // and `/mcp*` keep their existing Lambda Function URL origins below.
    // -----------------------------------------------------------------
    const webBucket = new s3.Bucket(this, "WebBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const webOrigin = origins.S3BucketOrigin.withOriginAccessControl(webBucket);

    const spaRewrite = new cloudfront.Function(this, "SpaRewrite", {
      code: cloudfront.FunctionCode.fromFile({
        filePath: path.join(rootDir, "lib/cloudfront/spa-rewrite.js"),
      }),
      runtime: cloudfront.FunctionRuntime.JS_2_0,
    });

    const webBehavior: cloudfront.BehaviorOptions = {
      origin: webOrigin,
      cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
      functionAssociations: [
        { function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
      ],
    };

    // CloudFront's origin read timeout defaults to 30 s; 60 s is the maximum
    // without a service-quota increase. It bounds every request, including
    // events/subscribe (see ADR 0003).
    const originReadTimeout = Duration.seconds(60);
    const oauthOrigin = new origins.FunctionUrlOrigin(oauthFnUrl, { readTimeout: originReadTimeout });
    const mcpOrigin = new origins.FunctionUrlOrigin(mcpFnUrl, { readTimeout: originReadTimeout });
    const waitlistOrigin = new origins.FunctionUrlOrigin(waitlistFnUrl, { readTimeout: originReadTimeout });

    // Lambda Function URLs rename WWW-Authenticate to
    // x-amzn-remapped-www-authenticate on the way out. MCP clients discover the
    // authorization server from that header on a 401, so restore it at the
    // edge. This has to be Lambda@Edge on origin-response: CloudFront Functions
    // are not invoked on viewer-response for status codes of 400 and above.
    // The handler lives in lib/edge/ (CommonJS) so it can be unit tested.
    const restoreAuthHeader = new cloudfront.experimental.EdgeFunction(this, "RestoreWwwAuthenticate", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "restore-www-authenticate.handler",
      code: lambda.Code.fromAsset(path.join(rootDir, "lib/edge")),
    });

    const edgeBehaviorDefaults = {
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      edgeLambdas: [
        {
          functionVersion: restoreAuthHeader.currentVersion,
          eventType: cloudfront.LambdaEdgeEventType.ORIGIN_RESPONSE,
        },
      ],
    };

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      domainNames: [config.publicHost],
      certificate,
      // The web bucket (landing page) is the default behavior; the SPA at
      // /app/* shares it. /oauth/*, /.well-known/* and /mcp* keep the
      // Lambda Function URL origins and the Lambda@Edge header fix-up.
      defaultBehavior: webBehavior,
      additionalBehaviors: {
        "/app/*": webBehavior,
        "/mcp*": { origin: mcpOrigin, ...edgeBehaviorDefaults },
        "/oauth/*": { origin: oauthOrigin, ...edgeBehaviorDefaults },
        "/.well-known/*": { origin: oauthOrigin, ...edgeBehaviorDefaults },
        // The waitlist endpoint needs none of the OAuth/MCP Lambda@Edge
        // header fix-up (I7's WWW-Authenticate rewrite doesn't apply here),
        // so it gets a plain CloudFront behaviour instead of
        // edgeBehaviorDefaults: caching disabled, every viewer header/method
        // forwarded, HTTPS enforced.
        "/api/*": {
          origin: waitlistOrigin,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        },
      },
    });

    new route53.ARecord(this, "AliasRecordA", {
      zone,
      recordName: config.publicHost,
      target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
    });
    new route53.AaaaRecord(this, "AliasRecordAAAA", {
      zone,
      recordName: config.publicHost,
      target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution)),
    });

    // -----------------------------------------------------------------
    // Static web app assets: two BucketDeployments from the same
    // `dist/web` build (see scripts/build-web.ts, run by `bin/app.ts`
    // before the stack is constructed) so hashed assets get a long-lived
    // immutable Cache-Control and everything else (index.html, the CIMD
    // JSON, favicons) gets no-cache. Both set `prune: false` so neither
    // deployment deletes the objects the other one owns; only the
    // no-cache deployment invalidates the distribution, since a change to
    // index.html is the only kind of change a repeat deploy needs to push
    // past the edge cache immediately (hashed filenames already bust
    // caches for everything else).
    // -----------------------------------------------------------------
    const webAssetsSource = Source.asset(path.join(rootDir, "dist/web"));

    new BucketDeployment(this, "WebAssetsImmutable", {
      sources: [webAssetsSource],
      destinationBucket: webBucket,
      exclude: ["*"],
      include: ["app/assets/*", "assets/*"],
      cacheControl: [CacheControl.fromString("public, max-age=31536000, immutable")],
      prune: false,
    });

    new BucketDeployment(this, "WebAssetsFresh", {
      sources: [webAssetsSource],
      destinationBucket: webBucket,
      exclude: ["app/assets/*", "assets/*"],
      cacheControl: [CacheControl.fromString("no-cache")],
      prune: false,
      distribution,
      distributionPaths: ["/*"],
    });

    // -----------------------------------------------------------------
    // Outputs
    // -----------------------------------------------------------------
    new CfnOutput(this, "DistributionDomain", { value: distribution.distributionDomainName });
    new CfnOutput(this, "PublicUrl", { value: `https://${config.publicHost}` });
    new CfnOutput(this, "McpFunctionUrl", { value: mcpFnUrl.url });
    new CfnOutput(this, "OAuthFunctionUrl", { value: oauthFnUrl.url });
    new CfnOutput(this, "VaultBucketName", { value: vaultBucket.bucketName });
    new CfnOutput(this, "WebBucketName", { value: webBucket.bucketName });
    new CfnOutput(this, "VectorBucketName", { value: vectorBucketName });
    new CfnOutput(this, "IndexQueueUrl", { value: indexQueue.queueUrl });
    new CfnOutput(this, "JobsQueueUrl", { value: jobsQueue.queueUrl });
    new CfnOutput(this, "WaitlistTableName", { value: waitlistTable.tableName });
    new CfnOutput(this, "TenantsTableName", { value: tenantsTable.tableName });

    // -----------------------------------------------------------------
    // Cost guard: tag everything, then budget on the tag. The `Project`
    // cost-allocation tag must be activated once in the Billing console
    // (docs/deploy.md); until then the budget reports $0 actual spend.
    // -----------------------------------------------------------------
    Tags.of(this).add("Project", PROJECT_SLUG);
    new budgets.CfnBudget(this, "MonthlyCostBudget", {
      budget: {
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: config.monthlyBudgetUsd, unit: "USD" },
        costFilters: { TagKeyValue: [`user:Project$${PROJECT_SLUG}`] },
      },
      notificationsWithSubscribers: [80, 100].map((threshold) => ({
        notification: {
          notificationType: "ACTUAL",
          comparisonOperator: "GREATER_THAN",
          threshold,
          thresholdType: "PERCENTAGE",
        },
        subscribers: [{ subscriptionType: "EMAIL", address: config.budgetAlertEmail }],
      })),
    });
  }
}
