import { handle } from "hono/aws-lambda";
import { createApp } from "./app.js";
import { createDataApiDb } from "./db/rls.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { PgPapaStore } from "./store/repository.js";

const region = process.env.AWS_REGION ?? "ap-southeast-2";
const dbClusterArn = process.env.DB_CLUSTER_ARN;
const dbSecretArn = process.env.DB_SECRET_ARN;
const dbName = process.env.DB_NAME ?? "papa";
const byokKmsKeyArn = process.env.BYOK_KMS_KEY_ARN;

const store =
  dbClusterArn && dbSecretArn && byokKmsKeyArn
    ? new PgPapaStore(
        createDataApiDb({ resourceArn: dbClusterArn, secretArn: dbSecretArn, database: dbName, region }),
        createAwsKmsVault({ keyArn: byokKmsKeyArn, region }),
      )
    : undefined;

const app = createApp({
  stage: process.env.PAPA_STAGE ?? "dev",
  region,
  cognitoIssuer: process.env.COGNITO_ISSUER,
  cognitoUserPoolId: process.env.COGNITO_USER_POOL_ID,
  webClientId: process.env.COGNITO_WEB_CLIENT_ID,
  store,
});

export const handler = handle(app);
