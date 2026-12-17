import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installPotProvider } from '../src/pot-provider.js';

test('installPotProvider builds the server, then publishes the plugin once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pot-'));
  const steps = [];
  const options = {
    potServer: join(dir, 'bgutil', 'server'),
    potPlugins: join(dir, 'plugins'),
    npm: 'npm-cli.js',
    fetchFn: async (url) => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1), url }),
    run: async (command, args) => {
      assert(!existsSync(options.potPlugins), 'plugin dir must appear last');
      steps.push(args[0]);
    },
  };
  try {
    assert.equal(await installPotProvider(options), true);
    assert.deepEqual(steps, ['-xzf', 'npm-cli.js', 'node_modules/typescript/bin/tsc']);
    assert(existsSync(join(options.potPlugins, 'bgutil-ytdlp-pot-provider.zip')));
    assert.equal(await installPotProvider(options), false);

    await rm(options.potPlugins, { recursive: true });
    await assert.rejects(
      installPotProvider({ ...options, fetchFn: async () => ({ ok: false, status: 404 }) }),
      /HTTP 404/,
    );
    assert(!existsSync(options.potPlugins));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
