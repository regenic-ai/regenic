const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PersonalConnectorService } = require('../dist/personal-connector.service');

test('operation preview scopes installations and fails closed when evidence is missing', async () => {
  const service = Object.create(PersonalConnectorService.prototype);
  const items = [
    { id:'a', org_id:'one', plugin_id:'app', connector_type:'good', status:'enabled' },
    { id:'b', org_id:'two', plugin_id:'app', connector_type:'good', status:'enabled' },
    { id:'c', org_id:'one', plugin_id:'app', connector_type:'unknown', status:'enabled' },
    { id:'d', org_id:'one', plugin_id:'other', connector_type:'good', status:'enabled' },
  ];
  service.runtime = { orgId: () => 'one', requireHost: () => ({ get: () => ({ listInstallations: async () => items, findInstallation: async id => items.find(x => x.id === id), getUiPref: async () => null }) }) };
  service.drivers = { get: type => type === 'good' ? { observeOperation: async (_row, op) => ({ observed_at:'2020-01-01T00:00:00Z', expires_at:'2090-01-01T00:00:00Z', permission: op === 'send' ? 'allowed' : 'denied', billing:'included', requirements:[{key:'calls',demand:1,remaining:2,reserved:0}] }) } : undefined };
  assert.deepEqual((await service.previewAccountOperation('app','send')).decision, {account_id:'a',reason:'ranked'});
  assert.equal((await service.previewAccountOperation('app','delete')).decision.reason, 'no_eligible_account');
  assert.equal((await service.previewAccountOperation('absent','send')).decision.reason, 'no_eligible_account');
});

test('paid operation preview requires opt-in and verified budget', async () => {
  const service = Object.create(PersonalConnectorService.prototype);
  const row = {id:'a',org_id:'one',plugin_id:'app',connector_type:'paid',status:'enabled'};
  service.runtime = {orgId:()=> 'one',requireHost:()=>({get:()=>({listInstallations:async()=>[row],findInstallation:async()=>row,getUiPref:async()=>null})})};
  const evidence = {observed_at:'2020-01-01T00:00:00Z',expires_at:'2090-01-01T00:00:00Z',permission:'allowed',billing:'paid',requirements:[{key:'calls',demand:1,remaining:5,reserved:0}],budget:{remaining:100,reserved:0,estimated_cost:10}};
  service.drivers = {get:()=>({observeOperation:async()=>evidence})};
  assert.equal((await service.previewAccountOperation('app','action')).decision.reason,'no_eligible_account');
  assert.equal((await service.previewAccountOperation('app','action',true)).decision.account_id,'a');
  evidence.budget.remaining = null;
  assert.equal((await service.previewAccountOperation('app','action',true)).decision.reason,'no_eligible_account');
});


test('operation kind reaches the connector adapter', async () => {
  const service = Object.create(PersonalConnectorService.prototype);
  const row = {id:'a',org_id:'o',plugin_id:'app',connector_type:'ordinary',status:'enabled'};
  service.runtime = {orgId:()=> 'o',requireHost:()=>({get:()=>({listInstallations:async()=>[row]})})};
  const kinds = [];
  service.drivers = {get:()=>({observeOperation:async(_row,_operation,context)=>{kinds.push(context.kind);return {observed_at:'2020-01-01T00:00:00Z',expires_at:'2090-01-01T00:00:00Z',permission:'allowed',billing:'included',requirements:[{key:'calls',demand:1,remaining:1,reserved:0}]};}})};
  assert.equal((await service.previewAccountOperation('app','message',false,'application')).decision.account_id,'a');
  assert.equal((await service.previewAccountOperation('app','model',false,'model')).decision.account_id,'a');
  assert.deepEqual(kinds,['application','model']);
});

test('no-account connectors do not enter account selection', async () => {
  const service = Object.create(PersonalConnectorService.prototype);
  const row = {id:'local',org_id:'o',plugin_id:'dashboard',connector_type:'local',status:'enabled'};
  service.runtime = {orgId:()=> 'o',requireHost:()=>({get:()=>({listInstallations:async()=>[row]})})};
  let reads=0;
  service.drivers = {get:()=>({installCatalog:()=>({account_support:'none'}),observeOperation:async()=>{reads++;throw Error('unexpected');}})};
  const result = await service.previewAccountOperation('dashboard','open');
  assert.equal(result.decision.reason,'no_eligible_account');
  assert.equal(reads,0);
});

test('unknown legacy capability preserves connector operation preview', async () => {
  const service = Object.create(PersonalConnectorService.prototype);
  const row={id:'i',org_id:'o',plugin_id:'legacy',connector_type:'legacy',status:'enabled'};
  service.runtime={orgId:()=> 'o',requireHost:()=>({get:()=>({listInstallations:async()=>[row]})})};
  service.drivers={get:()=>({installCatalog:()=>({}),observeOperation:async()=>({observed_at:'2020-01-01T00:00:00Z',expires_at:'2090-01-01T00:00:00Z',permission:'allowed',billing:'included',requirements:[],quota_mode:'unlimited'})})};
  assert.equal((await service.previewAccountOperation('legacy','read')).decision.account_id,'i');
});
