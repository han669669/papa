import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);

async function run(command, args) {
  try {
    const { stdout } = await execute(command, args, {
      timeout: 5000,
      windowsHide: true,
      env: { ...process.env, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off", GH_PROMPT_DISABLED: "1" },
    });
    return stdout;
  } catch {
    // CLI errors can include credentials, account details and local paths.
    return null;
  }
}

async function browserInstalled(name) {
  try {
    // The first run can precede npm ci. Check the full browser without launching it.
    const playwright = await import("playwright");
    accessSync(playwright[name].executablePath(), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function gitSummary(status, env) {
  const branch = status.match(/^# branch\.head (.+)$/m)?.[1];
  const dirty = status.split("\n").some((line) => line && !line.startsWith("# "));
  let label = "branch hidden";
  if (branch === "(detached)") label = "detached HEAD";
  else if (branch && /^[\w./-]{1,100}$/.test(branch)) {
    const sensitive = /\d{12}|\w{32}|gh[pousr]_|github_pat_|AKIA|ASIA|[spr]k_(live|test)_/.test(branch);
    const hasSecret = Object.entries(env).some(([name, value]) =>
      /KEY|TOKEN|SECRET|PASSWORD|INBOX/i.test(name) && value && branch.includes(value)
    );
    if (!sensitive && !hasSecret) label = branch;
  }
  return `${label} (${dirty ? "dirty" : "clean"})`;
}

export async function preflight(command = run, env = process.env) {
  const [git, python, tesseract, docker, gh, github, aws, identity] = await Promise.all([
    command("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch"]),
    command("python3", ["--version"]),
    command("tesseract", ["--version"]),
    command("docker", ["info", "--format", "{{.ServerVersion}}"]),
    command("gh", ["--version"]),
    command("gh", ["auth", "status", "--hostname", "github.com"]),
    command("aws", ["--version"]),
    command("aws", ["sts", "get-caller-identity", "--region", "ap-southeast-2"]),
  ]);
  const lines = ["Status  Check                    Result"];
  let failed = false;
  function check(name, ok, detail, required = false) {
    const status = ok ? "PASS" : required ? "FAIL" : "WARN";
    if (status === "FAIL") failed = true;
    lines.push(`${status.padEnd(8)}${name.padEnd(25)}${detail}`);
  }

  const node = process.versions.node;
  check("Node.js (22+)", Number(node.split(".")[0]) >= 22, node, true);
  check("Git", git !== null, git === null ? "missing or outside a working tree" : gitSummary(git, env), true);
  const version = python?.match(/^Python (3\.\d{1,3}\.\d{1,3})\b/)?.[1];
  check("Python (3.13 for pixels)", version?.startsWith("3.13."), version ?? "missing");
  const tessVersion = tesseract?.match(/^tesseract (\d{1,3}\.\d{1,3}\.\d{1,3})\b/)?.[1];
  check("Tesseract (pixels OCR)", Boolean(tessVersion), tessVersion ?? "missing (needed for local pixel tests)");
  const dockerVersion = docker?.trim().match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\b/)?.[1];
  check("Docker (CDK pixels)", Boolean(dockerVersion), dockerVersion ?? "not running (needed for CDK deploy)");
  check("GitHub CLI", gh !== null, gh === null ? "missing" : "installed");
  check("GitHub", github !== null, github === null ? "not signed in" : "signed in");
  const awsVersion = aws?.match(/^aws-cli\/(\d{1,3}\.\d{1,3}\.\d{1,3})\b/)?.[1];
  check("AWS CLI v2", awsVersion?.startsWith("2."), awsVersion ?? "missing");
  check("AWS", identity !== null, identity === null ? "not signed in" : "signed in");

  for (const browser of ["chromium", "webkit", "firefox"]) {
    const available = await browserInstalled(browser);
    check(browser, available, available ? "installed" : `npx playwright install --with-deps ${browser}`);
  }
  for (const key of [
    "PAPA_AGENTMAIL_API_KEY", "PAPA_AGENTMAIL_INBOX", "PAPA_E2E_FAL_KEY", "PAPA_E2E_PARALLEL_KEY",
    "PAPA_E2E_STACK", "PAPA_E2E_IMAGES", "PAPA_E2E_SHORT", "PAPA_E2E_ALLOW_PROD",
  ]) {
    const set = Boolean(env[key]?.trim());
    check(key, set, set ? "set" : "not set (optional for local checks)");
  }
  return { output: lines.join("\n"), exitCode: failed ? 1 : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { output, exitCode } = await preflight();
  console.log(output);
  process.exitCode = exitCode;
}
