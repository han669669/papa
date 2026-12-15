import { errors } from "playwright";

const timeout = 45_000;

function field(page, selector) {
  return page.locator(selector).filter({ visible: true }).first();
}

export function hostedUsername(page) {
  return field(page, 'input[name="username"], input[autocomplete~="username"], input[type="email"]');
}

export async function fillCognitoForm(page, account, nextCode) {
  const submit = field(page, 'button[type="submit"], input[type="submit"], form button:not([type])');
  const password = field(page, 'input[name="password"], input[autocomplete~="current-password"], input[type="password"]');
  await hostedUsername(page).fill(account.email, { timeout });

  // Managed login can ask for the email first. A single-page form can also
  // render its password field a little later than the email field.
  const next = page.getByRole("button", { name: /^(next|continue|sign in with password)$/i }).first();
  try {
    await password.or(next).first().waitFor({ timeout: 5_000 });
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
    // Classic hosted UI can use a generic submit control for the first step.
    await password.or(submit).first().waitFor({ timeout });
  }
  if (!(await password.isVisible())) {
    const advance = await next.isVisible() ? next : submit;
    await advance.click({ timeout });
  }
  await password.fill(account.password, { timeout });
  await submit.click({ timeout });
  if (nextCode) {
    const code = field(page, 'input[name="code"], input[autocomplete~="one-time-code"], input[name="totpCode"]');
    await code.waitFor({ timeout });
    await code.fill(await nextCode(), { timeout });
    await submit.click({ timeout });
  }
}
