import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

for (const stage of ["Dev", "Prod"]) {
  test(`${stage} accepts marketing form preflight and supplies the SES sender and configuration set`, () => {
    const template = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
    const { Resources, Outputs } = JSON.parse(readFileSync(template, "utf8"));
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
    const env = Resources[Outputs.ApiFunctionName.Value.Ref].Properties.Environment.Variables;
    assert.equal(env.MAIL_FROM_ADDRESS, "han@heypapa.pro");
    assert.ok(env.MAIL_CONFIGURATION_SET);
  });
}
