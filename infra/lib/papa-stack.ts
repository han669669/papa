import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ArnFormat, CfnOutput, CfnResource, Duration, Names, RemovalPolicy, Stack, Tags, type StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecrAssets from "aws-cdk-lib/aws-ecr-assets";
import * as events from "aws-cdk-lib/aws-events";
import * as eventTargets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaEvents from "aws-cdk-lib/aws-lambda-event-sources";
import * as lambdaNode from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as opensearchserverless from "aws-cdk-lib/aws-opensearchserverless";
import * as rds from "aws-cdk-lib/aws-rds";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as route53Targets from "aws-cdk-lib/aws-route53-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ses from "aws-cdk-lib/aws-ses";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as snsSubscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import * as sfnTasks from "aws-cdk-lib/aws-stepfunctions-tasks";
import * as cr from "aws-cdk-lib/custom-resources";
import * as triggers from "aws-cdk-lib/triggers";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import type { Construct } from "constructs";
import { ALARM_EMAIL_PARAMETER, contactTableName } from "./github-deploy-stack.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

// Cognito accepts partial settings. Colours are RGBA hex without a leading #.
// https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-cognito-managedloginbranding.html
function managedLoginStyle() {
  const ink = "191b19ff";
  const black = "0b0c0bff";
  const accent = "1f7a7eff";
  const white = "ffffffff";
  const wordmark = readFileSync(path.join(REPO_ROOT, "brand/wordmark/papa-wordmark-ink-transparent.svg"));
  return {
    useCognitoProvidedValues: false,
    assets: [{ category: "FORM_LOGO", colorMode: "LIGHT", extension: "SVG", bytes: wordmark.toString("base64") }],
    settings: {
      categories: { global: { colorSchemeMode: "LIGHT" } },
      componentClasses: {
        focusState: { lightMode: { borderColor: accent } },
        inputLabel: { lightMode: { textColor: ink } },
        link: { lightMode: { defaults: { textColor: accent }, hover: { textColor: black } } },
        optionControls: { lightMode: { selected: { backgroundColor: accent, foregroundColor: white } } },
      },
      components: {
        pageBackground: { image: { enabled: false }, lightMode: { color: "fbfaf7ff" } },
        pageText: { lightMode: { bodyColor: ink, descriptionColor: ink, headingColor: black } },
        form: {
          lightMode: { backgroundColor: white, borderColor: "e6e3dbff" },
          logo: { enabled: true, formInclusion: "IN", location: "CENTER", position: "TOP" },
        },
        primaryButton: {
          lightMode: {
            defaults: { backgroundColor: ink, textColor: white },
            hover: { backgroundColor: black, textColor: white },
            active: { backgroundColor: black, textColor: white },
          },
        },
        secondaryButton: {
          lightMode: {
            defaults: { backgroundColor: white, borderColor: accent, textColor: accent },
            hover: { backgroundColor: "fbfaf7ff", borderColor: ink, textColor: ink },
            active: { backgroundColor: "e6e3dbff", borderColor: ink, textColor: ink },
          },
        },
      },
    },
  };
}

/**
 * The AI apps that may register themselves, each by the exact link of its own client document.
 * Add a link only after a script proves it against Cognito with the app's own document: sign-in with code + PKCE,
 * a token for the connector address with the link as its client, and a refresh. Proof inside the app itself comes
 * after (docs/progress.md); a listed app still reaches nothing until an Owner connects it.
 * No wildcard: a wide pattern accepts apps nobody checked.
 * This is the older path, straight to Cognito. It stays until one real app has connected through the sign-in layer (MCP_APPS).
 */
const MCP_CLIENT_LINKS = [
  "https://claude.ai/oauth/claude-code-client-metadata",
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://vscode.dev/oauth/client-metadata.json",
  "https://insiders.vscode.dev/oauth/client-metadata.json",
];

/**
 * The AI apps that may sign in through Papa.'s sign-in layer (services/api/src/auth/oauth.ts), each by the exact
 * link of its own client document. Each gets a client of its own in the user pool, so a token says which app it is
 * and an Owner connects each app apart. The layer reads the app's return addresses from its document at the link.
 * Add an app only when its document is public at a fixed link. No wildcard, and no open registration.
 */
const MCP_APPS = (apiPublicUrl: string) => [
  { id: "ClaudeCode", link: "https://claude.ai/oauth/claude-code-client-metadata" },
  { id: "Claude", link: "https://claude.ai/oauth/mcp-oauth-client-metadata" },
  { id: "VsCode", link: "https://vscode.dev/oauth/client-metadata.json" },
  { id: "VsCodeInsiders", link: "https://insiders.vscode.dev/oauth/client-metadata.json" },
  { id: "ChatGpt", link: "https://chatgpt.com/oauth/client.json" },
  { id: "Codex", link: "https://chatgpt.com/oauth/codex/client.json" },
  { id: "GrokBot", link: "https://cursor.com/oauth/mcp-client.json" },
  { id: "MetaMuse", link: `${apiPublicUrl}/oauth/clients/muse.json` },
  { id: "Devin", link: "https://api.devin.ai/mcp/oauth/client-metadata.json" },
];

export interface PapaStackProps extends StackProps {
  stage: "dev" | "prod";
  enableOpenSearch?: boolean;
  /** Custom domain binding. Omit to serve from the CloudFront default domains only. */
  domain?: PapaDomainProps;
  /** The verified Amazon SES domain and the address that invite emails come from. Omit to send no mail. */
  mail?: { domain: string; fromAddress: string };
  /**
   * False closes sign-up: only the operator makes an account, and an invite cannot be taken by a new person.
   * Production is closed until launch.
   */
  signUpOpen?: boolean;
}

export interface PapaDomainProps {
  hostedZone: route53.IHostedZone;
  /** Id of the ACM certificate in us-east-1 covering the apex, www and app hosts. */
  certificateId: string;
  /** Marketing host, for example `heypapa.pro`. `www.` redirects to it. */
  apexHost: string;
  /** Workspace host, for example `app.heypapa.pro`. */
  appHost: string;
  /** API and MCP connector host, for example `api.heypapa.pro`. */
  apiHost?: string;
  /** Id of the regional ACM certificate in the stack Region covering `apiHost`. */
  apiCertificateId?: string;
  /** Cognito sign-in host, for example `auth.heypapa.pro`. */
  authHost?: string;
  /** Id of the ACM certificate in us-east-1 covering `authHost`. */
  authCertificateId?: string;
}

export class PapaStack extends Stack {
  constructor(scope: Construct, id: string, props: PapaStackProps) {
    super(scope, id, props);

    const isProd = props.stage === "prod";
    Tags.of(this).add("papa:stack", id);
    const removalPolicy = isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const logRetention = isProd ? logs.RetentionDays.THREE_MONTHS : logs.RetentionDays.ONE_MONTH;

    // 1. Customer-managed KMS key for S3 media SSE-KMS and BYOK envelope encryption.
    const dataKey = new kms.Key(this, "DataKey", {
      description: `Papa (${props.stage}) KMS key for S3 media and BYOK envelope encryption`,
      enableKeyRotation: true,
      removalPolicy,
    });
    dataKey.addAlias(`alias/papa-${props.stage}-data`);

    // 2. Private S3 bucket for opaque-key customer media (SSE-KMS).
    const mediaBucket = new s3.Bucket(this, "MediaBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: dataKey,
      bucketKeyEnabled: true,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: isProd,
      lifecycleRules: isProd
        ? [
            {
              noncurrentVersionExpiration: Duration.days(7),
              expiredObjectDeleteMarker: true,
            },
          ]
        : undefined,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: ["*"],
          allowedHeaders: ["content-type", "x-amz-server-side-encryption", "x-amz-server-side-encryption-aws-kms-key-id"],
          maxAge: 3000,
        },
      ],
      removalPolicy,
      autoDeleteObjects: !isProd,
    });

    // 3 & 4. Aurora PostgreSQL 17.11 Serverless v2 with RDS Data API.
    // On AWS Free plan (`dev`), Aurora requires `withExpressConfiguration: true` (which provisions its own writer).
    // In `prod`, we use a full VPC-isolated DatabaseCluster with custom KMS encryption and deletion protection.
    let dbClusterArn: string;
    let dbSecretArn: string;
    let grantDataApi: (grantee: iam.IGrantable) => void;
    let iamDb: { endpoint: string; resourceId: string };
    let prodDb: rds.DatabaseCluster | undefined;

    if (!isProd) {
      // CloudFormation's AWS::RDS::DBCluster handler returns RDS 500 with WithExpressConfiguration in ap-southeast-2,
      // while the RDS CreateDBCluster API succeeds in ~15s on AWS Free plan. Manage it declaratively via AwsCustomResource.
      const clusterId = `papa-${props.stage}-db`;
      const expressCluster = new cr.AwsCustomResource(this, "Database", {
        onCreate: {
          service: "RDS",
          action: "createDBCluster",
          parameters: {
            DBClusterIdentifier: clusterId,
            Engine: "aurora-postgresql",
            WithExpressConfiguration: true,
          },
          physicalResourceId: cr.PhysicalResourceId.fromResponse("DBCluster.DBClusterArn"),
          outputPaths: [
            "DBCluster.DBClusterArn",
            "DBCluster.DbClusterResourceId",
            "DBCluster.Endpoint",
          ],
        },
        onDelete: {
          service: "RDS",
          action: "deleteDBCluster",
          parameters: {
            DBClusterIdentifier: clusterId,
            SkipFinalSnapshot: true,
          },
          ignoreErrorCodesMatching: "DBClusterNotFoundFault",
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            actions: [
              "rds:CreateDBCluster",
              "rds:CreateDBInstance",
              "rds:DeleteDBCluster",
              "rds:DeleteDBInstance",
              "rds:DescribeDBClusters",
              "rds:EnableInternetAccessGateway",
              "ec2:DescribeAvailabilityZones",
              "iam:CreateServiceLinkedRole",
            ],
            resources: ["*"],
          }),
        ]),
      });

      // Delete the Express-provisioned writer instance first on stack teardown so cluster deletion succeeds cleanly.
      const writerCleanup = new cr.AwsCustomResource(this, "DatabaseWriterCleanup", {
        onCreate: {
          service: "RDS",
          action: "describeDBClusters",
          parameters: { DBClusterIdentifier: clusterId },
          physicalResourceId: cr.PhysicalResourceId.of(`${clusterId}-writer-cleanup`),
          outputPaths: ["DBClusters.0.DBClusterIdentifier"],
        },
        onDelete: {
          service: "RDS",
          action: "deleteDBInstance",
          parameters: {
            DBInstanceIdentifier: `${clusterId}-instance-1`,
            SkipFinalSnapshot: true,
          },
          ignoreErrorCodesMatching: "DBInstanceNotFound|InvalidDBInstanceState",
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            actions: ["rds:DescribeDBClusters", "rds:DeleteDBInstance"],
            resources: ["*"],
          }),
        ]),
      });
      writerCleanup.node.addDependency(expressCluster);
      // The "Database" resource was made before these fields were read, so its stored answer does not hold them.
      // A read-only lookup gives them fresh on each deploy.
      const clusterLookup = new cr.AwsCustomResource(this, "DatabaseLookup", {
        onUpdate: {
          service: "RDS",
          action: "describeDBClusters",
          parameters: { DBClusterIdentifier: clusterId },
          physicalResourceId: cr.PhysicalResourceId.of(`${clusterId}-lookup`),
          outputPaths: ["DBClusters.0.Endpoint", "DBClusters.0.DbClusterResourceId"],
        },
        installLatestAwsSdk: false,
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            actions: ["rds:DescribeDBClusters"],
            resources: [
              this.formatArn({ service: "rds", resource: "cluster", resourceName: clusterId, arnFormat: ArnFormat.COLON_RESOURCE_NAME }),
            ],
          }),
        ]),
      });
      clusterLookup.node.addDependency(expressCluster);
      iamDb = {
        endpoint: clusterLookup.getResponseField("DBClusters.0.Endpoint"),
        resourceId: clusterLookup.getResponseField("DBClusters.0.DbClusterResourceId"),
      };
      // Backups on a11-dev: 1 day of point-in-time restore. The AWS Free account plan refused a longer
      // period. The account is on a paid plan since 04-12-2026, so a longer period is possible with the owner's yes.

      const devDbSecret = new secretsmanager.Secret(this, "DevAppDbSecret", {
        description: "RDS Data API credentials for Papa a11-dev papa_app (NOBYPASSRLS) role",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username: "papa_app" }),
          generateStringKey: "password",
          excludePunctuation: true,
          passwordLength: 32,
        },
        removalPolicy,
      });

      dbClusterArn = this.formatArn({
        service: "rds",
        resource: "cluster",
        resourceName: clusterId,
        arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      });
      dbSecretArn = devDbSecret.secretArn;
      grantDataApi = (grantee: iam.IGrantable) => {
        devDbSecret.grantRead(grantee);
        grantee.grantPrincipal.addToPrincipalPolicy(
          new iam.PolicyStatement({
            actions: [
              "rds-data:BatchExecuteStatement",
              "rds-data:BeginTransaction",
              "rds-data:CommitTransaction",
              "rds-data:ExecuteStatement",
              "rds-data:RollbackTransaction",
            ],
            resources: [dbClusterArn],
          }),
        );
      };
    } else {
      const vpc = new ec2.Vpc(this, "Vpc", {
        maxAzs: 2,
        natGateways: 0,
        subnetConfiguration: [
          {
            name: "Isolated",
            subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
            cidrMask: 24,
          },
        ],
      });

      const dbCluster = new rds.DatabaseCluster(this, "Database", {
        // PapaProdStack does not exist yet; fixing the identifier before first deploy avoids later replacement.
        clusterIdentifier: "papa-prod-db",
        engine: rds.DatabaseClusterEngine.auroraPostgres({
          version: rds.AuroraPostgresEngineVersion.of("17.11", "17"),
        }),
        defaultDatabaseName: "papa",
        credentials: rds.Credentials.fromGeneratedSecret("papa_admin", {
          secretName: "/papa/prod/db-admin",
        }),
        enableDataApi: true,
        iamAuthentication: true,
        storageEncrypted: true,
        storageEncryptionKey: dataKey,
        serverlessV2MinCapacity: 0,
        serverlessV2MaxCapacity: 8,
        serverlessV2AutoPauseDuration: Duration.minutes(5),
        writer: rds.ClusterInstance.serverlessV2("Writer"),
        vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        deletionProtection: true,
        // Daily automatic backups with point-in-time restore. The blueprint caps backup life at 90 days.
        backup: { retention: Duration.days(35) },
        removalPolicy,
      });

      const prodAppDbSecret = new secretsmanager.Secret(this, "ProdAppDbSecret", {
        description: "RDS Data API credentials for Papa production papa_app (NOBYPASSRLS) role",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username: "papa_app" }),
          generateStringKey: "password",
          excludePunctuation: true,
          passwordLength: 32,
        },
        removalPolicy,
      });

      prodDb = dbCluster;
      iamDb = { endpoint: dbCluster.clusterEndpoint.hostname, resourceId: dbCluster.clusterResourceIdentifier };
      dbClusterArn = dbCluster.clusterArn;
      dbSecretArn = prodAppDbSecret.secretArn;
      grantDataApi = (grantee: iam.IGrantable) => {
        prodAppDbSecret.grantRead(grantee);
        grantee.grantPrincipal.addToPrincipalPolicy(
          new iam.PolicyStatement({
            actions: [
              "rds-data:BatchExecuteStatement",
              "rds-data:BeginTransaction",
              "rds-data:CommitTransaction",
              "rds-data:ExecuteStatement",
              "rds-data:RollbackTransaction",
            ],
            resources: [dbClusterArn],
          }),
        );
      };
      new CfnOutput(this, "DbAdminSecretArn", { value: dbCluster.secret!.secretArn });
    }

    // 5. Cognito Essentials User Pool (OAuth 2.1 PKCE + ready for CIMD policies).
    const userPool = new cognito.UserPool(this, "UserPool", {
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      // Dev closes self-signup so removing dev WAF cannot expose the shared SES identity to sign-up bots.
      selfSignUpEnabled: props.signUpOpen ?? isProd,
      signInAliases: { email: true },
      // Only a verified replacement may take over sign-in and password recovery.
      keepOriginal: { email: true },
      signInCaseSensitive: false,
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      // The sign-in service's own sender takes 50 emails a day for the whole account: sign-up codes and new
      // passwords stop after that. With a mail domain it sends through SES, from the one address of Papa.
      email: props.mail
        ? cognito.UserPoolEmail.withSES({ fromEmail: props.mail.fromAddress, fromName: "Papa.", sesRegion: "ap-southeast-2", sesVerifiedDomain: props.mail.domain })
        : undefined,
      deletionProtection: isProd,
      removalPolicy,
    });

    const cognitoDomainPrefix = `papa-${props.stage}-a11studio`;
    const hasCustomAuthDomain = Boolean(props.domain?.authHost && props.domain.authCertificateId);
    // Managed login, not the classic hosted UI: Cognito accepts a client that names itself by link (CIMD) only there.
    const userPoolDomain = userPool.addDomain(
      "CognitoDomain",
      hasCustomAuthDomain && props.domain?.authHost && props.domain.authCertificateId
        ? {
            customDomain: {
              domainName: props.domain.authHost,
              certificate: acm.Certificate.fromCertificateArn(
                this,
                "AuthCertificate",
                `arn:${this.partition}:acm:us-east-1:${this.account}:certificate/${props.domain.authCertificateId}`,
              ),
            },
            managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
          }
        : {
            cognitoDomain: { domainPrefix: cognitoDomainPrefix },
            managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
          },
    );

    // The bot check on sign-up (billing step 10b; owner said yes to its fixed monthly cost on 13-12-2026): one
    // firewall with two rules in front of the sign-in service. Nothing else is looked at: sign-in, the new
    // password and an AI app's sign-in pass untouched.
    const noTransform = [{ priority: 0, type: "NONE" }];
    // WAF WebACL carries a fixed $7/mo fee per stage; keep it on production where public self-signup is open.
    if (isProd) {
      const signUpPage: wafv2.CfnWebACL.StatementProperty = {
        byteMatchStatement: { fieldToMatch: { uriPath: {} }, positionalConstraint: "STARTS_WITH", searchString: "/signup", textTransformations: noTransform },
      };
      // The same sign-up asked for with no page, straight at the service. A CAPTCHA cannot be shown there.
      const signUpCall: wafv2.CfnWebACL.StatementProperty = {
        byteMatchStatement: {
          fieldToMatch: { singleHeader: { Name: "x-amz-target" } },
          positionalConstraint: "EXACTLY",
          searchString: "AWSCognitoIdentityProviderService.SignUp",
          textTransformations: noTransform,
        },
      };
      const signUpAny: wafv2.CfnWebACL.StatementProperty = { orStatement: { statements: [signUpPage, signUpCall] } };
      const seen = (metricName: string) => ({ cloudWatchMetricsEnabled: true, metricName, sampledRequestsEnabled: false });
      const signUpFirewall = new wafv2.CfnWebACL(this, "SignUpFirewall", {
        scope: "REGIONAL",
        defaultAction: { allow: {} },
        visibilityConfig: seen(`papa-${props.stage}-sign-in`),
        rules: [
          {
            // One address that asks for sign-up more than 20 times in 5 minutes is refused until it slows down.
            name: "SignUpRate",
            priority: 0,
            action: { block: {} },
            statement: { rateBasedStatement: { aggregateKeyType: "IP", evaluationWindowSec: 300, limit: 20, scopeDownStatement: signUpAny } },
            visibilityConfig: seen(`papa-${props.stage}-sign-up-rate`),
          },
          {
            // The sign-up page asks a person to solve a puzzle first. On production the call with no page is held
            // by the same rule, which refuses it, since no puzzle can be shown there: a person only ever uses the
            // page.
            name: "SignUpCaptcha",
            priority: 1,
            action: { captcha: {} },
            statement: signUpAny,
            visibilityConfig: seen(`papa-${props.stage}-sign-up-captcha`),
          },
        ],
      });
      const signUpFirewallLink = new wafv2.CfnWebACLAssociation(this, "SignUpFirewallLink", {
        resourceArn: userPool.userPoolArn,
        webAclArn: signUpFirewall.attrArn,
      });
      signUpFirewallLink.node.addDependency(userPoolDomain);
    }

    const orgScope = new cognito.ResourceServerScope({
      scopeName: "org",
      scopeDescription: "Organisation-scoped Papa. workspace and MCP access",
    });

    const resourceServer = userPool.addResourceServer("PapaResourceServer", {
      identifier: "papa",
      scopes: [orgScope],
    });

    // 5b. Private S3 + CloudFront OAC hosting for `apps/web` (SPA) and `apps/marketing` (Astro static).
    const webBucket = new s3.Bucket(this, "WebBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      autoDeleteObjects: !isProd,
    });

    const domain = props.domain;
    const certificate = domain
      ? acm.Certificate.fromCertificateArn(
          this,
          "CloudFrontCertificate",
          `arn:${this.partition}:acm:us-east-1:${this.account}:certificate/${domain.certificateId}`,
        )
      : undefined;
    const wwwHost = domain ? `www.${domain.apexHost}` : undefined;

    const webDistribution = new cloudfront.Distribution(this, "WebDistribution", {
      domainNames: domain ? [domain.appHost] : undefined,
      certificate,
      defaultRootObject: "index.html",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
      },
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: "/index.html", ttl: Duration.seconds(0) },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: "/index.html", ttl: Duration.seconds(0) },
      ],
    });

    const marketingBucket = new s3.Bucket(this, "MarketingBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      autoDeleteObjects: !isProd,
    });

    const marketingRewriteFn = new cloudfront.Function(this, "MarketingIndexRewriteFn", {
      code: cloudfront.FunctionCode.fromInline(`
function queryString(qs) {
  var parts = [];
  for (var key in qs) {
    var items = qs[key].multiValue || [qs[key]];
    for (var i = 0; i < items.length; i++) {
      parts.push(items[i].value === '' ? key : key + '=' + items[i].value);
    }
  }
  return parts.length ? '?' + parts.join('&') : '';
}
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var host = request.headers.host ? request.headers.host.value : '';
  if (host.indexOf('www.') === 0) {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: 'https://' + host.slice(4) + uri + queryString(request.querystring) } },
    };
  }
  if (uri.endsWith('/')) {
    request.uri += 'index.html';
  } else if (!uri.includes('.')) {
    request.uri += '/index.html';
  }
  return request;
}
      `),
    });

    const marketingDistribution = new cloudfront.Distribution(this, "MarketingDistribution", {
      domainNames: domain && wwwHost ? [domain.apexHost, wwwHost] : undefined,
      certificate,
      defaultRootObject: "index.html",
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(marketingBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
        functionAssociations: [
          {
            function: marketingRewriteFn,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      // A private bucket answers 403 for a file that does not exist. Show the site's own page with a real 404.
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 404, responsePagePath: "/404.html", ttl: Duration.seconds(60) },
        { httpStatus: 404, responseHttpStatus: 404, responsePagePath: "/404.html", ttl: Duration.seconds(60) },
      ],
    });

    const webOriginUrl = `https://${webDistribution.distributionDomainName}`;
    const marketingOriginUrl = `https://${marketingDistribution.distributionDomainName}`;
    const webPublicUrl = domain ? `https://${domain.appHost}` : webOriginUrl;
    const marketingPublicUrl = domain ? `https://${domain.apexHost}` : marketingOriginUrl;

    if (domain && wwwHost) {
      const records: Array<[string, string, cloudfront.Distribution]> = [
        ["Apex", domain.apexHost, marketingDistribution],
        ["Www", wwwHost, marketingDistribution],
        ["App", domain.appHost, webDistribution],
      ];
      for (const [id, recordName, distribution] of records) {
        const target = route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(distribution));
        const aliasA = new route53.ARecord(this, `${id}AliasA`, { zone: domain.hostedZone, recordName, target });
        new route53.AaaaRecord(this, `${id}AliasAAAA`, { zone: domain.hostedZone, recordName, target });
        // Cognito requires the parent domain (for example `heypapa.pro`) to have an A record before a custom domain is created.
        if (id === "Apex" && hasCustomAuthDomain) {
          userPoolDomain.node.addDependency(aliasA);
        }
      }
      if (domain.authHost && domain.authCertificateId) {
        const authTarget = route53.RecordTarget.fromAlias(new route53Targets.UserPoolDomainTarget(userPoolDomain));
        new route53.ARecord(this, "AuthAliasA", { zone: domain.hostedZone, recordName: domain.authHost, target: authTarget });
        new route53.AaaaRecord(this, "AuthAliasAAAA", { zone: domain.hostedZone, recordName: domain.authHost, target: authTarget });
      }
    }
    const cognitoDomainUrl =
      domain?.authHost && domain.authCertificateId
        ? `https://${domain.authHost}`
        : `https://${cognitoDomainPrefix}.auth.${this.region}.amazoncognito.com`;

    const webClient = userPool.addClient("WebAppClient", {
      generateSecret: false,
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.resourceServer(resourceServer, orgScope),
          // The person registers an authenticator app from the workspace with this. Only the web app may ask for
          // it: an outside AI app's token must not be able to change the person's sign-in.
          cognito.OAuthScope.COGNITO_ADMIN,
        ],
        callbackUrls: [
          ...(isProd ? [] : ["http://localhost:5173/auth/callback"]),
          `${webOriginUrl}/auth/callback`,
          ...(domain ? [`${webPublicUrl}/auth/callback`] : []),
        ],
        logoutUrls: [
          ...(isProd ? [] : ["http://localhost:5173/"]),
          `${webOriginUrl}/`,
          ...(domain ? [`${webPublicUrl}/`] : []),
        ],
      },
    });

    // 6. API + MCP Lambda on Node.js 26 ARM64 (outside VPC; accesses Aurora via RDS Data API).
    const apiLogGroup = new logs.LogGroup(this, "ApiLogs", {
      retention: logRetention,
      removalPolicy,
    });

    const cognitoIssuer = `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`;

    // Share the handler and metric filters, but keep the HTTP timeout aligned with API Gateway.
    const apiHandler: lambdaNode.NodejsFunctionProps = {
      entry: path.join(REPO_ROOT, "services/api/src/lambda.ts"),
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      logGroup: apiLogGroup,
      bundling: {
        format: lambdaNode.OutputFormat.ESM,
        target: "node22",
        mainFields: ["module", "main"],
        sourceMap: true,
      },
    };
    const storeEnvironment = {
      PAPA_STAGE: props.stage,
      DB_CLUSTER_ARN: dbClusterArn,
      DB_SECRET_ARN: dbSecretArn,
      DB_NAME: "papa",
      BYOK_KMS_KEY_ARN: dataKey.keyArn,
    };
    // These short-lived counters must work while Aurora is paused.
    const contactRateLimit = new dynamodb.Table(this, "ContactRateLimit", {
      tableName: contactTableName(props.stage),
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: "expiresAt",
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const apiFunction = new lambdaNode.NodejsFunction(this, "ApiFunction", {
      ...apiHandler,
      timeout: Duration.seconds(30),
      environment: {
        ...storeEnvironment,
        CONTACT_RATE_LIMIT_TABLE: contactRateLimit.tableName,
        COGNITO_ISSUER: cognitoIssuer,
        COGNITO_USER_POOL_ID: userPool.userPoolId,
        COGNITO_WEB_CLIENT_ID: webClient.userPoolClientId,
        COGNITO_DOMAIN_URL: cognitoDomainUrl,
        MEDIA_BUCKET: mediaBucket.bucketName,
      },
    });

    apiFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ["dynamodb:UpdateItem"],
      resources: [contactRateLimit.tableArn],
    }));

    const mfaRecoveryFunction = new lambdaNode.NodejsFunction(this, "MfaRecoveryFunction", {
      entry: path.join(REPO_ROOT, "services/api/src/mfa-recovery.ts"),
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(30),
      logGroup: new logs.LogGroup(this, "MfaRecoveryLogs", { retention: logRetention, removalPolicy }),
      environment: {
        COGNITO_USER_POOL_ID: userPool.userPoolId,
        COGNITO_WEB_CLIENT_ID: webClient.userPoolClientId,
        DB_CLUSTER_ARN: dbClusterArn,
        DB_SECRET_ARN: dbSecretArn,
        DB_NAME: "papa",
      },
      bundling: {
        format: lambdaNode.OutputFormat.ESM,
        target: "node22",
        mainFields: ["module", "main"],
        sourceMap: true,
      },
    });
    grantDataApi(mfaRecoveryFunction);

    // Workspace emails. Both functions may send only from the one address. The API names this configuration set on
    // each send and sends no mail without it; IAM has no condition that can require a set.
    // The set keeps bounced and complaining addresses off later mail and needs TLS to the receiving server.
    if (props.mail) {
      // Queue review emails on the same function. A separate policy avoids a circular dependency on its ARN.
      new iam.Policy(this, "QueueReviewMail", {
        roles: [apiFunction.role!],
        statements: [new iam.PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [apiFunction.functionArn] })],
      });
      const mailSet = new ses.ConfigurationSet(this, "MailConfigurationSet", {
        reputationMetrics: true,
        suppressionReasons: ses.SuppressionReasons.BOUNCES_AND_COMPLAINTS,
        tlsPolicy: ses.ConfigurationSetTlsPolicy.REQUIRE,
      });
      for (const fn of [apiFunction, mfaRecoveryFunction]) {
        fn.addEnvironment("MAIL_FROM_ADDRESS", props.mail.fromAddress);
        fn.addEnvironment("MAIL_CONFIGURATION_SET", mailSet.configurationSetName);
        fn.addToRolePolicy(
          new iam.PolicyStatement({
            actions: ["ses:SendEmail"],
            resources: [
              `arn:${this.partition}:ses:${this.region}:${this.account}:identity/${props.mail.domain}`,
              `arn:${this.partition}:ses:${this.region}:${this.account}:configuration-set/${mailSet.configurationSetName}`,
            ],
            conditions: { StringEquals: { "ses:FromAddress": props.mail.fromAddress } },
          }),
        );
      }
    }

    // The API still reads sign-in settings and signs people out when deleting accounts.
    apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminUserGlobalSignOut",
          "cognito-idp:ListUsers",
          "cognito-idp:AdminDeleteUser",
        ],
        resources: [userPool.userPoolArn],
      }),
    );
    mfaRecoveryFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminSetUserMFAPreference",
          "cognito-idp:AdminUserGlobalSignOut",
          "cognito-idp:AdminResetUserPassword",
        ],
        resources: [userPool.userPoolArn],
      }),
    );

    // The sign-in layer for AI apps reads its list of apps from one parameter (written in step 6c).
    const mcpAppClientsParameterName = `/papa/${props.stage}/mcp/app-clients`;
    apiFunction.addEnvironment("MCP_APP_CLIENTS_PARAMETER", mcpAppClientsParameterName);
    // Invite links and the approval screen for AI apps open in the web app.
    apiFunction.addEnvironment("WEB_APP_URL", webPublicUrl);
    apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          this.formatArn({ service: "ssm", resource: "parameter", resourceName: mcpAppClientsParameterName.slice(1) }),
        ],
      }),
    );

    // Stripe (billing). The sandbox belongs to a11-dev and live Stripe belongs to a11-prod. The secrets are made
    // by hand, outside this stack, so their values never pass through a template; the function gets their names only
    // and reads the values at run time. On prod, sign-up stays closed (`signUpOpen: false`) until the launch PR.
    const stripeSecretNames = isProd
      ? ["STRIPE_PAPA_LIVE_SECRET_KEY", "STRIPE_PAPA_LIVE_WEBHOOK_SECRET"]
      : ["STRIPE_PAPA_SANDBOX_SECRET_KEY", "STRIPE_PAPA_SANDBOX_WEBHOOK_SECRET"];
    const grantStripeSecrets = (fn: lambda.Function, names: string[]) => {
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: names.map((name) =>
          this.formatArn({ service: "ssm", resource: "parameter", resourceName: `aws/reference/secretsmanager/${name}` }),
        ),
      }));
      fn.addToRolePolicy(new iam.PolicyStatement({
        actions: ["secretsmanager:GetSecretValue"],
        // Secrets Manager adds "-" and 6 characters to the name.
        resources: names.map((name) =>
          this.formatArn({ service: "secretsmanager", resource: "secret", resourceName: `${name}-??????`, arnFormat: ArnFormat.COLON_RESOURCE_NAME }),
        ),
      }));
    };
    if (stripeSecretNames.length) {
      apiFunction.addEnvironment("STRIPE_SECRET_KEY_NAME", stripeSecretNames[0]!);
      apiFunction.addEnvironment("STRIPE_WEBHOOK_SECRET_NAME", stripeSecretNames[1]!);
      // The switch for purchases (Checkout and Stripe's page). On for dev (sandbox) and prod (live, owner-approved
      // 14-12-2026 for Han's launch-day real-card test while `signUpOpen` and `PAID_PLANS_OPEN` stay false).
      apiFunction.addEnvironment("BILLING_CHECKOUT", "on");
      // The lock for a workspace that never had a plan. Set here and nowhere else (owner, 09-12-2026 on dev;
      // 14-12-2026 on prod alongside live Stripe secrets while public sign-up stays closed).
      apiFunction.addEnvironment("BILLING_LOCK", "on");
      // Owner resets check the same plan state in Aurora without calling Stripe.
      mfaRecoveryFunction.addEnvironment("BILLING_LOCK", "on");
      grantStripeSecrets(apiFunction, stripeSecretNames);
    }

    grantDataApi(apiFunction);
    mediaBucket.grantReadWrite(apiFunction, "obj/*");
    mediaBucket.grantDelete(apiFunction, "obj/*");
    dataKey.grantEncryptDecrypt(apiFunction);

    const httpApi = new apigwv2.HttpApi(this, "HttpApi", {
      apiName: `papa-${props.stage}-api`,
      corsPreflight: {
        allowOrigins: isProd ? [...new Set([webPublicUrl, webOriginUrl, marketingPublicUrl, marketingOriginUrl])] : ["*"],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.PATCH,
          apigwv2.CorsHttpMethod.DELETE,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ["authorization", "content-type", "x-papa-org-id", "x-papa-device"],
      },
      defaultIntegration: new integrations.HttpLambdaIntegration("ApiIntegration", apiFunction),
    });

    // Only these POSTs can switch off an authenticator. Asking for an undo link stays on the API.
    const recoveryIntegration = new apigwv2.HttpIntegration(this, "MfaRecoveryIntegration", {
      httpApi,
      integrationType: apigwv2.HttpIntegrationType.AWS_PROXY,
      integrationUri: mfaRecoveryFunction.functionArn,
      payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
    });
    const recoveryPaths = {
      Recover: "/v1/mfa/recover",
      Undo: "/v1/mfa/undo",
      OwnerReset: "/v1/orgs/{orgId}/members/{userSub}/reset-mfa",
    };
    for (const [name, route] of Object.entries(recoveryPaths)) {
      // HttpLambdaIntegration leaves literal {orgId} and {userSub} in the permission.
      // Match the actual path segments and restrict invocation to POST on this API.
      mfaRecoveryFunction.addPermission(name, {
        principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
        sourceArn: httpApi.arnForExecuteApi("POST", route.replace(/\{[^}]+\}/g, "*"), "$default"),
      });
      new apigwv2.CfnRoute(this, `Mfa${name}Route`, {
        apiId: httpApi.apiId,
        routeKey: `POST ${route}`,
        target: `integrations/${recoveryIntegration.integrationId}`,
      });
    }

    // Stripe's messages come with no sign-in, so the route has its own limit: a flood cannot use up the function.
    const stripeWebhookRoute = httpApi.addRoutes({
      path: "/v1/stripe/webhook",
      methods: [apigwv2.HttpMethod.POST],
      integration: new integrations.HttpLambdaIntegration("StripeWebhookIntegration", apiFunction),
    })[0]!;
    const contactRoute = httpApi.addRoutes({
      path: "/public/contact",
      methods: [apigwv2.HttpMethod.POST],
      integration: new integrations.HttpLambdaIntegration("ContactIntegration", apiFunction),
    })[0]!;
    const defaultStage = httpApi.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    defaultStage.routeSettings = {
      "POST /v1/stripe/webhook": { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
      "POST /public/contact": { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 },
    };
    defaultStage.node.addDependency(stripeWebhookRoute, contactRoute);

    // Custom API domain (for example `api.heypapa.pro`) gives the web app and MCP connector a short stable address.
    const apiCustomDomain =
      domain?.apiHost && domain.apiCertificateId
        ? (() => {
            const apiCertificate = acm.Certificate.fromCertificateArn(
              this,
              "ApiCertificate",
              `arn:${this.partition}:acm:${this.region}:${this.account}:certificate/${domain.apiCertificateId}`,
            );
            const domainName = new apigwv2.DomainName(this, "ApiDomainName", {
              domainName: domain.apiHost,
              certificate: apiCertificate,
            });
            new apigwv2.ApiMapping(this, "ApiDomainMapping", {
              api: httpApi,
              domainName,
            });
            const apiTarget = route53.RecordTarget.fromAlias(
              new route53Targets.ApiGatewayv2DomainProperties(
                domainName.regionalDomainName,
                domainName.regionalHostedZoneId,
              ),
            );
            new route53.ARecord(this, "ApiAliasA", { zone: domain.hostedZone, recordName: domain.apiHost, target: apiTarget });
            new route53.AaaaRecord(this, "ApiAliasAAAA", { zone: domain.hostedZone, recordName: domain.apiHost, target: apiTarget });
            return `https://${domain.apiHost}`;
          })()
        : undefined;
    const apiPublicUrl = apiCustomDomain ?? httpApi.apiEndpoint;

    // 6b. An AI app registers itself (OAuth Client ID Metadata Documents). The app names itself by an https link;
    // Cognito reads the app's own document at that link and accepts it only when the link is on this list.
    // Open dynamic registration stays off: it lets anyone create app clients in the pool.
    // The token carries the link as `client_id`, which is what an Owner connects in Settings.
    const mcpResourceUrl = `${apiPublicUrl}/mcp`;
    const mcpOrgScope = new cognito.ResourceServerScope({
      scopeName: "org",
      scopeDescription: "Organisation-scoped Papa. MCP access",
    });
    // Its identifier is the connector address: an MCP client asks for a token for this address (`resource`), and Cognito
    // issues one only for scopes of the resource server with exactly that identifier.
    const mcpResourceServer = userPool.addResourceServer("McpResourceServer", {
      identifier: mcpResourceUrl,
      // The name defaults to the identifier, and a name takes no ":" or "/".
      userPoolResourceServerName: `papa-${props.stage}-mcp`,
      scopes: [mcpOrgScope],
    });
    // The settings every self-registered app gets. Redirect addresses come from the app's own document, not from here.
    const mcpClient = userPool.addClient("McpSelfRegisteredClient", {
      generateSecret: false,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.resourceServer(mcpResourceServer, mcpOrgScope),
        ],
        callbackUrls: [`${webOriginUrl}/auth/callback`],
      },
    });
    // Each app client needs its own style or Cognito shows "Login pages unavailable".
    const style = managedLoginStyle();
    const brandClient = (id: string, client: cognito.UserPoolClient) => {
      const branding = new cognito.CfnManagedLoginBranding(this, `${id}LoginBranding`, {
        userPoolId: userPool.userPoolId,
        clientId: client.userPoolClientId,
        ...style,
      });
      branding.node.addDependency(userPoolDomain);
    };
    brandClient("Web", webClient);
    brandClient("Mcp", mcpClient);
    // 6c. The sign-in layer: one public client per AI app. Each returns to the API, never to the app: the API
    // checks the app's own return address and adds the issuer (RFC 9207), which Cognito does not send.
    const mcpAppClients: Record<string, string> = {};
    for (const mcpApp of MCP_APPS(apiPublicUrl)) {
      const client = userPool.addClient(`McpApp${mcpApp.id}Client`, {
        generateSecret: false,
        authFlows: {},
        oAuth: {
          flows: { authorizationCodeGrant: true },
          scopes: [
            cognito.OAuthScope.OPENID,
            cognito.OAuthScope.EMAIL,
            cognito.OAuthScope.resourceServer(mcpResourceServer, mcpOrgScope),
          ],
          callbackUrls: [...new Set([`${apiPublicUrl}/oauth/callback`, `${httpApi.apiEndpoint}/oauth/callback`])],
        },
      });
      brandClient(`McpApp${mcpApp.id}`, client);
      mcpAppClients[mcpApp.link] = client.userPoolClientId;
    }
    // The API reads the list from this parameter. It cannot be a setting of the function: the clients name the
    // API's address, and the API's address exists only after the function does.
    new ssm.StringParameter(this, "McpAppClientsParameter", {
      parameterName: mcpAppClientsParameterName,
      description: `Papa (${props.stage}) AI apps of the sign-in layer: client document link to user pool client`,
      stringValue: this.toJsonString(mcpAppClients),
    });

    // No L2 construct yet. One policy holds up to five links; see MCP_CLIENT_LINKS for when a link is added.
    new CfnResource(this, "McpClientLinks", {
      type: "AWS::Cognito::CIMDPolicy",
      properties: {
        UserPoolId: userPool.userPoolId,
        ClientId: mcpClient.userPoolClientId,
        PolicyName: `papa-${props.stage}-ai-apps`,
        URLPatterns: MCP_CLIENT_LINKS,
      },
    });

    // 7. Python 3.13 container Lambda for deterministic pixel processing (S3 obj/* only).
    const pixelLogGroup = new logs.LogGroup(this, "PixelLogs", {
      retention: logRetention,
      removalPolicy,
    });

    const pixelFunction = new lambda.DockerImageFunction(this, "PixelFunction", {
      code: lambda.DockerImageCode.fromImageAsset(path.join(REPO_ROOT, "services/pixels"), {
        platform: ecrAssets.Platform.LINUX_AMD64,
      }),
      architecture: lambda.Architecture.X86_64,
      memorySize: 1536,
      timeout: Duration.minutes(1),
      retryAttempts: 0,
      logGroup: pixelLogGroup,
      environment: {
        MEDIA_BUCKET: mediaBucket.bucketName,
      },
    });

    pixelFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject"],
        resources: [mediaBucket.arnForObjects("obj/*")],
      }),
    );
    // PixelFunction reads and writes MediaBucket (SSE-KMS with S3 Bucket Keys) and never touches BYOK keys.
    pixelFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
        resources: [dataKey.keyArn],
        conditions: {
          StringEquals: { "kms:ViaService": `s3.${this.region}.amazonaws.com` },
          ArnLike: {
            "kms:EncryptionContext:aws:s3:arn": [mediaBucket.bucketArn, mediaBucket.arnForObjects("obj/*")],
          },
        },
      }),
    );

    // 8. Encrypted SQS render queue + async Node 26 render worker (fal.ai BYOK -> S3 -> Python pixels).
    const renderDlq = new sqs.Queue(this, "RenderDlq", {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dataKey,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy,
    });

    const renderQueue = new sqs.Queue(this, "RenderQueue", {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dataKey,
      enforceSSL: true,
      visibilityTimeout: Duration.minutes(6),
      deadLetterQueue: { queue: renderDlq, maxReceiveCount: 3 },
      removalPolicy,
    });

    apiFunction.addEnvironment("RENDER_QUEUE_URL", renderQueue.queueUrl);
    renderQueue.grantSendMessages(apiFunction);

    const renderWorkerLogGroup = new logs.LogGroup(this, "RenderWorkerLogs", {
      retention: logRetention,
      removalPolicy,
    });

    const renderWorker = new lambdaNode.NodejsFunction(this, "RenderWorkerFunction", {
      entry: path.join(REPO_ROOT, "services/api/src/render-worker.ts"),
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: Duration.seconds(240),
      // At most 3 images are made at a time, however the worker is started (the queue or the state machine).
      reservedConcurrentExecutions: 3,
      logGroup: renderWorkerLogGroup,
      environment: {
        PAPA_STAGE: props.stage,
        DB_CLUSTER_ARN: dbClusterArn,
        DB_SECRET_ARN: dbSecretArn,
        DB_NAME: "papa",
        MEDIA_BUCKET: mediaBucket.bucketName,
        BYOK_KMS_KEY_ARN: dataKey.keyArn,
        PIXEL_FUNCTION_NAME: pixelFunction.functionName,
      },
      bundling: {
        format: lambdaNode.OutputFormat.ESM,
        target: "node22",
        mainFields: ["module", "main"],
        sourceMap: true,
      },
    });

    grantDataApi(renderWorker);
    mediaBucket.grantReadWrite(renderWorker, "obj/*");
    mediaBucket.grantDelete(renderWorker, "obj/*");
    dataKey.grantEncryptDecrypt(renderWorker);
    pixelFunction.grantInvoke(renderWorker);
    // A brief can queue 10 drafts at once. At most 3 images are made at a time, so the other functions keep
    // their room in the account's limit; the rest wait in the queue.
    renderWorker.addEventSource(new lambdaEvents.SqsEventSource(renderQueue, { batchSize: 1, maxConcurrency: 3 }));

    // Allow API Lambda to invoke Python pixel verifier for visual references.
    apiFunction.addEnvironment("PIXEL_FUNCTION_NAME", pixelFunction.functionName);
    pixelFunction.grantInvoke(apiFunction);

    // 9. Step Functions Standard durable render orchestration (retries + timeout + failure state).
    const invokeRenderStep = new sfnTasks.LambdaInvoke(this, "InvokeRenderWorker", {
      lambdaFunction: renderWorker,
      payloadResponseOnly: true,
      // Only a throttle proves the worker never started. Retrying a timeout can buy a second image.
      retryOnServiceExceptions: false,
      taskTimeout: sfn.Timeout.duration(Duration.seconds(270)),
    });
    invokeRenderStep.addRetry({
      errors: ["Lambda.TooManyRequestsException"],
      maxAttempts: 40,
      interval: Duration.seconds(15),
      backoffRate: 1,
    });
    // Drop the exception, including Cause. The recorder needs only the original job identity.
    const recordFailure = new sfnTasks.LambdaInvoke(this, "RecordRenderFailure", {
      lambdaFunction: renderWorker,
      payloadResponseOnly: true,
      retryOnServiceExceptions: false,
      taskTimeout: sfn.Timeout.duration(Duration.seconds(30)),
      payload: sfn.TaskInput.fromObject({
        recordFailure: true,
        orgId: sfn.JsonPath.stringAt("$.orgId"),
        jobId: sfn.JsonPath.stringAt("$.jobId"),
        creativeId: sfn.JsonPath.stringAt("$.creativeId"),
      }),
    });
    recordFailure.addRetry({ errors: [sfn.Errors.ALL], maxAttempts: 5, interval: Duration.seconds(4), backoffRate: 2 });
    const renderFailedState = new sfn.Fail(this, "RenderJobFailed", {
      cause: "Creative render execution failed.",
      error: "RenderExecutionFailed",
    });
    // Keep the failed-execution alarm even when the database write succeeds.
    invokeRenderStep.addCatch(recordFailure, { resultPath: sfn.JsonPath.DISCARD });
    recordFailure.next(renderFailedState);
    recordFailure.addCatch(renderFailedState, { resultPath: sfn.JsonPath.DISCARD });

    const renderStateMachine = new sfn.StateMachine(this, "RenderStateMachine", {
      stateMachineName: `papa-${props.stage}-render-orchestrator`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(invokeRenderStep),
      // 600s throttle wait + 270s render + 6 × 30s writes and 124s backoff.
      timeout: Duration.minutes(20),
    });
    apiFunction.addEnvironment("RENDER_STATE_MACHINE_ARN", renderStateMachine.stateMachineArn);
    renderStateMachine.grantStartExecution(apiFunction);

    // 10. Transactional search outbox worker (SQS + DLQ + EventBridge schedule + optional OpenSearch Serverless).
    const searchIndexDlq = new sqs.Queue(this, "SearchIndexDlq", {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dataKey,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy,
    });

    const searchIndexQueue = new sqs.Queue(this, "SearchIndexQueue", {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dataKey,
      enforceSSL: true,
      visibilityTimeout: Duration.minutes(2),
      deadLetterQueue: { queue: searchIndexDlq, maxReceiveCount: 5 },
      removalPolicy,
    });

    const searchIndexerLogGroup = new logs.LogGroup(this, "SearchIndexerLogs", {
      retention: logRetention,
      removalPolicy,
    });

    const searchIndexer = new lambdaNode.NodejsFunction(this, "SearchIndexerFunction", {
      entry: path.join(REPO_ROOT, "services/api/src/search-indexer.ts"),
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(60),
      logGroup: searchIndexerLogGroup,
      environment: {
        PAPA_STAGE: props.stage,
        DB_CLUSTER_ARN: dbClusterArn,
        DB_SECRET_ARN: dbSecretArn,
        DB_NAME: "papa",
        BYOK_KMS_KEY_ARN: dataKey.keyArn,
        OPENSEARCH_INDEX: `papa-${props.stage}-workspace-v1`,
      },
      bundling: {
        format: lambdaNode.OutputFormat.ESM,
        target: "node22",
        mainFields: ["module", "main"],
        sourceMap: true,
      },
    });

    grantDataApi(searchIndexer);
    // SearchIndexerFunction only consumes SearchIndexQueue and never decrypts BYOK keys or S3 media.
    // Attach the EventSourceMapping directly so CDK's SqsEventSource does not emit an unscoped kms:Decrypt grant.
    searchIndexer.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "sqs:ReceiveMessage",
          "sqs:ChangeMessageVisibility",
          "sqs:GetQueueUrl",
          "sqs:DeleteMessage",
          "sqs:GetQueueAttributes",
        ],
        resources: [searchIndexQueue.queueArn],
      }),
    );
    searchIndexer.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: [dataKey.keyArn],
        conditions: {
          StringEquals: {
            "kms:ViaService": `sqs.${this.region}.amazonaws.com`,
            "kms:EncryptionContext:aws:sqs:arn": searchIndexQueue.queueArn,
          },
        },
      }),
    );
    // Keep the exact construct ID SqsEventSource generated so CloudFormation updates in place
    // instead of triggering an HTTP 409 duplicate EventSourceMapping conflict on stack update.
    const searchIndexMapping = searchIndexer.addEventSourceMapping(
      `SqsEventSource:${Names.nodeUniqueId(searchIndexQueue.node)}`,
      {
        eventSourceArn: searchIndexQueue.queueArn,
        batchSize: 5,
      },
    );
    const searchIndexerDefaultPolicy = searchIndexer.role?.node.tryFindChild("DefaultPolicy");
    if (searchIndexerDefaultPolicy) {
      searchIndexMapping.node.addDependency(searchIndexerDefaultPolicy);
    }

    // 11. What follows a step of the sign-in service (services/api/src/sign-in-events.ts): a new password forgets
    // the devices a person proved from their inbox, and a sign-in is written to Activity. The sign-in service
    // gives each step 5 seconds, and the database may be asleep, so that call only queues the person. The queue
    // then calls the same function, which does the work, with retries. Keep its existing PasswordReset name
    // so the queue and the function stay in place.
    const passwordResetDlq = new sqs.Queue(this, "PasswordResetDlq", {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dataKey,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy,
    });
    const passwordResetQueue = new sqs.Queue(this, "PasswordResetQueue", {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dataKey,
      enforceSSL: true,
      visibilityTimeout: Duration.minutes(2),
      deadLetterQueue: { queue: passwordResetDlq, maxReceiveCount: 5 },
      removalPolicy,
    });
    const passwordResetLogs = new logs.LogGroup(this, "PasswordResetLogs", { retention: logRetention, removalPolicy });
    const passwordResetFunction = new lambdaNode.NodejsFunction(this, "PasswordResetFunction", {
      entry: path.join(REPO_ROOT, "services/api/src/sign-in-events.ts"),
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(60),
      logGroup: passwordResetLogs,
      environment: {
        PAPA_STAGE: props.stage,
        DB_CLUSTER_ARN: dbClusterArn,
        DB_SECRET_ARN: dbSecretArn,
        DB_NAME: "papa",
        BYOK_KMS_KEY_ARN: dataKey.keyArn,
        PASSWORD_RESET_QUEUE_URL: passwordResetQueue.queueUrl,
      },
      bundling: {
        format: lambdaNode.OutputFormat.ESM,
        target: "node22",
        mainFields: ["module", "main"],
        sourceMap: true,
      },
    });
    grantDataApi(passwordResetFunction);
    passwordResetQueue.grantSendMessages(passwordResetFunction);
    passwordResetFunction.addEventSource(new lambdaEvents.SqsEventSource(passwordResetQueue, { batchSize: 1 }));
    userPool.addTrigger(cognito.UserPoolOperation.POST_CONFIRMATION, passwordResetFunction);
    userPool.addTrigger(cognito.UserPoolOperation.POST_AUTHENTICATION, passwordResetFunction);

    const grantDbConnect = (fn: lambda.Function, user: string) => {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["rds-db:connect"],
          resources: [
            this.formatArn({
              service: "rds-db",
              resource: "dbuser",
              resourceName: `${iamDb.resourceId}/${user}`,
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
      );
    };

    // The schedule gets its own IAM login and no Data API secret. Use the existing alarm
    // topic for failed asynchronous invocations after Lambda has exhausted its retries.
    const alarmTopic = new sns.Topic(this, "AlarmTopic", { enforceSSL: true, masterKey: dataKey });
    // CloudWatch alarms and SNS email delivery both need KMS permissions to publish to an encrypted topic.
    // Use ArnLike on the stack-prefixed topic/alarm names to scope each service without creating a
    // DataKey <-> AlarmTopic circular dependency or replacing the live AlarmTopic resource.
    dataKey.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
        principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
        resources: ["*"],
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          ArnLike: {
            "aws:SourceArn": `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:${this.stackName}-*`,
          },
        },
      }),
    );
    dataKey.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
        principals: [new iam.ServicePrincipal("sns.amazonaws.com")],
        resources: ["*"],
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          ArnLike: {
            "aws:SourceArn": `arn:${this.partition}:sns:${this.region}:${this.account}:${this.stackName}-AlarmTopic*`,
          },
        },
      }),
    );
    // DataKey also protects customer BYOK keys and media, so DLQ Lambdas may use it only via SNS for AlarmTopic.
    const grantAlarmTopicKms = (fn: lambda.IFunction) => {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["kms:Decrypt", "kms:GenerateDataKey*"],
          resources: [dataKey.keyArn],
          conditions: {
            StringEquals: {
              "kms:ViaService": `sns.${this.region}.amazonaws.com`,
              "kms:EncryptionContext:aws:sns:topicArn": alarmTopic.topicArn,
            },
          },
        }),
      );
    };
    const activityRetentionFunction = new lambdaNode.NodejsFunction(this, "ActivityRetentionFunction", {
      entry: path.join(REPO_ROOT, "services/api/src/activity-retention.ts"),
      depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.minutes(3),
      logGroup: new logs.LogGroup(this, "ActivityRetentionLogs", { retention: logRetention, removalPolicy }),
      deadLetterTopic: alarmTopic,
      vpc: prodDb?.vpc,
      environment: {
        DB_HOST: iamDb.endpoint,
        DB_NAME: "papa",
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      bundling: {
        format: lambdaNode.OutputFormat.ESM,
        target: "node22",
        mainFields: ["module", "main"],
        sourceMap: true,
        externalModules: ["pg-native"],
        banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
      },
    });
    grantAlarmTopicKms(activityRetentionFunction);
    grantDbConnect(activityRetentionFunction, "papa_audit_prune");
    prodDb?.connections.allowDefaultPortFrom(activityRetentionFunction);
    // Align PlanCheck at :00 (max 60s timeout) and PlanMail / daily rules at :02 (18:02 UTC / 02:02 SGT)
    // so PlanCheck finishes waking Aurora before short-budget rules run inside the same 5-minute warm window.
    // Disable background rules on dev where live E2E invokes the functions directly.
    const hourlySchedule = events.Schedule.cron({ minute: "0" });
    const hourlyWarmSchedule = events.Schedule.cron({ minute: "2" });
    const dailySchedule = events.Schedule.cron({ minute: "2", hour: "18" });
    new events.Rule(this, "ActivityRetentionSchedule", {
      enabled: isProd,
      schedule: dailySchedule,
      targets: [new eventTargets.LambdaFunction(activityRetentionFunction, { event: events.RuleTargetInput.fromObject({ prune: true }) })],
    });
    // A deleted workspace is kept 30 days. The API function holds the rights to its files, so it removes it.
    new events.Rule(this, "ClosedWorkspaceRemovalSchedule", {
      enabled: isProd,
      schedule: dailySchedule,
      targets: [new eventTargets.LambdaFunction(apiFunction, { event: events.RuleTargetInput.fromObject({ removeClosedOrgs: true }) })],
    });
    // Once a day: the email on day 3 of a free trial to a workspace that has made no image. No mail set, no rule.
    if (props.mail) {
      new events.Rule(this, "TrialMailSchedule", {
        enabled: isProd,
        schedule: dailySchedule,
        targets: [new eventTargets.LambdaFunction(apiFunction, { event: events.RuleTargetInput.fromObject({ trialMail: true }) })],
      });
      // Once an hour: the emails about a plan (trial started, payment failed, plan changed, a dispute opened)
      // that the mail service refused when Stripe's message came. Each is tried for 3 days.
      // Run 2 minutes after PlanCheckSchedule (:00, max 60s timeout) so Aurora is guaranteed warm and reminders do not time out on cold resume.
      new events.Rule(this, "PlanMailSchedule", {
        enabled: isProd,
        schedule: hourlyWarmSchedule,
        targets: [new eventTargets.LambdaFunction(apiFunction, { event: events.RuleTargetInput.fromObject({ planMail: true }) })],
      });
    }
    // Once a day: an account whose email address was never confirmed in 7 days is removed.
    new events.Rule(this, "UnconfirmedAccountsSchedule", {
      enabled: isProd,
      schedule: dailySchedule,
      targets: [new eventTargets.LambdaFunction(apiFunction, { event: events.RuleTargetInput.fromObject({ removeUnconfirmed: true }) })],
    });
    // Once a day: the 90 days a read-only workspace is kept, with emails to its Owner on day 60 and day 83.
    // With no mail set the function stops with a fault, which reaches its alarm, and deletes nothing.
    new events.Rule(this, "ReadOnlyKeepSchedule", {
      enabled: isProd,
      schedule: dailySchedule,
      targets: [new eventTargets.LambdaFunction(apiFunction, { event: events.RuleTargetInput.fromObject({ readOnlyKeep: true }) })],
    });
    // Allow for a Stripe preflight, 0-ACU Aurora cold resume, and locked rechecks. Only the Stripe API key is needed.
    const planCheckFunction = new lambdaNode.NodejsFunction(this, "PlanCheckFunction", {
      ...apiHandler,
      timeout: Duration.seconds(90),
      deadLetterTopic: alarmTopic,
      environment: { ...storeEnvironment },
    });
    grantAlarmTopicKms(planCheckFunction);
    grantDataApi(planCheckFunction);
    if (stripeSecretNames[0]) {
      planCheckFunction.addEnvironment("STRIPE_SECRET_KEY_NAME", stripeSecretNames[0]);
      grantStripeSecrets(planCheckFunction, [stripeSecretNames[0]]);
    }
    // Zero-cost Standard SSM Parameters using atomic server-assigned Parameter.Version so hourly PlanCheck and PlanMail skip Aurora when idle without lost-update races.
    const billingGatePrefix = `/papa/${props.stage}/billing-gate`;
    const billingGateArn = (leaf: string) =>
      `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${billingGatePrefix}/${leaf}`;
    new ssm.StringParameter(this, "BillingGatePlanDirtyParam", {
      parameterName: `${billingGatePrefix}/plan-dirty`,
      stringValue: "init",
      description: "Monotonic SSM Version counter signaling PlanCheck to wake Aurora ($0/mo).",
    });
    new ssm.StringParameter(this, "BillingGateMailDirtyParam", {
      parameterName: `${billingGatePrefix}/mail-dirty`,
      stringValue: "init",
      description: "Monotonic SSM Version counter signaling PlanMail to wake Aurora ($0/mo).",
    });
    apiFunction.addEnvironment("BILLING_GATE_PREFIX", billingGatePrefix);
    apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [billingGateArn("mail-dirty"), billingGateArn("mail-state")],
      }),
    );
    apiFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:PutParameter"],
        resources: [billingGateArn("plan-dirty"), billingGateArn("mail-dirty"), billingGateArn("mail-state")],
      }),
    );
    planCheckFunction.addEnvironment("BILLING_GATE_PREFIX", billingGatePrefix);
    planCheckFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [billingGateArn("plan-dirty"), billingGateArn("plan-state")],
      }),
    );
    planCheckFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:PutParameter"],
        resources: [billingGateArn("plan-state"), billingGateArn("mail-dirty")],
      }),
    );
    // Async self-invoke fallback when both mail-dirty and plan-state SSM writes fail; separate Policy avoids an ARN cycle.
    new iam.Policy(this, "PlanCheckBillingGateFallback", {
      roles: [planCheckFunction.role!],
      statements: [new iam.PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [planCheckFunction.functionArn] })],
    });
    new events.Rule(this, "PlanCheckSchedule", {
      enabled: isProd,
      schedule: hourlySchedule,
      targets: [new eventTargets.LambdaFunction(planCheckFunction, { event: events.RuleTargetInput.fromObject({ planCheck: true }) })],
    });
    // Reuse the hourly alarm for stale disputes. No extra custom metric or alarm.
    const planCheckChanged = new logs.MetricFilter(this, "PlanCheckChangedFilter", {
      logGroup: apiLogGroup,
      filterPattern: logs.FilterPattern.anyTerm("plan_check_corrected", "plan_check_missing", "plan_check_stale_dispute"),
      metricNamespace: `Papa/${props.stage}`,
      metricName: "PlanCheckChanged",
    });
    // The check logs this word once for a run that had a fault: Stripe or the database could not be read.
    const planCheckFailed = new logs.MetricFilter(this, "PlanCheckFailedFilter", {
      logGroup: apiLogGroup,
      filterPattern: logs.FilterPattern.literal('"plan_check_run_failed"'),
      metricNamespace: `Papa/${props.stage}`,
      metricName: "PlanCheckFailed",
    });
    // The route for Stripe's messages logs this word when it could not handle one; Stripe then sends it again.
    const stripeMessageFailed = new logs.MetricFilter(this, "StripeMessageFailedFilter", {
      logGroup: apiLogGroup,
      filterPattern: logs.FilterPattern.literal('"stripe_webhook_failed"'),
      metricNamespace: `Papa/${props.stage}`,
      metricName: "StripeMessageFailed",
    });
    // A sign-in that could not be queued for Activity still lets the person in; the function logs this word.
    const signInNotQueued = new logs.MetricFilter(this, "SignInNotQueuedFilter", {
      logGroup: passwordResetLogs,
      filterPattern: logs.FilterPattern.literal('"sign_in_not_queued"'),
      metricNamespace: `Papa/${props.stage}`,
      metricName: "SignInNotQueued",
    });

    // Database migrations on a11-dev (docs/deploy.md). The express cluster takes IAM sign-in only, so the owner
    // cannot use the Data API. This function signs in as the owner with an IAM token and applies each new file in
    // services/api/src/db/migrations once. The trigger runs it whenever its bundle changes (a new file changes it),
    // before the functions that read the database are updated. A failed migration fails the deploy, which rolls back.
    // Production stays manual, with the owner's approval.
    if (!isProd) {
      const migrationsDir = path.join(REPO_ROOT, "services/api/src/db/migrations");
      const migrateFunction = new lambdaNode.NodejsFunction(this, "MigrateFunction", {
        entry: path.join(REPO_ROOT, "services/api/src/migrate.ts"),
        depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
        runtime: lambda.Runtime.NODEJS_26_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout: Duration.minutes(3),
        logGroup: new logs.LogGroup(this, "MigrateLogGroup", { retention: logRetention, removalPolicy }),
        environment: {
          DB_HOST: iamDb.endpoint,
          DB_NAME: "papa",
          DB_OWNER_USER: "postgres",
          // Node on Lambda trusts the Amazon RDS certificates only from this bundle.
          NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
        },
        bundling: {
          format: lambdaNode.OutputFormat.ESM,
          target: "node22",
          mainFields: ["module", "main"],
          sourceMap: true,
          // pg loads its optional native driver by name. Papa uses the plain JavaScript client.
          externalModules: ["pg-native"],
          banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
          commandHooks: {
            beforeBundling: () => [],
            beforeInstall: () => [],
            afterBundling: (_inputDir: string, outputDir: string) => [`cp -r "${migrationsDir}" "${outputDir}/migrations"`],
          },
        },
      });
      grantDbConnect(migrateFunction, "postgres");
      // The free "house" plan (scripts/house-plan.mjs). Only the owner of the database may write that table, and
      // the owner signs in with IAM only, from inside AWS. The script calls this function, so it runs from any
      // computer with AWS access to the stack. No other function, route or schedule may invoke it.
      const housePlanFunction = new lambdaNode.NodejsFunction(this, "HousePlanFunction", {
        entry: path.join(REPO_ROOT, "services/api/src/house-plan.ts"),
        depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
        runtime: lambda.Runtime.NODEJS_26_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        // The sign-in waits for a paused database, up to about two minutes.
        timeout: Duration.minutes(3),
        logGroup: new logs.LogGroup(this, "HousePlanLogGroup", { retention: logRetention, removalPolicy }),
        environment: {
          DB_HOST: iamDb.endpoint,
          DB_NAME: "papa",
          DB_OWNER_USER: "postgres",
          NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
        },
        bundling: {
          format: lambdaNode.OutputFormat.ESM,
          target: "node22",
          mainFields: ["module", "main"],
          sourceMap: true,
          externalModules: ["pg-native"],
          banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
        },
      });
      grantDbConnect(housePlanFunction, "postgres");
      new CfnOutput(this, "HousePlanFunctionName", { value: housePlanFunction.functionName });
      // Operator-only. No API route, trigger or app role may invoke the owner scan.
      const orphanWorkspaces = new lambdaNode.NodejsFunction(this, "OrphanWorkspacesFunction", {
        entry: path.join(REPO_ROOT, "services/api/src/orphan-workspaces.ts"),
        depsLockFilePath: path.join(REPO_ROOT, "package-lock.json"),
        runtime: lambda.Runtime.NODEJS_26_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout: Duration.minutes(5),
        logGroup: new logs.LogGroup(this, "OrphanWorkspacesLogs", { retention: logRetention, removalPolicy }),
        environment: {
          DB_HOST: iamDb.endpoint,
          DB_NAME: "papa",
          DB_OWNER_USER: "postgres",
          NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
          COGNITO_USER_POOL_ID: userPool.userPoolId,
        },
        bundling: {
          format: lambdaNode.OutputFormat.ESM,
          target: "node22",
          mainFields: ["module", "main"],
          sourceMap: true,
          externalModules: ["pg-native"],
          banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
        },
      });
      grantDbConnect(orphanWorkspaces, "postgres");
      orphanWorkspaces.addToRolePolicy(new iam.PolicyStatement({
        actions: ["cognito-idp:AdminGetUser"], resources: [userPool.userPoolArn],
      }));
      new CfnOutput(this, "OrphanWorkspacesFunctionName", { value: orphanWorkspaces.functionName });
      new triggers.Trigger(this, "MigrateTrigger", {
        handler: migrateFunction,
        executeOnHandlerChange: true,
        executeBefore: [apiFunction, planCheckFunction, renderWorker, searchIndexer, passwordResetFunction, housePlanFunction, orphanWorkspaces, activityRetentionFunction],
        timeout: Duration.minutes(3),
      });
    }

    // CloudFormation puts no stack tag on a distribution. The deploy role may clear only caches with this tag.
    for (const distribution of [webDistribution, marketingDistribution]) {
      Tags.of(distribution).add("papa:stack", id);
    }

    // Alarms. Each one emails the operator through one encrypted topic. CloudFormation reads the
    // address from Parameter Store at deploy time, so it is never in this public repository or in a build log.
    // enforceSSL replaces the default topic policy, so CloudWatch needs its own permission to publish.
    alarmTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        actions: ["sns:Publish"],
        principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
        resources: [alarmTopic.topicArn],
        conditions: { StringEquals: { "aws:SourceAccount": this.account } },
      }),
    );
    alarmTopic.addSubscription(
      new snsSubscriptions.EmailSubscription(ssm.StringParameter.valueForStringParameter(this, ALARM_EMAIL_PARAMETER)),
    );
    const alarm = (id: string, description: string, metric: cloudwatch.IMetric, threshold = 1, periods = 1) => {
      if (!isProd) return;
      new cloudwatch.Alarm(this, id, {
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods: periods,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new cloudwatchActions.SnsAction(alarmTopic));
    };
    const five = { period: Duration.minutes(5), statistic: "Sum" };
    alarm("ApiServerErrorAlarm", "The API answered 5 or more server errors in 5 minutes.", httpApi.metricServerError(five), 5);
    for (const [name, fn] of [
      ["Api", apiFunction],
      ["RenderWorker", renderWorker],
      ["Pixel", pixelFunction],
      ["SearchIndexer", searchIndexer],
      ["PasswordReset", passwordResetFunction],
    ] as const) {
      alarm(`${name}ErrorAlarm`, `The ${name} function failed 3 or more times in 5 minutes.`, fn.metricErrors(five), 3);
      alarm(`${name}ThrottleAlarm`, `The ${name} function was refused for lack of capacity.`, fn.metricThrottles(five));
    }
    if (props.mail) {
      // Amazon pauses sending near a 10% bounce rate or a 0.5% complaint rate. These warn at half of that.
      const reputation = (metricName: string) =>
        new cloudwatch.Metric({ namespace: "AWS/SES", metricName, period: Duration.hours(1), statistic: "Maximum" });
      alarm("MailBounceRateAlarm", "5% or more of sent email bounced.", reputation("Reputation.BounceRate"), 0.05);
      alarm("MailComplaintRateAlarm", "0.25% or more of sent email was marked as spam.", reputation("Reputation.ComplaintRate"), 0.0025);
    }
    alarm(
      "RenderDlqAlarm",
      "An image job failed all its retries and is in the dead-letter queue.",
      renderDlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: "Maximum" }),
    );
    alarm(
      "PlanCheckChangedAlarm",
      "The Stripe check corrected billing, found a missing subscription, could not verify a stored dispute or found a dispute open for at least three days.",
      planCheckChanged.metric({ period: Duration.hours(1), statistic: "Sum" }),
    );
    alarm(
      "PlanCheckFailedAlarm",
      "The check against Stripe had a fault in each of its last 3 hourly runs.",
      planCheckFailed.metric({ period: Duration.hours(1), statistic: "Sum" }),
      1,
      3,
    );
    alarm(
      "StripeMessageFailedAlarm",
      "Papa. could not handle 3 or more messages from Stripe in an hour.",
      stripeMessageFailed.metric({ period: Duration.hours(1), statistic: "Sum" }),
      3,
    );
    alarm(
      "SignInNotQueuedAlarm",
      "A sign-in could not be queued for Activity. The person got in; Activity misses the entry.",
      signInNotQueued.metric({ period: Duration.minutes(5), statistic: "Sum" }),
    );
    alarm(
      "PasswordResetDlqAlarm",
      "A new password did not forget a person's remembered devices, or a sign-in was not written to Activity: the message failed all its retries.",
      passwordResetDlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: "Maximum" }),
    );
    alarm(
      "SearchIndexDlqAlarm",
      "A search-index message failed all its retries and is in the dead-letter queue.",
      searchIndexDlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: "Maximum" }),
    );
    // A deployed stage runs image jobs through the state machine, not the queue, so a queue-age alarm would
    // never fire. The 5-minute limit of a run ends a slow job, and Step Functions counts that run, and a stopped
    // run, apart from a failed run.
    alarm(
      "RenderStateMachineFailedAlarm",
      "An image job state machine run failed, timed out or was stopped.",
      new cloudwatch.MathExpression({
        expression: "failed + timedOut + aborted",
        usingMetrics: {
          failed: renderStateMachine.metricFailed(five),
          timedOut: renderStateMachine.metricTimedOut(five),
          aborted: renderStateMachine.metricAborted(five),
        },
        period: Duration.minutes(5),
      }),
    );
    apiFunction.addEnvironment("SEARCH_INDEX_QUEUE_URL", searchIndexQueue.queueUrl);
    searchIndexQueue.grantSendMessages(apiFunction);

    // Optional OpenSearch Serverless NextGen collection (opt-in only via props or -c enableOpenSearch=true;
    // carries a fixed 24/7 OCU cost, while Aurora PostgreSQL search works at zero extra fixed cost).
    const enableOpenSearch =
      props.enableOpenSearch ??
      (this.node.tryGetContext("enableOpenSearch") === "true");
    if (enableOpenSearch) {
      new events.Rule(this, "SearchOutboxReconcileSchedule", {
        enabled: isProd,
        schedule: hourlySchedule,
        targets: [new eventTargets.LambdaFunction(searchIndexer)],
      });
      const collectionName = `papa-${props.stage}-search`;
      const encPolicy = new opensearchserverless.CfnSecurityPolicy(this, "SearchEncryptionPolicy", {
        name: `${collectionName}-enc`,
        type: "encryption",
        policy: JSON.stringify({
          Rules: [{ ResourceType: "collection", Resource: [`collection/${collectionName}`] }],
          AWSOwnedKey: true,
        }),
      });
      const netPolicy = new opensearchserverless.CfnSecurityPolicy(this, "SearchNetworkPolicy", {
        name: `${collectionName}-net`,
        type: "network",
        policy: JSON.stringify([
          {
            Rules: [{ ResourceType: "collection", Resource: [`collection/${collectionName}`] }],
            AllowFromPublic: true,
          },
        ]),
      });
      const collection = new opensearchserverless.CfnCollection(this, "SearchCollection", {
        name: collectionName,
        type: "SEARCH",
        description: `Papa (${props.stage}) tenant-aware search collection`,
      });
      collection.addDependency(encPolicy);
      collection.addDependency(netPolicy);

      new opensearchserverless.CfnAccessPolicy(this, "SearchDataAccessPolicy", {
        name: `${collectionName}-access`,
        type: "data",
        policy: JSON.stringify([
          {
            Rules: [
              {
                ResourceType: "index",
                Resource: [`index/${collectionName}/*`],
                Permission: ["aoss:CreateIndex", "aoss:UpdateIndex", "aoss:ReadDocument", "aoss:WriteDocument"],
              },
              {
                ResourceType: "collection",
                Resource: [`collection/${collectionName}`],
                Permission: ["aoss:DescribeCollectionItems"],
              },
            ],
            Principal: [apiFunction.role!.roleArn, searchIndexer.role!.roleArn],
          },
        ]),
      });
      searchIndexer.addEnvironment("OPENSEARCH_ENDPOINT", collection.attrCollectionEndpoint);
      apiFunction.addEnvironment("OPENSEARCH_ENDPOINT", collection.attrCollectionEndpoint);
      const aossAccessPolicy = new iam.PolicyStatement({
        actions: ["aoss:APIAccessAll"],
        resources: [collection.attrArn],
      });
      searchIndexer.addToRolePolicy(aossAccessPolicy);
      apiFunction.addToRolePolicy(aossAccessPolicy);
      new CfnOutput(this, "SearchCollectionEndpoint", { value: collection.attrCollectionEndpoint });
    }

    new CfnOutput(this, "ApiUrl", { value: apiPublicUrl });
    new CfnOutput(this, "ApiOriginUrl", { value: httpApi.apiEndpoint });
    new CfnOutput(this, "McpClientLinkList", { value: MCP_CLIENT_LINKS.join(" ") });
    new CfnOutput(this, "RenderStateMachineArn", { value: renderStateMachine.stateMachineArn });
    new CfnOutput(this, "SearchIndexQueueUrl", { value: searchIndexQueue.queueUrl });
    new CfnOutput(this, "UserPoolId", { value: userPool.userPoolId });
    new CfnOutput(this, "WebClientId", { value: webClient.userPoolClientId });
    new CfnOutput(this, "CognitoDomainUrl", { value: cognitoDomainUrl });
    new CfnOutput(this, "WebUrl", { value: webOriginUrl });
    new CfnOutput(this, "WebPublicUrl", { value: webPublicUrl });
    new CfnOutput(this, "MarketingPublicUrl", { value: marketingPublicUrl });
    new CfnOutput(this, "WebBucketName", { value: webBucket.bucketName });
    new CfnOutput(this, "WebDistributionId", { value: webDistribution.distributionId });
    new CfnOutput(this, "MarketingUrl", { value: marketingOriginUrl });
    new CfnOutput(this, "MarketingBucketName", { value: marketingBucket.bucketName });
    new CfnOutput(this, "MarketingDistributionId", { value: marketingDistribution.distributionId });
    new CfnOutput(this, "DbClusterArn", { value: dbClusterArn });
    new CfnOutput(this, "DbSecretArn", { value: dbSecretArn });
    new CfnOutput(this, "MediaBucketName", { value: mediaBucket.bucketName });
    new CfnOutput(this, "ApiFunctionName", { value: apiFunction.functionName });
    new CfnOutput(this, "PlanCheckFunctionName", { value: planCheckFunction.functionName });
    new CfnOutput(this, "PixelFunctionName", { value: pixelFunction.functionName });
    new CfnOutput(this, "ActivityRetentionFunctionName", { value: activityRetentionFunction.functionName });
    new CfnOutput(this, "PasswordResetFunctionName", { value: passwordResetFunction.functionName });
    new CfnOutput(this, "RenderQueueUrl", { value: renderQueue.queueUrl });
  }
}
