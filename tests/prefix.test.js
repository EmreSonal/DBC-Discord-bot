import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_PREFIX,
  PrefixStore,
  validatePrefix,
} from '../src/prefix.js';

test('validates short visible prefixes', () => {
  for (const prefix of ['!', '??', 'abc12', '😀']) {
    assert.equal(validatePrefix(prefix), prefix);
  }
  for (const prefix of ['', '123456', 'a b', '\n', '\u200b']) {
    assert.throws(() => validatePrefix(prefix), /1–5 non-whitespace/);
  }
  assert.throws(() => validatePrefix(null), /string/);
});

test('persists per-guild prefixes and resets to the default', async (t) => {
  const directory = await temporaryDirectory(t);
  const file = join(directory, 'data', 'prefixes.json');
  const store = await new PrefixStore({ file }).load();

  assert.equal(store.get('one'), DEFAULT_PREFIX);
  await Promise.all([store.set('one', '?'), store.set('two', '>>')]);

  const restored = await new PrefixStore({ file }).load();
  assert.equal(restored.get('one'), '?');
  assert.equal(restored.get('two'), '>>');

  await restored.reset('one');
  const data = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(data.one, undefined);
  assert.equal(data.two, '>>');
});

test('recovers from corrupt JSON without blocking startup', async (t) => {
  const directory = await temporaryDirectory(t);
  const file = join(directory, 'prefixes.json');
  await writeFile(file, '{bad json', 'utf8');

  const store = await new PrefixStore({ file }).load();
  assert.equal(store.get('guild'), DEFAULT_PREFIX);
  assert.ok((await readdir(directory)).some((name) => name.startsWith('prefixes.json.corrupt-')));

  await store.set('guild', '#');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { guild: '#' });
});

test('rejects invalid guild IDs and prefixes', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await new PrefixStore({ file: join(directory, 'prefixes.json') }).load();

  assert.throws(() => store.get(''), /Guild ID/);
  await assert.rejects(store.set('guild', 'has space'), /1–5 non-whitespace/);
});

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'death-by-bot-prefix-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
