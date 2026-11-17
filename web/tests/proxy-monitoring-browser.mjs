// Real Chromium, synthetic APIs and private namespaces only.
import assert from "node:assert/strict";
import {readlink} from "node:fs/promises";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {createServer} from "vite";
import react from "@vitejs/plugin-react";
const [hostNet,hostMount]=process.argv.slice(2);
assert.ok(hostNet&&hostMount);
assert.notEqual(await readlink("/proc/self/ns/net"),hostNet);
assert.notEqual(await readlink("/proc/self/ns/mnt"),hostMount);
const {chromium}=createRequire("/tmp/browser-deps/package.json")("playwright");
const server=await createServer({configFile:false,root:fileURLToPath(new URL("..",import.meta.url)),cacheDir:"/tmp/proxy-monitoring-vite",
 plugins:[react(),{name:"monitoring-fixture",configureServer(server){server.middlewares.use(async(req,res,next)=>{
  if(req.url?.split("?")[0]!=="/monitoring-fixture")return next();
  res.setHeader("Content-Type","text/html");
  res.end(await server.transformIndexHtml(req.url,'<!doctype html><html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tests/fixtures/proxy-monitoring.tsx"></script></body></html>'));
 });}}],server:{host:"127.0.0.1",port:0,watch:null}});
let browser;
try{
 await server.listen();browser=await chromium.launch({headless:true,args:["--no-sandbox","--disable-dev-shm-usage"]});
 const page=await browser.newPage({viewport:{width:1280,height:900}});
 const errors=[];page.on("pageerror",error=>errors.push(error.message));
 await page.goto("http://127.0.0.1:"+server.httpServer.address().port+"/monitoring-fixture");
 const slider=()=>page.getByRole("slider",{name:"所有检测",exact:true});
 const level=async value=>{await page.waitForFunction(value=>{const input=document.querySelector('input[aria-label="所有检测"]');return input&&!input.disabled&&input.value===String(value);},value);};
 await slider().waitFor();await level(2);
 await page.getByRole("switch",{name:"本配置检测",exact:true}).click();await level(1);
 assert.equal(await slider().getAttribute("aria-valuetext"),"部分开启检测");
 assert.equal(await page.getByRole("switch",{name:"本配置检测",exact:true}).getAttribute("aria-checked"),"false");
 const mutations=()=>page.evaluate(()=>window.fixtureCalls.filter(call=>call.method!=="GET").length);
 const before=await mutations();
 await slider().press("End");await page.getByRole("heading",{name:"确认打开所有检测？"}).waitFor();
 await page.getByRole("button",{name:"取消",exact:true}).click();
 assert.equal(await mutations(),before,"cancelling bulk confirmation changes no switches");
 await slider().press("End");await page.getByRole("button",{name:"确认打开所有检测",exact:true}).click();await level(2);
 assert.equal(await page.evaluate(()=>window.fixtureState.profiles.every(profile=>profile.enabled)),true);
 await page.getByRole("switch",{name:"本配置检测",exact:true}).click();await level(1);
 const box=await slider().boundingBox();
 await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();
 await page.mouse.move(box.x+1,box.y+box.height/2,{steps:10});await page.mouse.up();
 await page.getByRole("button",{name:"确认关闭所有检测",exact:true}).click();await level(0);
 assert.equal(await page.evaluate(()=>window.fixtureState.profiles.every(profile=>!profile.enabled)&&!window.fixtureState.monitoring.local_enabled),true);
 await page.locator(".proxy-monitoring").screenshot({path:"/tmp/artifacts/monitoring-off.png"});
 async function upload(name){
  await page.getByRole("button",{name:"选择 / 上传 YAML",exact:true}).click();
  await page.locator('input[type="file"]').setInputFiles({name,mimeType:"application/yaml",buffer:Buffer.from("proxies: []")});
  await page.getByRole("button",{name:"分析并导入",exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector("dialog[open]"));
  await page.waitForFunction(name=>window.fixtureState.profiles.some(profile=>profile.name===name),name);
 }
 await upload("after-off.yaml");
 assert.equal(await page.evaluate(()=>window.fixtureState.profiles.find(profile=>profile.name==="after-off.yaml").enabled),false);
 await page.locator("select").first().selectOption("first");
 await page.getByRole("switch",{name:"本配置检测",exact:true}).click();await level(1);
 assert.equal(await page.evaluate(()=>window.fixtureState.monitoring.enabled&&!window.fixtureState.monitoring.default_enabled),true);
 await upload("during-mixed.yaml");
 assert.equal(await page.evaluate(()=>window.fixtureState.profiles.find(profile=>profile.name==="during-mixed.yaml").enabled),false);
 await level(1);
 await page.locator(".proxy-monitoring").screenshot({path:"/tmp/artifacts/monitoring-mixed.png"});
 await page.locator("select").first().selectOption("local-network");
 await page.getByRole("switch",{name:"本机网站检测",exact:true}).click();await level(1);
 assert.equal(await page.evaluate(()=>window.fixtureState.monitoring.local_enabled),true);
 await slider().press("ArrowRight");await page.getByRole("button",{name:"确认打开所有检测",exact:true}).click();await level(2);
 assert.equal(await page.evaluate(()=>window.fixtureState.profiles.every(profile=>profile.enabled)&&window.fixtureState.monitoring.default_enabled),true);
 await page.locator(".proxy-monitoring").screenshot({path:"/tmp/artifacts/monitoring-on.png"});
 for(const theme of ["dark","light"]){
  await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
  for(const width of [1280,390,320]){
   await page.setViewportSize({width,height:900});
   const size=await page.locator(".proxy-monitoring__all").evaluate(control=>{const r=control.getBoundingClientRect(),s=control.querySelector("input").getBoundingClientRect();return {width:r.width,left:r.left,right:r.right,inputInside:s.left>=r.left&&s.right<=r.right,viewport:innerWidth};});
   assert.ok(size.inputInside&&size.left>=0&&size.right<=size.viewport+1,theme+" "+width+": slider stays inside the viewport");
  }
 }
 const mobile=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
 mobile.on("pageerror",error=>errors.push(error.message));
 await mobile.goto("http://127.0.0.1:"+server.httpServer.address().port+"/monitoring-fixture");
 const mobileSlider=mobile.getByRole("slider",{name:"所有检测",exact:true});
 await mobile.waitForFunction(()=>{const input=document.querySelector('input[aria-label="所有检测"]');return input&&!input.disabled&&input.value==="2";});
 await mobile.getByRole("switch",{name:"本配置检测",exact:true}).click();
 await mobile.waitForFunction(()=>{const input=document.querySelector('input[aria-label="所有检测"]');return input&&!input.disabled&&input.value==="1";});
 await mobileSlider.scrollIntoViewIfNeeded();
 const touch=await mobileSlider.boundingBox();
 await mobile.touchscreen.tap(touch.x+touch.width-1,touch.y+touch.height/2);
 await mobile.getByRole("button",{name:"确认打开所有检测",exact:true}).click();
 await mobile.waitForFunction(()=>{const input=document.querySelector('input[aria-label="所有检测"]');return input&&!input.disabled&&input.value==="2";});
 await mobile.close();
 assert.deepEqual(errors,[]);
 console.log("PASS real Chromium mixed aggregation, left drag all-off, right keyboard all-on, cancellation, individual/local overrides, import defaults and responsive themes");
}finally{await browser?.close();await server.close();}
