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
  service.drivers = { get: type => type === 'good' ? { observeOperation: async (_row, op) => ({ permission: op === 'send' ? 'allowed' : 'denied', billing:'included', requirements:[{key:'calls',demand:1,remaining:2,reserved:0}] }) } : undefined };
  assert.deepEqual((await service.previewAccountOperation('app','send')).decision, {account_id:'a',reason:'ranked'});
  assert.equal((await service.previewAccountOperation('app','delete')).decision.reason, 'no_eligible_account');
  assert.equal((await service.previewAccountOperation('absent','send')).decision.reason, 'no_eligible_account');
});

test('OpenAI binding isolates tenants and keeps the key out of stored metadata', async () => {
  const { bindOpenAIAccount, readOpenAIAccount } = require('../dist/cloud-account-binding');
  const { setKeychainStoreForTests } = require('@regenic/domain');
  const secrets = new Map(); const prefs = new Map();
  setKeychainStoreForTests({ read:async (s,a)=>secrets.get(s+a), write:(s,a,v)=>secrets.set(s+a,v), delete:(s,a)=>secrets.delete(s+a) });
  const store = { findInstallation: async id => ({id,org_id:'one'}), getUiPref:async (org,k)=>prefs.get(org+k), putUiPref:async (org,k,v)=>prefs.set(org+k,v) };
  try {
    await assert.rejects(bindOpenAIAccount(store,'two','install','proj_123','sk-123456789012'), /not found/);
    assert.equal(secrets.size,0);
    assert.deepEqual(await bindOpenAIAccount(store,'one','install','proj_123','sk-123456789012'), {installation_id:'install',project_id:'proj_123'});
    assert.equal([...prefs.values()].some(v => v.includes('sk-')),false);
    assert.equal((await readOpenAIAccount(store,'one','install')).api_key,'sk-123456789012');
    assert.equal(await readOpenAIAccount(store,'two','install'),undefined);
  } finally { setKeychainStoreForTests(); }
});

test('OpenAI binding restores a credential when metadata persistence fails', async () => {
  const { bindOpenAIAccount, removeOpenAIAccount } = require('../dist/cloud-account-binding');
  const { setKeychainStoreForTests } = require('@regenic/domain');
  const secrets = new Map(); let saved; let fail = false;
  setKeychainStoreForTests({ read:async(s,a)=>secrets.get(s+a), write:(s,a,v)=>secrets.set(s+a,v), delete:(s,a)=>secrets.delete(s+a) });
  const store = { findInstallation:async id=>({id,org_id:'one'}), getUiPref:async()=>saved, putUiPref:async(_o,_k,v)=>{ if(fail) throw new Error('offline'); saved=v; } };
  try {
    await bindOpenAIAccount(store,'one','id','proj_123','sk-123456789012');
    fail = true;
    await assert.rejects(bindOpenAIAccount(store,'one','id','proj_456','sk-abcdefghijkl'), /offline/);
    assert.deepEqual([...secrets.values()],['sk-123456789012']);
    fail = false;
    await removeOpenAIAccount(store,'one','id');
    assert.equal(secrets.size,0);
  } finally { setKeychainStoreForTests(); }
});

test('cleanup failure keeps installation metadata for retry, including old orphaned keys', async () => {
  const { removeOpenAIAccount } = require('../dist/cloud-account-binding');
  const { setKeychainStoreForTests } = require('@regenic/domain');
  let metadata = '{"project_id":"proj_123"}'; let deleted = 0;
  const store = { findInstallation:async id=>({id,org_id:'one'}), getUiPref:async()=>metadata, putUiPref:async(_o,_k,v)=>{metadata=v;} };
  try {
    setKeychainStoreForTests({ delete:()=>{throw new Error('keychain locked');} });
    await assert.rejects(removeOpenAIAccount(store,'one','id'), /keychain locked/);
    assert.equal(metadata,'{"project_id":"proj_123"}');
    setKeychainStoreForTests({ delete:()=>{deleted++;} });
    metadata = 'null';
    await removeOpenAIAccount(store,'one','id');
    assert.equal(deleted,2);
  } finally { setKeychainStoreForTests(); }
});

test('paid operation preview requires opt-in and verified budget', async () => {
  const service = Object.create(PersonalConnectorService.prototype);
  const row = {id:'a',org_id:'one',plugin_id:'app',connector_type:'paid',status:'enabled'};
  service.runtime = {orgId:()=> 'one',requireHost:()=>({get:()=>({listInstallations:async()=>[row],findInstallation:async()=>row,getUiPref:async()=>null})})};
  const evidence = {permission:'allowed',billing:'paid',requirements:[{key:'calls',demand:1,remaining:5,reserved:0}],budget:{remaining:100,reserved:0,estimated_cost:10}};
  service.drivers = {get:()=>({observeOperation:async()=>evidence})};
  assert.equal((await service.previewAccountOperation('app','action')).decision.reason,'no_eligible_account');
  assert.equal((await service.previewAccountOperation('app','action',true)).decision.account_id,'a');
  evidence.budget.remaining = null;
  assert.equal((await service.previewAccountOperation('app','action',true)).decision.reason,'no_eligible_account');
});

test('admin and execution credentials are separately stored and both removed', async () => {
  const { bindOpenAIAccount, readOpenAIAccount, removeOpenAIAccount } = require('../dist/cloud-account-binding');
  const { setKeychainStoreForTests } = require('@regenic/domain');
  const secrets = new Map(); let metadata;
  setKeychainStoreForTests({read:async(s,a)=>secrets.get(s+a),write:(s,a,v)=>secrets.set(s+a,v),delete:(s,a)=>secrets.delete(s+a)});
  const store={findInstallation:async id=>({id,org_id:'o'}),getUiPref:async()=>metadata,putUiPref:async(_o,_k,v)=>{metadata=v;}};
  try {
    await bindOpenAIAccount(store,'o','i','proj_123','sk-123456789012','sk-admin-123456789012');
    assert.equal(secrets.size,2);
    assert.equal((await readOpenAIAccount(store,'o','i')).admin_key,'sk-admin-123456789012');
    assert.ok(!metadata.includes('sk-'));
    await removeOpenAIAccount(store,'o','i');
    assert.equal(secrets.size,0);
  } finally {setKeychainStoreForTests();}
});

test('application previews do not read cloud credentials', async () => {
  const service = Object.create(PersonalConnectorService.prototype);
  service.runtime = {orgId:()=> 'o',requireHost:()=>({get:()=>({listInstallations:async()=>[{id:'a',org_id:'o',plugin_id:'app',connector_type:'ordinary',status:'enabled'}],findInstallation:async()=>{throw new Error('cloud account must not be read');}})})};
  service.drivers = {get:()=>({observeOperation:async()=>({permission:'allowed',billing:'included',requirements:[{key:'send',demand:1,remaining:1,reserved:0}]})})};
  const result = await service.previewAccountOperation('app','send');
  assert.equal(result.decision.account_id,'a');
  assert.deepEqual(result.openai_observations,[]);
});

test('linked model credentials cannot inherit an unrelated app authorization', async () => {
  const { setKeychainStoreForTests } = require('@regenic/domain');
  setKeychainStoreForTests({read:async (_service, account)=>account.endsWith(':api-key') ? 'sk-123456789012' : undefined,write:()=>{},delete:()=>{}});
  try {
    const service = Object.create(PersonalConnectorService.prototype);
    const row = {id:'a',org_id:'o',plugin_id:'app',connector_type:'ordinary',status:'enabled'};
    const store = {listInstallations:async()=>[row],findInstallation:async()=>row,getUiPref:async()=>JSON.stringify({project_id:'proj_123'})};
    service.runtime = {orgId:()=> 'o',requireHost:()=>({get:()=>store})};
    service.drivers = {get:()=>({observeOperation:async()=>({permission:'allowed',billing:'included',requirements:[{key:'send',demand:1,remaining:1,reserved:0}]})})};
    assert.equal((await service.previewAccountOperation('app','../invalid',false,'model')).decision.reason,'no_eligible_account');
    assert.equal((await service.previewAccountOperation('app','send',false,'application')).decision.account_id,'a');
  } finally { setKeychainStoreForTests(); }
});
