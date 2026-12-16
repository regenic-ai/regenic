const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { rm } = require('node:fs/promises');
const { test } = require('node:test');
const { acquireLock, LockHeldError, readLockHolder } = require('../dist');

test('concurrent recovery of a killed lock owner preserves the replacement socket', {
  skip: process.platform === 'win32',
  timeout: 5000,
}, async (t) => {
  const name = `regenic-lock-test-${randomUUID()}`;
  const socket = `/tmp/${name}.sock`;
  const recoveryFile = `${socket}.reclaim.sqlite`;
  const child = spawn(process.execPath, [
    '-e',
    `
      const { DatabaseSync } = require('node:sqlite');
      const database = new DatabaseSync(process.argv[2]);
      database.exec('BEGIN IMMEDIATE');
      require('node:net').createServer().listen(process.argv[1], () => process.send('ready'));
    `,
    socket,
    recoveryFile,
  ], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(async () => {
    child.kill('SIGKILL');
    await rm(socket, { force: true });
    await rm(recoveryFile, { force: true });
  });

  const ready = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(([code, signal]) => assert.fail(`Owner exited before binding: ${code ?? signal}`)),
  ]);
  assert.equal(ready[0], 'ready');
  const stopped = once(child, 'exit');
  child.kill('SIGKILL');
  await stopped;

  const results = await Promise.allSettled(
    Array.from({ length: 12 }, (_, index) => acquireLock(name, `candidate-${index}`)),
  );
  const winners = results.filter((result) => result.status === 'fulfilled');
  try {
    assert.equal(winners.length, 1);
    for (const result of results) {
      if (result.status === 'rejected') assert.ok(result.reason instanceof LockHeldError);
    }
    assert.equal(await readLockHolder(name), winners[0].value.holder);
    await assert.rejects(acquireLock(name, 'late contender'), LockHeldError);
  } finally {
    await Promise.all(winners.map(({ value }) => value.release()));
  }
});
