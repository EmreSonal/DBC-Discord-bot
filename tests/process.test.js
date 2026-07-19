import assert from 'node:assert/strict';
import test from 'node:test';
import { runProcess } from '../src/process.js';

test('runProcess captures stdout', async () => {
  const result = await runProcess(process.execPath, ['-e', 'process.stdout.write("ok")']);
  assert.equal(result.stdout, 'ok');
});

test('runProcess rejects failed processes', async () => {
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'process.stderr.write("failed");process.exit(2)']),
    /failed/,
  );
});

test('runProcess enforces output limits', async () => {
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(100))'], {
      maxBuffer: 10,
    }),
    /output limit/,
  );
});
