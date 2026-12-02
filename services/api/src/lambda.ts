import { handle } from "hono/aws-lambda";
import { createApp } from "./app.js";

const app = createApp({
  stage: process.env.PAPA_STAGE ?? "dev",
  region: process.env.AWS_REGION ?? "ap-southeast-2",
  cognitoIssuer: process.env.COGNITO_ISSUER,
  cognitoUserPoolId: process.env.COGNITO_USER_POOL_ID,
});

export const handler = handle(app);
