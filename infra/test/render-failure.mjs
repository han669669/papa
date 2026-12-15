import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

for (const stage of ["Dev", "Prod"]) {
  test(`${stage} records a timeout or worker exception without retrying the image or forwarding the raw cause`, () => {
    const template = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
    const { Resources } = JSON.parse(readFileSync(template, "utf8"));
    const machine = Object.values(Resources).find((r) => r.Type === "AWS::StepFunctions::StateMachine");
    const [, parts] = machine.Properties.DefinitionString["Fn::Join"];
    const definition = JSON.parse(parts.map((part) => typeof part === "string" ? part : part["Fn::GetAtt"][0]).join(""));
    const render = definition.States[definition.StartAt];
    assert.deepEqual(render.Retry.flatMap((rule) => rule.ErrorEquals), ["Lambda.TooManyRequestsException"]);
    assert.ok(render.TimeoutSeconds > Resources[render.Resource].Properties.Timeout);
    assert.deepEqual(render.Catch, [{ ErrorEquals: ["States.ALL"], ResultPath: null, Next: "RecordRenderFailure" }]);
    const recorder = definition.States.RecordRenderFailure;
    assert.equal(recorder.Resource, render.Resource);
    assert.deepEqual(recorder.Parameters, {
      recordFailure: true, "orgId.$": "$.orgId", "jobId.$": "$.jobId", "creativeId.$": "$.creativeId",
    });
    assert.equal(definition.States[recorder.Next].Type, "Fail");
    assert.equal(recorder.Catch[0].Next, recorder.Next);
    assert.ok(definition.TimeoutSeconds > 600 + render.TimeoutSeconds + 6 * recorder.TimeoutSeconds + 124);
  });
}
