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
  service.runtime = { orgId: () => 'one', requireHost: () => ({ get: () => ({ listInstallations: async () => items }) }) };
  service.drivers = { get: type => type === 'good' ? { observeOperation: async (_row, op) => ({ permission: op === 'send' ? 'allowed' : 'denied', billing:'included', requirements:[{key:'calls',demand:1,remaining:2,reserved:0}] }) } : undefined };
  assert.deepEqual((await service.previewAccountOperation('app','send')).decision, {account_id:'a',reason:'ranked'});
  assert.equal((await service.previewAccountOperation('app','delete')).decision.reason, 'no_eligible_account');
  assert.equal((await service.previewAccountOperation('absent','send')).decision.reason, 'no_eligible_account');
});
