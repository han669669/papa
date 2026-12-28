/* global location, sessionStorage, window */
// The test session of the cold-start test: where it goes, and how it stays out of the output.

/**
 * Puts the session into the workspace once, before the app loads. It opens an empty page on the workspace address,
 * which this test answers itself, and writes there. Nothing runs on any later page. So another site, a frame and the
 * sign-in service never get the session, and a sign-out or a reload cannot bring it back.
 */
export async function startSession(page, web, key, token) {
  const origin = new URL(web).origin;
  const empty = `${origin}/e2e-cold-start`;
  await page.route(empty, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Test</title>" }));
  await page.goto(empty);
  await page.unroute(empty);
  await page.evaluate(([at, name, value]) => {
    if (location.origin !== at || window.top !== window) throw new Error("Not the workspace page, so the test session stays out");
    sessionStorage.setItem(name, value);
  }, [origin, key, token]);
}

/** Text for the log and the report: no session, no password, and no address parts that can hold a code. */
export function withoutSecrets(text, secrets) {
  const plain = secrets.filter(Boolean).reduce((all, secret) => all.replaceAll(secret, "[hidden]"), String(text));
  return plain.replace(/(https?:\/\/[^\s"'?#]+)[?#][^\s"']*/g, "$1");
}
