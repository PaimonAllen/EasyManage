import assert from "node:assert/strict";
import { readlink } from "node:fs/promises";
import { createRequire } from "node:module";

const [base, hostNetwork, hostMount] = process.argv.slice(2);
const origin = new URL(base);
assert.equal(origin.protocol, "https:");
assert.equal(origin.hostname, "127.0.0.1");
assert.ok(hostNetwork && hostMount);
assert.notEqual(await readlink("/proc/self/ns/net"), hostNetwork);
assert.notEqual(await readlink("/proc/self/ns/mnt"), hostMount);

const { chromium } = createRequire("/tmp/browser-tools/package.json")("playwright");
const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking"],
});
const api = base + "/api/v1/platform/branding";
const logoName = "EasyManage 图标，返回设备总览";
const titleName = "EasyManage 标题，返回设备总览";

try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const exceptions = [];
  page.on("pageerror", error => exceptions.push(error.message));
  const response = await page.goto(base + "/#/users");
  assert.match(response.headers()["content-security-policy"], /img-src 'self';/);

  const logo = page.getByRole("link", { name: logoName });
  const title = page.getByRole("link", { name: titleName });
  const menu = page.getByRole("menu", { name: /页眉.*操作/ });
  const restore = menu.getByRole("menuitem", { name: "恢复默认" });
  await page.locator(".brand__logo[aria-haspopup=menu]").waitFor();
  assert.equal(await logo.innerText(), "E");
  assert.equal(await title.innerText(), "EasyManage");
  await logo.click({ button: "right" });
  await menu.waitFor();
  assert.equal(await menu.getAttribute("aria-label"), "页眉图标操作");
  assert.ok(await restore.isDisabled());
  await page.keyboard.press("Escape");
  assert.equal(await menu.count(), 0);
  assert.ok(await logo.evaluate(link => document.activeElement === link));

  async function fixture(name, mimeType, width, height) {
    const data = await page.evaluate(({ mimeType, width, height }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const drawing = canvas.getContext("2d");
      drawing.fillStyle = "#297fac";
      drawing.fillRect(width / 2, 0, width / 2, height);
      const url = canvas.toDataURL(mimeType);
      const prefix = "data:" + mimeType + ";base64,";
      if (!url.startsWith(prefix)) throw new Error("Fixture encoder unavailable for " + mimeType);
      return url.slice(prefix.length);
    }, { mimeType, width, height });
    return { name, mimeType, buffer: Buffer.from(data, "base64") };
  }

  async function chooseFile(file) {
    const selected = page.waitForEvent("filechooser");
    await menu.getByRole("menuitem", { name: "上传自定义图片…" }).click();
    await (await selected).setFiles(file);
  }

  async function upload(file, slot) {
    const saved = page.waitForResponse(res => res.url() === api + "/" + slot && res.request().method() === "PUT");
    await chooseFile(file);
    assert.equal((await saved).status(), 200);
  }

  async function imageSize(tab, label) {
    const image = tab.getByRole("link", { name: label }).locator("img");
    await image.waitFor();
    return image.evaluate(async element => {
      await element.decode();
      return [element.naturalWidth, element.naturalHeight];
    });
  }

  const png = await fixture("logo.png", "image/png", 204, 102);
  const jpeg = await fixture("title.jpg", "image/jpeg", 1080, 204);
  const webp = await fixture("replacement.webp", "image/webp", 540, 102);

  await logo.click({ button: "right" });
  await upload(png, "logo");
  assert.deepEqual(await imageSize(page, logoName), [102, 51]);
  assert.equal(await title.innerText(), "EasyManage");
  assert.equal(await logo.locator("img").evaluate(image => {
    const canvas = document.createElement("canvas");
    const drawing = canvas.getContext("2d");
    drawing.drawImage(image, 0, 0);
    return drawing.getImageData(0, 0, 1, 1).data[3];
  }), 0);

  await title.focus();
  await page.keyboard.press("Shift+F10");
  assert.equal(await menu.getAttribute("aria-label"), "页眉标题操作");
  await upload(jpeg, "title");
  assert.deepEqual(await imageSize(page, titleName), [540, 102]);
  const oldTitleUrl = await title.locator("img").getAttribute("src");
  await title.click({ button: "right" });
  await upload(webp, "title");
  await page.waitForFunction(oldUrl => document.querySelector(".brand__title img")?.getAttribute("src") !== oldUrl, oldTitleUrl);
  assert.deepEqual(await imageSize(page, titleName), [540, 102]);

  const browserImage = await context.request.get(api + "/logo");
  assert.equal(browserImage.headers()["content-type"], "image/png");
  assert.equal(browserImage.headers()["x-content-type-options"], "nosniff");
  const versions = await (await context.request.get(api)).json();

  await logo.click({ button: "right" });
  const rejected = page.waitForResponse(res => res.url() === api + "/logo" && res.request().method() === "PUT");
  await chooseFile({ name: "broken.png", mimeType: "image/png", buffer: png.buffer.subarray(0, 8) });
  assert.equal((await rejected).status(), 400);
  assert.match(await page.locator(".brand-feedback[role=alert]").innerText(), /无法读取图片/);

  const options = { headers: { Origin: base } };
  const tooWide = await fixture("wide.png", "image/png", 4097, 1);
  for (const [data, status] of [
    [tooWide.buffer, 400],
    [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 400],
    [Buffer.alloc(5 * 1024 * 1024 + 1), 413],
  ]) {
    assert.equal((await context.request.put(api + "/logo", { ...options, data })).status(), status);
  }
  assert.equal((await context.request.delete(api + "/logo", {
    headers: { Origin: "https://other.invalid" },
  })).status(), 403);
  assert.deepEqual(await (await context.request.get(api)).json(), versions);

  await page.reload();
  assert.deepEqual(await imageSize(page, logoName), [102, 51]);
  assert.deepEqual(await imageSize(page, titleName), [540, 102]);

  const otherContext = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 320, height: 800 } });
  const mobilePage = await otherContext.newPage();
  await mobilePage.goto(base);
  assert.deepEqual(await imageSize(mobilePage, logoName), [102, 51]);
  assert.deepEqual(await imageSize(mobilePage, titleName), [540, 102]);
  assert.ok(await mobilePage.evaluate(() => {
    const brand = document.querySelector(".brand").getBoundingClientRect();
    const actions = document.querySelector(".topbar__right").getBoundingClientRect();
    return brand.right <= actions.left;
  }));

  await title.click({ button: "right" });
  await page.locator("main").click({ position: { x: 2, y: 2 } });
  assert.equal(await menu.count(), 0);
  await title.click({ button: "right" });
  await page.keyboard.press("ArrowDown");
  assert.ok(await restore.evaluate(button => document.activeElement === button));
  const reset = page.waitForResponse(res => res.url() === api + "/title" && res.request().method() === "DELETE");
  await page.keyboard.press("Enter");
  assert.equal((await reset).status(), 200);
  await title.locator("strong").waitFor();
  assert.deepEqual(await imageSize(page, logoName), [102, 51]);
  assert.deepEqual(await (await context.request.get(api)).json(), { logo: versions.logo, title: null });
  await title.click();
  await page.waitForURL("**/#/overview");
  assert.deepEqual(exceptions, []);
  console.log("PASS: Right-click upload and reset, keyboard and outside dismissal, PNG alpha, JPEG/WebP, invalid/oversized files, cross-origin rejection, refresh, shared storage and a 320px header");
} finally {
  await browser.close();
}
