import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

const deploy = JSON.parse(readFileSync(new URL("../cdk.out/PapaGithubDeployStack.template.json", import.meta.url), "utf8"));

for (const stage of ["Dev", "Prod"]) {
  const template = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
  const { Resources, Outputs } = JSON.parse(readFileSync(template, "utf8"));
  const fn = Resources[Outputs.ApiFunctionName.Value.Ref].Properties;

  test(`${stage} accepts marketing form preflight and supplies the SES sender and configuration set`, () => {
    const api = Object.values(Resources).find((r) => r.Type === "AWS::ApiGatewayV2::Api");
    const cors = api.Properties.CorsConfiguration;
    assert.ok(cors.AllowMethods.includes("POST"));
    assert.ok(cors.AllowHeaders.includes("content-type"));
    if (stage === "Prod") {
      assert.ok(cors.AllowOrigins.includes("https://heypapa.pro"));
      assert.ok(!cors.AllowOrigins.includes("*"));
      assert.ok(cors.AllowOrigins.some((origin) => isDeepStrictEqual(origin, Outputs.MarketingUrl.Value)));
    } else {
      assert.ok(cors.AllowOrigins.includes("*"));
    }
    const env = fn.Environment.Variables;
    assert.equal(env.MAIL_FROM_ADDRESS, "han@heypapa.pro");
    assert.ok(env.MAIL_CONFIGURATION_SET);
  });

  test(`${stage} throttles contact submissions at API Gateway before invoking Lambda`, () => {
    const key = "POST /public/contact";
    const route = Object.entries(Resources).find(([, r]) => r.Type === "AWS::ApiGatewayV2::Route" && r.Properties.RouteKey === key);
    assert.ok(route, "Expected a dedicated contact route");
    const [routeId, { Properties: { ApiId } }] = route;
    const gatewayStage = Object.values(Resources).find((r) =>
      r.Type === "AWS::ApiGatewayV2::Stage" && r.Properties.StageName === "$default" && isDeepStrictEqual(r.Properties.ApiId, ApiId));
    assert.ok(gatewayStage.DependsOn.includes(routeId));
    assert.deepEqual(gatewayStage.Properties.RouteSettings[key], { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 });
  });

  test(`${stage} contact counters use an encrypted on-demand table and a single API action`, () => {
    const tableId = fn.Environment.Variables.CONTACT_RATE_LIMIT_TABLE.Ref;
    const table = Resources[tableId];
    assert.equal(table.Type, "AWS::DynamoDB::Table");
    assert.equal(table.Properties.BillingMode, "PAY_PER_REQUEST");
    assert.deepEqual(table.Properties.KeySchema, [{ AttributeName: "pk", KeyType: "HASH" }]);
    assert.deepEqual(table.Properties.AttributeDefinitions, [{ AttributeName: "pk", AttributeType: "S" }]);
    assert.deepEqual(table.Properties.TimeToLiveSpecification, { AttributeName: "expiresAt", Enabled: true });
    assert.equal(table.Properties.SSESpecification.SSEEnabled, true);

    const roleId = fn.Role["Fn::GetAtt"][0];
    const grants = Object.values(Resources)
      .filter((r) => r.Type === "AWS::IAM::Policy" && r.Properties.Roles.some((role) => role.Ref === roleId))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .filter((s) => s.Effect === "Allow" && [s.Action].flat().some((action) => action.startsWith("dynamodb:")));
    assert.deepEqual(grants, [{
      Effect: "Allow", Action: "dynamodb:UpdateItem", Resource: { "Fn::GetAtt": [tableId, "Arn"] },
    }]);

    const policy = deploy.Resources[deploy.Outputs[`${stage}CfnExecPolicyArn`].Value.Ref];
    const management = policy.Properties.PolicyDocument.Statement.find((s) => s.Sid === "ManageContactRateLimitTable");
    assert.ok(management.Action.includes("dynamodb:CreateTable"));
    assert.ok(management.Action.includes("dynamodb:UpdateTimeToLive"));
    assert.equal(management.Resource["Fn::Join"][1].at(-1), `:table/${table.Properties.TableName}`);
    assert.equal(table.Properties.TableName, `papa-${stage.toLowerCase()}-contact-rate-limit`);
  });
}
