const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const journalPath = require.resolve('../dist/plugin-apply-journal');
const controlPath = require.resolve('../dist/kernel-control');
const runnerPath = require.resolve('../dist/kernel-runner');
const { PluginApplyJournal, pluginRevision } = require(journalPath);
const target = { demo: { version: '2', enabled: true, source: 'npm' } };

async function fixture(t, script) {
  const root = await mkdtemp(join(tmpdir(), 'regenic-runner-'));
  const kernel = join(root, 'kernel.cjs');
  const launcher = join(root, 'launch.cjs');
  const journal = new PluginApplyJournal(root);
  await journal.initialize();
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(kernel, script);
  await writeFile(launcher, 'require(process.argv[2]).runKernelRunner(process.argv[3]);');
  return {
    root,
    journal,
    async run() {
      child = spawn(process.execPath, [launcher, runnerPath, kernel], {
        env: { ...process.env, REGENIC_PLUGIN_DIR: root },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
      const [code] = await once(child, 'close');
      assert.equal(code, 1, stderr);
    },
  };
}

test('runner persists a finite recovery budget across supervisor boots', { timeout: 15_000 }, async (t) => {
  const { root, journal, run } = await fixture(t, `
    require('node:fs').appendFileSync(__dirname + '/starts.log', process.pid + '\\n');
    process.exit(1);
  `);
  const op = await journal.accept({ key: 'crash', expectedRevision: pluginRevision(target) }, async () => ({ target, before: {}, bootId: 'old' }));
  await journal.update(op.id, { phase: 'restarting', attempts: 1 });
  await run();
  const starts = (await readFile(join(root, 'starts.log'), 'utf8')).trim().split('\n');
  assert.equal(starts.length, 2);
  assert.equal((await journal.get(op.id)).phase, 'failed');
  assert.equal(await journal.active(), null);
});

test('runner acknowledges a durable restart once and waits for the old child to exit', { timeout: 15_000 }, async (t) => {
  const { journal, run, root } = await fixture(t, `
    const assert = require('node:assert/strict');
    const { writeFile } = require('node:fs/promises');
    const { PluginApplyJournal, pluginRevision } = require(${JSON.stringify(journalPath)});
    const { initializeKernelControl, kernelController, kernelControlRequest } = require(${JSON.stringify(controlPath)});
    const journal = new PluginApplyJournal(__dirname);
    (async () => {
      await initializeKernelControl();
      assert.equal(kernelController(), 'runner');
      await kernelControlRequest('ready');
      const active = await journal.active();
      if (active) {
        assert.equal(active.phase, 'restarting');
        assert.equal(active.attempts, 1);
        assert.throws(() => process.kill(Number(active.boot_id), 0), { code: 'ESRCH' });
        await journal.update(active.id, { phase: 'succeeded' });
        process.exit(0);
      }
      const target = ${JSON.stringify(target)};
      const op = await journal.accept({ key: 'restart', expectedRevision: pluginRevision(target) }, async () => ({ target, before: {}, bootId: String(process.pid) }));
      await journal.update(op.id, { phase: 'draining' });
      const replies = await Promise.allSettled([
        kernelControlRequest('restart', op.id),
        kernelControlRequest('restart', op.id),
      ]);
      assert.deepEqual(replies.map((reply) => reply.status).sort(), ['fulfilled', 'rejected']);
      assert.equal((await journal.get(op.id)).phase, 'restarting');
      await writeFile(__dirname + '/ack', 'durable');
      process.exit(0);
    })().catch((error) => { console.error(error); process.exit(1); });
  `);
  await run();
  assert.equal(await readFile(join(root, 'ack'), 'utf8'), 'durable');
  const op = await journal.latest();
  assert.equal(op.phase, 'succeeded');
  assert.equal(op.attempts, 1);
});

test('runner recovers when a descendant keeps the IPC descriptor open', { timeout: 15_000 }, async (t) => {
  const { root, journal, run } = await fixture(t, `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const marker = __dirname + '/starts.log';
    fs.appendFileSync(marker, process.pid + '\\n');
    if (fs.readFileSync(marker, 'utf8').trim().split('\\n').length === 1) {
      const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
        stdio: ['ignore', 'ignore', 'ignore', 3],
        detached: true,
      });
      descendant.unref();
    }
    process.exit(1);
  `);
  const op = await journal.accept({ key: 'inherited-ipc', expectedRevision: pluginRevision(target) }, async () => ({ target, before: {}, bootId: 'old' }));
  await journal.update(op.id, { phase: 'restarting', attempts: 1 });
  const start = Date.now();
  await run();
  assert.ok(Date.now() - start < 4000, 'recovery waited for the descendant to close IPC');
  const starts = (await readFile(join(root, 'starts.log'), 'utf8')).trim().split('\n');
  assert.equal(starts.length, 2);
  assert.equal((await journal.get(op.id)).phase, 'failed');
});

test('a replacement waits for the orphaned Core to finish shutdown', { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'regenic-runner-handover-'));
  const kernel = join(root, 'kernel.cjs');
  const launcher = join(root, 'launch.cjs');
  const log = join(root, 'events.log');
  const lifetimePath = require.resolve('../dist/managed-lifetime');
  const processes = [];
  t.after(async () => {
    for (const child of processes) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(launcher, 'require(process.argv[2]).runKernelRunner(process.argv[3]);');
  await writeFile(kernel, `
    const fs = require('node:fs');
    const net = require('node:net');
    const { startManagedLifetime } = require(${JSON.stringify(lifetimePath)});
    const lifetime = startManagedLifetime(process.env);
    const log = ${JSON.stringify(log)};
    (async () => {
      await lifetime.acquire();
      const server = net.createServer();
      await new Promise((resolve) => server.listen(Number(process.env.TEST_PORT), '127.0.0.1', resolve));
      fs.appendFileSync(log, 'started ' + process.pid + '\\n');
      lifetime.onParentExit(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await new Promise((resolve) => server.close(resolve));
        fs.appendFileSync(log, 'stopped ' + process.pid + '\\n');
      });
    })().catch((error) => { console.error(error); process.exit(1); });
  `);
  const net = require('node:net');
  const reservation = net.createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const start = () => {
    const child = spawn(process.execPath, [launcher, runnerPath, kernel], {
      env: { ...process.env, REGENIC_PLUGIN_DIR: root, TEST_PORT: String(port) },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    processes.push(child);
    return child;
  };
  async function waitForLines(count) {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      const lines = (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
      if (lines.length >= count) return lines;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail('timed out waiting for Core handover');
  }

  const first = start();
  const [started] = await waitForLines(1);
  const exited = once(first, 'exit');
  first.kill('SIGKILL');
  await exited;
  start();
  const events = await waitForLines(3);
  assert.equal(events[1], started.replace('started', 'stopped'));
  assert.match(events[2], /^started /);
  assert.notEqual(events[2], started);
});
