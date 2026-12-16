import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitForPluginApplication, startPluginApplication } from '../src/renderer/src/plugin-apply-flow.ts';
import { PluginApplyConnectionError, PluginApplyOutcomeError, type PluginApplyOperation } from '../src/shared/plugin-apply.ts';
const initial: PluginApplyOperation = { id:'one', core_id:'core',boot_id:'old',revision:'rev',phase:'prepared',deadline:1000,before:{x:1},target:{x:2} };

test('application monitoring survives disconnection and stability checks without replaying mutations',async()=>{
 let clock=0; let reads=0; const phases:string[]=[];
 const done=await waitForPluginApplication({operation:initial,now:()=>clock,sleep:async()=>{clock++;},progress:p=>phases.push(p),read:async()=>{
  reads++; if(reads===1) throw new PluginApplyConnectionError('offline');
  return {operation:{...initial,phase:reads===2?'stabilizing':'succeeded'},coreId:'core',bootId:'new'};
 }});
 assert.equal(done.phase,'succeeded');assert.deepEqual(phases,['reconnecting','stabilizing','succeeded']);
});

test('HTTP availability and success from the old boot do not confirm application',async()=>{
 await assert.rejects(waitForPluginApplication({operation:initial,now:()=>0,progress:()=>{},read:async()=>({operation:{...initial,phase:'succeeded'},coreId:'core',bootId:'old'})}),/has not restarted/);
 await assert.rejects(waitForPluginApplication({operation:initial,now:()=>0,progress:()=>{},read:async()=>({operation:{...initial,phase:'succeeded'},coreId:'another',bootId:'new'})}),/different core/);
});

test('rollbacks are failures to apply and do not display update success',async()=>{
 await assert.rejects(waitForPluginApplication({operation:initial,now:()=>0,progress:()=>{},read:async()=>({operation:{...initial,phase:'rolled_back',error:'Restored previous version'},coreId:'core',bootId:'new'})}),(error: unknown)=>{
  assert.ok(error instanceof PluginApplyOutcomeError);
  assert.equal(error.operation.phase,'rolled_back');
  assert.equal(error.operation.id,'one');
  assert.match(error.message,/Restored previous/);
  return true;
 });
});

test('a reconnect deadline yields an actionable failure, with no replay',async()=>{
 let clock=0;
 await assert.rejects(waitForPluginApplication({operation:initial,now:()=>clock,sleep:async()=>{clock+=12_000;},progress:()=>{},read:async()=>{throw new PluginApplyConnectionError('offline');}}),/do not reinstall/);
});

test('submission confirms the full revision, resumes active operations and preserves the key after disconnect', async () => {
  const data = new Map<string, string>();
  const state = { core_id: 'core', desired_revision: 'rev', restart_required: ['a', 'b'] };
  const submissions: string[] = [];
  const options = {
    origin: () => 'http://core',
    readState: async () => state,
    confirm: (ids: string[]) => {
      assert.deepEqual(ids, ['a', 'b']);
      return true;
    },
    submit: async (revision: string, key: string) => {
      assert.equal(revision, 'rev');
      submissions.push(key);
      if (submissions.length === 1) throw new Error('Disconnected after submission');
      return initial;
    },
    storage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
    },
    newKey: () => 'original-key',
  };
  assert.equal(await startPluginApplication({ ...options, confirm: () => false }), undefined);
  await assert.rejects(startPluginApplication(options), /Disconnected/);
  assert.equal(await startPluginApplication({
    ...options,
    readState: async () => ({ ...state, active_operation: initial }),
    confirm: () => assert.fail('An active operation already has confirmation'),
  }), initial);
  assert.deepEqual(submissions, ['original-key']);
  assert.equal(await startPluginApplication({
    ...options,
    newKey: () => assert.fail('The original request key is still valid'),
  }), initial);
  assert.deepEqual(submissions, ['original-key', 'original-key']);
});

test('a lost POST response recovers the matching terminal result using only reads', async () => {
  const state = { core_id: 'core', desired_revision: 'rev', restart_required: ['a'] };
  const recovered = { ...initial, key: 'submitted-key', phase: 'succeeded' as const };
  let reads = 0;
  let writes = 0;
  const operation = await startPluginApplication({
    origin: () => 'http://core',
    readState: async () => {
      reads++;
      if (reads === 1) return state;
      if (reads === 2) throw new Error('Core restarting');
      return { ...state, latest_operation: recovered };
    },
    confirm: () => true,
    submit: async () => {
      writes++;
      throw new PluginApplyConnectionError('Response lost');
    },
    storage: { getItem: () => null, setItem: () => undefined },
    newKey: () => 'submitted-key',
    sleep: async () => undefined,
  });
  assert.equal(operation, recovered);
  assert.equal(writes, 1);
  assert.equal(reads, 3);
  assert.equal(await waitForPluginApplication({
    operation: recovered,
    now: () => recovered.deadline + 20_000,
    read: async () => ({ operation: recovered, coreId: 'core', bootId: 'new' }),
    progress: () => undefined,
  }), recovered);
});
