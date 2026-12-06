import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { Secret, TOTP } from "otpauth";

const state = JSON.parse(readFileSync(new URL("./.state.json", import.meta.url), "utf8"));
let recoveryCodes: string[] = [];

async function signInWithPassword(page: Page) {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(state.email);
  await page.getByLabel("Password").fill(state.password);
  await page.getByRole("button", { name: "Continue" }).click();
}

test.describe.configure({ mode: "serial" });

test("signed-out visitors are sent to sign-in", async ({ page }) => {
  await page.goto("/system");
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("a wrong password is refused without saying which part was wrong", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(state.email);
  await page.getByLabel("Password").fill("not the right password");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("p[role=alert]")).toHaveText("That email and password do not match.");
});

test("first sign-in enrols an authenticator, shows recovery codes once, then opens System", async ({ page }) => {
  await signInWithPassword(page);
  await expect(page).toHaveURL(/\/sign-in\/setup$/);
  // Pending sessions cannot reach the app.
  await page.goto("/system");
  await expect(page).toHaveURL(/\/sign-in\/setup$/);

  const secret = (await page.getByTestId("totp-secret").textContent())!.trim();
  const totp = new TOTP({ secret: Secret.fromBase32(secret), digits: 6, period: 30, algorithm: "SHA1" });
  await page.getByLabel("6-digit code").fill(totp.generate());
  await page.getByRole("button", { name: "Turn on two-step sign-in" }).click();

  await expect(page).toHaveURL(/\/sign-in\/recovery-codes$/);
  const codes = page.getByTestId("recovery-codes").locator("li");
  await expect(codes).toHaveCount(10);
  recoveryCodes = await codes.allTextContents();
  await page.getByRole("link", { name: "Continue" }).click();

  await expect(page).toHaveURL(/\/system$/);
  await expect(page.getByRole("heading", { name: "System" })).toBeVisible();
  await expect(page.getByTestId("health-status")).toBeVisible();
  await expect(page.getByText("auth.totp_enabled")).toBeVisible();
});

test("the worker can be run by hand from System, and the run is recorded", async ({ page }) => {
  await page.goto("/sign-in");
  await signInWithPassword(page);
  await page.getByLabel("Code from your authenticator app").fill(recoveryCodes[0]);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/system$/);
  await page.getByRole("button", { name: "Run the worker now" }).click();
  await expect(page.getByRole("cell", { name: "manual" }).first()).toBeVisible();
  await expect(page.getByTestId("health-status")).toHaveText("All good");
  await page.screenshot({ path: "test-results/system-desktop.png", fullPage: true });
});

test("a used recovery code is refused, and sign-out ends the session", async ({ page }) => {
  await signInWithPassword(page);
  await page.getByLabel("Code from your authenticator app").fill(recoveryCodes[0]);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("p[role=alert]")).toContainText("did not work");
  await page.getByLabel("Code from your authenticator app").fill(recoveryCodes[1]);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/system$/);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.goto("/system");
  await expect(page).toHaveURL(/\/sign-in$/);
});

test("System fits a phone screen without sideways scrolling", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await signInWithPassword(page);
  await page.getByLabel("Code from your authenticator app").fill(recoveryCodes[2]);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/system$/);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: "test-results/system-mobile.png", fullPage: true });
  await context.close();
});

test("the worker endpoint refuses callers without the cron secret", async ({ request }) => {
  expect((await request.get("/api/worker/tick")).status()).toBe(401);
  expect((await request.get("/api/worker/tick", { headers: { Authorization: "Bearer wrong" } })).status()).toBe(401);
  const ok = await request.get("/api/worker/tick", { headers: { Authorization: `Bearer ${state.cronSecret}` } });
  expect(ok.status()).toBe(200);
  expect(await ok.json()).toMatchObject({ jobsFailed: 0 });
});

test("the public health check reveals status only", async ({ request }) => {
  const res = await request.get("/api/health");
  expect(res.status()).toBe(200);
  const body = await res.json();
  expect(Object.keys(body)).toEqual(["status"]);
});

test("security headers are set", async ({ request }) => {
  const res = await request.get("/sign-in");
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(res.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(res.headers()["x-powered-by"]).toBeUndefined();
});
