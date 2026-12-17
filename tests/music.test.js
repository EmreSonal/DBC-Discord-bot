import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  MusicError,
  MusicManager,
  playbackFailureReason,
  querySource,
  resolveSoundCloudStream,
  resolveTracks,
  searchTracks,
  sameVoiceChannel,
} from '../src/music.js';

const metadata = (id, source = 'youtube') => ({
  id,
  title: `Track ${id}`,
  duration: 60,
  url:
    source === 'youtube'
      ? `https://youtube.com/watch?v=${id}`
      : `https://soundcloud.com/test/${id}`,
  source,
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeVoice() {
  const players = [];
  const connections = [];

  class Player extends EventEmitter {
    constructor() {
      super();
      this.state = { status: 'idle' };
    }

    play(resource) {
      const old = this.state;
      this.state = { status: 'playing', resource };
      this.emit('stateChange', old, this.state);
    }

    stop() {
      if (this.state.status === 'idle') return false;
      const old = this.state;
      this.state = { status: 'idle' };
      this.emit('stateChange', old, this.state);
      return true;
    }

    end() {
      this.stop();
    }
  }

  return {
    AudioPlayerStatus: { Idle: 'idle' },
    NoSubscriberBehavior: { Pause: 'pause' },
    StreamType: { OggOpus: 'ogg-opus' },
    VoiceConnectionStatus: {
      Connecting: 'connecting',
      Destroyed: 'destroyed',
      Disconnected: 'disconnected',
      Ready: 'ready',
      Signalling: 'signalling',
    },
    players,
    connections,
    async entersState(connection) {
      return connection;
    },
    createAudioPlayer() {
      const player = new Player();
      players.push(player);
      return player;
    },
    createAudioResource(stream, options) {
      return { stream, ...options };
    },
    joinVoiceChannel(options) {
      const connection = Object.assign(new EventEmitter(), {
        options,
        state: { status: 'ready' },
        subscribe(player) {
          this.player = player;
        },
        destroy() {
          this.state.status = 'destroyed';
          this.emit('destroyed');
        },
      });
      connections.push(connection);
      return connection;
    },
  };
}

function fakeCache() {
  return {
    acquired: [],
    releases: 0,
    initialized: false,
    closed: false,
    async init() {
      this.initialized = true;
    },
    async acquire(track) {
      this.acquired.push(track.id);
      return {
        path: `${track.id}.opus`,
        stream: () => new PassThrough(),
        release: async () => {
          this.releases += 1;
        },
      };
    },
    async close() {
      this.closed = true;
    },
  };
}

test('classifies URLs and provider searches', () => {
  assert.deepEqual(querySource('cats'), {
    source: 'youtube',
    target: 'ytsearch1:cats',
    isUrl: false,
  });
  assert.equal(querySource('cats', 'soundcloud').target, 'scsearch1:cats');
  assert.equal(querySource('https://youtu.be/abcdefghijk', 'soundcloud').source, 'youtube');
  assert.equal(querySource('https://on.soundcloud.com/example').source, 'soundcloud');
  assert.throws(() => querySource('https://example.com/audio'), {
    code: 'UNSUPPORTED_SOURCE',
  });
});

test('cancels provider resolution before it can enqueue music', async () => {
  const controller = new AbortController();
  const pending = resolveTracks('cancel me', {
    signal: controller.signal,
    run: async (_command, _args, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')));
      }),
  });

  controller.abort();

  await assert.rejects(
    pending,
    (error) => error instanceof MusicError && error.code === 'CANCELLED',
  );
});

test('resolves and filters public non-live playlist tracks', async () => {
  let args;
  const entries = [
    metadata('valid000001'),
    { ...metadata('private0001'), availability: 'private' },
    { ...metadata('live0000001'), is_live: true },
    { ...metadata('long0000001'), duration: 7_201 },
    ...Array.from({ length: 30 }, (_, index) => metadata(`extra${String(index).padStart(6, '0')}`)),
  ];
  const tracks = await resolveTracks('https://youtube.com/playlist?list=x', {
    run: async (_command, received) => {
      args = received;
      return { stdout: JSON.stringify({ entries }), stderr: '' };
    },
  });

  assert.equal(args[args.indexOf('--playlist-end') + 1], '25');
  assert.equal(tracks[0].id, 'valid000001');
  assert.equal(tracks.length, 22);
  assert(tracks.every(({ duration }) => duration <= 7_200));
});

test('searches the top five results from the selected provider', async () => {
  const calls = [];
  const run = async (_command, args) => {
    calls.push(args);
    const source = args.at(-1).startsWith('scsearch') ? 'soundcloud' : 'youtube';
    return {
      stdout: JSON.stringify({
        entries: Array.from({ length: 7 }, (_, index) =>
          metadata(`${source}-${index}`, source),
        ),
      }),
    };
  };

  const youtube = await searchTracks('test song', { source: 'youtube', run });
  const soundcloud = await searchTracks('test song', { source: 'soundcloud', run });

  assert.equal(calls[0].at(-1), 'ytsearch15:test song');
  assert.equal(calls[1].at(-1), 'scsearch15:test song');
  assert(calls.every((args) => args.includes('--flat-playlist')));
  assert.equal(calls[0][calls[0].indexOf('--playlist-end') + 1], '15');
  assert.equal(youtube.length, 5);
  assert.equal(soundcloud.length, 5);
  assert(youtube.every(({ source }) => source === 'youtube'));
  assert(soundcloud.every(({ source }) => source === 'soundcloud'));
  await assert.rejects(searchTracks('https://youtube.com/watch?v=x'), {
    code: 'INVALID_QUERY',
  });
  await assert.rejects(searchTracks('song', { source: 'other' }), {
    code: 'UNSUPPORTED_SOURCE',
  });
});

test('backfills five search choices after invalid provider entries', async () => {
  const entries = [
    { ...metadata('private0001'), availability: 'private' },
    { ...metadata('live0000001'), is_live: true },
    ...Array.from({ length: 6 }, (_, index) => metadata(`valid00000${index}`)),
  ];
  const tracks = await searchTracks('test song', {
    run: async () => ({ stdout: JSON.stringify({ entries }), stderr: '' }),
  });

  assert.equal(tracks.length, 5);
  assert.deepEqual(
    tracks.map(({ id }) => id),
    ['valid000000', 'valid000001', 'valid000002', 'valid000003', 'valid000004'],
  );
});

test('rejects an invalid direct track and malformed metadata', async () => {
  await assert.rejects(
    resolveTracks('https://youtube.com/watch?v=live', {
      run: async () => ({
        stdout: JSON.stringify({ ...metadata('live0000001'), live_status: 'is_live' }),
      }),
    }),
    (error) => error instanceof MusicError && error.code === 'LIVE_UNSUPPORTED',
  );
  await assert.rejects(
    resolveTracks('search', { run: async () => ({ stdout: '{' }) }),
    { code: 'RESOLVE_FAILED' },
  );
});

test('classifies provider failures without exposing provider output', async () => {
  const cases = [
    ['Sign in to confirm your age', 'age-restricted media requires sign-in'],
    ['HTTP Error 429: Too Many Requests', 'the provider rate limit was reached'],
    ['HTTP Error 403: Forbidden', 'the provider denied access (HTTP 403)'],
    ['This video is private', 'the media is private'],
    ['Removed due to a copyright claim', 'the media is unavailable due to copyright restrictions'],
    [
      'The uploader has not made this video available in your country',
      'the media is blocked in this region',
    ],
    ['Sign in to confirm you are not a bot', 'the provider requires sign-in or bot verification'],
    ['Process timed out.', 'the provider timed out'],
    ['socket closed', 'the provider could not deliver the audio'],
  ];

  for (const [message, reason] of cases) {
    assert.equal(playbackFailureReason(new Error(message)), reason);
  }

  await assert.rejects(
    resolveTracks('song', {
      run: async () => {
        throw new Error(
          'HTTP Error 429 at https://signed.example/audio?token=secret Authorization: secret',
        );
      },
    }),
    (error) =>
      error.code === 'RATE_LIMITED' &&
      error.message.includes('rate limit') &&
      !error.message.includes('signed.example') &&
      !error.message.includes('Authorization'),
  );
});

test('uses yt-dlp stderr reasons after a successful empty response', async () => {
  await assert.rejects(
    resolveTracks('song', {
      run: async () => ({
        stdout: '',
        stderr: 'ERROR: Sign in to confirm your age at https://signed.example?token=secret',
      }),
    }),
    (error) =>
      error.code === 'AGE_RESTRICTED' &&
      error.message.includes('age-restricted') &&
      !error.message.includes('signed.example'),
  );
  await assert.rejects(
    searchTracks('song', {
      run: async () => ({
        stdout: JSON.stringify({ entries: [null] }),
        stderr: 'ERROR: HTTP Error 429: Too Many Requests',
      }),
    }),
    { code: 'RATE_LIMITED' },
  );
});

test('resolves fresh SoundCloud stream headers safely', async () => {
  const result = await resolveSoundCloudStream(metadata('song', 'soundcloud'), {
    run: async () => ({
      stdout: JSON.stringify({
        url: 'https://media.soundcloud.com/stream',
        http_headers: {
          'User-Agent': 'bot',
          Bad: 'unsafe\r\nHeader: value',
        },
      }),
    }),
  });

  assert.deepEqual(result, {
    url: 'https://media.soundcloud.com/stream',
    headers: 'User-Agent: bot',
  });
});

test('reports sanitized playback failures to the text channel', async () => {
  const voice = fakeVoice();
  const sent = [];
  const cache = fakeCache();
  cache.acquire = async () => {
    throw new Error(
      'HTTP Error 403: Forbidden https://signed.example/audio?token=secret Authorization: secret',
    );
  };
  const manager = new MusicManager({
    cache,
    voice,
    resolve: async () => [{
      ...metadata('blocked'),
      id: 'https://signed.example/id?Authorization=secret',
      title: '*Blocked*\nTrack',
    }],
  });
  const previousError = console.error;
  let logged = '';
  console.error = (...args) => {
    logged += args.join(' ');
  };

  try {
    await manager.enqueue({
      guild: { id: 'guild', voiceAdapterCreator: {} },
      voiceChannel: { id: 'voice' },
      textChannel: { send: async (message) => sent.push(message) },
      query: 'blocked',
    });
    await tick();
    await tick();

    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /HTTP 403/);
    assert.match(sent[0].content, /\\\*Blocked\\\* Track/);
    assert(!sent[0].content.includes('signed.example'));
    assert(!logged.includes('signed.example'));
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
  } finally {
    console.error = previousError;
    await manager.shutdown();
  }
});

test('plays FIFO queues and releases YouTube cache leases', async () => {
  const voice = fakeVoice();
  const cache = fakeCache();
  const manager = new MusicManager({
    cache,
    voice,
    resolve: async (query) => [metadata(query)],
  });
  const guild = { id: 'guild', voiceAdapterCreator: {} };
  const voiceChannel = { id: 'voice' };
  const member = { voice: { channelId: 'voice' } };

  await manager.init();
  await manager.enqueue({ guild, voiceChannel, query: 'first' });
  await manager.enqueue({ guild, voiceChannel, query: 'second' });
  await tick();

  assert.equal(manager.getQueue('guild').current.id, 'first');
  assert.deepEqual(manager.getQueue('guild').upcoming.map(({ id }) => id), ['second']);
  voice.players[0].end();
  await tick();
  await tick();
  assert.equal(manager.getQueue('guild').current.id, 'second');
  assert.equal(cache.releases, 1);

  assert.equal(manager.skip('guild', member).id, 'second');
  await tick();
  assert.equal(manager.getQueue('guild').current, null);
  await manager.shutdown();
  assert(cache.closed);
});

test('emits track lifecycle hooks in playback order', async () => {
  const voice = fakeVoice();
  const events = [];
  const manager = new MusicManager({
    cache: fakeCache(),
    voice,
    resolve: async (query) => [metadata(query)],
    onTrackStart: (event) => events.push(['start', event]),
    onTrackEnd: (event) => events.push(['end', event]),
  });
  const request = {
    guild: { id: 'guild', voiceAdapterCreator: {} },
    voiceChannel: { id: 'voice' },
  };

  await manager.enqueue({ ...request, query: 'first' });
  await manager.enqueue({ ...request, query: 'second' });
  await tick();
  await tick();
  voice.players[0].end();
  await tick();
  await tick();

  assert.deepEqual(
    events.map(([type, event]) => [type, event.guildId, event.track.id, event.reason]),
    [
      ['start', 'guild', 'first', undefined],
      ['end', 'guild', 'first', null],
      ['start', 'guild', 'second', undefined],
    ],
  );
  await manager.shutdown();
  await tick();
  assert.deepEqual(
    [
      events.at(-1)[0],
      events.at(-1)[1].guildId,
      events.at(-1)[1].track.id,
      events.at(-1)[1].reason,
    ],
    ['end', 'guild', 'second', null],
  );
});

test('keeps guild lifecycle events independent', async () => {
  const voice = fakeVoice();
  const events = [];
  const manager = new MusicManager({
    cache: fakeCache(),
    voice,
    resolve: async (query) => [metadata(query)],
    onTrackStart: ({ guildId, track }) => events.push(`start:${guildId}:${track.id}`),
    onTrackEnd: ({ guildId, track }) => events.push(`end:${guildId}:${track.id}`),
  });
  const voiceChannel = { id: 'voice' };

  await manager.enqueue({
    guild: { id: 'one', voiceAdapterCreator: {} },
    voiceChannel,
    query: 'first',
  });
  await manager.enqueue({
    guild: { id: 'two', voiceAdapterCreator: {} },
    voiceChannel,
    query: 'second',
  });
  await tick();
  await tick();
  voice.players[0].end();
  await tick();
  await tick();

  assert.deepEqual(events, [
    'start:one:first',
    'start:two:second',
    'end:one:first',
  ]);
  assert.equal(manager.getQueue('one').current, null);
  assert.equal(manager.getQueue('two').current.id, 'second');
  await manager.shutdown();
});

test('manager search uses its configured provider resolver', async () => {
  let received;
  const manager = new MusicManager({
    cache: fakeCache(),
    voice: fakeVoice(),
    ytDlpPath: 'local-yt-dlp',
    run: async () => {},
    search: async (query, options) => {
      received = { query, options };
      return [metadata('result', 'soundcloud')];
    },
  });

  const results = await manager.search('test song', 'soundcloud');
  assert.equal(results[0].id, 'result');
  assert.equal(received.query, 'test song');
  assert.equal(received.options.source, 'soundcloud');
  assert.equal(received.options.ytDlpPath, 'local-yt-dlp');
  await manager.shutdown();
});

test('enforces same-channel controls and isolates guild sessions', async () => {
  const voice = fakeVoice();
  const manager = new MusicManager({
    cache: fakeCache(),
    voice,
    resolve: async (query) => [metadata(query)],
  });
  const channel = { id: 'voice' };

  await manager.enqueue({
    guild: { id: 'one', voiceAdapterCreator: {} },
    voiceChannel: channel,
    query: 'first',
  });
  await manager.enqueue({
    guild: { id: 'two', voiceAdapterCreator: {} },
    voiceChannel: channel,
    query: 'second',
  });
  await tick();

  assert(sameVoiceChannel({ channelId: 'voice' }, { voice: { channelId: 'voice' } }));
  assert.throws(() => manager.skip('one', { voice: { channelId: 'other' } }), {
    code: 'WRONG_VOICE_CHANNEL',
  });
  assert.equal(manager.getQueue('one').current.id, 'first');
  assert.equal(manager.getQueue('two').current.id, 'second');
  await manager.shutdown();
});

test('waits for voice readiness and drops failed reconnects', async () => {
  const voice = fakeVoice();
  const states = [];
  voice.entersState = async (connection, state, timeout) => {
    states.push({ state, timeout });
    if (state !== 'ready') throw new Error('disconnected');
    return connection;
  };
  const manager = new MusicManager({
    cache: fakeCache(),
    voice,
    resolve: async () => [metadata('first')],
  });

  await manager.enqueue({
    guild: { id: 'guild', voiceAdapterCreator: {} },
    voiceChannel: { id: 'voice' },
    query: 'first',
  });
  assert.deepEqual(states[0], { state: 'ready', timeout: 20_000 });

  voice.connections[0].emit('disconnected');
  await tick();
  await tick();
  assert.equal(voice.connections[0].state.status, 'destroyed');
  assert.deepEqual(manager.getQueue('guild'), { current: null, upcoming: [] });
  await manager.shutdown();
});

test('caps each guild at 100 total tracks', async () => {
  const voice = fakeVoice();
  const manager = new MusicManager({
    cache: fakeCache(),
    voice,
    resolve: async (query) =>
      Array.from({ length: 25 }, (_, index) => metadata(`${query}-${index}`)),
  });
  const request = {
    guild: { id: 'guild', voiceAdapterCreator: {} },
    voiceChannel: { id: 'voice' },
  };

  for (let index = 0; index < 4; index += 1) {
    const result = await manager.enqueue({ ...request, query: String(index) });
    assert.equal(result.added.length, 25);
  }
  assert.equal(
    Number(Boolean(manager.getQueue('guild').current)) +
      manager.getQueue('guild').upcoming.length,
    100,
  );
  await assert.rejects(manager.enqueue({ ...request, query: 'full' }), {
    code: 'QUEUE_FULL',
  });
  await manager.shutdown();
});

test('stop clears the queue and disconnects after the idle timeout', async () => {
  const voice = fakeVoice();
  const manager = new MusicManager({
    cache: fakeCache(),
    voice,
    idleMs: 10,
    resolve: async (query) => [metadata(query)],
  });
  const guild = { id: 'guild', voiceAdapterCreator: {} };
  const channel = { id: 'voice' };

  await manager.enqueue({ guild, voiceChannel: channel, query: 'first' });
  await manager.enqueue({ guild, voiceChannel: channel, query: 'second' });
  const result = manager.stop('guild', 'voice');
  assert.deepEqual(result, { stopped: true, cleared: 1 });

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(voice.connections[0].state.status, 'destroyed');
  assert.deepEqual(manager.getQueue('guild'), { current: null, upcoming: [] });
  await manager.shutdown();
});

test('streams SoundCloud through FFmpeg without using the cache', async () => {
  const voice = fakeVoice();
  const cache = fakeCache();
  let invocation;
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: 0,
  });
  const manager = new MusicManager({
    cache,
    voice,
    resolve: async () => [metadata('song', 'soundcloud')],
    resolveSoundCloud: async () => ({
      url: 'https://media.soundcloud.com/stream',
      headers: 'User-Agent: bot',
    }),
    spawn: (command, args, options) => {
      invocation = { command, args, options };
      return child;
    },
    ffmpegPath: 'local-ffmpeg',
  });

  await manager.enqueue({
    guild: { id: 'guild', voiceAdapterCreator: {} },
    voiceChannel: { id: 'voice' },
    query: 'song',
  });
  await tick();

  assert.equal(invocation.command, 'local-ffmpeg');
  assert(invocation.args.includes('https://media.soundcloud.com/stream'));
  assert(invocation.args.includes('libopus'));
  assert.deepEqual(cache.acquired, []);
  voice.players[0].end();
  await tick();
  await manager.shutdown();
});

test('reports FFmpeg failure when player Idle arrives before process close', async () => {
  const voice = fakeVoice();
  const errors = [];
  const ended = [];
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
  });
  const manager = new MusicManager({
    cache: fakeCache(),
    voice,
    resolve: async () => [metadata('song', 'soundcloud')],
    resolveSoundCloud: async () => ({
      url: 'https://media.soundcloud.com/stream',
      headers: '',
    }),
    spawn: () => child,
    onError: (error) => errors.push(playbackFailureReason(error)),
    onTrackEnd: (event) => ended.push(event),
  });

  await manager.enqueue({
    guild: { id: 'guild', voiceAdapterCreator: {} },
    voiceChannel: { id: 'voice' },
    query: 'song',
  });
  await tick();
  voice.players[0].end();
  await tick();
  assert.equal(manager.getQueue('guild').current.id, 'song');
  assert.deepEqual(errors, []);

  child.stderr.write('HTTP Error 403: Forbidden at https://signed.example?token=secret');
  child.exitCode = 1;
  child.emit('close', 1);
  await tick();
  await tick();

  assert.deepEqual(errors, ['the provider denied access (HTTP 403)']);
  assert.equal(ended[0].reason, 'the provider denied access (HTTP 403)');
  assert.equal(manager.getQueue('guild').current, null);
  await manager.shutdown();
});

function soundCloudManager({ cache = fakeCache(), resolve }) {
  const voice = fakeVoice();
  const spawned = [];
  const manager = new MusicManager({
    cache,
    voice,
    resolve,
    resolveSoundCloud: async (track) => ({ url: `https://media.soundcloud.com/${track.id}`, headers: '' }),
    spawn: (command, args) => {
      spawned.push(args);
      return Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
      });
    },
  });
  return { manager, voice, spawned };
}
const botCheck = () =>
  new MusicError('AUTH_REQUIRED', 'Could not resolve YouTube media: bot verification.');

test('falls back to SoundCloud search when YouTube search hits the bot check', async () => {
  const calls = [];
  const { manager, spawned } = soundCloudManager({
    resolve: async (query, { source }) => {
      calls.push([query, source]);
      if (source === 'youtube') throw botCheck();
      return [metadata('sc', 'soundcloud')];
    },
  });
  const guild = { id: 'guild', voiceAdapterCreator: {} };

  const result = await manager.enqueue({ guild, voiceChannel: { id: 'voice' }, query: 'song' });
  await tick();
  assert.deepEqual(calls, [['song', 'youtube'], ['song', 'soundcloud']]);
  assert.equal(result.added[0].source, 'soundcloud');
  assert(spawned[0].includes('https://media.soundcloud.com/sc'));

  await assert.rejects(
    manager.enqueue({ guild, voiceChannel: { id: 'voice' }, query: 'https://youtu.be/x' }),
    /bot verification/,
  );
  await manager.shutdown();
});

test('plays the SoundCloud match when a queued YouTube download hits the bot check', async () => {
  const cache = fakeCache();
  cache.acquire = async () => {
    throw new Error("ERROR: [youtube] abc: Sign in to confirm you're not a bot");
  };
  const sent = [];
  const { manager, spawned } = soundCloudManager({
    cache,
    resolve: async (query, { source }) =>
      source === 'youtube' ? [metadata('abc')] : [metadata('sc', 'soundcloud')],
  });

  await manager.enqueue({
    guild: { id: 'guild', voiceAdapterCreator: {} },
    voiceChannel: { id: 'voice' },
    textChannel: { send: async (message) => sent.push(message) },
    query: 'song',
  });
  await tick();
  await tick();
  assert.equal(manager.getQueue('guild').current.id, 'abc');
  assert(spawned[0].includes('https://media.soundcloud.com/sc'));
  assert.match(sent[0].content, /from SoundCloud instead/);
  await manager.shutdown();
});
