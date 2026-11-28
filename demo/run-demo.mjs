// Drives the desktop UI (served by `enclave serve` + Vite preview) against a real local
// model and records a video. Run in CI: see .github/workflows/demo.yml.
import { chromium } from "playwright";
import fs from "node:fs";

const out = process.argv[2] ?? "demo-out";
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  recordVideo: { dir: out, size: { width: 1280, height: 800 } },
});
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("pageerror", e.message));
await page.goto("http://localhost:4173");
await page.waitForSelector(".welcome");
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/1-welcome.png` });

const prompt =
  "Read the meeting notes in the notes folder. Then write a file called action-items.md with a short list of action items: owner, task, due date.";
await page.click("textarea");
await page.keyboard.type(prompt, { delay: 18 });
await page.waitForTimeout(500);
await page.keyboard.press("Enter");

// Approve file writes as they come up; stop when the run finishes.
const deadline = Date.now() + 25 * 60_000;
let shotApproval = false;
while (Date.now() < deadline) {
  const approve = page.locator(".approval .btn.primary").first();
  if (await approve.isVisible().catch(() => false)) {
    await page.waitForTimeout(1200);
    if (!shotApproval) await page.screenshot({ path: `${out}/2-approval.png` });
    shotApproval = true;
    await approve.click();
  }
  const done = (await page.locator(".send.stop").count()) === 0 && (await page.locator(".msg.assistant").count()) > 0;
  if (done) break;
  await page.waitForTimeout(500);
}
await page.waitForTimeout(2000);
await page.screenshot({ path: `${out}/3-result.png` });

// Open the tool cards so the screenshot shows what ran.
for (const d of await page.locator(".tool details").all()) await d.evaluate((el) => (el.open = true));
await page.screenshot({ path: `${out}/4-tool-details.png`, fullPage: true });

// Second chat: a plain question, to show streaming text.
await page.click(".new-chat");
await page.waitForSelector(".welcome");
await page.click("textarea");
await page.keyboard.type("In two sentences, what is a local AI model and why would a business use one?", { delay: 18 });
await page.keyboard.press("Enter");
await page.waitForSelector(".send.stop");
await page.waitForSelector(".send:not(.stop)", { timeout: 10 * 60_000 });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/5-chat.png` });

await ctx.close();
await browser.close();
for (const f of fs.readdirSync(out)) if (f.endsWith(".webm")) fs.renameSync(`${out}/${f}`, `${out}/desktop-demo.webm`);
