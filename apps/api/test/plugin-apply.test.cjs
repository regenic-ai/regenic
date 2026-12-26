const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, readFile, writeFile, rm, mkdir } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { pluginApplyMiddleware } = require('../dist/plugin-apply-middleware');
const { PluginApplyRequestGate } = require('../dist/plugin-apply-request-gate');
const { PersonalPluginApplyRuntime } = require('../dist/personal-plugin-apply-runtime');
const { PluginMutationInterceptor } = require('../dist/plugin-mutation.interceptor');
const { lastValueFrom, of } = require('rxjs');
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
 const work={pauseForMaintenance:async()=>{},resumeAfterMaintenance:()=>resumed.push('work'),externalExecutionSettled:async()=>true};
 const connectors={pauseForMaintenance:async()=>{},resumeAfterMaintenance:()=>resumed.push('connectors')};
 const storeMaintenance={pauseForMaintenance:async()=>{},resumeAfterMaintenance:()=>resumed.push('store')};
 const adapter=new PersonalPluginApplyRuntime(plugins,runtime,work,connectors,storeMaintenance);
 const requests=new PluginApplyRequestGate();
 const service=new PluginApplyService(adapter,requests,new PluginLoadBaseline());
 const interceptor=new PluginMutationInterceptor(requests,service);
 const middleware=pluginApplyMiddleware(requests);
 const invoke=(path, handler=()=>of(undefined)) => lastValueFrom(interceptor.intercept(
  {switchToHttp:()=>({getRequest:()=>({method:'POST',path})})}, {handle:handler}));
 if(original===undefined) delete process.env.REGENIC_PLUGIN_DIR;else process.env.REGENIC_PLUGIN_DIR=original;
 await writeFile(join(root,'state.json'),JSON.stringify({plugins:{demo:entry('1')}}));
 await service.onModuleInit();
 service.capability=()=>({mode:'automatic',controller:'runner'});
 return {root,service,middleware,invoke,requests,plugins,runtime,work,connectors,storeMaintenance,resumed,close:()=>rm(root,{recursive:true,force:true})};
}
async function expire(root, id) {
 const file = join(root, 'apply-operations.json');
 const data = JSON.parse(await readFile(file, 'utf8'));
 data.operations.find((item) => item.id === id).deadline = Date.now() - 1;
 await writeFile(file, JSON.stringify(data));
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

test('active work aborts application immediately without holding the service',async()=>{
 const f=await fixture();try {
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('2')}}));
  const op=await f.service.accept('busy',(await f.service.state()).desired_revision);
  f.work.externalExecutionSettled=async()=>false;
  f.work.pauseForMaintenance=async()=>assert.fail('must not pause for work that is already running');
  f.service.stop=async()=>assert.fail('must not restart');
  const started=Date.now();
  await f.service.tick();
  assert.ok(Date.now()-started<1000);
  const failed=await f.service.journal.get(op.id);assert.equal(failed.phase,'cancelled');assert.match(failed.error,/Work is still active/);
  const finish=f.requests.beginWrite(false);
  assert.equal(typeof finish,'function');
  finish();
  assert.deepEqual(f.resumed,[]);
 } finally {await f.close();}
});

test('a finished boot is recorded before the overall deadline can fail it', async () => {
 const f = await fixture();
 try {
  await writeFile(join(f.root, 'state.json'), JSON.stringify({ plugins: { demo: entry('2') } }));
  const op = await f.service.accept('late-success', (await f.service.state()).desired_revision);
  await f.service.journal.update(op.id, { phase: 'restarting' });
  Object.defineProperty(f.service, 'bootId', { value: 'next-boot' });
  await writeFile(join(f.root, 'state.json'), JSON.stringify({ plugins: { demo: entry('2') } }));
  await writeFile(join(f.root, 'boot.json'), JSON.stringify({ phase: 'idle' }));
  await expire(f.root, op.id);
  await f.service.tick();
  assert.equal((await f.service.journal.get(op.id)).phase, 'succeeded');
 } finally { await f.close(); }
});

test('stabilizing still ends when the overall deadline passes', async () => {
 const f = await fixture();
 try {
  await writeFile(join(f.root, 'state.json'), JSON.stringify({ plugins: { demo: entry('2') } }));
  const op = await f.service.accept('late-stable', (await f.service.state()).desired_revision);
  await f.service.journal.update(op.id, { phase: 'restarting' });
  Object.defineProperty(f.service, 'bootId', { value: 'next-boot' });
  await writeFile(join(f.root, 'state.json'), JSON.stringify({ plugins: { demo: entry('2') } }));
  await writeFile(join(f.root, 'boot.json'), JSON.stringify({ phase: 'ready' }));
  await f.service.tick();
  assert.equal((await f.service.journal.get(op.id)).phase, 'stabilizing');
  await expire(f.root, op.id);
  await f.service.tick();
  const stalled = await f.service.journal.get(op.id);
  assert.equal(stalled.phase, 'failed');
  assert.match(stalled.error, /timed out/);
 } finally { await f.close(); }
});

test('an accepted handover is not cancelled when shutdown fails', async () => {
 const f = await fixture();
 try {
  await writeFile(join(f.root, 'state.json'), JSON.stringify({ plugins: { demo: entry('2') } }));
  const op = await f.service.accept('handover', (await f.service.state()).desired_revision);
  f.service.runtime.requestRestart = async () => {
    await f.service.journal.update(op.id, { phase: 'restarting' });
  };
  f.service.stop = async () => { throw new Error('stop failed'); };
  await f.service.tick();
  assert.equal((await f.service.operation(op.id)).phase, 'restarting');
  assert.deepEqual(f.resumed, ['connectors', 'work', 'store']);
 } finally { await f.close(); }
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
  let checks=0;f.work.externalExecutionSettled=async()=>{checks+=1;return checks>1?false:true;};
  f.service.stop=async()=>assert.fail('must not restart');
  const tick=f.service.tick();
  await new Promise(done=>setTimeout(done,30));assert.equal(paused,false);
  const rejected={status(code){this.code=code;return this;},json(value){this.value=value;}};
  await f.middleware({method:'POST',path:'/v1/me/replies'},rejected,()=>assert.fail('new write must be held'));
  assert.equal(rejected.code,503);assert.equal(rejected.value.error.code,'plugin_maintenance');
  pending.emit('finish');await tick;assert.equal(paused,true);
  assert.equal((await f.service.journal.get(op.id)).phase,'cancelled');
 }finally{await f.close();}
});

test('an accepted operation locks out plugin writes, but reads remain available',async()=>{
 const { EventEmitter }=require('node:events');const f=await fixture();try{
  await writeFile(join(f.root,'state.json'),JSON.stringify({plugins:{demo:entry('2')}}));
  await f.service.accept('freeze',(await f.service.state()).desired_revision);
  await assert.rejects(f.invoke('/V1/admin/plugins/disable-all/'), error => error.status === 409);
  let read=false;await f.middleware({method:'GET',path:'/v1/me/plugins/state'},new EventEmitter(),()=>{read=true;});assert.equal(read,true);
 }finally{await f.close();}
});

test('corrupt optional operation metadata disables plugin writes without taking business routes down',async()=>{
 const {EventEmitter}=require('node:events');const f=await fixture();try{
  await writeFile(join(f.root,'apply-operations.json'),'{broken');
  const original=console.error;console.error=()=>{};
  try{await f.service.onModuleInit();}finally{console.error=original;}
  f.service.capability=PluginApplyService.prototype.capability.bind(f.service);
  const capability=(await f.service.state()).apply_capability;
  assert.equal(capability.mode,'unavailable');
  assert.equal(capability.reason,'apply_journal_unavailable');
  let business=false;await f.middleware({method:'POST',path:'/v1/me/replies'},new EventEmitter(),()=>{business=true;});assert.equal(business,true);
  await assert.rejects(f.invoke('/v1/admin/plugins/disable-all'), error => error.status === 503);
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
  assert.equal((await f.service.operation(op.id)).phase, 'cancelled');
  assert.deepEqual(f.resumed, ['store']);
 } finally {
  await f.close();
 }
});

test('disconnecting a client does not release a running plugin mutation', async () => {
 const { from } = require('rxjs');
 const f = await fixture();
 try {
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  const interceptor = new PluginMutationInterceptor(f.requests, f.service);
  const mutation = interceptor.intercept(
   {switchToHttp:()=>({getRequest:()=>({method:'POST',path:'/v1/admin/plugins/disable-all'})})},
   {handle:()=>from(pending)},
  ).subscribe();
  await new Promise(resolve => setTimeout(resolve, 20));
  mutation.unsubscribe();
  await writeFile(join(f.root, 'state.json'), JSON.stringify({ plugins: { demo: entry('2') } }));
  await assert.rejects(
   f.service.accept('after-disconnect', (await f.service.state()).desired_revision),
   { code: 'plugin_apply_busy' },
  );
  complete('done');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await f.service.accept('after-disconnect', (await f.service.state()).desired_revision)).phase, 'prepared');
 } finally {
  await f.close();
 }
});

test('plugin shutdown closes managed resources when stop fails', async () => {
 const { PersonalPluginService } = require('../dist/personal-plugin.service');
 let closed = false;
 const service = {
  stopBackground() {},
  managed: {
   requestStop: async () => { throw new Error('stop failed'); },
   close: async () => { closed = true; },
  },
 };
 await assert.rejects(PersonalPluginService.prototype.onModuleDestroy.call(service), /stop failed/);
 assert.equal(closed, true);
});
