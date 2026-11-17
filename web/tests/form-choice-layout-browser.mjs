// Real components and synthetic APIs only, inside private bwrap namespaces.
import assert from "node:assert/strict";
import {readlink} from "node:fs/promises";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {createServer} from "vite";
import react from "@vitejs/plugin-react";
const [hostNet,hostMount]=process.argv.slice(2);
assert.notEqual(await readlink("/proc/self/ns/net"),hostNet);
assert.notEqual(await readlink("/proc/self/ns/mnt"),hostMount);
const {chromium}=createRequire("/tmp/browser-deps/package.json")("playwright");
const fixture=String.raw`
import React,{useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {PlatformUpdateDialog} from "/src/components/PlatformUpdateDialog";
import {AgentStopDialog} from "/src/components/AgentStopDialog";
import {MachineManagement} from "/src/components/MachineManagement";
import {ProxyImportReplacement} from "/src/components/ProxyAnalysis";
import {UserManagement} from "/src/components/UserManagement";
import {NodeCollectionToggle} from "/src/components/NodeCollectionControl";
import {CheckboxLabel} from "/src/components/CheckboxLabel";
import "/src/styles.css";
import "/src/components/proxyAnalysis.css";
const longName='工作站-'+('long-hostname-without-spaces-'.repeat(4));
const profileName='代理配置-'+('A'.repeat(120));
const machine={node_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',hostname:longName,display_name:longName,note:'layout fixture',host:'198.51.100.2',port:22,username:'fixture',platform:'linux',manageable:true,connection_mode:'ssh',credentials_saved:true,saved_credentials_usable:true,deployment_mode:'basic',redeploy_available:true,agent_stop_available:true,agent_service_state:'running',agent_service_revision:1,monitoring_supported:true,monitoring_revision:0,monitoring_applied_revision:0,monitoring_reported_revision:0,last_seen:new Date().toISOString(),deleted_at:null,ssh_transport:{status:'connected',connections:2,limit:3,scan_connections:0,scan_limit:10,remote_port:12345,reconnects:0}};
window.calls=[];window.mutations=[];
window.fetch=async(url,options={})=>{
 const method=options.method??'GET';window.calls.push({url:String(url),method});let data;
 if(method!=='GET'){
  window.mutations.push(String(url));
  if(String(url)==='/api/v1/machines/probe')data={fingerprint:'SHA256:'+'a'.repeat(43),message:'private fixture'};
  else throw Error('Unexpected operation in layout test: '+url);
 }else if(String(url).endsWith('/admin-credentials'))data={available:true};
 else if(String(url)==='/api/v1/machines')data={machines:[machine,{...machine,node_id:'11111111-2222-3333-4444-555555555555',hostname:'deleted-fixture',display_name:'已删除机器',deleted_at:new Date().toISOString()}],candidate_available:true,ca_available:true,registry_writable:true,platform_candidates:{linux:true,windows:true}};
 else throw Error('Unexpected GET '+url);
 return new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});
};
function Replacement(){const dialog=useRef(null),[checked,setChecked]=useState(false);useEffect(()=>{dialog.current.showModal();},[]);return <dialog ref={dialog} className="credentials-dialog"><div className="dialog-title"><h2>覆盖同名代理配置</h2></div><ProxyImportReplacement name={profileName} profiles={[{id:'fixture',name:profileName}]} checked={checked} disabled={false} onChange={setChecked}/><div className="dialog-actions"><button type="button" className="button">取消</button><button type="button" className="button" disabled={!checked}>确认覆盖同名配置并保留节点历史</button></div></dialog>;}
function HeaderChoice(){const [checked,setChecked]=useState(false);return <div className="proxy-lab-node__heading"><CheckboxLabel checked={checked} onChange={e=>setChecked(e.target.checked)}><strong>{longName}</strong><span className="proxy-node-profile">所属配置：{profileName}</span></CheckboxLabel></div>;}
function Fixture(){const kind=new URLSearchParams(location.search).get('case');const [open,setOpen]=useState(true),[enabled,setEnabled]=useState(false);let content;
 if(kind==='update')content=open&&<PlatformUpdateDialog candidate={{candidate_sha256:'a'.repeat(64),published_at:new Date().toISOString(),update_available:true}} onClose={()=>setOpen(false)}/>;
 else if(kind==='stop-basic'||kind==='stop-full')content=open&&<AgentStopDialog machine={{...machine,deployment_mode:kind==='stop-full'?'full':'basic'}} onClose={()=>setOpen(false)} onStopped={()=>{throw Error('stop must not run');}}/>;
 else if(kind==='proxy')content=<Replacement/>;
 else if(kind==='proxy-header')content=<HeaderChoice/>;
 else if(kind==='users')content=<UserManagement targets={[{node_id:machine.node_id,hostname:longName,platform:'linux'}]}/>;
 else if(kind==='switch')content=<NodeCollectionToggle hostname="fixture" label="用户和权限状态采集开关" enabled={enabled} applied={enabled} online busy={false} onChange={()=>setEnabled(v=>!v)}/>;
 else content=<MachineManagement onRefresh={()=>{}}/>;
 return <main style={{maxWidth:1100,margin:'auto',padding:16}}>{content}</main>;
}
createRoot(document.getElementById('root')).render(<Fixture/>);
`;
const server=await createServer({configFile:false,root:fileURLToPath(new URL('..',import.meta.url)),cacheDir:'/tmp/form-choice-vite',plugins:[{name:'form-choice-fixture',resolveId(id){if(id.endsWith('/form-choice-fixture.tsx'))return '/tmp/form-choice-fixture.tsx';},load(id){if(id==='/tmp/form-choice-fixture.tsx')return fixture;},configureServer(server){server.middlewares.use(async(req,res,next)=>{if(req.url?.split('?')[0]!=='/form-choice-fixture')return next();res.setHeader('Content-Type','text/html');res.end(await server.transformIndexHtml(req.url,'<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/form-choice-fixture.tsx"></script></body></html>'));});}},react()],server:{host:'127.0.0.1',port:0,watch:null}});
let browser;
try{
 await server.listen();browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
 const page=await browser.newPage();page.setDefaultTimeout(8000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const origin='http://127.0.0.1:'+server.httpServer.address().port;
 async function visit(kind){await page.goto(origin+'/form-choice-fixture?case='+kind);}
 async function checkLayout(scope=page.locator('dialog[open]').last()){
  await scope.locator('label.checkbox-choice').first().waitFor();
  const layout=await scope.evaluate(container=>{
   const rect=node=>{const r=node.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width,height:r.height};};
   return {container:rect(container),clientWidth:container.clientWidth,scrollWidth:container.scrollWidth,viewport:innerWidth,choices:[...container.querySelectorAll('label.checkbox-choice')].map(label=>({label:rect(label),input:rect(label.querySelector('input')),text:rect(label.querySelector('.checkbox-choice__text'))})),buttons:[...container.querySelectorAll('.dialog-actions button')].map(rect)};
  });
  if(layout.scrollWidth>layout.clientWidth+1)console.log('OVERFLOW',await scope.evaluate(container=>[...container.querySelectorAll('*')].map(node=>({tag:node.tagName,cls:node.className,left:node.getBoundingClientRect().left,right:node.getBoundingClientRect().right,width:node.getBoundingClientRect().width,whiteSpace:getComputedStyle(node).whiteSpace,overflowWrap:getComputedStyle(node).overflowWrap,scrollWidth:node.scrollWidth,clientWidth:node.clientWidth,minWidth:getComputedStyle(node).minWidth,text:node.textContent.slice(0,100)})).filter(node=>node.right>container.getBoundingClientRect().right+1||node.scrollWidth>node.clientWidth+1).slice(-12)));
  assert.ok(layout.scrollWidth<=layout.clientWidth+1,JSON.stringify(layout));
  assert.ok(layout.container.left>=-1&&layout.container.right<=layout.viewport+1,JSON.stringify(layout));
  for(const choice of layout.choices){assert.ok(choice.input.width>=15&&choice.input.width<=17,JSON.stringify(choice));assert.ok(choice.text.left>=choice.input.right+6,JSON.stringify(choice));assert.ok(choice.text.width>=80&&choice.text.right<=layout.container.right+1,JSON.stringify(choice));}
  assert.ok(layout.buttons.every(button=>button.left>=layout.container.left&&button.right<=layout.container.right+1),JSON.stringify(layout));
  const headerClose=scope.locator('.dialog-title>.icon-button');if(await headerClose.count())assert.ok(await headerClose.evaluate(button=>button.getBoundingClientRect().top<=button.parentElement.getBoundingClientRect().top+4),'close button remains at the top of a wrapped dialog title');
  const checkbox=scope.getByRole('checkbox').last();const before=await checkbox.isChecked();await checkbox.focus();await checkbox.press('Space');assert.equal(await checkbox.isChecked(),!before);await checkbox.press('Space');assert.equal(await checkbox.isChecked(),before);
 }
 for(const width of (process.env.LAYOUT_WIDTHS?.split(',').map(Number)??[1280,390,320])){
  await page.setViewportSize({width,height:1000});
  for(const kind of ['update','stop-basic','stop-full','proxy']){
   await visit(kind);await checkLayout();assert.equal(await page.evaluate(()=>window.mutations.length),0);
   if(width===390&&kind==='stop-basic'){await page.locator('dialog[open]').evaluate(dialog=>dialog.scrollTop=dialog.scrollHeight);await page.screenshot({path:(process.env.EASYMANAGE_BROWSER_TEST_OUTPUT??'/tmp')+'/other-confirmations-mobile.png'});}
  }
  await visit('proxy-header');await checkLayout(page.locator('.proxy-lab-node__heading'));
  await visit('users');await page.locator('.admin-form select').nth(1).selectOption('update');await checkLayout(page.locator('.admin-form'));
  await page.getByRole('checkbox',{name:'修改辅助组',exact:true}).check();await page.getByPlaceholder('lab-users,gpu-users').waitFor();await page.getByRole('checkbox',{name:'修改辅助组',exact:true}).uncheck();assert.equal(await page.getByPlaceholder('lab-users,gpu-users').count(),0);
  assert.ok((await page.locator('.admin-form input[type=password]').boundingBox()).width>120,'normal password inputs retain usable width');
  await visit('switch');const toggle=page.getByRole('switch');await toggle.waitFor();assert.equal(Math.round((await toggle.boundingBox()).width),34);assert.equal(Math.round((await toggle.boundingBox()).height),20);await toggle.check();assert.equal(await toggle.isChecked(),true);
  await visit('machines');await page.locator('.machine-list>summary').click();
  for(const name of ['编辑','SSH 长连接','重新部署','软删除','恢复']){
   await page.getByRole('button',{name,exact:true}).first().click();await checkLayout();await page.locator('dialog[open]').getByRole('button',{name:'取消',exact:true}).click();
  }
  await page.getByRole('button',{name:'添加机器',exact:true}).click();const dialog=page.locator('dialog[open]');
  for(const input of await dialog.locator('input:not([type=checkbox]):not([type=file])').all()){
   if(!await input.isVisible())continue;const type=await input.getAttribute('type');if(type==='number')continue;
   const label=await input.evaluate(node=>node.closest('label')?.textContent??'');
   await input.fill(type==='password'?'synthetic-password':/IP|域名|主机地址/.test(label)?'198.51.100.2':/地址|URL|HTTPS/.test(label)?'https://fixture.invalid:8443':'fixture');
  }
  await dialog.getByRole('button',{name:'检查 SSH 主机指纹',exact:true}).click();await checkLayout();
  assert.deepEqual(await page.evaluate(()=>window.mutations),['/api/v1/machines/probe'],'only the synthetic read-only fingerprint check is allowed; no real operation submits');
  console.log('PASS '+width+'px: platform update, Agent stop, deployment, SSH, edit/delete/restore, proxy replacement/header, user groups, password fields and fixed-size switches');
 }
 assert.deepEqual(errors,[]);
}finally{await browser?.close();await server.close();}
