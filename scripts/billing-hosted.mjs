/* global localStorage, sessionStorage */
import { setTimeout as delay } from "node:timers/promises";
import { errors } from "playwright";
import { fillCognitoForm } from "./e2e-cognito.mjs";

// Only public Stripe sandbox test numbers go through these hosted forms.
const visa = "4242424242424242";
const mastercard = "5555555555554444";
const numberInput = '[autocomplete~="cc-number"], #cardNumber, [name="cardnumber"], [name="number"]';
const linkOptIn = 'input#enableStripePass, input[name="linkOptIn"], #payment-linkOptInInput';
const cardControlSelector = [
  '[data-testid="card-accordion-item-button"]',
  'button:has(#payment-method-label-card)',
  '[role="button"]:has(#payment-method-label-card)',
  '[role="radio"]:has(#payment-method-label-card)',
  '[role="button"][data-value="card"]',
  'input[type="radio"][value="card"]',
].join(", ");

export async function signIn(page, outputs, email, password) {
  const web = new URL(outputs.WebPublicUrl ?? outputs.WebUrl);
  const cognito = new URL(outputs.CognitoDomainUrl);
  await page.goto(new URL("/sign-in", web).href);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.origin === cognito.origin);
  await fillCognitoForm(page, { email, password });
  await page.waitForURL((url) => url.origin === web.origin && !url.pathname.startsWith("/auth/callback"));
  await page.getByRole("heading", { name: "Start your 30 days free" }).waitFor();
  return page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
}

function action(page, name) {
  return page.getByRole("button", { name }).or(page.getByRole("link", { name })).filter({ visible: true }).first();
}

async function appears(locator, timeout = 1500) {
  try {
    await locator.waitFor({ timeout });
    return true;
  } catch (error) {
    if (error instanceof errors.TimeoutError) return false;
    throw error;
  }
}

// Checkout uses native inputs. Portal can also render each Stripe Element in its own frame.
function stripeFrames(page) {
  return page.frames().filter((frame) => /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//.test(frame.url()));
}

async function visibleField(page, selector) {
  for (const frame of stripeFrames(page)) {
    const input = frame.locator(selector).filter({ visible: true }).first();
    if (await input.isVisible()) return input;
  }
}

async function field(page, selector, timeout) {
  const until = Date.now() + timeout;
  while (true) {
    const input = await visibleField(page, selector);
    const remaining = until - Date.now();
    if (input || remaining <= 0) return input;
    await delay(Math.min(remaining, 200));
  }
}

async function requiredField(page, selector, timeout = 5000) {
  const input = await field(page, selector, timeout);
  if (!input) throw new Error("Stripe field missing");
  return input;
}

async function selectCard(page, remaining) {
  for (const frame of stripeFrames(page)) {
    for (const control of await frame.locator(cardControlSelector).all()) {
      // CSS visibility includes Stripe's zero-size button whose ::after covers the header.
      const { available, radio, selected } = await control.evaluate((el) => ({
        available: el.checkVisibility({ visibilityProperty: true }) && !el.matches(':disabled, [aria-disabled="true"]'),
        radio: el.matches('input[type="radio"]'),
        selected: el.matches(':checked, [aria-checked="true"], [aria-expanded="true"], [aria-pressed="true"]') ||
          !!el.querySelector('input:checked, [aria-checked="true"]'),
      }), undefined, { timeout: remaining() });
      if (!available) continue;
      if (selected) return false;
      if (!(await control.isVisible())) await control.evaluate((el) => el.click(), undefined, { timeout: remaining() });
      else if (radio) await control.check({ timeout: remaining() });
      else await control.click({ timeout: remaining() });
      return true;
    }
  }
  return false;
}

async function cardNumber(page) {
  // On a cold load the accordion itself can appear well before the input, or after ten seconds.
  const deadline = Date.now() + 35_000;
  const remaining = () => Math.max(1, deadline - Date.now());
  let clicked = false;
  while (Date.now() < deadline) {
    const input = await visibleField(page, numberInput);
    if (input) return input;
    if (!clicked) clicked = await selectCard(page, remaining);
    await delay(Math.min(200, remaining()));
  }
  throw new Error("Stripe field missing");
}

async function linkCleared(page) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const link = await ifPresent(visibleField(page, linkOptIn));
    if (link && await ifPresent(link.isChecked({ timeout: 500 })) === false) return;
    await delay(100);
  }
  throw new Error("Stripe Link stayed checked");
}

async function fillCard(page, number, email) {
  const pan = await cardNumber(page);
  await pan.pressSequentially(number);
  const expiry = await requiredField(page, '[autocomplete~="cc-exp"], #cardExpiry, [name="exp-date"], [name="expiry"]');
  await expiry.pressSequentially("12" + String(new Date().getFullYear() + 4).slice(-2));
  const cvc = await requiredField(page, '[autocomplete~="cc-csc"], #cardCvc, [name="cvc"]');
  await cvc.pressSequentially("123");
  const country = await field(page, 'select[autocomplete~="country"], #billingCountry, select[name="country"]', 1500);
  if (country) await country.selectOption("US");
  const manual = action(page, /enter address manually/i);
  if (await appears(manual)) await manual.click();
  // Country and manual entry can redraw the address. Share one wait across optional fields.
  const until = Date.now() + 1500;
  const optional = (selector) => field(page, selector, until - Date.now());
  for (const [selector, value] of [
    ['input[type="email"], #email, input[autocomplete~="email"]', email],
    ['[autocomplete~="cc-name"], #billingName, input[name="name"]', "Papa Sandbox"],
    ['#billingAddressLine1, [autocomplete~="address-line1"]', "510 Townsend Street"],
    ['#billingPostalCode, [autocomplete~="postal-code"], [name="postalCode"], [name="postal"]', "94103"],
    ['#billingLocality, [autocomplete~="address-level2"]', "San Francisco"],
  ]) {
    const input = await optional(selector);
    if (input && await input.isEditable()) await input.fill(value);
  }
  const state = await optional('select#billingAdministrativeArea, select[autocomplete~="address-level1"]');
  if (state) await state.selectOption("CA");
  // Keep the disposable Owner out of Link, even when its checkbox is marked required.
  const link = await optional(linkOptIn);
  // Stripe's embedded box can ignore mouse clicks. The keyboard still changes it.
  if (link && await link.isChecked()) {
    await link.press("Space");
    await linkCleared(page);
  }
  const terms = await optional(`input[type="checkbox"][required]:not(${linkOptIn})`);
  if (terms) await terms.check();
  const phone = await optional('#phoneNumber, input[name="phoneNumber"], input[name="linkMobilePhone"], input[autocomplete~="tel"]');
  if (phone && await phone.isEditable()) await phone.fill("4155550100"); // Reserved fictional NANP number.
}

// Stripe can redraw a control between finding it and using it.
async function ifPresent(step) {
  try {
    return await step;
  } catch (error) {
    if (error instanceof errors.TimeoutError || /detached/i.test(error.message)) return undefined;
    throw error;
  }
}

// Clicks Subscribe once. Only the search and the checks before the click repeat.
async function submitPayment(page) {
  const started = Date.now();
  const hosted = page.getByTestId("hosted-payment-submit-button").filter({ visible: true }).first();
  const named = action(page, /^(Subscribe|Pay|Start subscription)( now| [^a-z].*)?$/i);
  let recalculated = false;
  while (Date.now() - started < 60_000) {
    // The embedded form keeps Subscribe inside Stripe's frame. Older Checkout has it on the page itself.
    const embedded = await ifPresent(visibleField(page, '[data-testid="payment-form-submit-button"]'));
    if (embedded) {
      const enabled = await ifPresent(embedded.isEnabled({ timeout: 500 }));
      if (enabled === false) recalculated = true;
      // After an address change Subscribe stays enabled for about 0.2s but ignores clicks. Stripe then
      // disables it until the tax is known (sandbox, 26-12-2026). No change within 3s means no recalculation.
      const ready = enabled && (recalculated || Date.now() - started > 3000);
      if (ready && await ifPresent(embedded.click({ trial: true, timeout: 1000 }).then(() => true))) return embedded.click();
    } else if (await hosted.isVisible()) {
      // Here Stripe marks the button when the tax is known.
      // Other Checkout versions omit this class, so only wait for it briefly.
      await appears(hosted.and(page.locator(".SubmitButton--complete")), 15_000);
      return hosted.click();
    } else if (Date.now() - started > 5000 && await named.isVisible()) {
      // Match by name only when neither known button appears.
      return named.click();
    }
    await delay(100);
  }
  throw new Error("Stripe Subscribe button missing or not ready");
}

export async function checkout(page, org, web, email, readCode, verifySession) {
  await action(page, /^Start Team$/).click();
  await page.locator("#email-code").waitFor();
  await page.locator("#email-code").fill(await readCode());
  await action(page, /^Continue$/).click();
  await page.waitForURL((url) => url.origin === "https://checkout.stripe.com" && url.pathname.includes("/cs_test_"));
  await verifySession(new URL(page.url()).pathname);
  await fillCard(page, visa, email);
  await submitPayment(page);
  await page.waitForURL((url) => url.origin === web && url.pathname === "/billing/return" && url.searchParams.get("workspace") === org.id, { timeout: 90_000 });
  await page.getByRole("heading", { name: "Your plan is on" }).waitFor({ timeout: 125_000 });
  await action(page, /^Open workspace$/).click();
  await action(page, /^Settings$/).click();
  await action(page, /^Change the plan$/).waitFor();
  return page.evaluate(() => localStorage.getItem("papa_device"));
}

// Account-level Add and Save actions can appear before the subscription controls.
// Allow the full page timeout before using a fallback on older Portal layouts.
async function waitForPortalControl(control, fallback) {
  try {
    await control.waitFor();
    return true;
  } catch (error) {
    if (error instanceof errors.TimeoutError && fallback && await fallback.isVisible()) return false;
    throw error;
  }
}

async function openPortalPlan(page, button, target, addPaymentMethod) {
  await action(page, button).click();
  await page.waitForURL((url) => url.origin === "https://billing.stripe.com");
  // Managed Payments puts subscription actions on a detail page. Classic shows them directly.
  const plan = page.getByTestId(/^overview-(?:[\w-]+-)?plan(?:-|$)/).or(page.locator('a[href*="/subscriptions/"]'))
    .filter({ visible: true }).first();
  const direct = target.or(page.getByTestId("cancel-subscription-button")).filter({ visible: true }).first();
  if (!(await waitForPortalControl(plan.or(direct).first(), addPaymentMethod))) return false;
  if (!(await direct.isVisible())) await plan.click();
  return waitForPortalControl(target, addPaymentMethod);
}

async function backToPapa(page, web) {
  const back = page.getByTestId("return-url-link").filter({ visible: true }).first();
  const fallback = action(page, /^Return to /i);
  await back.or(fallback).first().waitFor();
  if (await back.isVisible()) await back.click();
  else await fallback.click();
  await page.waitForURL((url) => url.origin === web);
}

export async function changeCard(page, web, email, waitForCard) {
  await action(page, /^Change the plan$/).click();
  await page.getByRole("radio", { name: /^Agency,/ }).click();
  await action(page, /^See the cost$/).click();
  await page.getByText("Visa ending in 4242", { exact: true }).waitFor();
  // Prefer the action on the subscription. Changing only the account default can leave its old card in use.
  const update = action(page, /^(Update|Change|Edit) (payment method|card)/i);
  const add = action(page, /^Add (a |new )?payment method/i);
  const confirm = page.getByTestId("add-payment-method-confirm-button").filter({ visible: true }).first();
  const canUpdate = await openPortalPlan(page, /^Change card on Stripe$/, update, add);
  if (canUpdate) {
    await update.click();
    const newCard = action(page, /^(Add|Use) (a )?(new |different )?(payment method|card)/i);
    // Some views open the form directly and label its submit button "Add payment method".
    if (await appears(newCard, 5000) && !(await field(page, numberInput, 5000)) && !(await confirm.isVisible())) {
      await newCard.click();
    }
  } else {
    await add.click();
  }
  await fillCard(page, mastercard, email);
  const use = page.getByRole("checkbox", { name: /default|subscriptions/i }).first();
  if (await appears(use)) await use.check();
  const fallback = action(page, /^(Add|Update|Save|Confirm)( payment method| card| changes)?$/i);
  // Playwright waits for aria-disabled to clear even on Stripe's anchor with role="button".
  if (await waitForPortalControl(confirm, fallback)) await confirm.click();
  else await fallback.click();
  // Managed Payments adds the card to the Wallet before assigning it to the subscription.
  const save = page.getByTestId("update-subscription-payment-method-save-button").filter({ visible: true }).first();
  if (await appears(save, 10_000)) {
    const replacement = page.getByRole("radio", { name: /4444/ }).or(page.getByText(/4444/)).filter({ visible: true }).first();
    await replacement.click();
    await save.and(page.locator(':not([aria-disabled="true"])')).click();
  }
  await waitForCard();
  await backToPapa(page, web);
  await page.getByText("Mastercard ending in 4444", { exact: true }).waitFor();
  await action(page, /^Pay /).waitFor();
}

export async function toggleCancellation(page, web, cancel, waitForChange) {
  const label = cancel ? /^Cancel (plan|subscription)$/i : /^(Renew|Reactivate|Resume|Keep) (plan|subscription)$/i;
  const open = action(page, label);
  await openPortalPlan(page, /^Card, invoices and cancel$/, open);
  const overview = await open.elementHandle();
  const overviewUrl = page.url();
  await open.click();
  // A confirmation button can have the same name as the overview action. Renew can be one click.
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const onOverview = page.url() === overviewUrl && await overview.isVisible();
    const scope = onOverview ? page.getByRole("dialog") : page;
    const confirm = scope.getByRole("button", { name: label })
      .or(page.getByRole("button", { name: /^Confirm( cancellation)?$/i })).last();
    if (await confirm.isVisible()) {
      await confirm.click();
      break;
    }
    await delay(200);
  }
  await waitForChange();
  const skip = action(page, /^(Skip|No thanks|Done)$/i);
  if (await appears(skip, 3000)) await skip.click();
  await backToPapa(page, web);
  await action(page, /^Settings$/).click();
}
