import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AiChannelStore,
  validateChannelId,
  validateGuildId,
} from '../src/ai-config.js';

test('validates guild and channel IDs', () => {
  assert.equal(validateGuildId('guild'), 'guild');
  assert.equal(validateChannelId('channel'), 'channel');
  assert.throws(() => validateGuildId(''), /Guild ID/);
  assert.throws(() => validateChannelId(null), /Channel ID/);
});

test('persists and clears per-guild AI channels', async (t) => {
  const directory = await temporaryDirectory(t);
  const file = join(directory, 'data', 'ai-channels.json');
  const store = await new AiChannelStore({ file }).load();

  assert.equal(store.get('one'), null);
  await Promise.all([
    store.set('one', 'channel-one'),
    store.set('two', 'channel-two'),
  ]);

  const restored = await new AiChannelStore({ file }).load();
  assert.equal(restored.get('one'), 'channel-one');
  assert.equal(restored.get('two'), 'channel-two');
  assert.equal(await restored.clear('one'), true);
  assert.equal(await restored.clear('missing'), false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    two: 'channel-two',
  });
});

test('recovers from corrupt JSON without blocking startup', async (t) => {
  const directory = await temporaryDirectory(t);
  const file = join(directory, 'ai-channels.json');
  await writeFile(file, '{bad json', 'utf8');

  const store = await new AiChannelStore({ file }).load();
  assert.equal(store.get('guild'), null);
  assert.ok(
    (await readdir(directory)).some((name) =>
      name.startsWith('ai-channels.json.corrupt-'),
    ),
  );

  await store.set('guild', 'channel');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
    guild: 'channel',
  });
});

test('rejects invalid IDs', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await new AiChannelStore({
    file: join(directory, 'ai-channels.json'),
  }).load();

  assert.throws(() => store.get(''), /Guild ID/);
  await assert.rejects(store.set('guild', ''), /Channel ID/);
  await assert.rejects(store.clear(null), /Guild ID/);
});

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'death-by-bot-ai-channel-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
