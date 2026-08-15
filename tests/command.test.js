import assert from 'node:assert/strict';
import test from 'node:test';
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
      'llm-model',
      'llm-ingest',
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
  const llmModel = data.find(({ name }) => name === 'llm-model');
  const llmIngest = data.find(({ name }) => name === 'llm-ingest');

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
  assert.notEqual(llmModel.default_member_permissions, undefined);
  assert.deepEqual(
    llmModel.options.map(({ name }) => name),
    ['list', 'set'],
  );
  const setSubcommand = llmModel.options.find(({ name }) => name === 'set');
  assert.equal(setSubcommand.options.find(({ name }) => name === 'slug').required, true);
  assert.notEqual(llmIngest.default_member_permissions, undefined);
  assert.equal(
    llmIngest.options.find(({ name }) => name === 'channel').required,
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
