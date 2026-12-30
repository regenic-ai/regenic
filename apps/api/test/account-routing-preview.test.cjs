const { test } = require('node:test');
const assert = require('node:assert/strict');
const { accountRoutingPreview } = require('../dist/account-routing-preview');

test('groups only the current tenant and never exposes config or credentials', () => {
  const base = { org_id: 'one', plugin_id: 'app', status: 'enabled', config: { secret: 'secret' }, credentials_ref: 'secret' };
  const result = accountRoutingPreview('one', [
    { ...base, id: 'b' }, { ...base, id: 'a', plugin_mark: 'missing' },
    { ...base, id: 'other', org_id: 'two' }, { ...base, id: 'unowned', plugin_id: undefined },
  ]);
  assert.deepEqual(result, { apps: [{ plugin_id: 'app', accounts: [
    { installation_id: 'a', status: 'plugin_missing', availability: 'unknown' },
    { installation_id: 'b', status: 'enabled', availability: 'unknown' },
  ] }], decision: { reason: 'authorization_and_quota_unavailable' } });
  assert.ok(!JSON.stringify(result).includes('secret'));
});
