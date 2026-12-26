import { chromium } from "playwright";
import { expect, it } from "vitest";
import { changeCard, checkout, toggleCancellation } from "./billing-hosted.mjs";

const web = "https://workspace.test";
const hosted = "https://checkout.stripe.com/cs_test_fixture";
const returned = web + "/billing/return?workspace=fixture";

function paymentForm(mode, phone) {
  const cardControl = mode === "overlay" ? `
    <style>
      .header { position: relative; padding: 12px; }
      #card { display: inline-block; width: 0; height: 0; padding: 0; border: 0; }
      #card::after { content: ""; position: absolute; inset: 0; }
    </style>
    <button data-testid="card-accordion-item-button" hidden>Hidden</button>
    <button data-testid="card-accordion-item-button" style="visibility:hidden">Hidden</button>
    <div class="header">
      <div id="payment-method-label-card">Card</div>
      <div><button id="card" type="button" aria-label="Pay with card"
        data-testid="card-accordion-item-button"></button></div>
    </div>` : `
    <button data-testid="card-accordion-item-button" disabled>Disabled</button>
    <button id="card" type="button" data-testid="card-accordion-item-button"
      aria-expanded="${mode === "expanded"}" hidden>
      <div id="payment-method-label-card" style="pointer-events:none">Card</div>
    </button>`;
  return `
    ${cardControl}
    <div id="fields"></div>
    <input id="enableStripePass" type="checkbox" checked required>
    <input id="phoneNumber" type="tel" ${phone === "readonly" ? "readonly" : ""}>
    <input id="terms" type="checkbox" required>
    <button onclick="finish('name')">Subscribe</button>
    <button type="submit" data-testid="hosted-payment-submit-button" ${mode === "expanded" ? "hidden" : ""}
      onclick="finish('test-id')">Subscribe<span>Processing</span></button>
    <script>
      const card = document.querySelector("#card");
      const submit = document.querySelector('[data-testid="hosted-payment-submit-button"]');
      const link = document.querySelector("#enableStripePass");
      const phone = document.querySelector("#phoneNumber");
      link.onchange = () => {
        if (${phone === "link"}) phone.hidden = !link.checked;
        // Stripe updates tax before it accepts a click on the enabled button.
        setTimeout(() => submit.classList.add("SubmitButton--complete"), 600);
      };
      let clicks = 0;
      function mount() {
        // Keep the button visible and unchanged while the Payment Element loads.
        setTimeout(() => {
          document.querySelector("#fields").innerHTML = '<iframe src="https://js.stripe.com/fields"></iframe>';
        }, 650);
      }
      card.onclick = () => {
        clicks++;
        mount();
      };
      setTimeout(() => {
        card.hidden = false;
        if (card.getAttribute("aria-expanded") === "true") mount();
      }, ${mode === "cold" ? 11_000 : 0});
      function finish(button) {
        const result = new URL("${returned}");
        result.searchParams.set("ready", submit.classList.contains("SubmitButton--complete"));
        result.searchParams.set("button", button);
        result.searchParams.set("clicks", clicks);
        result.searchParams.set("link", link.checked);
        result.searchParams.set("terms", document.querySelector("#terms").checked);
        result.searchParams.set("phone", phone.value === "4155550100" ? "fictional" : phone.value ? "other" : "empty");
        location.href = result.href;
      }
    </script>`;
}

it.each([
  { scenario: "activates the zero-size Card button and fills the remaining phone field", mode: "overlay", phone: "checkout", button: "test-id", clicks: 1 },
  { scenario: "selects a late accordion once and dismisses the Link phone field", mode: "cold", phone: "link", button: "test-id", clicks: 1 },
  { scenario: "leaves Card expanded and skips a read-only phone field", mode: "expanded", phone: "readonly", button: "name", clicks: 0 },
])("Checkout $scenario", async ({ mode, phone, button, clicks }) => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // Intercept every request, including the Stripe iframe. No network or account is needed.
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const html = (body) => route.fulfill({ contentType: "text/html", body });
      if (url === web + "/") return html(`
        <button>Start Team</button><input id="email-code"><a href="${hosted}">Continue</a>`);
      if (url === hosted) return html(paymentForm(mode, phone));
      if (url === "https://js.stripe.com/fields") return html(`
        <input id="cardNumber"><input id="cardExpiry"><input id="cardCvc">`);
      if (url.startsWith(returned)) return html(`
        <h1>Your plan is on</h1><button>Open workspace</button>
        <button>Settings</button><button>Change the plan</button>`);
      return route.abort();
    });
    await page.goto(web);
    await checkout(page, { id: "fixture" }, web, "", async () => "000000", async (path) => {
      expect(path).toBe(new URL(hosted).pathname);
      if (mode === "overlay") {
        const card = page.locator("#card");
        expect(await card.isVisible()).toBe(false);
        expect(await card.evaluate((el) => {
          const { width, height } = el.getBoundingClientRect();
          const label = document.querySelector("#payment-method-label-card").getBoundingClientRect();
          const hit = document.elementFromPoint(label.x + label.width / 2, label.y + label.height / 2);
          return { width, height, coversLabel: hit === el };
        })).toEqual({ width: 0, height: 0, coversLabel: true });
      }
    });
    const params = new URL(page.url()).searchParams;
    expect(params.get("button")).toBe(button);
    if (button === "test-id") expect(params.get("ready")).toBe("true");
    expect(params.get("clicks")).toBe(String(clicks));
    expect(params.get("link")).toBe("false");
    expect(params.get("terms")).toBe("true");
    expect(params.get("phone")).toBe(phone === "checkout" ? "fictional" : "empty");
  } finally {
    await browser.close();
  }
}, 50_000);

it("Checkout pays through Stripe's embedded form, with the Card row and Subscribe inside its frame", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const frame = "https://js.stripe.com/elements-inner";
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const html = (body) => route.fulfill({ contentType: "text/html", body });
      if (url === web + "/") return html(`
        <button>Start Team</button><input id="email-code"><a href="${hosted}">Continue</a>`);
      if (url === hosted) return html(`<iframe src="${frame}"></iframe>
        <script>onmessage = (event) => { location.href = "${returned}&clicks=" + event.data; };</script>`);
      if (url === frame) return html(`
        <div role="button" data-value="card" aria-expanded="false">Card</div><div id="fields"></div>
        <input id="payment-linkOptInInput" name="linkOptIn" type="checkbox" checked
          onclick="if (event.detail > 0) event.preventDefault()">
        <button type="button" data-testid="payment-form-submit-button">Subscribe</button>
        <script>
          let clicks = 0;
          const card = document.querySelector('[data-value="card"]');
          card.onclick = () => {
            clicks++;
            card.setAttribute("aria-expanded", "true");
            document.querySelector("#fields").innerHTML =
              '<input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">';
          };
          document.querySelector('[data-testid="payment-form-submit-button"]').onclick = () => {
            if (document.querySelector('[autocomplete="cc-number"]')?.value &&
              document.querySelector('[autocomplete="cc-exp"]')?.value &&
              document.querySelector('[autocomplete="cc-csc"]')?.value &&
              !document.querySelector('[name="linkOptIn"]').checked) parent.postMessage(clicks, "*");
          };
        </script>`);
      if (url.startsWith(returned)) return html(`
        <h1>Your plan is on</h1><button>Open workspace</button>
        <button>Settings</button><button>Change the plan</button>`);
      return route.abort();
    });
    await page.goto(web);
    await checkout(page, { id: "fixture" }, web, "", async () => "000000", async () => {});
    expect(new URL(page.url()).searchParams.get("clicks")).toBe("1");
  } finally {
    await browser.close();
  }
}, 30_000);

const portal = "https://billing.stripe.com/p/session";
const wallet = "/subscriptions/fixture/update-payment-method";
const elementUrl = "https://js.stripe.com/v3/elements-inner-payment-fixture";
const paymentElement = `
  <input autocomplete="billing cc-number">
  <input autocomplete="billing cc-exp">
  <input autocomplete="billing cc-csc">
  <select autocomplete="billing country"><option></option><option>US</option></select>
  <input autocomplete="billing email">
  <input autocomplete="billing address-line1">
  <input id="payment-postalCodeInput" name="postalCode" autocomplete="billing postal-code">
  <input autocomplete="billing address-level2">
  <select autocomplete="billing address-level1"><option></option><option>CA</option></select>
  <input id="payment-linkOptInInput" name="linkOptIn" type="checkbox" checked required>
  <input id="terms" type="checkbox" required>
  <input name="linkMobilePhone" autocomplete="billing tel">
  <script>
    document.oninput = () => {
      const field = token => document.querySelector('[autocomplete~="' + token + '"]').value;
      const valid = field("cc-number").endsWith("4444") && field("cc-exp") && field("cc-csc") &&
        field("country") === "US" && field("email") === "fixture" && field("address-line1") &&
        field("postal-code") === "94103" && field("address-level2") === "San Francisco" &&
        field("address-level1") === "CA" && !document.querySelector('[name="linkOptIn"]').checked &&
        document.querySelector("#terms").checked && field("tel") === "4155550100";
      if (valid) parent.postMessage("valid", "https://billing.stripe.com");
    };
  </script>`;

it.each([
  { layout: "managed", task: "change card", plan: "overview-active-plan-fixture" },
  { layout: "managed", task: "cancel", plan: "overview-active-plan-fixture" },
  { layout: "managed", task: "renew", plan: "overview-canceled-subscription" },
  { layout: "classic", task: "change card" },
  { layout: "classic", task: "renew", plan: "overview-active-plan-fixture" },
])("Portal $layout, $task", async ({ layout, task, plan }) => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const card = task === "change card";
    const cancel = task === "cancel";
    const addOnly = card && layout === "classic";
    page.setDefaultTimeout(addOnly ? 3000 : 7000);
    // Exercise the plan test ID and subscription URL independently.
    const details = card ? "/plan" : "/p/session/subscriptions/fixture";
    const label = cancel ? "Cancel plan" : "Reactivate plan";
    const actions = card
      ? '<a href="/edit">Change payment method</a>'
      : `<a href="/confirm" ${cancel ? 'data-testid="cancel-subscription-button"' : ""}>${label}</a>`;
    const back = layout === "managed"
      ? `<a href="${portal}">Back</a><a data-testid="return-url-link" href="${web}/back">Back</a>`
      : `<a href="${web}/back">Return to Papa.</a>`;
    const visits = [];
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const html = (body) => route.fulfill({ contentType: "text/html", body });
      if (url === web + "/") return html(`
        <button>Change the plan</button><button role="radio">Agency, monthly</button>
        <button>See the cost</button><div>Visa ending in 4242</div>
        <a href="${portal}">Change card on Stripe</a><a href="${portal}">Card, invoices and cancel</a>`);
      if (url === web + "/back") return html(`
        <button>Settings</button><div>Mastercard ending in 4444</div><button>Pay now</button>`);
      if (url === elementUrl) return html(paymentElement);
      const { pathname } = new URL(url);
      visits.push(pathname);
      if (url === portal && addOnly) return html('<a href="/account">Add payment method</a>');
      if (url === portal) return html(`
        <a data-testid="overview-invoices" href="/invoices">Invoices</a>
        <a id="plan" data-testid="${plan}" href="${details}" ${card ? "hidden" : ""}>Team</a>
        ${card ? `
          <a href="/account">Add payment method</a>
          <script>setTimeout(() => document.querySelector('#plan').hidden = false, 4000)</script>
        ` : ""}
        ${layout === "classic" ? actions : ""}`);
      if (pathname === details) return html(actions + back);
      if (pathname === "/edit") return html(`
        <iframe src="${elementUrl}"></iframe>
        <label><input type="checkbox">Use for subscriptions</label>
        <button onclick="location.href='/wrong'">Save</button>
        <a hidden role="button" data-testid="add-payment-method-confirm-button" aria-disabled="true"
          onclick="location.href=this.ariaDisabled === 'true' ? '/early' : '${wallet}'">Add payment method</a>
        <script>
          const confirmCard = document.querySelector('[role="button"]');
          document.querySelector("input").onchange = () => {
            setTimeout(() => confirmCard.hidden = false, 300);
          };
          window.onmessage = event => {
            if (event.origin === "https://js.stripe.com" && event.data === "valid") {
              setTimeout(() => confirmCard.ariaDisabled = "false", 1200);
            }
          };
        </script>`);
      if (pathname === wallet) return html(`
        <h1>Choose the payment method for Team</h1>
        <label><input type="radio" name="method" checked>Visa ending in 4242</label>
        <input type="radio" name="method" id="replacement" aria-label="Mastercard ending in 4444">
        <a hidden data-testid="update-subscription-payment-method-save-button" aria-disabled="true"
          onclick="location.href=this.ariaDisabled === 'true' ? '/early' : '/done'">Save</a>
        <script>
          const save = document.querySelector("a");
          setTimeout(() => save.hidden = false, 400);
          document.querySelector("#replacement").onchange = () => {
            setTimeout(() => save.ariaDisabled = "false", 300);
          };
        </script>`);
      if (pathname === "/account") return html(`
        <input id="cardNumber"><input id="cardExpiry"><input id="cardCvc">
        <button onclick="location.href='/done'">Add payment method</button>`);
      if (pathname === "/confirm") return html(`<button onclick="location.href='/done'">${label}</button>`);
      if (pathname === "/done") return html(`<button>Done</button>${back}`);
      return route.abort();
    });
    await page.goto(web);
    const saved = () => page.waitForURL("https://billing.stripe.com/done");
    if (card) await changeCard(page, web, "fixture", saved);
    else await toggleCancellation(page, web, cancel, saved);
    expect(page.url()).toBe(web + "/back");
    expect(visits).toEqual([
      "/p/session",
      ...(layout === "managed" ? [details] : []),
      addOnly ? "/account" : card ? "/edit" : "/confirm",
      ...(card && !addOnly ? [wallet] : []),
      "/done",
    ]);
  } finally {
    await browser.close();
  }
}, 40_000);
