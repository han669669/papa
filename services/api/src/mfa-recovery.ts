import { handle } from "hono/aws-lambda";
import { createCognitoMfaChecker } from "./auth/mfa.js";
import { createCognitoMfaRecovery } from "./auth/cognito-recovery.js";
import { createMfaRecoveryApp } from "./auth/recovery-routes.js";
import { createDataApiDb } from "./db/rls.js";
import { createSesMfaMailer } from "./providers/mail.js";
import { PgPapaStore } from "./store/repository.js";

const region = process.env.AWS_REGION ?? "ap-southeast-2";
const userPoolId = process.env.COGNITO_USER_POOL_ID;
const webClientId = process.env.COGNITO_WEB_CLIENT_ID;
const resourceArn = process.env.DB_CLUSTER_ARN;
const secretArn = process.env.DB_SECRET_ARN;
const fromAddress = process.env.MAIL_FROM_ADDRESS;
const configurationSet = process.env.MAIL_CONFIGURATION_SET;
if (!userPoolId || !webClientId || !resourceArn || !secretArn) {
  throw new Error("MFA recovery environment is incomplete.");
}

// The shared store also handles provider keys and review links. Recovery has no vault.
function unavailable(): never {
  throw new Error("The vault is unavailable during MFA recovery.");
}

const store = new PgPapaStore(
  createDataApiDb({ region, resourceArn, secretArn, database: process.env.DB_NAME ?? "papa" }),
  { encrypt: unavailable, decrypt: unavailable },
);

export const handler = handle(createMfaRecoveryApp({
  store,
  cognitoUserPoolId: userPoolId,
  webClientId,
  hasMfa: createCognitoMfaChecker({ region, userPoolId }),
  mfaRecovery: createCognitoMfaRecovery({ region, userPoolId }),
  billingLock: process.env.BILLING_LOCK === "on",
  sendMfaMail: fromAddress && configurationSet
    ? createSesMfaMailer({ region, fromAddress, configurationSet })
    : undefined,
}));
