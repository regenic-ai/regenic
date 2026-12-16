import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { PluginApplyJournal, pluginRevision } from '@regenic/plugin-manager';
import { attachPluginKernelControl, pluginApplyBlocksKernelRestart } from '../src/main/plugin-kernel-control.ts';
class Child extends EventEmitter {
  connected = true;
  messages: unknown[] = [];
  send(value: unknown) { this.messages.push(value); }
  kill() { return true; }
}
const settle = async (check: () => boolean) => {
  for (let i=0;i<100;i++) { if(check())return; await new Promise(done=>setTimeout(done,5)); }
  assert.fail('IPC reply did not arrive');
};
test('desktop handoff acknowledges only durable eligible operations and releases its reservation on exit',async()=>{
 const root=await mkdtemp(join(tmpdir(),'regenic-desktop-apply-'));
 try {
  const journal=new PluginApplyJournal(root);await journal.initialize();
  const child=new Child();const reservations:boolean[]=[];
  const control=attachPluginKernelControl(child as unknown as ChildProcess,root,()=>true,active=>reservations.push(active));
  await control.ready;
  const target={demo:{version:'2',enabled:true,source:'npm'}};
  const op=await journal.accept({key:'once',expectedRevision:pluginRevision(target)},async()=>({target,before:{},bootId:'old'}));
  await journal.update(op.id,{phase:'draining'});
  child.emit('message',{protocol:'regenic-kernel-v1',type:'restart',request_id:'one',operation_id:op.id});
  assert.deepEqual(reservations, [true]);
  child.emit('message', { protocol: 'regenic-kernel-v1', type: 'restart', request_id: 'duplicate', operation_id: op.id });
  assert.equal((child.messages[0] as { error: string }).error, "Desktop kernel manager is busy.");
  await settle(() => child.messages.length === 2);
  assert.equal((child.messages[1] as { accepted: boolean }).accepted, true);
  const accepted=await journal.get(op.id);
  assert.equal(accepted.phase,'restarting');assert.equal(accepted.attempts,0);assert.deepEqual(reservations,[true]);
  child.emit('exit');assert.deepEqual(reservations,[true,false]);assert.equal(await control.afterExit(),true);
  const spawn=async()=>{
   const next=attachPluginKernelControl(new Child() as unknown as ChildProcess,root,()=>true);
   await next.ready;
   return next;
  };
  let started=await spawn();
  assert.equal((await journal.get(op.id)).attempts,1);assert.equal(await started.afterExit(),true);
  started=await spawn();
  assert.equal((await journal.get(op.id)).attempts,2);assert.equal(await started.afterExit(),true);
  started=await spawn();
  assert.equal((await journal.get(op.id)).attempts,3);assert.equal(await started.afterExit(),false);
  assert.equal((await journal.get(op.id)).phase,'failed');
  assert.equal(await started.afterExit(),false);
 } finally {await rm(root,{recursive:true,force:true});}
});

test('an active plugin apply blocks a side-door kernel restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'regenic-desktop-apply-block-'));
  try {
    assert.equal(await pluginApplyBlocksKernelRestart(root), false);
    const journal = new PluginApplyJournal(root);
    await journal.initialize();
    const target = { demo: { version: '2', enabled: true, source: 'npm' } };
    await journal.accept({ key: 'block', expectedRevision: pluginRevision(target) }, async () => ({ target, before: {}, bootId: 'old' }));
    assert.equal(await pluginApplyBlocksKernelRestart(root), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a busy desktop does not advertise restart capability',async()=>{
 const root=await mkdtemp(join(tmpdir(),'regenic-desktop-busy-'));
 try{
  const child=new Child();attachPluginKernelControl(child as unknown as ChildProcess,root,()=>false);
  child.emit('message',{protocol:'regenic-kernel-v1',type:'hello',request_id:'hello'});
  assert.ok((child.messages[0] as {error:string}).error);
 } finally {await rm(root,{recursive:true,force:true});}
});
