import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SKILL_DEFINITIONS,
  SkillRegistry,
  toOpenRouterTools,
} from '../src/llm-skills.js';

test('required beta skills are declared', () => {
  const names = SKILL_DEFINITIONS.map(({ name }) => name);
  for (const required of ['play_music', 'create_gif', 'web_search']) {
    assert.ok(names.includes(required), `missing ${required}`);
  }
  // Stretch skills wired too.
  assert.ok(names.includes('download_media'));
  assert.ok(names.includes('create_poll'));
});

test('tools produce valid OpenRouter function-calling schemas', () => {
  const tools = toOpenRouterTools();
  for (const tool of tools) {
    assert.equal(tool.type, 'function');
    assert.ok(tool.function.name);
    assert.ok(tool.function.description);
    assert.equal(tool.function.parameters.type, 'object');
  }
  const play = tools.find((tool) => tool.function.name === 'play_music');
  assert.deepEqual(play.function.parameters.required, ['query']);
  assert.deepEqual(
    play.function.parameters.properties.provider.enum,
    ['youtube', 'soundcloud'],
  );
  assert.equal(play.function.parameters.additionalProperties, false);

  const poll = tools.find((tool) => tool.function.name === 'create_poll');
  assert.deepEqual(poll.function.parameters.required, ['question', 'options']);
  assert.equal(poll.function.parameters.properties.options.minItems, 2);
  assert.equal(poll.function.parameters.properties.options.maxItems, 10);
});

test('registry registers handlers and executes them', async () => {
  const registry = new SkillRegistry();
  registry.register('web_search', async (args) => ({ ok: true, results: [args.query] }));
  assert.ok(registry.has('web_search'));
  assert.equal(registry.get('web_search').sideEffect, false);

  const result = await registry.execute('web_search', { query: 'x' }, {});
  assert.deepEqual(result, { ok: true, results: ['x'] });
});

test('registry rejects unknown skills and missing handlers', async () => {
  const registry = new SkillRegistry();
  assert.throws(() => registry.register('nope', async () => {}), /Unknown skill/);
  const unknown = await registry.execute('nope', {}, {});
  assert.equal(unknown.ok, false);

  // play_music is declared but not registered yet.
  const unbound = await registry.execute('play_music', { query: 'x' }, {});
  assert.equal(unbound.ok, false);
  assert.match(unbound.error, /not wired/);
});

test('registry surfaces handler errors as structured failures', async () => {
  const registry = new SkillRegistry();
  registry.register('web_search', async () => {
    throw new Error('boom');
  });
  const result = await registry.execute('web_search', { query: 'x' }, {});
  assert.equal(result.ok, false);
  assert.match(result.error, /boom/);
});

test('registry tools match the declared definitions', () => {
  const registry = new SkillRegistry();
  assert.deepEqual(
    registry.tools().map((tool) => tool.function.name),
    SKILL_DEFINITIONS.map(({ name }) => name),
  );
});
