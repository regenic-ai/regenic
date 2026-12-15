const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { mkdtemp, mkdir, writeFile, readFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
async function port(){const s=createServer();await new Promise(done=>s.listen(0,'127.0.0.1',done));const p=s.address().port;await new Promise(done=>s.close(done));return p;}
async function pkg(root,version){
 const path=join(root,`connector-${version}`);await mkdir(path);
 await writeFile(join(path,'package.json'),JSON.stringify({name:'@test/apply-connector',version,main:'index.js',regenic:{plugin:true,kind:'connector',data_version:1,rollback:'safe',contributes:{drivers:['demo']}}}));
 await writeFile(join(path,'index.js'),`exports.demo={connector_type:'apply-demo',source:'apply-demo',install(){throw new Error('No accounts in this fixture')}};`);
 return path;
}
async function exerciseManagedCore(t, bad = false) {
 const root=await mkdtemp(join(tmpdir(),'regenic-apply-process-'));const p=await port();const origin=`http://127.0.0.1:${p}`;
 const env={...process.env,HOME:root,USERPROFILE:root,REGENIC_PLUGIN_DIR:join(root,'plugins'),REGENIC_AUTHORITY_DRIVER:'sqlite',REGENIC_DATABASE:join(root,'authority.sqlite'),REGENIC_BLOB_ROOT:join(root,'blobs'),REGENIC_ORG:'apply-test',REGENIC_PERSONAL_API:'1',REGENIC_PERSONAL_API_KEY:'test-owner',REGENIC_KERNEL_MODE:'server',REGENIC_REPLICAS:'1',LISTEN_HOST:'127.0.0.1',PORT:String(p),REGENIC_LEGACY_PLUGINS:'off',REGENIC_CONNECTOR_MARKET_INDEX_URL:'off',REGENIC_MODEL_DRIVER:'none',REGENIC_EMBEDDING_DRIVER:'none',REGENIC_START_BACKGROUND:'1'};
 const child=spawn(process.execPath,['--experimental-sqlite',require.resolve('../dist/kernel-runner')],{env,stdio:['ignore','pipe','pipe']});
 let log='';child.stdout.on('data',d=>{log=(log+d).slice(-18000)});child.stderr.on('data',d=>{log=(log+d).slice(-18000)});
 const headers={'x-regenic-personal-key':'test-owner','content-type':'application/json'};
 async function request(path,body,extra={}){return fetch(origin+path,{method:body?'POST':'GET',headers:{...headers,...extra},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(3000)});}
 async function state(){const r=await request('/v1/me/plugins/state');if(!r.ok)throw new Error('not ready');return r.json();}
 async function until(check,ms=30000){const end=Date.now()+ms;while(Date.now()<end){try{const value=await check();if(value)return value;}catch{}await sleep(250);}throw new Error('Timed out\n'+log);}
 try {
  let initial=await until(async()=>{const s=await state();return s.available&&s.apply_capability?.mode==='automatic'?s:null;});
  const one=await pkg(root,'1.0.0');const token=(await readFile(join(root,'plugins','.cli-token'),'utf8')).trim();
  let r=await request('/v1/admin/plugins/install-directory',{path:one,mode:'copy'},{'x-regenic-cli-token':token});assert.equal(r.status,200,await r.text());
  // Direct directory installs intentionally remain restart-requiring. Apply them with the same protocol.
  initial=await state();
  const two=await pkg(root,'2.0.0');if(bad)await writeFile(join(two,'index.js'),"throw new Error('Broken plugin fixture');");r=await request('/v1/admin/plugins/install-directory',{path:two,mode:'copy'},{'x-regenic-cli-token':token});assert.equal(r.status,200,await r.text());
  const staged=await state();assert.ok(staged.restart_required.includes('@test/apply-connector'));
  const body={expected_revision:staged.desired_revision,idempotency_key:'process-once'};
  const noKey=await fetch(origin+'/v1/admin/plugins/apply',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(noKey.status,403);
  r=await request('/v1/admin/plugins/apply',body);assert.equal(r.status,202);const op=await r.json();
  r=await request('/v1/admin/plugins/apply',body);assert.equal(r.status,202);assert.equal((await r.json()).id,op.id);
  r=await request('/v1/admin/plugins/disable-all',{});assert.equal(r.status,409);
  const connected=await until(async()=>{const s=await state();return s.boot_id!==staged.boot_id?s:null;},45000);
  assert.equal(connected.core_id,staged.core_id);
  assert.notEqual(connected.latest_operation?.phase,'succeeded');
  t.diagnostic(bad?'Core restarted with a broken update; checking recovery.':'Core restarted; waiting for the existing plugin stable window.');
  const done=await until(async()=>{const s=await state();return ['succeeded','failed','rolled_back'].includes(s.latest_operation?.phase)?s:null;},85000);
  assert.equal(done.latest_operation.phase,bad?'rolled_back':'succeeded',done.latest_operation.error);
  assert.equal(done.plugins['@test/apply-connector'].version,bad?'1.0.0':'2.0.0');
  if(!bad)assert.deepEqual(done.restart_required,[]);
  const journal=JSON.parse(await readFile(join(root,'plugins','apply-operations.json'),'utf8'));assert.equal(journal.operations.length,1);assert.equal(journal.operations[0].attempts,1);
 } catch(error){throw new Error(error.message+'\n'+log,{cause:error});}
 finally {const exited=once(child,'exit');child.kill('SIGTERM');const kill=setTimeout(()=>child.kill('SIGKILL'),12000);await exited;clearTimeout(kill);await rm(root,{recursive:true,force:true});}
}
test('managed core applies a staged update once, reconnects with a new boot, and waits for stable commit',{timeout:180_000},t=>exerciseManagedCore(t));
test('managed core restores the old version when the new plugin cannot load',{timeout:180_000},t=>exerciseManagedCore(t,true));
