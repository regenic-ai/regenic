const { test } = require('node:test');
const assert = require('node:assert/strict');
const { accountRoutingPreview } = require('../dist/account-routing-preview');
const base = { org_id: 'one', plugin_id: 'app', status: 'enabled', config: { secret: 'secret' }, credentials_ref: 'secret' };
const evidence = { authorized: true, credential_status: 'configured', billing: 'included', priority: 1, requirements: new Map([['shared', 4]]), snapshots: new Map([['shared', {remaining: 10, reserved: 5}]]) };

test('selects only authorized current-tenant accounts with sufficient shared capacity', async () => {
  const rows = [{...base,id:'b'}, {...base,id:'a'}, {...base,id:'other',org_id:'two'}, {...base,id:'unowned',plugin_id:undefined}];
  const result = await accountRoutingPreview('one', rows, async row => row.id === 'a' ? {...evidence, authorized:false} : evidence);
  assert.deepEqual(result.apps[0].decision, {account_id:'b', reason:'ranked'});
  assert.deepEqual(result.apps[0].accounts.map(x=>x.installation_id), ['a','b']);
  assert.ok(!JSON.stringify(result).includes('secret'));
  const blocked = await accountRoutingPreview('one', [rows[0]], async () => ({...evidence, snapshots: new Map([['shared',{remaining:10,reserved:7}]])}));
  assert.equal(blocked.apps[0].decision.reason, 'no_eligible_account');
});

test('unknown evidence and adapter failures cannot authorize selection', async () => {
  for (const read of [async () => { throw new Error('offline'); }, async () => ({...evidence, requirements:new Map()})]) {
    const result = await accountRoutingPreview('one', [{...base,id:'a'}], read);
    assert.equal(result.apps[0].decision.reason, 'no_eligible_account');
    assert.equal(result.apps[0].accounts[0].availability, 'unknown');
  }
});

test('exposes observed provider quota while keeping selection separate', async () => {
  const result = await accountRoutingPreview('one', [{...base,id:'a'}], async () => ({
    ...evidence, authorized:false, requirements:new Map(), provider_authorization:'authenticated',
    provider_quotas:[{kind:'premium_interactions', remaining_percent:42, unlimited:false}],
  }));
  assert.equal(result.apps[0].accounts[0].provider_authorization, 'authenticated');
  assert.equal(result.apps[0].accounts[0].provider_quotas[0].remaining_percent, 42);
  assert.equal(result.apps[0].decision.reason, 'no_eligible_account');
});

test('projects connector-provided Agent quota and sign-in without granting operation permission', async () => {
  const { PersonalConnectorService } = require('../dist/personal-connector.service');
  const service = Object.create(PersonalConnectorService.prototype);
  const row = { id:'x',org_id:'o',plugin_id:'agent',connector_type:'agent',status:'enabled',config:{} };
  const store = {listInstallations:async()=>[row],findInstallation:async()=>row};
  service.runtime = {orgId:()=> 'o',requireHost:()=>({get:()=>store})};
  service.drivers = {get:()=>({installCatalog:()=>({fields:[]}), observeAccountQuota:async()=>({authorization:'authenticated',quotas:[{kind:'premium_interactions',remaining_percent:45,unlimited:false,reset_at:'2027-01-01T00:00:00Z'}]})})};
  service.connectorState = ()=>({runtime:service.runtime,drivers:service.drivers,requireInstallation:async()=>row});
  const result = await service.getAccountRoutingPreview();
  assert.equal(result.apps[0].accounts[0].provider_authorization,'authenticated');
  assert.equal(result.apps[0].accounts[0].provider_quotas[0].remaining_percent,45);
  assert.equal(result.apps[0].decision.reason,'no_eligible_account');
});

test('preserves an application connector quota in its original unit', async () => {
  const { PersonalConnectorService } = require('../dist/personal-connector.service');
  const service = Object.create(PersonalConnectorService.prototype);
  const row = {id:'x',org_id:'o',plugin_id:'chat',connector_type:'chat',status:'enabled',config:{}};
  const store = {listInstallations:async()=>[row],findInstallation:async()=>row};
  service.runtime = {orgId:()=> 'o',requireHost:()=>({get:()=>store})};
  service.drivers = {get:()=>({installCatalog:()=>({fields:[]}),observeAccountQuota:async()=>({authorization:'authenticated',quotas:[{kind:'messages',remaining:8,limit:10,unit:'requests',unlimited:false}]})})};
  service.connectorState = ()=>({runtime:service.runtime,drivers:service.drivers,requireInstallation:async()=>row});
  const result=await service.getAccountRoutingPreview();
  assert.deepEqual(result.apps[0].accounts[0].provider_quotas,[{kind:'messages',remaining:8,limit:10,unit:'requests',unlimited:false}]);
});

test('no-account applications do not participate in account inventory', async () => {
  const { PersonalConnectorService } = require('../dist/personal-connector.service');
  const service = Object.create(PersonalConnectorService.prototype);
  const rows = [{id:'local',org_id:'o',plugin_id:'dashboard',connector_type:'local',status:'enabled',config:{}},{id:'chat',org_id:'o',plugin_id:'chat',connector_type:'chat',status:'enabled',config:{}}];
  const store = {listInstallations:async()=>rows,findInstallation:async id=>rows.find(x=>x.id===id)};
  service.runtime = {orgId:()=> 'o',requireHost:()=>({get:()=>store})};
  service.drivers = {get:type=>({installCatalog:()=>({fields:[],account_support:type==='local'?'none':'single'}),observeAccountQuota:async()=>({authorization:'unknown',quotas:[]})})};
  service.connectorState = ()=>({runtime:service.runtime,drivers:service.drivers,requireInstallation:async(_store,id)=>rows.find(x=>x.id===id)});
  assert.deepEqual((await service.getAccountRoutingPreview()).apps.map(x=>x.plugin_id),['chat']);
});
