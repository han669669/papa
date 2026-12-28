import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { CopyObjectCommand, DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { handle } from "hono/aws-lambda";
import { createReviewQueue, reviewMailEvent, reviewMailFailure, sendReviewMail } from "./review-mail.js";
import { createApiApp } from "./app.js";
import { createContactRateLimiter } from "./contact-rate-limit.js";
import { isRemovalEvent, orphanRemovalId, removeDueOrg, removeExpiredDeletedItems, removeExpiredOrgs, type OrgRemovalDeps } from "./org-removal.js";
import { createCognitoMfaChecker, createCognitoDirectory } from "./auth/mfa.js";
import { createAccountRemover, retryAccountRemovals } from "./auth/account.js";
import { createKmsOAuthSealer } from "./auth/oauth.js";
import { createAppClientReader } from "./auth/app-clients.js";
import { createStripePlanChange } from "./billing/change.js";
import { createStripeBilling } from "./billing/checkout.js";
import { createStripePlanEnd, endPlanOnRemoval } from "./billing/closed.js";
import { createSecretReader, type SecretReader } from "./billing/secrets.js";
import { createStripeDisputeLister, createStripeDisputeReader, createStripeSubscriptionLister, createStripeSubscriptionReader, createStripeTrialEnder } from "./billing/stripe.js";
import { createSsmBillingGate, markBillingGateDirty } from "./billing/billing-gate.js";
import { isPlanCheckEvent, PLAN_CHECK_BUDGET_MS, runGatedPlanCheck } from "./billing/plan-check.js";
import { createCognitoUnconfirmedAccounts, isUnconfirmedRemovalEvent, removeUnconfirmedAccounts } from "./auth/unconfirmed.js";
import { createSesContactMailer, createSesFirstDraftsMailer, createSesInviteMailer, createSesMfaMailer, createSesPlanMailer, createSesReadOnlyMailer, createSesReviewMailer } from "./providers/mail.js";
import { isTrialMailEvent, sendFirstDraftsMails } from "./billing/trial-mail.js";
import { isReadOnlyKeepEvent, keepReadOnlyWorkspaces } from "./billing/keep.js";
import { isPlanMailEvent, runGatedPlanMail, sendPlanMails } from "./billing/plan-mail.js";
import { createDataApiDb } from "./db/rls.js";
import { withWakeSource } from "./db/wake-log.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { PgPapaStore } from "./store/repository.js";

const region = process.env.AWS_REGION ?? "ap-southeast-2";
const pool = process.env.COGNITO_USER_POOL_ID;
const mfaDirectory = pool ? createCognitoDirectory({ region, userPoolId: pool }) : undefined;
const dbClusterArn = process.env.DB_CLUSTER_ARN;
const dbSecretArn = process.env.DB_SECRET_ARN;
const dbName = process.env.DB_NAME ?? "papa";
const byokKmsKeyArn = process.env.BYOK_KMS_KEY_ARN;
const renderStateMachineArn = process.env.RENDER_STATE_MACHINE_ARN;
const renderQueueUrl = process.env.RENDER_QUEUE_URL;
const searchIndexQueueUrl = process.env.SEARCH_INDEX_QUEUE_URL;
const mediaBucketName = process.env.MEDIA_BUCKET;
const pixelFunctionName = process.env.PIXEL_FUNCTION_NAME;
const mailFromAddress = process.env.MAIL_FROM_ADDRESS;
const mailConfigurationSet = process.env.MAIL_CONFIGURATION_SET;
const contactTable = process.env.CONTACT_RATE_LIMIT_TABLE;
const webAppUrl = process.env.WEB_APP_URL;
const mcpAppClientsParameter = process.env.MCP_APP_CLIENTS_PARAMETER;
const cognitoDomainUrl = process.env.COGNITO_DOMAIN_URL;
const stripeSecretKeyName = process.env.STRIPE_SECRET_KEY_NAME;
// One reader for one secret: each part that talks to Stripe uses the same kept key.
const stripeSecrets = new Map<string, SecretReader>();
function stripeSecret(secretName: string): SecretReader {
  const kept = stripeSecrets.get(secretName) ?? createSecretReader({ region, secretName });
  stripeSecrets.set(secretName, kept);
  return kept;
}
const stripeWebhookSecretName = process.env.STRIPE_WEBHOOK_SECRET_NAME;
const billingGatePrefix = process.env.BILLING_GATE_PREFIX;

const sfn = renderStateMachineArn ? new SFNClient({ region }) : undefined;
const sqs = renderQueueUrl || searchIndexQueueUrl ? new SQSClient({ region }) : undefined;
const s3 = mediaBucketName
  ? new S3Client({ region, requestChecksumCalculation: "WHEN_REQUIRED" })
  : undefined;
const lambdaClient = pixelFunctionName ? new LambdaClient({ region }) : undefined;

const store =
  dbClusterArn && dbSecretArn && byokKmsKeyArn
    ? new PgPapaStore(
        createDataApiDb({ resourceArn: dbClusterArn, secretArn: dbSecretArn, database: dbName, region }),
        createAwsKmsVault({ keyArn: byokKmsKeyArn, region }),
      )
    : undefined;

// The emails about a plan. No configuration set, no mail, as for every other email.
const planMails =
  store && mailFromAddress && mailConfigurationSet && webAppUrl
    ? (budgetMs?: number) =>
        sendPlanMails({ store, send: createSesPlanMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet }), webAppUrl, budgetMs })
    : undefined;

const reviewMailer =
  mailFromAddress && mailConfigurationSet && webAppUrl
    ? createSesReviewMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet })
    : undefined;
const functionName = process.env.AWS_LAMBDA_FUNCTION_NAME;
const billingGateFallbackClient = billingGatePrefix && functionName ? new LambdaClient({ region }) : undefined;
const billingGate = billingGatePrefix
  ? createSsmBillingGate({
      region,
      prefix: billingGatePrefix,
      onDirtyExhausted:
        billingGateFallbackClient && functionName
          ? async (opts) => {
              await billingGateFallbackClient.send(
                new InvokeCommand({
                  FunctionName: functionName,
                  InvocationType: "Event",
                  Payload: new TextEncoder().encode(JSON.stringify({ markBillingGateDirty: opts })),
                }),
              );
            }
          : undefined,
    })
  : undefined;

const config: Parameters<typeof createApiApp>[0] = {
  enqueueReviewMail: reviewMailer && functionName ? createReviewQueue(region, functionName) : undefined,
  stage: process.env.PAPA_STAGE ?? "dev",
  region,
  cognitoIssuer: process.env.COGNITO_ISSUER,
  cognitoUserPoolId: process.env.COGNITO_USER_POOL_ID,
  webClientId: process.env.COGNITO_WEB_CLIENT_ID,
  cognitoDomainUrl: process.env.COGNITO_DOMAIN_URL,
  hasMfa: process.env.COGNITO_USER_POOL_ID
    ? createCognitoMfaChecker({ region, userPoolId: process.env.COGNITO_USER_POOL_ID })
    : undefined,
  mfaDirectory,
  accountRemoval: pool && mfaDirectory
    ? { signOutEverywhere: mfaDirectory.signOutEverywhere, deleteUser: createAccountRemover(region, pool) }
    : undefined,
  oauth:
    mcpAppClientsParameter && cognitoDomainUrl && byokKmsKeyArn && webAppUrl
      ? {
          signInUrl: cognitoDomainUrl,
          approvalUrl: `${webAppUrl.replace(/\/$/, "")}/connect`,
          appClients: createAppClientReader({ region, parameterName: mcpAppClientsParameter }),
          sealer: createKmsOAuthSealer({ keyArn: byokKmsKeyArn, region }),
        }
      : undefined,
  store,
  webAppUrl,
  // The switch for purchases: on only where the stack says so, and only with a Stripe key to use.
  billing:
    process.env.BILLING_CHECKOUT === "on" && stripeSecretKeyName
      ? {
          stripe: createStripeBilling(stripeSecret(stripeSecretKeyName)),
          change: createStripePlanChange(stripeSecret(stripeSecretKeyName), createStripeSubscriptionReader(stripeSecret(stripeSecretKeyName))),
          end: createStripePlanEnd(stripeSecret(stripeSecretKeyName), createStripeSubscriptionReader(stripeSecret(stripeSecretKeyName))),
        }
      : undefined,
  // The lock for a workspace that never had a plan. Off unless the stack says so.
  billingLock: process.env.BILLING_LOCK === "on",
  stripe:
    stripeSecretKeyName && stripeWebhookSecretName
      ? {
          webhookSecret: createSecretReader({ region, secretName: stripeWebhookSecretName }),
          fetchSubscription: createStripeSubscriptionReader(stripeSecret(stripeSecretKeyName)),
          endTrial: createStripeTrialEnder(stripeSecret(stripeSecretKeyName)),
          fetchDispute: createStripeDisputeReader(stripeSecret(stripeSecretKeyName)),
        }
      : undefined,
  sendPlanMails: planMails ? () => planMails(2_000) : undefined,
  markBillingGateDirty: billingGate ? (opts) => markBillingGateDirty(billingGate, opts) : undefined,
  contactRateLimiter: contactTable ? createContactRateLimiter(region, contactTable) : undefined,
  sendContactMail:
    mailFromAddress && mailConfigurationSet
      ? createSesContactMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet })
      : undefined,
  sendInviteMail:
    // No configuration set, no mail: the set is what suppresses bounced addresses and needs TLS.
    mailFromAddress && mailConfigurationSet && webAppUrl
      ? createSesInviteMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet })
      : undefined,
  sendMfaMail:
    mailFromAddress && mailConfigurationSet && webAppUrl
      ? createSesMfaMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet })
      : undefined,
  enqueueRender:
    sfn && renderStateMachineArn
      ? async (msg) => {
          await sfn.send(
            new StartExecutionCommand({
              stateMachineArn: renderStateMachineArn,
              name: `render-${msg.jobId}`,
              input: JSON.stringify(msg),
            }),
          );
        }
      : sqs && renderQueueUrl
        ? async (msg) => {
            await sqs.send(
              new SendMessageCommand({
                QueueUrl: renderQueueUrl,
                MessageBody: JSON.stringify(msg),
              }),
            );
          }
        : undefined,
  enqueueSearchIndex:
    sqs && searchIndexQueueUrl
      ? async (orgId, options) => {
          await sqs.send(
            new SendMessageCommand({
              QueueUrl: searchIndexQueueUrl,
              MessageBody: JSON.stringify({ orgId, ...(options?.purgeOrg ? { purgeOrg: true } : {}) }),
            }),
          );
        }
      : undefined,
  invokePixels:
    lambdaClient && pixelFunctionName
      ? async (payload) => {
          const out = await lambdaClient.send(
            new InvokeCommand({
              FunctionName: pixelFunctionName,
              Payload: new TextEncoder().encode(JSON.stringify(payload)),
            }),
          );
          if (out.FunctionError) throw new Error("Pixel Lambda execution failed.");
          const decoded = out.Payload ? new TextDecoder().decode(out.Payload) : "{}";
          return JSON.parse(decoded) as Record<string, unknown>;
        }
      : undefined,
  exportStorage:
    s3 && mediaBucketName && byokKmsKeyArn
      ? {
          async writeArtifact(key, body, contentType) {
            await s3.send(
              new PutObjectCommand({
                Bucket: mediaBucketName,
                Key: key,
                Body: body,
                ContentType: contentType,
                ServerSideEncryption: "aws:kms",
                SSEKMSKeyId: byokKmsKeyArn,
              }),
            );
          },
          async presignDownload(key, expiresInSeconds = 300) {
            return getSignedUrl(
              s3,
              new GetObjectCommand({ Bucket: mediaBucketName, Key: key }),
              { expiresIn: expiresInSeconds },
            );
          },
          async presignUpload(key, contentType, expiresInSeconds = 300) {
            return getSignedUrl(
              s3,
              new PutObjectCommand({
                Bucket: mediaBucketName,
                Key: key,
                ContentType: contentType,
              }),
              { expiresIn: expiresInSeconds },
            );
          },
          async sealUpload(fromKey, toKey) {
            try {
              await s3.send(
                new CopyObjectCommand({
                  Bucket: mediaBucketName,
                  CopySource: `${mediaBucketName}/${fromKey}`,
                  Key: toKey,
                  ServerSideEncryption: "aws:kms",
                  SSEKMSKeyId: byokKmsKeyArn,
                }),
              );
              return true;
            } catch (err) {
              if (err instanceof Error && err.name === "NoSuchKey") return false;
              throw err;
            }
          },
          async deleteMediaKeys(keys) {
            const safeKeys = keys.filter((k) => /^obj\/[a-f0-9-]+\.(png|jpg|jpeg|webp|json|zip)$/.test(k));
            if (safeKeys.length !== keys.length) throw new Error("media_delete_invalid_key");
            for (let i = 0; i < safeKeys.length; i += 1000) {
              const chunk = safeKeys.slice(i, i + 1000);
              const res = await s3.send(
                new DeleteObjectsCommand({
                  Bucket: mediaBucketName,
                  Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true },
                }),
              );
              // A fulfilled call can still name files it did not delete. The caller keeps its records and tries again.
              if (res.Errors?.length) {
                throw new Error(`media_delete_failed ${res.Errors.length} ${res.Errors[0]?.Code ?? "Unknown"}`);
              }
            }
          },
        }
      : undefined,
};

const app = createApiApp(config);
const http = handle(app);

// A scheduled run that reads the database twice at once still logs one wake. A web request names its own kind.
export const handler: typeof http = (event, context) => withWakeSource("background", () => run(event, context));

const run: typeof http = async (event, context) => {
  const review = reviewMailEvent(event);
  if (review) {
    if (store && reviewMailer && webAppUrl) {
      await sendReviewMail(review, store, reviewMailer, webAppUrl, () => context?.getRemainingTimeInMillis() ?? 0);
    } else {
      reviewMailFailure("unconfigured");
    }
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  if (
    event &&
    typeof event === "object" &&
    "markBillingGateDirty" in event &&
    !("requestContext" in event) &&
    (event as { markBillingGateDirty?: unknown }).markBillingGateDirty &&
    typeof (event as { markBillingGateDirty?: unknown }).markBillingGateDirty === "object"
  ) {
    const flags = (event as { markBillingGateDirty: { plan?: boolean; mail?: boolean } }).markBillingGateDirty;
    if (billingGate) {
      if (flags.plan) await billingGate.markPlanDirty({ throwOnError: true });
      if (flags.mail) await billingGate.markMailDirty({ throwOnError: true });
    }
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  if (isPlanMailEvent(event)) {
    if (!store || !mailFromAddress || !mailConfigurationSet || !webAppUrl) {
      throw new Error("No database or no mail is set for the emails about a plan.");
    }
    const force = (event as { force?: unknown }).force === true;
    const result = await runGatedPlanMail({
      store,
      send: createSesPlanMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet }),
      webAppUrl,
      gate: billingGate,
      force,
      getRemainingTimeInMillis: context?.getRemainingTimeInMillis ? () => context.getRemainingTimeInMillis() : undefined,
    });
    if (result.skipped) {
      console.log(`plan_mails_skipped ${result.skipped}`);
    } else {
      console.log(`plan_mails_sent ${result.sent} left ${result.left} owed_by_date ${result.owed}`);
    }
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  if (isTrialMailEvent(event)) {
    if (!store) throw new Error("No database is set for the day-3 email of the trial.");
    // No configuration set, no mail, as for every other email.
    if (!mailFromAddress || !mailConfigurationSet || !webAppUrl) throw new Error("No mail is set for the day-3 email of the trial.");
    const send = createSesFirstDraftsMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet });
    const { sent, left } = await sendFirstDraftsMails({ store, send, webAppUrl });
    console.log(`first_drafts_mails_sent ${sent} left ${left}`);
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  if (isPlanCheckEvent(event)) {
    // A stage with no Stripe has no plan to check.
    if (!store || !stripeSecretKeyName) {
      console.log("plan_check_off");
      return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
    }
    const only = (event as { only?: unknown }).only;
    if (only !== undefined && (typeof only !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(only))) {
      throw new Error("The check of one workspace's plan needs its id.");
    }
    // Share one Stripe deadline across the initial read, locked recheck and any repeat-trial calls.
    // Leave at least ten seconds for the database transaction and run log.
    const key = stripeSecret(stripeSecretKeyName);
    const remaining = context?.getRemainingTimeInMillis() ?? 30_000;
    const budgetMs = Math.min(PLAN_CHECK_BUDGET_MS, Math.max(0, remaining - 10_000));
    const stripeUntil = Date.now() + budgetMs;
    // A run with a fault logs one word, which reaches an alarm when three runs in a row have one.
    const force = (event as { force?: unknown }).force === true;
    const count = await runGatedPlanCheck({
      store,
      budgetMs,
      stripe: {
        fetchSubscription: createStripeSubscriptionReader(key, stripeUntil),
        endTrial: createStripeTrialEnder(key, stripeUntil),
        fetchDispute: createStripeDisputeReader(key),
        listSubscriptionsSince: createStripeSubscriptionLister(key),
        listDisputesSince: createStripeDisputeLister(key),
      },
      live: config.stage === "prod",
      only,
      gate: billingGate,
      force,
    }).catch((error: unknown) => {
      // The check of one workspace by hand logs another word, so it sets off no alarm.
      console.error(`${only ? "plan_check_one_failed" : "plan_check_run_failed"} ${error instanceof Error ? error.name : "unknown"}`);
      throw error;
    });
    if (count.skipped) {
      console.log(`plan_check_skipped ${count.skipped}`);
    } else {
      if (count.failed && !only) console.error(`plan_check_run_failed ${count.failed}`);
      console.log(`plan_check checked ${count.checked} changed ${count.corrected} gone ${count.missing} failed ${count.failed} left ${count.left}`);
    }
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  if (isReadOnlyKeepEvent(event)) {
    if (!store) throw new Error("No database is set for the 90 days of a read-only workspace.");
    // No mail, no step: a workspace is never deleted without its last email.
    if (!mailFromAddress || !mailConfigurationSet || !webAppUrl) throw new Error("No mail is set for the 90 days of a read-only workspace.");
    const send = createSesReadOnlyMailer({ region, fromAddress: mailFromAddress, configurationSet: mailConfigurationSet });
    const { mails, deleted, left } = await keepReadOnlyWorkspaces({ store, send, webAppUrl });
    console.log(`read_only_keep mails ${mails} deleted ${deleted} left ${left}`);
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  if (isUnconfirmedRemovalEvent(event)) {
    const userPoolId = process.env.COGNITO_USER_POOL_ID;
    if (!userPoolId) throw new Error("No user pool is set for the removal of accounts never confirmed.");
    const only = (event as { only?: unknown }).only;
    if (only !== undefined && (typeof only !== "string" || only.length === 0 || only.length > 320)) throw new Error("The account to remove is not a name.");
    const count = await removeUnconfirmedAccounts({ accounts: createCognitoUnconfirmedAccounts({ region, userPoolId }), only });
    console.log(`unconfirmed_accounts removed ${count.removed} failed ${count.failed} left ${count.left}${count.more ? " and more" : ""}`);
    // A fault reaches the function's alarm. The next day tries again.
    if (count.failed) throw new Error(`${count.failed} account(s) never confirmed could not be removed.`);
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  const orphanId = orphanRemovalId(event);
  if (orphanId || isRemovalEvent(event)) {
    if (!store) throw new Error("No database is set for the removal of closed workspaces.");
    const planEnd = config.billing?.end;
    const deleteMediaKeys = config.exportStorage ? (keys: string[]) => config.exportStorage!.deleteMediaKeys(keys) : undefined;
    const removal: OrgRemovalDeps = {
      store,
      deleteMediaKeys,
      purgeSearch: config.enqueueSearchIndex ? (orgId) => config.enqueueSearchIndex!(orgId, { purgeOrg: true }) : undefined,
      endPlan: planEnd ? (orgId, billing) => endPlanOnRemoval({ end: planEnd }, orgId, billing) : undefined,
    };
    if (orphanId) {
      const removed = await removeDueOrg(removal, orphanId);
      return { statusCode: removed ? 200 : 409, body: removed ? "removed" : "skipped" } as Awaited<ReturnType<typeof http>>;
    }
    // A fault in one removal must not stop the others. Failures reach the function's alarm.
    const runs = await Promise.allSettled([
      removeExpiredDeletedItems({ store, deleteMediaKeys }),
      removeExpiredOrgs(removal),
      config.accountRemoval && retryAccountRemovals(store, config.accountRemoval),
    ]);
    const [items, orgs, accounts] = runs;
    if (items.status === "fulfilled") console.log(`deleted_items_removed ${items.value}`);
    if (orgs.status === "fulfilled") console.log(`closed_workspaces_removed ${orgs.value}`);
    if (accounts.status === "fulfilled" && accounts.value !== undefined) console.log(`account_removals_finished ${accounts.value}`);
    const faults = runs.flatMap((run) => (run.status === "rejected" ? [run.reason as unknown] : []));
    if (faults.length > 1) throw new AggregateError(faults, faults.map((fault) => String(fault)).join("; "));
    if (faults.length === 1) throw faults[0];
    return { statusCode: 200, body: "" } as Awaited<ReturnType<typeof http>>;
  }
  return http(event, context);
};
