const {test} = require('node:test');
const assert = require('node:assert/strict');
const {observeOpenAIProject} = require('../dist');
test('reads scoped project controls without claiming remaining quota or inference permission', async () => {
 const urls=[];
 const result=await observeOpenAIProject({admin_key:'admin-secret',project_id:'proj_123',model:'m',fetch:async(url,opts)=>{
  urls.push(url); assert.equal(opts.headers.Authorization,'Bearer admin-secret'); assert.equal(opts.redirect,'error');
  const data=url.includes('model_permissions') ? {mode:'allow_list',model_ids:['m']} : url.includes('rate_limits') ? {has_more:false,data:[{model:'m',max_requests_per_1_minute:10,max_tokens_per_1_minute:100}]} : {object:'project.spend_limit',currency:'USD',interval:'month',threshold_amount:2500,enforcement:{status:'inactive'}};
  return new Response(JSON.stringify(data),{status:200});
 }});
 assert.equal(urls.length,4); assert.equal(result.project_model_policy,'allows'); assert.equal(result.rate_ceiling.requests_per_minute,10); assert.equal(result.spend_limit.cents,2500); assert.ok(!JSON.stringify(result).includes('secret'));
});
test('partial pages and failures remain unknown', async()=>{
 const result=await observeOpenAIProject({admin_key:'k',project_id:'proj_123',model:'m',fetch:async(url)=>url.includes('rate_limits') ? new Response(JSON.stringify({has_more:true,data:[{model:'m',max_requests_per_1_minute:1,max_tokens_per_1_minute:2}]}),{status:200}) : new Response(null,{status:403})});
 assert.deepEqual(result,{project_model_policy:'unknown',rate_ceiling:null,spend_limit:null,reported_cost:null});
});

test('reports project costs as a delayed observation and leaves incomplete results unknown', async()=>{
 const fetcher = async(url) => new Response(JSON.stringify(url.includes('/organization/costs?') ? {has_more:false,data:[{results:[{amount:{currency:'usd',value:1.25}},{amount:{currency:'usd',value:0.5}}]}]} : {}),{status:200});
 const result=await observeOpenAIProject({admin_key:'k',project_id:'proj_123',model:'m',fetch:fetcher,now:()=>Date.parse('2026-12-12T13:00:00Z')});
 assert.deepEqual(result.reported_cost,{usd:1.75,since:'2026-12-01T00:00:00.000Z',observed_at:'2026-12-12T13:00:00.000Z'});
});
