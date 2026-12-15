import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitForPluginApplication, PluginApplyConnectionError } from '../src/renderer/src/plugin-apply-flow.ts';
import type { PluginApplyOperation } from '../src/shared/plugin-apply.ts';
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
 await assert.rejects(waitForPluginApplication({operation:initial,now:()=>0,progress:()=>{},read:async()=>({operation:{...initial,phase:'rolled_back',error:'Restored previous version'},coreId:'core',bootId:'new'})}),/Restored previous/);
});

test('a reconnect deadline yields an actionable failure, with no replay',async()=>{
 let clock=0;
 await assert.rejects(waitForPluginApplication({operation:initial,now:()=>clock,sleep:async()=>{clock+=12_000;},progress:()=>{},read:async()=>{throw new PluginApplyConnectionError('offline');}}),/do not reinstall/);
});
