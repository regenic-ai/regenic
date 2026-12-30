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
