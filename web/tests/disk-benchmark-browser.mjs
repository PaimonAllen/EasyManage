// Run in a private bwrap network/mount namespace with the project's cached Chromium.
import assert from "node:assert/strict";
import { readFile, readlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

const [hostNetwork, hostMount] = process.argv.slice(2);
assert.notEqual(await readlink("/proc/self/ns/net"), hostNetwork);
assert.notEqual(await readlink("/proc/self/ns/mnt"), hostMount);
const { chromium } = createRequire("/tmp/browser-deps/package.json")("playwright");
const profiles = JSON.parse(await readFile(new URL("../../deploy/third-party/disk-benchmark/profiles.json", import.meta.url)));
const fixture = [
  'import React from "react"; import {createRoot} from "react-dom/client";',
  'import {DiskBenchmark} from "/src/components/DiskBenchmark"; import "/src/styles.css";',
  'const disk={name:"/dev/fixture",mount_point:"/data",file_system:"ext4",total_bytes:10*2**30,available_bytes:7*2**30,mount:{device_id:"9:1",root:"/",capacity_known:true}};',
  'createRoot(document.getElementById("root")).render(<DiskBenchmark nodes={[{id:"fixture",hostname:"Test node",online:true,os_name:"Ubuntu",metrics:{block_devices:[],disks:[disk,{...disk,name:"net",mount_point:"/net",file_system:"nfs4"}]}}]}/>);',
].join("\n");
const server = await createServer({
  configFile: false, root: fileURLToPath(new URL("..", import.meta.url)), cacheDir: "/tmp/disk-benchmark-vite",
  plugins: [{
    name: "benchmark-fixture",
    resolveId(id) { if (id.endsWith("/benchmark-fixture.tsx")) return "/tmp/benchmark-fixture.tsx"; },
    load(id) { if (id === "/tmp/benchmark-fixture.tsx") return fixture; },
    configureServer(vite) {
      vite.middlewares.use(async (req,res,next) => {
        if (req.url !== "/fixture") return next();
        res.setHeader("Content-Type","text/html");
        res.end(await vite.transformIndexHtml(req.url,'<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><main id="root"></main><script type="module" src="/benchmark-fixture.tsx"></script>'));
      });
    },
  },react()], server: {host:"127.0.0.1",port:0,watch:null},
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
  const page = await browser.newPage({viewport:{width:1100,height:800}});
  page.setDefaultTimeout(8000);
  let latest = null, started = 0;
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/api/v1/nodes/fixture/**", async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path.endsWith("admin-credentials")) return route.fulfill({json:{available:true}});
    if (req.method() === "GET") return route.fulfill({json:{profiles,job:latest}});
    if (path.endsWith("/cancel")) {
      latest = {...latest,status:"cancelled",message:"测速已取消",phase:null,released:true};
    } else {
      const opt = req.postDataJSON();
      started++;
      latest = {id:String(started),request:opt,status:"running",message:"正在测速",started_at:new Date().toISOString(),completed:0,total:(opt.row===null?8:2)*opt.rounds,phase:{row:opt.row??0,direction:"read",round:1},released:null,results:profiles.map(()=>({read:null,write:null}))};
    }
    return route.fulfill({json:{job:latest}});
  });
  await page.goto("http://127.0.0.1:"+server.httpServer.address().port+"/fixture");
  const all = page.getByRole("button",{name:"全部测速"});
  await page.getByRole("columnheader",{name:"读取 MB/s"}).waitFor();
  assert(await all.isDisabled());
  assert.equal(await page.getByLabel("目标卷").locator("option").count(),2);
  await page.getByLabel("目标卷").selectOption("/data");
  await page.getByLabel("测试文件").selectOption("256");
  await page.getByLabel("测量轮数").selectOption("3");
  await page.getByRole("button",{name:"测试随机 4 KiB Q32T1"}).click();
  await page.getByRole("button",{name:"停止测速"}).waitFor();
  assert.deepEqual(latest.request,{mount:"/data",size_mib:256,rounds:3,row:2});
  assert(await page.getByLabel("目标卷").isDisabled());
  await page.reload();
  await page.getByRole("button",{name:"停止测速"}).click();
  await page.getByText("临时空间已释放",{exact:true}).waitFor();
  await page.getByLabel("目标卷").selectOption("/data");
  await all.click();
  await page.getByRole("button",{name:"停止测速"}).waitFor();
  assert.equal(latest.request.row,null);
  latest={...latest,status:"complete",message:"测速完成",released:true,phase:null,completed:8,results:profiles.map(()=>({read:123.45,write:54.32}))};
  await page.getByText("测速完成",{exact:true}).waitFor();
  assert.equal(await page.getByRole("cell",{name:"123.45"}).count(),4);
  for (const width of [390,1100]) {
    await page.setViewportSize({width,height:820});
    assert(await page.getByRole("columnheader",{name:"写入 MB/s"}).isVisible());
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  }
  assert.deepEqual(errors,[]);
  console.log("Chromium passed: target filter, four profiles, single/all, resume, cancel, release, scores, mobile and desktop.");
} finally {
  await browser?.close();
  await server.close();
}
