// End-to-end check of real passkey sign-in in Chromium, using a virtual
// authenticator (a simulated Face ID / fingerprint device).
//
// Requires Playwright with Chromium installed (not a project dependency):
//   npm run tracker -- dashboard --demo --port 4123 > demo.log &
//   node test/e2e/passkeys.e2e.cjs demo.log [screenshot-dir]
//
// It reads the demo invite links from the dashboard's log.

const { chromium } = require("playwright");
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");

const [logPath, shots] = process.argv.slice(2);
const log = readFileSync(logPath, "utf8");
const link = (label) => {
  const m = log.match(new RegExp(label + "[^\\n]*:\\n\\s+(http\\S+)"));
  assert.ok(m, `no invite link for ${label} in ${logPath}`);
  return m[1];
};
const ORIGIN = new URL(link("Morcoin admin")).origin;

async function withPasskeyDevice(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/status of 40[01]/.test(m.text()) && errors.push(m.text()));
  return { ctx, page, cdp, authenticatorId, errors };
}

async function acceptInvite(page, url) {
  await page.goto(url);
  await page.getByRole("button", { name: "Create passkey" }).click();
  await page.waitForURL(ORIGIN + "/");
  await page.waitForSelector(".feed-item");
}

const feedText = (page) => page.$$eval(".feed-item .what", (els) => els.map((e) => e.textContent));

(async () => {
  const browser = await chromium.launch();
  try {
    // Signed out: the dashboard sends you to sign-in.
    {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      await page.goto(ORIGIN + "/");
      assert.equal(new URL(page.url()).pathname, "/login");
      if (shots) await page.screenshot({ path: `${shots}/login.png` });
      await ctx.close();
      console.log("ok - signed-out visitors are sent to /login");
    }

    // Worker: invite -> passkey -> own pay only -> sign out -> sign back in.
    {
      const w = await withPasskeyDevice(browser);
      const invite = link("Maya Johnson");
      await w.page.goto(invite);
      await w.page.getByRole("button", { name: "Create passkey" }).waitFor();
      if (shots) await w.page.screenshot({ path: `${shots}/invite.png` });
      await w.page.getByRole("button", { name: "Create passkey" }).click();
      await w.page.waitForURL(ORIGIN + "/");
      await w.page.waitForSelector(".feed-item");
      assert.match(await w.page.textContent("#subtitle"), /My pay · Bean There Coffee/);
      const items = await feedText(w.page);
      assert.ok(items.length > 0 && items.every((t) => t === "Bean There Coffee paid you"), `unexpected worker feed: ${items.slice(0, 3)}`);
      assert.equal(await w.page.isVisible("#bizOnly"), false, "worker must not see business wallets/alerts");
      const body = await w.page.textContent("body");
      for (const other of ["Luis", "Priya", "Northside", "Devon", "Payout wallet"]) assert.ok(!body.includes(other), `worker page shows ${other}`);
      if (shots) await w.page.screenshot({ path: `${shots}/worker.png`, fullPage: true });
      console.log("ok - worker set up a passkey and sees only their own pay");

      await w.page.getByRole("button", { name: "Sign out" }).click();
      await w.page.waitForURL(ORIGIN + "/login");
      await w.page.goto(ORIGIN + "/");
      assert.equal(new URL(w.page.url()).pathname, "/login", "session must be gone after sign-out");
      await w.page.getByRole("button", { name: "Sign in with passkey" }).click();
      await w.page.waitForURL(ORIGIN + "/");
      await w.page.waitForSelector(".feed-item");
      assert.match(await w.page.textContent("#subtitle"), /My pay/);
      console.log("ok - sign out, then sign back in with the passkey");

      await w.page.goto(invite);
      await w.page.waitForSelector("#error", { state: "visible" });
      assert.match(await w.page.textContent("#error"), /already used/);
      console.log("ok - an invite link can't be used twice");
      assert.deepEqual(w.errors, []);
      await w.ctx.close();
    }

    // Manager: only their business.
    {
      const m = await withPasskeyDevice(browser);
      await acceptInvite(m.page, link("Rosa Diaz"));
      assert.match(await m.page.textContent("#subtitle"), /Bean There Coffee · Payouts/);
      const body = await m.page.textContent("body");
      for (const other of ["Northside", "Devon", "Aisha", "Tom Nguyen"]) assert.ok(!body.includes(other), `Bean There manager sees ${other}`);
      assert.ok(body.includes("Possible scam"), "manager sees their alerts");
      if (shots) await m.page.screenshot({ path: `${shots}/manager.png` });
      assert.deepEqual(m.errors, []);
      await m.ctx.close();
      console.log("ok - a manager sees only their own business");
    }

    // A passkey from one person's device can't be used as another's.
    {
      const other = await withPasskeyDevice(browser);
      await other.page.goto(ORIGIN + "/login");
      await other.page.getByRole("button", { name: "Sign in with passkey" }).click();
      await other.page.waitForSelector("#error", { state: "visible", timeout: 15000 });
      assert.equal(new URL(other.page.url()).pathname, "/login");
      await other.ctx.close();
      console.log("ok - a device without a registered passkey can't sign in");
    }

    // Admin: everything.
    {
      const a = await withPasskeyDevice(browser);
      await acceptInvite(a.page, link("Morcoin admin"));
      assert.match(await a.page.textContent("#subtitle"), /All businesses/);
      const body = await a.page.textContent("body");
      assert.ok(body.includes("Bean There Coffee payout") && body.includes("Northside Fitness payout"));
      await a.ctx.close();
      console.log("ok - a Morcoin admin sees every business");
    }
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error("FAIL -", e.message); process.exit(1); });
