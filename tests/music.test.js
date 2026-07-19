import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  MusicError,
  MusicManager,
  querySource,
  resolveSoundCloudStream,
  resolveTracks,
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
