import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Inspect the exact templates produced by npm run synth.
function loadTemplate(stackName) {
  const file = new URL(`../cdk.out/${stackName}.template.json`, import.meta.url);
  return JSON.parse(readFileSync(file, "utf8"));
}

function entries(template, type) {
  return Object.entries(template.Resources).filter(([, r]) => r.Type === type);
}

for (const stack of ["PapaDevStack", "PapaProdStack"]) {
  test(`${stack} gives every web and MCP client the Papa. managed login style`, () => {
    const template = loadTemplate(stack);
    const clients = entries(template, "AWS::Cognito::UserPoolClient").map(([id]) => id);
    const styles = entries(template, "AWS::Cognito::ManagedLoginBranding").map(([, r]) => r.Properties);
    assert.ok(clients.length > 2);
    assert.deepEqual(styles.map((style) => style.ClientId.Ref).sort(), clients.sort());
    const logo = readFileSync(new URL("../../brand/wordmark/papa-wordmark-ink-transparent.svg", import.meta.url), "base64");
    for (const { Settings, Assets, UseCognitoProvidedValues } of styles) {
      assert.equal(UseCognitoProvidedValues, false);
      assert.equal(Settings.categories.global.colorSchemeMode, "LIGHT");
      assert.equal(Settings.components.pageBackground.lightMode.color, "fbfaf7ff");
      assert.deepEqual(Settings.components.form.lightMode, { backgroundColor: "ffffffff", borderColor: "e6e3dbff" });
      assert.equal(Settings.components.primaryButton.lightMode.defaults.backgroundColor, "191b19ff");
      assert.equal(Settings.componentClasses.link.lightMode.defaults.textColor, "1f7a7eff");
      assert.equal(Settings.componentClasses.focusState.lightMode.borderColor, "1f7a7eff");
      assert.equal(Settings.components.form.logo.enabled, true);
      assert.deepEqual(Assets, [{ Category: "FORM_LOGO", ColorMode: "LIGHT", Extension: "SVG", Bytes: logo }]);
    }
  });
}

test("PapaProdStack synthesises auth.heypapa.pro Cognito custom domain with us-east-1 cert and Route 53 aliases", () => {
  const template = loadTemplate("PapaProdStack");

  const domains = entries(template, "AWS::Cognito::UserPoolDomain");
  assert.equal(domains.length, 1);
  const [domainId, domainResource] = domains[0];
  assert.equal(domainResource.Properties.Domain, "auth.heypapa.pro");
  assert.equal(domainResource.Properties.ManagedLoginVersion, 2);

  const certArn = domainResource.Properties.CustomDomainConfig?.CertificateArn;
  assert.ok(certArn, "CustomDomainConfig.CertificateArn must be set on PapaProdStack");
  assert.match(
    JSON.stringify(certArn),
    /acm:us-east-1:.*:certificate\/e8d29ba8-c2e2-46d6-a60f-46ec9586c188/,
  );

  // Cognito requires the parent domain A record before creating a custom domain.
  const [apexAliasAId] = entries(template, "AWS::Route53::RecordSet").find(
    ([id]) => id.startsWith("ApexAliasA") && !id.startsWith("ApexAliasAAAA"),
  );
  const domainDependsOn = [domainResource.DependsOn ?? []].flat();
  assert.ok(domainDependsOn.includes(apexAliasAId), "CognitoDomain must depend on ApexAliasA");

  // WAF association and Managed Login branding keep their dependency on CognitoDomain.
  const [wafLink] = entries(template, "AWS::WAFv2::WebACLAssociation");
  assert.ok([wafLink[1].DependsOn ?? []].flat().includes(domainId));
  const brandings = entries(template, "AWS::Cognito::ManagedLoginBranding");
  assert.ok(brandings.length >= 2);
  for (const [, branding] of brandings) {
    assert.ok([branding.DependsOn ?? []].flat().includes(domainId));
  }

  // Route 53 A and AAAA alias records for auth.heypapa.pro pointing to the UserPoolDomain CloudFront distribution.
  const authRecords = entries(template, "AWS::Route53::RecordSet").filter(
    ([, r]) => r.Properties.Name === "auth.heypapa.pro.",
  );
  assert.deepEqual(
    authRecords.map(([, r]) => r.Properties.Type).sort(),
    ["A", "AAAA"],
  );
  for (const [, r] of authRecords) {
    const getAtt = r.Properties.AliasTarget.DNSName["Fn::GetAtt"];
    assert.ok(Array.isArray(getAtt), "Auth alias DNSName must use Fn::GetAtt");
    assert.ok(
      getAtt[0] === domainId || getAtt[0].startsWith(`${domainId.slice(0, 20)}`) || template.Resources[getAtt[0]]?.Type === "Custom::UserPoolCloudFrontDomainName",
      `Auth alias DNSName must point to CognitoDomain CloudFront distribution, got ${JSON.stringify(getAtt)}`,
    );
    assert.match(getAtt[1], /CloudFrontDistribution$/);
    assert.equal(r.Properties.AliasTarget.HostedZoneId["Fn::FindInMap"]?.[0], "AWSCloudFrontPartitionHostedZoneIdMap");
  }

  // API Lambda environment and stack output use https://auth.heypapa.pro.
  const [, apiFn] = entries(template, "AWS::Lambda::Function").find(([id]) => id.startsWith("ApiFunction"));
  assert.equal(apiFn.Properties.Environment.Variables.COGNITO_DOMAIN_URL, "https://auth.heypapa.pro");
  assert.equal(template.Outputs.CognitoDomainUrl.Value, "https://auth.heypapa.pro");
});

test("PapaDevStack keeps the Cognito prefix domain papa-dev-a11studio", () => {
  const template = loadTemplate("PapaDevStack");

  const domains = entries(template, "AWS::Cognito::UserPoolDomain");
  assert.equal(domains.length, 1);
  const [, domainResource] = domains[0];
  assert.equal(domainResource.Properties.Domain, "papa-dev-a11studio");
  assert.equal(domainResource.Properties.CustomDomainConfig, undefined);
  assert.equal(domainResource.Properties.ManagedLoginVersion, 2);

  const authRecords = entries(template, "AWS::Route53::RecordSet").filter(
    ([, r]) => r.Properties.Name === "auth.heypapa.pro.",
  );
  assert.equal(authRecords.length, 0);

  const expectedDevUrl = ["https://", domainResource.Properties.Domain, ".auth.", "ap-southeast-2", ".amazoncognito.com"].join("");
  const [, apiFn] = entries(template, "AWS::Lambda::Function").find(([id]) => id.startsWith("ApiFunction"));
  assert.equal(apiFn.Properties.Environment.Variables.COGNITO_DOMAIN_URL, expectedDevUrl);
  assert.equal(template.Outputs.CognitoDomainUrl.Value, expectedDevUrl);
});

test("PapaDnsStack includes the ACM validation CNAME for auth.heypapa.pro", () => {
  const template = loadTemplate("PapaDnsStack");
  const record = entries(template, "AWS::Route53::RecordSet").find(
    ([, r]) => r.Properties.Name === "_568448a0c088fca11d5aa23b513f7e31.auth.heypapa.pro.",
  );
  assert.ok(record, "Expected ACM validation CNAME for auth.heypapa.pro");
  assert.equal(record[1].Properties.Type, "CNAME");
  assert.deepEqual(record[1].Properties.ResourceRecords, [
    "_ec9c8c2a8bd2729ef9bb2013767c55ed.wzccmgtwzk.acm-validations.aws.",
  ]);
});
