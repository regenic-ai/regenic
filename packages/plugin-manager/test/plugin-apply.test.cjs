const assert = require('node:assert/strict');
const { mkdtemp, rm, readFile, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { PluginApplyJournal, acceptKernelHandover, changedPlugins, claimKernelSpawn, kernelExitContinues, pluginSnapshot, pluginRevision } = require('../dist');

const entry = (version, enabled = true) => ({
  version,
  enabled,
  source: { type: 'npm' },
  kind: 'connector',
});

async function journalDirectory(t) {
  const root = await mkdtemp(join(tmpdir(), 'regenic-apply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('journal recovers active work and deduplicates accepted requests across boots', async (t) => {
  const root = await journalDirectory(t);
  const first = new PluginApplyJournal(root);
  const coreId = await first.initialize();
  const before = pluginSnapshot({ demo: entry('1') });
  const target = pluginSnapshot({ demo: entry('2') });
  const revision = pluginRevision(target);
  const operation = await first.accept({ key: 'once', expectedRevision: revision }, async () => ({ target, before, bootId: 'boot-1' }));

  const second = new PluginApplyJournal(root);
  const accept = (key, expected = revision) =>
    second.accept({ key, expectedRevision: expected }, async () => ({ target, before, bootId: 'boot-2' }));
  assert.equal(await second.initialize(), coreId);
  assert.deepEqual(await second.active(), operation);
  assert.deepEqual(await second.accept({ key: 'once', expectedRevision: revision }, async () =>
    assert.fail('a stored acceptance does not prepare again')), operation);
  await assert.rejects(accept('once', 'different'), { code: 'idempotency_conflict' });
  await assert.rejects(accept('another'), { code: 'plugin_apply_busy' });

  await second.update(operation.id, { phase: 'failed', error: 'busy task' });
  await assert.rejects(accept('stale', 'old-revision'), { code: 'plugin_revision_conflict' });
  const retry = await accept('retry');
  assert.notEqual(retry.id, operation.id);
  await second.update(retry.id, { phase: 'succeeded' });
  await second.update(retry.id, { phase: 'restarting' });
  assert.equal((await second.get(retry.id)).phase, 'succeeded');
  assert.equal(await second.active(), null);
});

test('journal instances share a lock across operations on the same directory', async (t) => {
  const root = await journalDirectory(t);
  const first = new PluginApplyJournal(root);
  const second = new PluginApplyJournal(root);
  await first.exclusive(async () => {
    await assert.rejects(second.exclusive(() => assert.fail('lock already held')), {
      code: 'plugin_apply_busy',
    });
  });
  assert.ok(await second.initialize());
});

test('real and symlinked journal directories share the same lock', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = await journalDirectory(t);
  const alias = join(root, 'alias');
  await symlink(root, alias, 'dir');

  const journal = new PluginApplyJournal(root);
  const throughAlias = new PluginApplyJournal(alias);
  const coreId = await journal.initialize();
  await journal.exclusive(() =>
    assert.rejects(throughAlias.exclusive(() => assert.fail('lock already held')), {
      code: 'plugin_apply_busy',
    }));
  assert.equal(await throughAlias.initialize(), coreId);
});

test('snapshot revisions cover enabled, removed, source and staged versions independent of key order', () => {
  const before = pluginSnapshot({ b: entry('1'), a: entry('1') });
  assert.equal(pluginRevision(before), pluginRevision(pluginSnapshot({ a: entry('1'), b: entry('1') })));
  assert.notEqual(pluginRevision(before), pluginRevision(pluginSnapshot({ a: entry('1', false), b: entry('1') })));

  const link = { type: 'directory', mode: 'link', path: '/plugins/demo' };
  const copy = { path: '/plugins/demo', mode: 'copy', type: 'directory' };
  const staged = {
    ...entry('1'),
    source: copy,
    pending: { action: 'update', to: '2', previous_source: link, restart: 'restart_kernel' },
  };
  assert.equal(pluginSnapshot({ a: staged }).a.version, '2');
  assert.deepEqual(pluginSnapshot({ a: staged }, false), pluginSnapshot({ a: { ...entry('1'), source: link } }));
  assert.deepEqual(pluginSnapshot({ a: staged }), pluginSnapshot({
    a: { ...entry('2'), source: { type: 'directory', mode: 'copy', path: '/plugins/demo' } },
  }));

  const uninstall = { ...entry('1'), pending: { action: 'uninstall', restart: 'restart_kernel' } };
  assert.deepEqual(pluginSnapshot({ a: uninstall }), {});
  assert.deepEqual(changedPlugins(pluginSnapshot({ a: uninstall }, false), pluginSnapshot({ a: uninstall })), ['a']);
  assert.deepEqual(pluginSnapshot({ a: { ...entry('1'), uninstalled: true } }), {});
});

test('corrupt journals preserve on-disk metadata and fail closed', async (t) => {
  const root = await journalDirectory(t);
  const file = join(root, 'apply-operations.json');
  const journal = new PluginApplyJournal(root);
  await journal.initialize();
  const target = pluginSnapshot({ demo: entry('1') });
  const operation = await journal.accept({ key: 'once', expectedRevision: pluginRevision(target) }, async () => ({
    target, before: {}, bootId: 'boot-1',
  }));
  const tornRecord = { ...operation, target: null };
  for (const invalid of [
    '{broken',
    JSON.stringify({ format: 1, core_id: operation.core_id, operations: [tornRecord] }),
  ]) {
    await writeFile(file, invalid);
    await assert.rejects(journal.initialize());
    assert.equal(await readFile(file, 'utf8'), invalid);
  }
});

test('acceptance prepares under the journal lock and phase updates inspect current state', async (t) => {
  const root = await journalDirectory(t);
  const journal = new PluginApplyJournal(root);
  const contender = new PluginApplyJournal(root);
  const target = pluginSnapshot({ demo: entry('1') });
  const operation = await journal.accept({ key: 'once', expectedRevision: pluginRevision(target) }, async () => {
    await assert.rejects(contender.exclusive(() => assert.fail('acceptance holds the lock')), {
      code: 'plugin_apply_busy',
    });
    return { target, before: {}, bootId: 'boot-1' };
  });
  const transition = (op) => {
    assert.equal(op.phase, 'prepared');
    return { phase: 'restarting', attempts: op.attempts + 1 };
  };
  const results = await Promise.allSettled([
    journal.update(operation.id, transition),
    contender.update(operation.id, transition),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  await assert.rejects(contender.update(operation.id, transition));
  assert.equal((await journal.get(operation.id)).attempts, 1);
});

test('kernel spawns are counted once and the exiting process closes the budget', () => {
  const now = 1_000;
  const open = { phase: 'restarting', attempts: 0, deadline: now + 10_000 };
  const handover = acceptKernelHandover({ ...open, phase: 'draining' }, now);
  assert.equal(handover.phase, 'restarting');
  assert.equal(handover.attempts, undefined);
  let current = { ...open, attempts: 0 };
  for (const attempts of [1, 2, 3]) {
    const claimed = claimKernelSpawn(current, now);
    assert.equal(claimed.spawn, true);
    assert.equal(claimed.patch.attempts, attempts);
    current = { ...current, ...claimed.patch };
    assert.equal(kernelExitContinues(current, now).spawn, attempts < 3);
  }
  const closed = kernelExitContinues(current, now);
  assert.equal(closed.spawn, false);
  assert.equal(closed.patch.phase, 'failed');
});
