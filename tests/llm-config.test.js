import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LlmConfigStore } from '../src/llm-config.js';

test('persists and reads the per-guild model slug', async () => {
  const root = await mkdtemp(join(tmpdir(), 'llm-config-test-'));
  try {
    const store = new LlmConfigStore({ rootDir: root });
    await store.load();
    assert.equal(await store.getModel('guild-a'), null);

    const { previous, model } = await store.setModel(
      'guild-a',
      'deepseek/deepseek-v4-flash-0731',
    );
    assert.equal(previous, null);
    assert.equal(model, 'deepseek/deepseek-v4-flash-0731');

    const reloaded = new LlmConfigStore({ rootDir: root });
    assert.equal(await reloaded.getModel('guild-a'), 'deepseek/deepseek-v4-flash-0731');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('model slugs are validated as non-empty strings', async () => {
  const store = new LlmConfigStore({ rootDir: tmpdir() });
  await assert.rejects(store.setModel('guild-a', ''), TypeError);
  await assert.rejects(store.setModel('guild-a', null), TypeError);
});
