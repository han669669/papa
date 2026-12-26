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

it("does not send the form until the sign-in page has started its own script", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // Managed login draws the form first. Its script takes the form over later and then fills cognitoAsfData.
    await page.setContent(`
      <input name="username"><input type="password" name="password">
      <input type="hidden" name="cognitoAsfData">
      <button type="submit" onclick="this.textContent = document.querySelector('[name=cognitoAsfData]').value || 'early'">Sign in</button>
      <script>
        setTimeout(() => { document.querySelector('[name=cognitoAsfData]').value = 'ready'; }, 600);
      </script>`);
    await fillCognitoForm(page, { email: "owner@example.test", password: "fixture" });
    expect(await page.locator("button").innerText()).toBe("ready");
  } finally {
    await browser.close();
  }
}, 15_000);

it("waits for the page script again on the password and code screens", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // Each later screen starts with an empty cognitoAsfData field, which the page script fills after the screen shows.
    await page.setContent(`
      <input name="username"><input type="hidden" name="cognitoAsfData" value="ready">
      <button type="submit">Next</button><output></output>
      <script>
        const submit = document.querySelector('button');
        const field = document.querySelector('input[name=username]');
        const data = document.querySelector('[name=cognitoAsfData]');
        const sent = [];
        submit.onclick = () => {
          sent.push(data.value || 'early');
          document.querySelector('output').textContent = sent.join();
          if (field.name === 'code') return;
          field.name = field.name === 'username' ? 'password' : 'code';
          field.value = '';
          data.value = '';
          submit.textContent = 'Sign in';
          setTimeout(() => { data.value = 'ready'; }, 600);
        };
      </script>`);
    await fillCognitoForm(page, { email: "owner@example.test", password: "fixture" }, async () => "123456");
    expect(await page.locator("output").innerText()).toBe("ready,ready,ready");
  } finally {
    await browser.close();
  }
}, 15_000);
