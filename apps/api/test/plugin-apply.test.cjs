const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, writeFile, rm, mkdir } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { pluginApplyMiddleware } = require('../dist/plugin-apply-middleware');
const { PluginApplyRequestGate } = require('../dist/plugin-apply-request-gate');
const { PersonalPluginApplyRuntime } = require('../dist/personal-plugin-apply-runtime');
const { PluginLoadBaseline } = require('../dist/plugin-load-baseline');
const { PluginApplyService } = require('../dist/plugin-apply.service');
const { pluginSnapshot, pluginRevision } = require('../dist/plugin-apply-journal');
const entry = (version, enabled=true) => ({version,enabled,kind:'connector',source:{type:'npm'}});
async function fixture() {
 const root=await mkdtemp(join(tmpdir(),'regenic-apply-service-'));
 const original=process.env.REGENIC_PLUGIN_DIR; process.env.REGENIC_PLUGIN_DIR=root;
 const plugins={managedState:async()=>({available:true,plugins:{}}),runtime:()=>({status:'loaded'})};
 const runtime={isReady:()=>true,orgId:()=> 'owner',requireHost:()=>({get:()=>({listWorkItems:async()=>[]})})};
 const resumed=[];
 const work={pauseForMaintenance:async()=>{},resumeAfterMaintenance:()=>resumed.push('work')};
 const connectors={pauseForMaintenance:async()=>{},resumeAfterMaintenance:()=>resumed.push('connectors')};
 const storeMaintenance={pauseForMaintenance:async()=>{},resumeAfterMaintenance:()=>resumed.push('store')};
 const adapter=new PersonalPluginApplyRuntime(plugins,runtime,work,connectors,storeMaintenance);
 const requests=new PluginApplyRequestGate();
 const service=new PluginApplyService(adapter,requests,new PluginLoadBaseline());
 const middleware=pluginApplyMiddleware(requests,service);
 if(original===undefined) delete process.env.REGENIC_PLUGIN_DIR;else process.env.REGENIC_PLUGIN_DIR=original;
 await writeFile(join(root,'state.json'),JSON.stringify({plugins:{demo:entry('1')}}));
 await service.onModuleInit();
 service.capability=()=>({mode:'automatic',controller:'runner'});
 return {root,service,middleware,requests,plugins,runtime,work,connectors,storeMaintenance,resumed,close:()=>rm(root,{recursive:true,force:true})};
}

test('a prepared change survives service restart and cold snapshots do not claim activation before verification',async()=>{
 const f=await fixture();try {
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:{...entry('1'),pending:{action:'update',to:'2',restart:'restart_kernel'}}}}));
  const state=await f.service.state();assert.deepEqual(state.restart_required,['demo']);
  const op=await f.service.accept('once',state.desired_revision);assert.equal(op.phase,'prepared');
  assert.equal((await f.service.accept('once',state.desired_revision)).id,op.id);
  await f.service.journal.update(op.id,{phase:'restarting'});
  Object.defineProperty(f.service,'bootId',{value:'next-boot'});
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('2')}}));
  await writeFile(join(f.root,'boot.json'),JSON.stringify({phase:'ready'}));
  await f.service.tick();assert.equal((await f.service.journal.get(op.id)).phase,'stabilizing');
  await writeFile(join(f.root,'boot.json'),JSON.stringify({phase:'idle'}));
  await f.service.tick();assert.equal((await f.service.journal.get(op.id)).phase,'succeeded');
  assert.deepEqual((await f.service.state()).restart_required,[]);
 } finally {await f.close();}
});

test('active work aborts application and releases all maintenance holds without calling restart',async()=>{
 const f=await fixture();try {
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('2')}}));
  const op=await f.service.accept('busy',(await f.service.state()).desired_revision);
  f.runtime.requireHost=()=>({get:()=>({listWorkItems:async()=>[{id:'running'}]})});
  f.service.stop=async()=>assert.fail('must not restart');
  await f.service.tick();
  const failed=await f.service.journal.get(op.id);assert.equal(failed.phase,'failed');assert.match(failed.error,/Work is still active/);
  const finish=f.requests.beginWrite(false);
  assert.equal(typeof finish,'function');
  finish();
  assert.deepEqual(f.resumed,['connectors','work','store']);
 } finally {await f.close();}
});

test('a restored configuration is reported as rolled_back, not succeeded',async()=>{
 const f=await fixture();try {
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('2')}}));
  const op=await f.service.accept('rollback',(await f.service.state()).desired_revision);
  await f.service.journal.update(op.id,{phase:'restarting'});
  Object.defineProperty(f.service,'bootId',{value:'next-boot'});
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('1')}}));
  await f.service.tick();assert.equal((await f.service.journal.get(op.id)).phase,'rolled_back');
 } finally {await f.close();}
});

test('maintenance waits for existing writes before pausing background services and rejects new writes',async()=>{
 const { EventEmitter } = require('node:events');
 const f=await fixture();try {
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('2')}}));
  const op=await f.service.accept('requests',(await f.service.state()).desired_revision);
  const pending=new EventEmitter();let dispatched=false;
  await f.middleware({method:'POST',path:'/v1/me/replies'},pending,()=>{dispatched=true;});
  assert.equal(dispatched,true);
  let paused=false;f.work.pauseForMaintenance=async()=>{paused=true;};
  f.runtime.requireHost=()=>({get:()=>({listWorkItems:async()=>[{id:'running'}]})});
  f.service.stop=async()=>assert.fail('must not restart');
  const tick=f.service.tick();
  await new Promise(done=>setTimeout(done,30));assert.equal(paused,false);
  const rejected={status(code){this.code=code;return this;},json(value){this.value=value;}};
  await f.middleware({method:'POST',path:'/v1/me/replies'},rejected,()=>assert.fail('new write must be held'));
  assert.equal(rejected.code,503);assert.equal(rejected.value.error.code,'plugin_maintenance');
  pending.emit('finish');await tick;assert.equal(paused,true);
  assert.equal((await f.service.journal.get(op.id)).phase,'failed');
 }finally{await f.close();}
});

test('an accepted operation locks out plugin writes, but reads remain available',async()=>{
 const { EventEmitter }=require('node:events');const f=await fixture();try{
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('2')}}));
  await f.service.accept('freeze',(await f.service.state()).desired_revision);
  const blocked=Object.assign(new EventEmitter(),{status(code){this.code=code;return this;},json(value){this.value=value;}});
  await f.middleware({method:'POST',path:'/V1/admin/plugins/disable-all/'},blocked,()=>assert.fail('plugin writes frozen'));
  assert.equal(blocked.code,409);
  let read=false;await f.middleware({method:'GET',path:'/v1/me/plugins/state'},new EventEmitter(),()=>{read=true;});assert.equal(read,true);
 }finally{await f.close();}
});

test('corrupt optional operation metadata disables plugin writes without taking business routes down',async()=>{
 const {EventEmitter}=require('node:events');const f=await fixture();try{
  await writeFile(join(f.root,'apply-operations.json'),'{broken');
  const original=console.error;console.error=()=>{};
  try{await f.service.onModuleInit();}finally{console.error=original;}
  f.service.capability=PluginApplyService.prototype.capability.bind(f.service);
  assert.equal((await f.service.state()).apply_capability.reason,'apply_journal_unavailable');
  let business=false;await f.middleware({method:'POST',path:'/v1/me/replies'},new EventEmitter(),()=>{business=true;});assert.equal(business,true);
  const blocked=Object.assign(new EventEmitter(),{status(code){this.code=code;return this;},json(value){this.value=value;}});
  await f.middleware({method:'POST',path:'/v1/admin/plugins/disable-all'},blocked,()=>assert.fail('corrupt journal must not allow plugin changes'));
  assert.equal(blocked.code,503);
 }finally{await f.close();}
});

test('disabled staged updates require enablement before application',async()=>{
 const f=await fixture();try{
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:{...entry('1',false),pending:{action:'update',to:'2',restart:'restart_kernel'}}}}));
  await assert.rejects(f.service.accept('disabled',(await f.service.state()).desired_revision),{code:'plugin_apply_disabled_update'});
  assert.equal(await f.service.journal.active(),null);
 }finally{await f.close();}
});

test('a failed store-maintenance drain leaves its work and connector holds alone', async () => {
 const f = await fixture();
 try {
  await writeFile(join(f.root, 'state.json'), JSON.stringify({ plugins: { demo: entry('2') } }));
  const op = await f.service.accept('store-busy', (await f.service.state()).desired_revision);
  f.storeMaintenance.pauseForMaintenance = async () => { throw new Error('Store maintenance is still running'); };
  f.service.stop = async () => assert.fail('must not restart');
  await f.service.tick();
  assert.equal((await f.service.operation(op.id)).phase, 'failed');
  assert.deepEqual(f.resumed, ['store']);
 } finally {
  await f.close();
 }
});
