#!/usr/bin/env node
// Node 22.18+. Dry run: node scripts/orphan-workspaces.mjs [--stack PapaDevStack|PapaProdStack]
// --apply checks every active member again under lock and permanently removes confirmed orphans.
// Production always requires PAPA_ALLOW_PROD=yes. Run only after deploying the stack and migration 0047.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { BeginTransactionCommand, CommitTransactionCommand, ExecuteStatementCommand, RDSDataClient, RollbackTransactionCommand } from "@aws-sdk/client-rds-data";
import { checkPool, scanPage } from "../services/api/src/orphan-scan.ts";

const region = "ap-southeast-2";

export function parseArgs(argv, env = process.env) {
  let stack;
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--apply" && !apply) apply = true;
    else if (argv[i] === "--stack" && !stack) {
      stack = argv[++i];
      if (!["PapaDevStack", "PapaProdStack"].includes(stack)) throw new Error("Invalid stack.");
    } else throw new Error("Unknown or duplicate option.");
  }
  if (stack === "PapaProdStack" && env.PAPA_ALLOW_PROD !== "yes") throw new Error("Production needs PAPA_ALLOW_PROD=yes.");
  return { stack: stack ?? "PapaDevStack", apply };
}

function outputs(stack) {
  const data = JSON.parse(execFileSync("aws", [
    "cloudformation", "describe-stacks", "--stack-name", stack, "--region", region, "--output", "json",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const [found] = data.Stacks;
  if (found.StackName !== stack) throw new Error("Unexpected stack.");
  const out = Object.fromEntries(found.Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  const database = stack === "PapaDevStack" ? ["OrphanWorkspacesFunctionName"] : ["DbClusterArn", "DbAdminSecretArn"];
  for (const key of [...database, "UserPoolId", "ApiFunctionName"]) {
    if (!out[key]) throw new Error("Incomplete stack.");
  }
  return out;
}

export function dataApi(out, client = new RDSDataClient({ region })) {
  const target = { resourceArn: out.DbClusterArn, secretArn: out.DbAdminSecretArn };
  return async (work) => {
    const { transactionId } = await client.send(new BeginTransactionCommand({ ...target, database: "papa" }));
    if (!transactionId) throw new Error("Missing transaction.");
    const tx = { ...target, transactionId };
    try {
      const result = await work(async (sql, value) => {
        const response = await client.send(new ExecuteStatementCommand({
          ...tx, database: "papa", sql: sql.replaceAll("$1", ":arg"),
          parameters: value === undefined ? [] : [{ name: "arg", value: { stringValue: value } }],
          includeResultMetadata: true,
        }));
        // An absent result must never be interpreted as an empty member list.
        if (!response.records || !response.columnMetadata) throw new Error("Incomplete database response.");
        return response.records.map((fields) => Object.fromEntries(fields.map((field, i) =>
          [response.columnMetadata[i].label ?? response.columnMetadata[i].name, field.stringValue ?? field.longValue])));
      });
      await client.send(new CommitTransactionCommand(tx));
      return result;
    } catch (error) {
      await client.send(new RollbackTransactionCommand(tx)).catch(() => {});
      throw error;
    }
  };
}

async function invoke(name, event) {
  const client = new LambdaClient({ region, maxAttempts: 1 });
  const result = await client.send(new InvokeCommand({ FunctionName: name, Payload: Buffer.from(JSON.stringify(event)) }));
  if (result.FunctionError || !result.Payload) throw new Error("Workspace operation failed.");
  return JSON.parse(Buffer.from(result.Payload).toString("utf8"));
}

export async function run({ apply }, page, remove, print = console.log) {
  let after = null;
  do {
    const result = await page({ apply, after });
    for (const { org_id, created, members, brands, briefs } of result.orphans) {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(org_id) || !/^\d{4}-\d{2}-\d{2}$/.test(created)
        || ![members, brands, briefs].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error("Invalid workspace result.");
      // The daily task may already have finished this committed removal.
      if (apply) {
        const response = await remove(org_id);
        if (response.statusCode === 409 && response.body === "skipped") continue;
        if (response.statusCode !== 200 || response.body !== "removed") throw new Error("Removal was not confirmed.");
      }
      print(JSON.stringify({ org_id, created, members, brands, briefs }));
    }
    after = result.after;
  } while (after);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const out = outputs(options.stack);
  const page = options.stack === "PapaDevStack"
    ? (request) => invoke(out.OrphanWorkspacesFunctionName, request)
    : (request) => scanPage(request, dataApi(out), checkPool(out.UserPoolId));
  await run(options, page, (id) => invoke(out.ApiFunctionName, { removeOrphanId: id }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Workspace scan stopped. Check the stack, AWS access and production guard. Committed removals retry daily.");
    process.exitCode = 1;
  });
}
