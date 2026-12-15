import { chromium } from "playwright";
import { expect, it } from "vitest";
import { checkout } from "./billing-hosted.mjs";

const web = "https://workspace.test";
const hosted = "https://checkout.stripe.com/cs_test_fixture";
const returned = web + "/billing/return?workspace=fixture";

function paymentForm(cold) {
  return `
    <button id="card" type="button" data-testid="card-accordion-item-button"
      aria-expanded="${!cold}" hidden>
      <div id="payment-method-label-card" style="pointer-events:none">Card</div>
    </button>
    <div id="fields"></div>
    <button onclick="finish('name')">Subscribe</button>
    <button type="submit" data-testid="hosted-payment-submit-button" ${cold ? "" : "hidden"}
      onclick="finish('test-id')">Subscribe<span>Processing</span></button>
    <script>
      const card = document.querySelector("#card");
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
      }, ${cold ? 11_000 : 0});
      function finish(button) {
        location.href = "${returned}&button=" + button + "&clicks=" + clicks;
      }
    </script>`;
}

it.each([
  { scenario: "selects a late accordion once and prefers the hosted submit button", cold: true, button: "test-id", clicks: 1 },
  { scenario: "leaves Card expanded and falls back to the visible Subscribe button", cold: false, button: "name", clicks: 0 },
])("Checkout $scenario", async ({ cold, button, clicks }) => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // Intercept every request, including the Stripe iframe. No network or account is needed.
    await page.route("**/*", (route) => {
      const url = route.request().url();
      const html = (body) => route.fulfill({ contentType: "text/html", body });
      if (url === web + "/") return html(`
        <button>Start Team</button><input id="email-code"><a href="${hosted}">Continue</a>`);
      if (url === hosted) return html(paymentForm(cold));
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
    });
    const params = new URL(page.url()).searchParams;
    expect(params.get("button")).toBe(button);
    expect(params.get("clicks")).toBe(String(clicks));
  } finally {
    await browser.close();
  }
}, 50_000);
