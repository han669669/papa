import { chromium } from "playwright";
import { expect, it } from "vitest";
import { checkout } from "./billing-hosted.mjs";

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
      const link = document.querySelector("#enableStripePass");
      const phone = document.querySelector("#phoneNumber");
      link.onchange = () => {
        if (${phone === "link"}) phone.hidden = !link.checked;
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
    expect(params.get("clicks")).toBe(String(clicks));
    expect(params.get("link")).toBe("false");
    expect(params.get("terms")).toBe("true");
    expect(params.get("phone")).toBe(phone === "checkout" ? "fictional" : "empty");
  } finally {
    await browser.close();
  }
}, 50_000);
