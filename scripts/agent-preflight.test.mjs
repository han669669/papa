import { expect, it } from "vitest";
import { preflight } from "./agent-preflight.mjs";

it("shows only presence and sign-in status for private inputs and CLI output", async () => {
  const secret = "private-test-value";
  const account = "1".repeat(12);
  const command = async (name, args) => {
    if (name === "git") return `# branch.head docs/handover\n? ${secret}\n`;
    if (name === "python3") return `Python 3.13.1 ${secret}`;
    if (name === "tesseract") return `tesseract 5.5.1 ${secret}`;
    if (name === "docker") return `27.3.1 ${secret}`;
    if (name === "aws" && args[0] === "--version") return `aws-cli/2.20.0 ${secret}`;
    return `arn:aws:iam::${account}:user/${secret}`;
  };
  const { output, exitCode } = await preflight(command, {
    PAPA_AGENTMAIL_API_KEY: secret,
    PAPA_AGENTMAIL_INBOX: secret,
    PAPA_E2E_FAL_KEY: secret,
    PAPA_E2E_PARALLEL_KEY: secret,
  });
  expect(exitCode).toBe(0);
  expect(output).toContain("docs/handover (dirty)");
  expect(output).toMatch(/PASS +Tesseract \(pixels OCR\) +5\.5\.1/);
  expect(output).toMatch(/PASS +Docker \(CDK pixels\) +27\.3\.1/);
  expect(output).toMatch(/PASS +PAPA_E2E_FAL_KEY +set/);
  expect(output).toMatch(/PASS +AWS +signed in/);
  expect(output).not.toContain(secret);
  expect(output).not.toContain(account);
  expect(output).not.toContain("arn:");
});

it.each(["1".repeat(12), "test-credential"])("hides sensitive branch names", async (suffix) => {
  const { output } = await preflight(async () => `# branch.head docs/${suffix}\n`, {
    PAPA_E2E_FAL_KEY: "test-credential",
  });
  expect(output).toContain("branch hidden (clean)");
  expect(output).not.toContain(suffix);
});

it("warns about missing optional tools and fails outside a Git working tree", async () => {
  const local = await preflight(async (name) => name === "git" ? "# branch.head main\n" : null, {});
  expect(local.exitCode).toBe(0);
  expect(local.output).toContain("main (clean)");
  expect(local.output).toMatch(/WARN +GitHub +not signed in/);
  expect(local.output).toMatch(/WARN +PAPA_AGENTMAIL_API_KEY +not set/);
  const missing = await preflight(async () => null, {});
  expect(missing.exitCode).toBe(1);
  expect(missing.output).toMatch(/FAIL +Git/);
});
