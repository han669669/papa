import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Inspect the exact templates produced by npm run synth, including separately attached policies.
const arn = (id) => ({ "Fn::GetAtt": [id, "Arn"] });
const actions = (statements) => statements.flatMap((s) => s.Action).sort();
const paths = ["/v1/mfa/recover", "/v1/mfa/undo", "/v1/orgs/{orgId}/members/{userSub}/reset-mfa"];

for (const stage of ["Dev", "Prod"]) {
  const file = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
  const { Resources } = JSON.parse(readFileSync(file, "utf8"));
  const entries = (type) => Object.entries(Resources).filter(([, r]) => r.Type === type);
  const properties = (type) => entries(type).map(([, r]) => r.Properties);
  const functionId = (prefix) => entries("AWS::Lambda::Function").find(([id]) => id.startsWith(prefix))[0];
  const api = functionId("ApiFunction");
  const recovery = functionId("MfaRecoveryFunction");
  const env = Resources[recovery].Properties.Environment.Variables;

  function permissions(id) {
    const [roleId] = Resources[id].Properties.Role["Fn::GetAtt"];
    const role = Resources[roleId].Properties;
    assert.equal(role.ManagedPolicyArns.length, 1);
    assert.match(JSON.stringify(role.ManagedPolicyArns), /:policy\/service-role\/AWSLambdaBasicExecutionRole"/);
    const attached = (p) => p.Roles?.some((role) => role.Ref === roleId);
    assert.ok(!properties("AWS::IAM::ManagedPolicy").some(attached));
    const policies = [...(role.Policies ?? []), ...properties("AWS::IAM::Policy").filter(attached)];
    const grants = policies.flatMap((p) => p.PolicyDocument.Statement).filter((s) => s.Effect === "Allow");
    assert.ok(grants.every((s) => s.Action && s.Resource));
    return grants;
  }

  test(`${stage} API can only invoke pixels and itself and has no Cognito reset rights`, () => {
    const grants = permissions(api);
    const pixel = arn(functionId("PixelFunction"));
    const allowed = [arn(api), pixel, { "Fn::Join": ["", [pixel, ":*"]] }].map((r) => JSON.stringify(r));
    const cognito = [];
    for (const grant of grants) {
      for (const action of [grant.Action].flat()) {
        assert.doesNotMatch(action.split(":")[0], /[*?]/);
        if (/^cognito-idp:/i.test(action)) {
          assert.deepEqual(grant.Resource, arn(env.COGNITO_USER_POOL_ID.Ref));
          cognito.push(action);
        }
        if (/^lambda:/i.test(action)) {
          assert.equal(action, "lambda:InvokeFunction");
          for (const resource of [grant.Resource].flat()) assert.ok(allowed.includes(JSON.stringify(resource)));
        }
      }
    }
    assert.deepEqual(cognito.sort(), [
      "cognito-idp:AdminDeleteUser", "cognito-idp:AdminGetUser", "cognito-idp:AdminUserGlobalSignOut", "cognito-idp:ListUsers",
    ]);
  });

  test(`${stage} recovery can only use the pool, database and configured sender`, () => {
    const grants = permissions(recovery);
    const main = Resources[api].Properties.Environment.Variables;
    const names = ["COGNITO_USER_POOL_ID", "COGNITO_WEB_CLIENT_ID", "DB_CLUSTER_ARN", "DB_SECRET_ARN", "DB_NAME"];
    if (main.BILLING_LOCK) names.push("BILLING_LOCK");
    if (main.MAIL_FROM_ADDRESS) names.push("MAIL_FROM_ADDRESS", "MAIL_CONFIGURATION_SET");
    assert.deepEqual(env, Object.fromEntries(names.map((key) => [key, main[key]])));
    assert.deepEqual(actions(grants), [
      "cognito-idp:AdminGetUser", "cognito-idp:AdminResetUserPassword", "cognito-idp:AdminSetUserMFAPreference",
      "cognito-idp:AdminUserGlobalSignOut", "rds-data:BatchExecuteStatement", "rds-data:BeginTransaction",
      "rds-data:CommitTransaction", "rds-data:ExecuteStatement", "rds-data:RollbackTransaction",
      "secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue",
      ...(env.MAIL_FROM_ADDRESS ? ["ses:SendEmail"] : []),
    ]);
    for (const grant of grants) {
      for (const action of [grant.Action].flat()) {
        if (action.startsWith("cognito-idp:")) assert.deepEqual(grant.Resource, arn(env.COGNITO_USER_POOL_ID.Ref));
        if (action.startsWith("secretsmanager:")) assert.deepEqual(grant.Resource, env.DB_SECRET_ARN);
        if (action.startsWith("rds-data:")) assert.deepEqual(grant.Resource, env.DB_CLUSTER_ARN);
        if (action === "ses:SendEmail") {
          assert.equal(grant.Condition.StringEquals["ses:FromAddress"], env.MAIL_FROM_ADDRESS);
          assert.doesNotMatch(JSON.stringify(grant.Resource), /\*/);
        }
      }
    }
  });

  test(`${stage} only the three recovery POSTs go directly to recovery`, () => {
    const routes = properties("AWS::ApiGatewayV2::Route");
    const apiId = routes.find((r) => r.RouteKey === "$default").ApiId;
    const direct = [];
    for (const route of routes) {
      const [, target] = route.Target["Fn::Join"][1];
      const integration = Resources[target.Ref].Properties;
      if (integration.IntegrationUri["Fn::GetAtt"][0] !== recovery) continue;
      assert.equal(integration.IntegrationType, "AWS_PROXY");
      assert.equal(integration.PayloadFormatVersion, "2.0");
      assert.deepEqual(route.ApiId, apiId);
      assert.deepEqual(integration.ApiId, apiId);
      direct.push(route.RouteKey);
    }
    assert.deepEqual(direct.sort(), paths.map((path) => `POST ${path}`).sort());
    const invoke = properties("AWS::Lambda::Permission").filter((p) => JSON.stringify(p.FunctionName).includes(recovery));
    assert.equal(invoke.length, paths.length);
    for (const grant of invoke) {
      assert.equal(grant.Principal, "apigateway.amazonaws.com");
      assert.equal(grant.Action, "lambda:InvokeFunction");
      assert.deepEqual(grant.SourceArn["Fn::Join"][1].at(-2), apiId);
    }
    assert.deepEqual(invoke.map((p) => p.SourceArn["Fn::Join"][1].at(-1)).sort(),
      paths.map((path) => "/$default/POST" + path.replace(/\{[^}]+\}/g, "*")).sort());
  });
}
