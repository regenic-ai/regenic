const assert = require('node:assert/strict');
const {test} = require('node:test');
const {estimateTokenCost} = require('../dist');
test('rounds the combined token cost upward without floating point loss', () => {
  assert.equal(estimateTokenCost({input_tokens:1000,output_tokens:200,input_price_per_million:2500000,output_price_per_million:10000000}),4500);
  assert.equal(estimateTokenCost({input_tokens:1,output_tokens:1,input_price_per_million:1,output_price_per_million:1}),1);
});
test('rejects unsafe values instead of underestimating a budget', () => {
  const sample = {input_tokens:1,output_tokens:1,input_price_per_million:1,output_price_per_million:1};
  for (const value of [-1,0.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) assert.equal(estimateTokenCost({...sample,input_tokens:value}),null);
  assert.equal(estimateTokenCost({input_tokens:Number.MAX_SAFE_INTEGER,output_tokens:Number.MAX_SAFE_INTEGER,input_price_per_million:Number.MAX_SAFE_INTEGER,output_price_per_million:Number.MAX_SAFE_INTEGER}),null);
});
