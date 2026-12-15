import { chromium } from "playwright";
import { expect, it } from "vitest";
import { fillCognitoForm } from "./e2e-cognito.mjs";

it("waits for delayed Cognito fields on one screen and for the separate password and MFA screens", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const account = { email: "owner@example.test", password: "fixture" };
    await page.setContent(`
      <input hidden name="username"><input type="email">
      <button type="submit" onclick="this.textContent = document.querySelector('input[type=password]')?.value || 'early'">Sign in</button>
      <script>
        setTimeout(() => document.body.insertAdjacentHTML("beforeend", '<input type="password">'), 400);
      </script>`);
    await fillCognitoForm(page, account);
    expect(await page.locator("button").innerText()).toBe(account.password);
    expect(await page.locator("input[type=email]").inputValue()).toBe(account.email);

    await page.setContent(`
      <input name="username"><input type="submit" value="Next">
      <script>
        const submit = document.querySelector('input[type=submit]');
        const field = document.querySelector('input[name=username]');
        submit.onclick = () => {
          if (field.name === 'code') return;
          const next = field.name === 'username' ? 'password' : 'code';
          field.hidden = true;
          setTimeout(() => {
            field.name = next;
            field.value = '';
            field.hidden = false;
            submit.value = 'Sign in';
          }, 200);
        };
      </script>`);
    await fillCognitoForm(page, account, async () => "123456");
    expect(await page.locator('input[name="code"]').inputValue()).toBe("123456");
  } finally {
    await browser.close();
  }
}, 15_000);
