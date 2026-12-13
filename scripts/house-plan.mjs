#!/usr/bin/env node
// Gives one workspace Papa.'s free "house" plan, or takes it away. For the owner of Papa. only: his own
// workspaces, test accounts, and a customer who pays by contact.
// Run (AWS access to the stack is needed; the app has no way to do this):
//   node scripts/house-plan.mjs --list
//   node scripts/house-plan.mjs --org <id> --plan team [--brands 12]                   (dry run: prints what it would do)
//   node scripts/house-plan.mjs --org <id> --plan team --name "<workspace name>" --apply
//   node scripts/house-plan.mjs --org <id> --remove --name "<workspace name>" --apply
// It calls the stack's house plan function (services/api/src/house-plan.ts), which does the work as the database
// owner, so it runs from any computer with AWS access. The app's own database user can only read the table
// (migration 0024), and no route, AI app or app function may call that function.
// a11-dev only. The go-live pull request adds production, with the owner's written yes.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const STACK = "PapaDevStack";
const REGION = "ap-southeast-2";
const PLANS = ["solo", "team", "agency"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Reads the command line. Anything it does not know is refused: a typing mistake never becomes a default. */
export function parseArgs(argv) {
  const args = { apply: false, remove: false, list: false, org: null, plan: null, brands: null, name: null };
  const fail = (reason) => ({ ok: false, reason });
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--apply" || flag === "--remove" || flag === "--list") {
      args[flag.slice(2)] = true;
      continue;
    }
    if (!["--org", "--plan", "--brands", "--name"].includes(flag)) return fail(`Unknown option: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return fail(`${flag} needs a value.`);
    if (args[flag.slice(2)] !== null) return fail(`${flag} is given twice.`);
    args[flag.slice(2)] = value;
    i += 1;
  }
  if (args.list) {
    if (argv.length !== 1) return fail("--list takes no other option.");
    return { ok: true, args };
  }
  if (!args.org || !UUID.test(args.org)) return fail("--org is the id of one workspace.");
  if (args.remove) {
    if (args.plan || args.brands) return fail("--remove takes no plan and no number of brands.");
  } else {
    if (!PLANS.includes(args.plan)) return fail("--plan is solo, team or agency.");
    if (args.brands !== null) {
      if (!/^[1-9]\d{0,3}$/.test(args.brands)) return fail("--brands is a whole number from 1 to 9999.");
      args.brands = Number(args.brands);
    }
  }
  if (args.apply && !args.name) return fail("--apply needs --name, the exact name of the workspace, so a wrong id changes nothing.");
  return { ok: true, args };
}

/** What the function is sent: the options, with nothing it does not know. */
export function request(args) {
  if (args.list) return { list: true };
  const { apply, remove, org, plan, brands, name } = args;
  return { apply, remove, org, plan, brands, name };
}

const aws = (...args) => execFileSync("aws", [...args, "--region", REGION, "--output", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Calls the stack's house plan function and gives its answer. A fault inside the function is thrown. */
function call(payload) {
  const name = JSON.parse(aws("cloudformation", "describe-stacks", "--stack-name", STACK, "--query", "Stacks[0].Outputs[?OutputKey=='HousePlanFunctionName'].OutputValue | [0]"));
  if (!name) throw new Error("The stack has no house plan function.");
  const dir = mkdtempSync(path.join(tmpdir(), "house-plan-"));
  const file = path.join(dir, "answer.json");
  try {
    // The function waits for a paused database by itself, up to about two minutes.
    const meta = JSON.parse(
      aws("lambda", "invoke", "--function-name", name, "--cli-binary-format", "raw-in-base64-out", "--cli-read-timeout", "200", "--payload", JSON.stringify(payload), file),
    );
    const answer = JSON.parse(readFileSync(file, "utf8"));
    if (meta.FunctionError) throw new Error(`The house plan function failed: ${answer?.errorMessage ?? meta.FunctionError}`);
    return answer;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.reason);
    process.exit(2);
  }
  const answer = call(request(parsed.args));
  for (const line of answer.lines ?? []) console.log(line);
  if (!answer.ok) {
    console.error(`Refused: ${answer.reason}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
