const {test}=require('node:test');
const assert=require('node:assert/strict');
const {previewInstallationOperations}=require('../dist/installation-operation-preview');
const row={id:'a',org_id:'o',plugin_id:'app',status:'enabled'};
const evidence={permission:'allowed',billing:'included',requirements:[{key:'send',demand:1,remaining:2,reserved:0}]};
const base={org_id:'o',plugin_id:'app',operation:'send_message',allow_paid:false};
test('ordinary applications use the same policy without a model provider',async()=>{
 const result=await previewInstallationOperations({...base,installations:[row],readEvidence:async(_row,operation)=>{assert.equal(operation,'send_message');return evidence;}});
 assert.equal(result.decision.account_id,'a');assert.deepEqual(result.observations,[]);
});
test('filters inaccessible and inactive installations before calling adapters',async()=>{
 const called=[];
 const result=await previewInstallationOperations({...base,installations:[row,{...row,id:'foreign',org_id:'other'},{...row,id:'disabled',status:'disabled'},{...row,id:'missing',plugin_mark:'missing'}],readEvidence:async item=>{called.push(item.id);return evidence;}});
 assert.deepEqual(called,['a']);assert.equal(result.decision.account_id,'a');
});
test('observation failure is independent from permission and malformed evidence cannot admit',async()=>{
 const result=await previewInstallationOperations({...base,installations:[row,{...row,id:'b'}],readEvidence:async item=>item.id==='a'?{...evidence,requirements:[evidence.requirements[0],evidence.requirements[0]]}:evidence,readObservation:async()=>{throw new Error('offline');}});
 assert.equal(result.decision.account_id,'b');assert.deepEqual(result.observations,[]);
});
test('observations alone do not authorize an operation',async()=>{
 const result=await previewInstallationOperations({...base,installations:[row],readEvidence:async()=>{throw new Error('offline');},readObservation:async()=>({signed_in:true})});
 assert.equal(result.decision.reason,'no_eligible_account');assert.deepEqual(result.observations,[{installation_id:'a',detail:{signed_in:true}}]);
});
