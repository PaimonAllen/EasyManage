import assert from "node:assert/strict";
import { readlink } from "node:fs/promises";
import { createRequire } from "node:module";

let setup = "";
for await (const chunk of process.stdin) setup += chunk;
const input = JSON.parse(setup);
assert.notEqual(await readlink("/proc/self/ns/net"), input.hostNetwork);
assert.notEqual(await readlink("/proc/self/ns/mnt"), input.hostMount);
const { chromium } = createRequire("/tmp/browser-tools/package.json")("playwright");
const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking"],
});

try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 880 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(input.base + "/#/toolbox");
  await page.getByRole("link", { name: "数据备份", exact: true }).click();
  await page.getByRole("heading", { name: "数据备份", exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "#/data-backup");
  const left = page.getByRole("group", { name: /左侧 · 源目录/ });
  const right = page.getByRole("group", { name: /右侧 · 目标目录/ });
  for (const [side, node, path] of [[left, input.nodes[0], input.left], [right, input.nodes[1], input.right]]) {
    await side.getByLabel("服务器").selectOption(node);
    await side.getByLabel("绝对目录").fill(path);
  }
  async function credentials() {
    await left.getByLabel("SSH 密码").fill(input.password);
    await right.getByLabel("SSH 密码").fill(input.password);
  }

  await credentials();
  await page.getByRole("button", { name: "大小对比", exact: true }).click();
  const table = page.getByRole("table");
  await table.getByRole("row").filter({ hasText: "sized.txt" }).waitFor();
  assert.equal(await table.getByRole("row").filter({ hasText: "same-size.txt" }).count(), 0);
  assert.equal(await table.getByRole("columnheader").count(), 3);

  await credentials();
  await page.getByRole("button", { name: "完全对比 · SHA-256", exact: true }).click();
  const difference = table.getByRole("row").filter({ hasText: "same-size.txt" });
  await difference.waitFor();
  assert.equal(await difference.locator('code[title="SHA-256"]').count(), 2);
  assert.equal(await page.locator(".backup-endpoints").evaluate(element => {
    const [leftPane, , rightPane] = element.children;
    return leftPane.getBoundingClientRect().right < rightPane.getBoundingClientRect().left;
  }), true);

  await credentials();
  page.once("dialog", dialog => dialog.accept());
  const started = page.waitForResponse(response => response.request().method() === "POST"
    && response.url().endsWith("/api/v1/data-backup/jobs"));
  await page.getByRole("button", { name: "从左向右同步 →", exact: true }).click();
  assert.ok((await started).ok());
  const runningPanel = page.getByRole("region", { name: "任务详情" });
  await runningPanel.getByRole("heading", { name: "增量同步", exact: true }).waitFor();
  await runningPanel.getByRole("progressbar").waitFor();
  await page.close();

  const reopened = await context.newPage();
  reopened.on("pageerror", error => errors.push(error.message));
  await reopened.goto(input.base + "/#/data-backup");
  const panel = reopened.getByRole("region", { name: "任务详情" });
  await panel.getByRole("heading", { name: "增量同步", exact: true }).waitFor();
  await panel.getByRole("heading", { name: "任务结束时的目标快照", exact: true }).waitFor({ timeout: 30_000 });
  assert.ok((await panel.innerText()).includes("已完成"));
  assert.ok((await panel.locator(".backup-snapshot-list").innerText()).includes("/.easymanage-backup/snapshots/"));
  assert.equal(await reopened.getByLabel("SSH 密码").count(), 0);
  await reopened.setViewportSize({ width: 390, height: 844 });
  assert.ok(await reopened.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.deepEqual(errors, []);
  console.log("PASS Chromium shows both directory columns, reports SHA-256 differences and reattaches after a live task's tab closes");
} finally {
  await browser.close();
}
