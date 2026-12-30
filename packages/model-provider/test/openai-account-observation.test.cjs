const { test } = require('node:test');
const assert = require('node:assert/strict');
const { observeOpenAIModel } = require('../dist');

test('reads a model using the explicit key and project without exposing secrets', async () => {
  const result = await observeOpenAIModel({ api_key:'secret', model:'model-1', project_id:'proj_123', fetch: async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/models/model-1');
    assert.equal(opts.headers['OpenAI-Project'], 'proj_123');
    assert.equal(opts.headers.Authorization, 'Bearer secret');
    assert.equal(opts.redirect, 'error');
    return new Response('{}', {status:200});
  }});
  assert.deepEqual(result,{authentication:'accepted',model_visibility:'visible'});
  assert.ok(!JSON.stringify(result).includes('secret'));
});
test('treats unsupported authorization, network failure and invalid model conservatively', async () => {
  for (const status of [403,404,429,500]) assert.deepEqual(await observeOpenAIModel({api_key:'x',model:'m',fetch:async()=>new Response(null,{status})}),{authentication:'unknown',model_visibility:'unknown'});
  assert.equal((await observeOpenAIModel({api_key:'x',model:'m',fetch:async()=>new Response(null,{status:401})})).authentication,'rejected');
  assert.equal((await observeOpenAIModel({api_key:'x',model:'../unsafe'})).authentication,'unknown');
});
