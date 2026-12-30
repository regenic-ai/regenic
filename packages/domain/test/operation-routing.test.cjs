const { test } = require('node:test');
const assert = require('node:assert/strict');
const { previewOperation } = require('../dist');
const base = {org_id:'o',account_id:'a',enabled:true,priority:1,billing:'paid',permission:'allowed',requirements:new Map([['calls',1]]),snapshots:new Map([['calls',{remaining:10,reserved:0}]]),budget:{remaining:100,reserved:20,estimated_cost:30}};
const request = {org_id:'o',allow_paid:true};
test('requires operation permission, available capacity, consent and budget', () => {
  assert.equal(previewOperation(request,[base]).account_id,'a');
  assert.equal(previewOperation({...request,allow_paid:false},[base]).reason,'no_eligible_account');
  for (const permission of ['unknown','denied']) assert.equal(previewOperation(request,[{...base,permission}]).reason,'no_eligible_account');
  assert.equal(previewOperation(request,[{...base,budget:{...base.budget,estimated_cost:null}}]).reason,'no_eligible_account');
  assert.equal(previewOperation(request,[{...base,budget:{...base.budget,estimated_cost:81}}]).reason,'no_eligible_account');
  assert.equal(previewOperation({...request,pinned_account_id:'a'},[{...base,permission:'denied'},{...base,account_id:'b'}]).reason,'pin_unavailable');
});
test('supports a non-model action with included request quota', () => {
  const app = {...base,billing:'included',budget:undefined,requirements:new Map([['message_send',2]]),snapshots:new Map([['message_send',{remaining:2,reserved:0}]])};
  assert.equal(previewOperation({org_id:'o'},[app]).account_id,'a');
});
