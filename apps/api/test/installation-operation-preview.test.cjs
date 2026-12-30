const {test}=require('node:test');
const assert=require('node:assert/strict');
const {previewInstallationOperations}=require('../dist/installation-operation-preview');
const row={id:'a',org_id:'o',plugin_id:'app',status:'enabled'};
const evidence={observed_at:'2020-01-01T00:00:00Z',expires_at:'2090-01-01T00:00:00Z',permission:'allowed',billing:'included',requirements:[{key:'send',demand:1,remaining:2,reserved:0}]};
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

test('rejects stale, future and missing evidence timestamps',async()=>{
 for (const patch of [{expires_at:'2020-01-01T00:00:00Z'},{observed_at:'2090-01-01T00:00:00Z'}, {expires_at:undefined}]) {
  const result=await previewInstallationOperations({...base,now:()=>Date.parse('2026-01-01T00:00:00Z'),installations:[row],readEvidence:async()=>({...evidence,...patch})});
  assert.equal(result.decision.reason,'no_eligible_account');
 }
});

test('only an explicit unlimited declaration admits an operation without quota buckets',async()=>{
 for (const [quota_mode, expected] of [['unlimited','a'],[undefined,undefined]]) {
  const result=await previewInstallationOperations({...base,installations:[row],readEvidence:async()=>({...evidence,requirements:[],quota_mode})});
  assert.equal(result.decision.account_id,expected);
 }
});

test('explains unavailable, denied, blocked and eligible accounts without exposing evidence',async()=>{
 const items=['unknown','denied','blocked','ready'].map(id=>({...row,id}));
 const result=await previewInstallationOperations({...base,installations:items,readEvidence:async item=>{
  if(item.id==='unknown') return undefined;
  if(item.id==='denied') return {...evidence,permission:'denied'};
  if(item.id==='blocked') return {...evidence,requirements:[{key:'q',demand:2,remaining:1,reserved:0}]};
  return evidence;
 }});
 assert.deepEqual(result.assessments.map(x=>x.reason),['evidence_unavailable','permission_denied','policy_blocked','eligible']);
 assert.equal(result.decision.account_id,'ready');
 assert.ok(!JSON.stringify(result.assessments).includes('remaining'));
});

test('rejects unknown billing classifications from connector responses',async()=>{
 const result=await previewInstallationOperations({...base,allow_paid:true,installations:[row],readEvidence:async()=>({...evidence,billing:'other',budget:{remaining:50,reserved:0,estimated_cost:1}})});
 assert.equal(result.decision.reason,'no_eligible_account');
});
