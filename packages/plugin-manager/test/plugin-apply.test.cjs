const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { PluginApplyJournal, pluginSnapshot, pluginRevision } = require('../dist');
const entry = (version, enabled = true) => ({version, enabled, source: {type:'npm'}, kind:'connector'});

test('apply journal survives restarts, deduplicates acceptance, and rejects stale/concurrent changes', async () => {
 const root = await mkdtemp(join(tmpdir(), 'regenic-apply-'));
 try {
  const a = new PluginApplyJournal(root); const core = await a.initialize();
  const before = pluginSnapshot({ demo: entry('1') }); const target = pluginSnapshot({ demo: entry('2') });
  const rev = pluginRevision(target);
  const op = await a.exclusive(() => a.accept('once', rev, target, before, 'boot-1'));
  const b = new PluginApplyJournal(root); assert.equal(await b.initialize(), core);
  assert.equal((await b.exclusive(() => b.accept('once', rev, target, before, 'boot-2'))).id, op.id);
  await assert.rejects(b.exclusive(() => b.accept('once', 'different', target, before, 'boot-2')), {code:'idempotency_conflict'});
  await assert.rejects(b.exclusive(() => b.accept('another', rev, target, before, 'boot-2')), {code:'plugin_apply_busy'});
  await b.update(op.id, {phase:'failed', error:'busy task'});
  await assert.rejects(b.exclusive(() => b.accept('stale', 'old-revision', target, before, 'boot-2')), {code:'plugin_revision_conflict'});
  const retry = await b.exclusive(() => b.accept('retry', rev, target, before, 'boot-2'));
  assert.notEqual(retry.id, op.id);
  await b.update(retry.id, {phase:'succeeded'});
  await b.update(retry.id, {phase:'restarting'});
  assert.equal((await b.get(retry.id)).phase,'succeeded');
 } finally { await rm(root,{recursive:true,force:true}); }
});

test('snapshot revisions cover enabled, removed, source and staged versions, independent of key ordering', () => {
 const before = pluginSnapshot({b:entry('1'),a:entry('1')});
 assert.equal(pluginRevision(before),pluginRevision(pluginSnapshot({a:entry('1'),b:entry('1')})));
 assert.notEqual(pluginRevision(before),pluginRevision(pluginSnapshot({a:entry('1',false),b:entry('1')})));
 const staged = {...entry('1'),pending:{action:'update',to:'2',restart:'restart_kernel'}};
 assert.equal(pluginSnapshot({a:staged}).a.version,'2');
 assert.equal(pluginSnapshot({a:staged},false).a.version,'1');
 assert.deepEqual(pluginSnapshot({a:{...entry('1'),uninstalled:true}}),{});
});

test('corrupt apply journals fail closed instead of replacing core identity or forgetting active work',async()=>{
 const root=await mkdtemp(join(tmpdir(),'regenic-apply-corrupt-'));
 try {
  await writeFile(join(root,'apply-operations.json'),'{broken');
  await assert.rejects(new PluginApplyJournal(root).initialize());
  assert.equal(await readFile(join(root,'apply-operations.json'),'utf8'),'{broken');
 } finally {await rm(root,{recursive:true,force:true});}
});
