import assert from 'node:assert/strict';
import test from 'node:test';
import { AI_TOOLS } from '../src/assistant.js';
import {
  commandHelp,
  commands,
  formatCommandHelp,
  parsePrefixCommand,
} from '../src/command.js';

test('registers the expected guild commands', () => {
  const data = commands.map((command) => command.toJSON());
  assert.deepEqual(
    data.map(({ name }) => name),
    [
      'play',
      'search',
      'queue',
      'skip',
      'stop',
      'leave',
      'caption',
      'prefix',
      'ai-channel',
      'ping',
      'help',
    ],
  );
  assert.ok(data.every(({ contexts }) => contexts?.includes(0)));
});

test('commands expose required inputs and permissions', () => {
  const data = commands.map((command) => command.toJSON());
  const play = data.find(({ name }) => name === 'play');
  const search = data.find(({ name }) => name === 'search');
  const caption = data.find(({ name }) => name === 'caption');
  const prefix = data.find(({ name }) => name === 'prefix');
  const aiChannel = data.find(({ name }) => name === 'ai-channel');

  assert.equal(play.options.find(({ name }) => name === 'query').required, true);
  assert.equal(play.options.find(({ name }) => name === 'source').required, false);
  assert.equal(search.options.find(({ name }) => name === 'query').required, true);
  assert.equal(search.options.find(({ name }) => name === 'provider').required, true);
  assert.equal(caption.options.find(({ name }) => name === 'text').required, true);
  assert.equal(caption.options.find(({ name }) => name === 'gif').required, true);
  assert.match(caption.description, /image or animated GIF/u);
  assert.match(
    caption.options.find(({ name }) => name === 'gif').description,
    /Image, GIF, or MP4/u,
  );
  assert.equal(prefix.options.find(({ name }) => name === 'prefix').required, true);
  assert.notEqual(prefix.default_member_permissions, undefined);
  assert.notEqual(aiChannel.default_member_permissions, undefined);
  assert.equal(
    aiChannel.options.find(({ name }) => name === 'channel').required,
    false,
  );
  assert.deepEqual(
    aiChannel.options.find(({ name }) => name === 'channel').channel_types,
    [0, 5],
  );
  assert.equal(
    aiChannel.options.find(({ name }) => name === 'enabled').required,
    false,
  );
});

test('prefix metadata covers every slash command', () => {
  assert.deepEqual(
    commandHelp.map(({ name }) => name),
    commands.map((command) => command.name),
  );
});

test('AI actions cover every slash and prefix command', () => {
  const actionNames = AI_TOOLS
    .map((tool) => tool.function.name)
    .filter((name) => name !== 'web_search');
  assert.deepEqual(actionNames, [
    'play_music',
    'search_music',
    'show_queue',
    'skip_track',
    'stop_playback',
    'leave_voice',
    'caption_gif',
    'check_latency',
    'send_help',
    'change_prefix',
    'configure_ai_channel',
  ]);
  assert.equal(actionNames.length, commands.length);
});

test('parses custom-prefix commands and preserves argument text', () => {
  assert.deepEqual(parsePrefixCommand('??PLAY youtube never gonna give you up', '??'), {
    name: 'play',
    args: ['youtube', 'never', 'gonna', 'give', 'you', 'up'],
    argumentText: 'youtube never gonna give you up',
    definition: commandHelp[0],
  });
  assert.equal(parsePrefixCommand('!queue', '??'), null);
  assert.equal(parsePrefixCommand('??', '??'), null);
  assert.equal(parsePrefixCommand('??unknown', '??').definition, null);
});

test('formats slash and prefix help from shared metadata', () => {
  const help = formatCommandHelp('$');
  for (const { name } of commandHelp) {
    assert.match(help, new RegExp(`/${name} · \\$${name}`));
  }
  assert.match(formatCommandHelp('`'), /\\`play/u);
});
