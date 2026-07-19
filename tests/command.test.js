import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/command.js';

test('registers the expected guild commands', () => {
  const data = commands.map((command) => command.toJSON());
  assert.deepEqual(
    data.map(({ name }) => name),
    ['play', 'queue', 'skip', 'stop', 'leave', 'caption'],
  );
  assert.ok(data.every(({ contexts }) => contexts?.includes(0)));
});

test('play and caption expose required inputs', () => {
  const data = commands.map((command) => command.toJSON());
  const play = data.find(({ name }) => name === 'play');
  const caption = data.find(({ name }) => name === 'caption');

  assert.equal(play.options.find(({ name }) => name === 'query').required, true);
  assert.equal(play.options.find(({ name }) => name === 'source').required, false);
  assert.equal(caption.options.find(({ name }) => name === 'text').required, true);
  assert.equal(caption.options.find(({ name }) => name === 'gif').required, true);
});
