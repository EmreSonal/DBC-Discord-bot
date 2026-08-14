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
      'speechbubble',
      'download',
      'gif',
      'poll',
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
  const speechBubble = data.find(({ name }) => name === 'speechbubble');
  const poll = data.find(({ name }) => name === 'poll');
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
  assert.equal(
    speechBubble.options.find(({ name }) => name === 'image').required,
    true,
  );
  assert.match(speechBubble.description, /transparent speech bubble/u);
  assert.match(
    speechBubble.options.find(({ name }) => name === 'image').description,
    /Image, GIF, or MP4/u,
  );
  assert.equal(poll.options.find(({ name }) => name === 'question').required, true);
  assert.equal(poll.options.find(({ name }) => name === 'question').max_length, 300);
  const pollOptions = poll.options.filter(({ name }) => name.startsWith('option-'));
  assert.equal(pollOptions.length, 10);
  assert.equal(pollOptions[0].required, true);
  assert.equal(pollOptions[1].required, true);
  assert.ok(pollOptions.slice(2).every(({ required }) => required === false));
  assert.ok(pollOptions.every(({ max_length: maxLength }) => maxLength === 55));
  assert.equal(poll.options.find(({ name }) => name === 'duration').required, false);
  assert.equal(poll.options.find(({ name }) => name === 'multiple').required, false);
  assert.notEqual(poll.default_member_permissions, undefined);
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

test('prefix metadata covers every non-slash-only command', () => {
  const slashOnlyNames = new Set(
    commandHelp.filter(({ slashOnly }) => slashOnly).map(({ name }) => name),
  );
  assert.deepEqual(
    commandHelp.filter(({ slashOnly }) => !slashOnly).map(({ name }) => name),
    commands
      .map((command) => command.name)
      .filter((name) => !slashOnlyNames.has(name)),
  );
});

test('AI actions cover every shared slash and prefix command', () => {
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
    'speech_bubble_gif',
    'download_media',
    'convert_to_gif',
    'check_latency',
    'send_help',
    'change_prefix',
    'configure_ai_channel',
  ]);
  assert.equal(
    actionNames.length,
    commands.filter(({ name }) => name !== 'poll').length,
  );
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
  assert.equal(parsePrefixCommand('??poll', '??').definition, null);
});

test('formats slash and prefix help from shared metadata', () => {
  const help = formatCommandHelp('$');
  for (const { name, slashOnly } of commandHelp) {
    if (slashOnly) continue;
    assert.match(help, new RegExp(`/${name} · \\$${name}`));
  }
  assert.match(help, /\/poll <question>/u);
  assert.doesNotMatch(help, /\$poll/u);
  assert.match(formatCommandHelp('`'), /\\`play/u);
});
