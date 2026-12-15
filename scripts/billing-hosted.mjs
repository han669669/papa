/* global localStorage, sessionStorage */
import { setTimeout as delay } from "node:timers/promises";

// Only public Stripe sandbox test numbers go through these hosted forms.
const visa = "4242424242424242";
const mastercard = "5555555555554444";

export async function signIn(page, outputs, email, password) {
  const web = new URL(outputs.WebPublicUrl ?? outputs.WebUrl);
  const cognito = new URL(outputs.CognitoDomainUrl);
  await page.goto(new URL("/sign-in", web).href);
  await page.waitForURL((url) => url.origin === cognito.origin);
  const submit = page.locator('button[type="submit"]:visible, input[type="submit"]:visible').first();
  await page.locator('input[name="username"]:visible').first().fill(email);
  const pass = page.locator('input[name="password"]:visible').first();
  if (!(await pass.isVisible())) await submit.click();
  await pass.fill(password);
  await submit.click();
  await page.waitForURL((url) => url.origin === web.origin && !url.pathname.startsWith("/auth/callback"));
  await page.getByRole("heading", { name: "Start your 30 days free" }).waitFor();
  return page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
}

function action(page, name) {
  return page.getByRole("button", { name }).or(page.getByRole("link", { name })).first();
}

// Checkout uses native inputs. Portal can also render each Stripe Element in its own frame.
async function field(page, selector, timeout = 0) {
  const until = Date.now() + timeout;
  do {
    for (const frame of page.frames()) {
      if (!/^https:\/\/([a-z0-9-]+\.)*stripe\.com\//.test(frame.url())) continue;
      const input = frame.locator(selector).filter({ visible: true }).first();
      if (await input.isVisible()) return input;
    }
    if (timeout) await delay(250);
  } while (Date.now() < until);
  if (timeout) throw new Error("Stripe field missing");
}

async function fillCard(page, number, email) {
  const selector = '[autocomplete="cc-number"], #cardNumber, [name="cardnumber"], [name="number"]';
  if (!(await field(page, selector))) {
    const card = page.getByText("Card", { exact: true }).first();
    if (await card.isVisible()) await card.click();
  }
  const contact = await field(page, 'input[type="email"], #email');
  if (contact && await contact.isEditable()) await contact.fill(email);
  const pan = await field(page, selector, 20_000);
  await pan.pressSequentially(number);
  const expiry = await field(page, '[autocomplete="cc-exp"], #cardExpiry, [name="exp-date"], [name="expiry"]', 5000);
  await expiry.pressSequentially("12" + String(new Date().getFullYear() + 4).slice(-2));
  const cvc = await field(page, '[autocomplete="cc-csc"], #cardCvc, [name="cvc"]', 5000);
  await cvc.pressSequentially("123");
  const country = await field(page, 'select[autocomplete="country"], #billingCountry, select[name="country"]');
  if (country) await country.selectOption("US");
  const manual = action(page, /enter address manually/i);
  if (await manual.isVisible()) await manual.click();
  for (const [selector, value] of [
    ['[autocomplete="cc-name"], #billingName, input[name="name"]', "Papa Sandbox"],
    ['#billingAddressLine1, [autocomplete="address-line1"]', "510 Townsend Street"],
    ['#billingPostalCode, [autocomplete="postal-code"], [name="postal"]', "94103"],
    ['#billingLocality, [autocomplete="address-level2"]', "San Francisco"],
  ]) {
    const input = await field(page, selector);
    if (input && await input.isEditable()) await input.fill(value);
  }
  const state = await field(page, 'select#billingAdministrativeArea, select[autocomplete="address-level1"]');
  if (state) await state.selectOption("CA");
  const terms = await field(page, 'input[type="checkbox"][required]');
  if (terms) await terms.check();
}

export async function checkout(page, org, web, email, readCode, verifySession) {
  await action(page, /^Start Team$/).click();
  await page.locator("#email-code").waitFor();
  await page.locator("#email-code").fill(await readCode());
  await action(page, /^Continue$/).click();
  await page.waitForURL((url) => url.origin === "https://checkout.stripe.com" && url.pathname.includes("/cs_test_"));
  await verifySession(new URL(page.url()).pathname);
  await page.locator("form").first().waitFor();
  await fillCard(page, visa, email);
  await action(page, /^(Subscribe|Pay|Start subscription)( now| [^a-z].*)?$/i).click();
  await page.waitForURL((url) => url.origin === web && url.pathname === "/billing/return" && url.searchParams.get("workspace") === org.id, { timeout: 90_000 });
  await page.getByRole("heading", { name: "Your plan is on" }).waitFor({ timeout: 125_000 });
  await action(page, /^Open workspace$/).click();
  await action(page, /^Settings$/).click();
  await action(page, /^Change the plan$/).waitFor();
  return page.evaluate(() => localStorage.getItem("papa_device"));
}

async function portal(page, button) {
  await action(page, button).click();
  await page.waitForURL((url) => url.origin === "https://billing.stripe.com");
}

async function backToPapa(page, web) {
  await action(page, /^Return to /i).click();
  await page.waitForURL((url) => url.origin === web);
}

export async function changeCard(page, web, email, waitForCard) {
  await action(page, /^Change the plan$/).click();
  await page.getByRole("radio", { name: /^Agency,/ }).click();
  await action(page, /^See the cost$/).click();
  await page.getByText("Visa ending in 4242", { exact: true }).waitFor();
  await portal(page, /^Change card on Stripe$/);
  // Prefer the action on the subscription. Changing only the account default can leave its old card in use.
  const update = action(page, /^(Update|Change|Edit) (payment method|card)/i);
  const add = action(page, /^Add (a |new )?payment method/i);
  await update.or(add).first().waitFor();
  if (await update.isVisible()) {
    await update.click();
    const newCard = action(page, /^(Add|Use) (a )?(new |different )?(payment method|card)/i);
    if (await newCard.waitFor({ timeout: 3500 }).then(() => true, () => false)) await newCard.click();
  } else {
    await add.click();
  }
  await fillCard(page, mastercard, email);
  const use = page.getByRole("checkbox", { name: /default|subscriptions/i }).first();
  if (await use.isVisible()) await use.check();
  await action(page, /^(Add|Update|Save|Confirm)( payment method| card| changes)?$/i).click();
  await waitForCard();
  await backToPapa(page, web);
  await page.getByText("Mastercard ending in 4444", { exact: true }).waitFor();
  await action(page, /^Pay /).waitFor();
}

export async function toggleCancellation(page, web, cancel, waitForChange) {
  await portal(page, /^Card, invoices and cancel$/);
  const label = cancel ? /^Cancel (plan|subscription)$/i : /^(Renew|Reactivate|Resume|Keep) (plan|subscription)$/i;
  const open = action(page, label);
  await open.click();
  // The overview link opens a confirmation page or dialog. Some renewals need just the link.
  const confirm = page.getByRole("button", { name: label }).or(page.getByRole("button", { name: /^Confirm( cancellation)?$/i })).last();
  if (await confirm.waitFor({ timeout: 8000 }).then(() => true, () => false)) await confirm.click();
  await waitForChange();
  const skip = action(page, /^(Skip|No thanks|Done)$/i);
  if (await skip.isVisible()) await skip.click();
  await backToPapa(page, web);
  await action(page, /^Settings$/).click();
}
