import * as discordVoice from '@discordjs/voice';
import { runProcess, spawnProcess, stopProcess } from './process.js';
import { YouTubeCache } from './youtube-cache.js';

const PLAYLIST_LIMIT = 25;
const SEARCH_LIMIT = 5;
const SEARCH_CANDIDATE_LIMIT = 15;
const QUEUE_LIMIT = 100;
const MAX_DURATION = 2 * 60 * 60;

export class MusicError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MusicError';
    this.code = code;
  }
}

function requireActiveRequest(signal) {
  if (signal?.aborted) {
    throw new MusicError('CANCELLED', 'The music request was cancelled.');
  }
}

async function waitForRequest(promise, signal) {
  if (!signal) return promise;
  requireActiveRequest(signal);
  let cancel;
  const cancelled = new Promise((_resolve, reject) => {
    cancel = () =>
      reject(new MusicError('CANCELLED', 'The music request was cancelled.'));
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function querySource(query, preferred = 'youtube') {
  const value = query?.trim();
  if (!value) throw new MusicError('INVALID_QUERY', 'Enter a URL or search terms.');

  if (/^https?:\/\//i.test(value)) {
    let host;
    try {
      host = new URL(value).hostname.toLowerCase();
    } catch {
      throw new MusicError('INVALID_QUERY', 'The media URL is invalid.');
    }

    if (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      return { source: 'youtube', target: value, isUrl: true };
    }
    if (host === 'snd.sc' || host === 'soundcloud.com' || host.endsWith('.soundcloud.com')) {
      return { source: 'soundcloud', target: value, isUrl: true };
    }
    throw new MusicError('UNSUPPORTED_SOURCE', 'Only YouTube and SoundCloud URLs are supported.');
  }

  if (!['youtube', 'soundcloud'].includes(preferred)) {
    throw new MusicError('UNSUPPORTED_SOURCE', 'The search source is invalid.');
  }

  return {
    source: preferred,
    target: `${preferred === 'youtube' ? 'ytsearch1' : 'scsearch1'}:${value}`,
    isUrl: false,
  };
}

export async function resolveTracks(
  query,
  {
    source = 'youtube',
    ytDlpPath = 'yt-dlp',
    run = runProcess,
    signal,
  } = {},
) {
  requireActiveRequest(signal);
  const request = querySource(query, source);
  return requestTracks(request, {
    limit: PLAYLIST_LIMIT,
    ytDlpPath,
    run,
    signal,
  });
}

export async function searchTracks(
  query,
  {
    source = 'youtube',
    ytDlpPath = 'yt-dlp',
    run = runProcess,
    signal,
  } = {},
) {
  requireActiveRequest(signal);
  const value = query?.trim();
  if (!value) throw new MusicError('INVALID_QUERY', 'Enter search terms.');
  if (/^https?:\/\//i.test(value)) {
    throw new MusicError('INVALID_QUERY', 'Search accepts terms, not a URL.');
  }
  if (!['youtube', 'soundcloud'].includes(source)) {
    throw new MusicError('UNSUPPORTED_SOURCE', 'The search source is invalid.');
  }

  return requestTracks(
    {
      source,
      target: `${source === 'youtube' ? 'ytsearch' : 'scsearch'}${SEARCH_CANDIDATE_LIMIT}:${value}`,
      flat: true,
    },
    {
      limit: SEARCH_LIMIT,
      entryLimit: SEARCH_CANDIDATE_LIMIT,
      ytDlpPath,
      run,
      signal,
    },
  );
}

async function requestTracks(
  request,
  { limit, entryLimit = limit, ytDlpPath, run, signal },
) {
  let stdout;
  let stderr = '';
  try {
    ({ stdout, stderr = '' } = await run(
      ytDlpPath,
      [
        '--ignore-config',
        '--ignore-errors',
        '--no-warnings',
        '--no-progress',
        '--js-runtimes',
        'node',
        '--skip-download',
        ...(request.flat ? ['--flat-playlist'] : []),
        '--playlist-end',
        String(entryLimit),
        '--dump-single-json',
        '--',
        request.target,
      ],
      { timeoutMs: 60_000, maxBuffer: 4 * 1024 * 1024, signal },
    ));
  } catch (error) {
    requireActiveRequest(signal);
    throw providerRequestError(error, request.source, 'resolve');
  }
  requireActiveRequest(signal);

  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    const providerError = specificProviderRequestError(stderr, request.source, 'resolve');
    if (providerError) throw providerError;
    throw new MusicError('RESOLVE_FAILED', 'The media provider returned invalid metadata.');
  }

  const entries = Array.isArray(data.entries)
    ? data.entries.slice(0, entryLimit)
    : [data];
  const tracks = [];
  let firstError;

  for (const entry of entries) {
    try {
      const track = normalizeTrack(entry, request.source);
      if (!tracks.some((item) => item.source === track.source && item.id === track.id)) {
        tracks.push(track);
      }
    } catch (error) {
      firstError ??= error;
      if (!Array.isArray(data.entries)) throw error;
    }
  }

  if (!tracks.length) {
    const providerError = specificProviderRequestError(stderr, request.source, 'resolve');
    if (providerError) throw providerError;
    throw firstError ?? new MusicError('NOT_FOUND', 'No playable tracks were found.');
  }
  return tracks.slice(0, limit);
}

export async function resolveSoundCloudStream(
  track,
  { ytDlpPath = 'yt-dlp', run = runProcess } = {},
) {
  let stdout;
  try {
    ({ stdout } = await run(
      ytDlpPath,
      [
        '--ignore-config',
        '--no-warnings',
        '--no-progress',
        '--js-runtimes',
        'node',
        '--no-playlist',
        '--format',
        'bestaudio/best',
        '--dump-single-json',
        '--',
        track.url,
      ],
      { timeoutMs: 60_000, maxBuffer: 2 * 1024 * 1024 },
    ));
  } catch (error) {
    throw providerRequestError(error, 'soundcloud', 'refresh');
  }

  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new MusicError('RESOLVE_FAILED', 'SoundCloud returned invalid stream metadata.');
  }

  if (!/^https?:\/\//i.test(data.url ?? '')) {
    throw new MusicError('RESOLVE_FAILED', 'SoundCloud did not return an audio stream.');
  }

  const headers = Object.entries(data.http_headers ?? {})
    .filter(([name, value]) => /^[\w-]+$/.test(name) && !/[\r\n]/.test(String(value)))
    .map(([name, value]) => `${name}: ${value}`)
    .join('\r\n');

  return { url: data.url, headers };
}

export function voiceChannelId(memberOrId) {
  if (typeof memberOrId === 'string') return memberOrId;
  return memberOrId?.voice?.channelId ?? memberOrId?.voice?.channel?.id ?? memberOrId?.id ?? null;
}

export function sameVoiceChannel(session, memberOrId) {
  return Boolean(session?.channelId && session.channelId === voiceChannelId(memberOrId));
}

export class MusicManager {
  constructor({
    ytDlpPath = 'yt-dlp',
    ffmpegPath = 'ffmpeg',
    idleMs = 60_000,
    cache,
    resolve = resolveTracks,
    search = searchTracks,
    resolveSoundCloud = resolveSoundCloudStream,
    run = runProcess,
    spawn = spawnProcess,
    voice = discordVoice,
    onError,
    onTrackStart,
    onTrackEnd,
  } = {}) {
    this.ytDlpPath = ytDlpPath;
    this.ffmpegPath = ffmpegPath;
    this.idleMs = idleMs;
    this.run = run;
    this.spawn = spawn;
    this.voice = voice;
    this.resolve = resolve;
    this.resolveSearch = search;
    this.resolveSoundCloud = resolveSoundCloud;
    this.cache =
      cache ?? new YouTubeCache({ ytDlpPath, ffmpegPath, run });
    this.sessions = new Map();
    this.onError = onError ?? defaultErrorReporter;
    this.onTrackStart = onTrackStart;
    this.onTrackEnd = onTrackEnd;
  }

  init() {
    return this.cache.init();
  }

  search(query, source = 'youtube', { signal } = {}) {
    return this.resolveSearch(query, {
      source,
      ytDlpPath: this.ytDlpPath,
      run: this.run,
      signal,
    });
  }

  async enqueue({
    guild,
    voiceChannel,
    textChannel,
    query,
    source = 'youtube',
    signal,
  }) {
    requireActiveRequest(signal);
    if (!guild?.id || !voiceChannel?.id) {
      throw new MusicError('VOICE_REQUIRED', 'Join a voice channel first.');
    }

    const initialSession = this.sessions.get(guild.id);
    if (initialSession && initialSession.channelId !== voiceChannel.id) {
      throw new MusicError(
        'WRONG_VOICE_CHANNEL',
        "Join the bot's voice channel to control playback.",
      );
    }

    const resolveFrom = (from) =>
      this.resolve(query, { source: from, ytDlpPath: this.ytDlpPath, run: this.run, signal });
    // A YouTube URL has no searchable title, so only search terms fall back.
    const resolved = await resolveFrom(source).catch((error) => {
      if (source !== 'youtube' || !isBotCheck(error) || /^https?:\/\//i.test(query?.trim() ?? '')) {
        throw error;
      }
      requireActiveRequest(signal);
      return resolveFrom('soundcloud');
    });
    requireActiveRequest(signal);
    const activeSession = this.sessions.get(guild.id);
    if (activeSession && activeSession.channelId !== voiceChannel.id) {
      throw new MusicError(
        'WRONG_VOICE_CHANNEL',
        "Join the bot's voice channel to control playback.",
      );
    }
    const session = activeSession ?? this.#createSession(guild, voiceChannel.id);
    try {
      await waitForRequest(session.ready, signal);
    } catch {
      if (signal?.aborted) {
        if (!activeSession) await this.#destroySession(session);
        requireActiveRequest(signal);
      }
      await this.#destroySession(session);
      requireActiveRequest(signal);
      throw new MusicError('VOICE_CONNECTION_FAILED', 'Could not connect to the voice channel.');
    }
    if (signal?.aborted) {
      if (!activeSession) await this.#destroySession(session);
      requireActiveRequest(signal);
    }
    clearTimeout(session.idleTimer);
    session.idleTimer = null;

    const available = QUEUE_LIMIT - session.queue.length - (session.current ? 1 : 0);
    if (available <= 0) throw new MusicError('QUEUE_FULL', 'The queue is full.');
    const added = resolved.slice(0, available).map((track) => ({ ...track, textChannel }));
    session.queue.push(...added);
    void this.#playNext(session);

    return {
      added: added.map(publicTrack),
      ...this.getQueue(guild.id),
    };
  }

  getQueue(guildId) {
    const session = this.sessions.get(guildId);
    return {
      current: session?.current ? publicTrack(session.current) : null,
      upcoming: session?.queue.map(publicTrack) ?? [],
    };
  }

  skip(guildId, memberOrId) {
    const session = this.#controlledSession(guildId, memberOrId);
    if (!session.current) {
      throw new MusicError('NOTHING_PLAYING', 'Nothing is playing.');
    }

    const skipped = publicTrack(session.current);
    this.#finish(session, session.activeToken, null, true);
    return skipped;
  }

  stop(guildId, memberOrId) {
    const session = this.#controlledSession(guildId, memberOrId);
    const cleared = session.queue.length;
    session.queue.length = 0;
    const stopped = Boolean(session.current);

    if (stopped) this.#finish(session, session.activeToken, null, true);
    else this.#armIdle(session);
    return { stopped, cleared };
  }

  async leave(guildId, memberOrId) {
    const session = this.#controlledSession(guildId, memberOrId);
    await this.#destroySession(session);
    return true;
  }

  async shutdown() {
    await Promise.allSettled(
      [...this.sessions.values()].map((session) => this.#destroySession(session)),
    );
    await this.cache.close();
  }

  #controlledSession(guildId, memberOrId) {
    const session = this.sessions.get(guildId);
    if (!session) throw new MusicError('NO_SESSION', 'The bot is not in a voice channel.');
    if (!sameVoiceChannel(session, memberOrId)) {
      throw new MusicError(
        'WRONG_VOICE_CHANNEL',
        "Join the bot's voice channel to control playback.",
      );
    }
    return session;
  }

  #createSession(guild, channelId) {
    const player = this.voice.createAudioPlayer({
      behaviors: {
        noSubscriber: this.voice.NoSubscriberBehavior?.Pause,
      },
    });
    const connection = this.voice.joinVoiceChannel({
      channelId,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    const session = {
      guildId: guild.id,
      channelId,
      player,
      connection,
      queue: [],
      current: null,
      prepared: null,
      started: false,
      activeToken: 0,
      idleTimer: null,
      ready: null,
    };

    player.on('stateChange', (oldState, newState) => {
      if (
        newState.status === this.voice.AudioPlayerStatus.Idle &&
        oldState.resource?.metadata?.token
      ) {
        this.#playerIdle(session, oldState.resource.metadata.token);
      }
    });
    player.on('error', (error) => {
      this.#finish(session, error.resource?.metadata?.token ?? session.activeToken, error);
    });
    connection.subscribe(player);
    this.sessions.set(guild.id, session);
    session.ready = this.voice.entersState
      ? this.voice.entersState(connection, this.voice.VoiceConnectionStatus.Ready, 20_000)
      : Promise.resolve(connection);

    const disconnected = this.voice.VoiceConnectionStatus?.Disconnected;
    if (disconnected && connection.on && this.voice.entersState) {
      connection.on(disconnected, async () => {
        try {
          await Promise.race([
            this.voice.entersState(
              connection,
              this.voice.VoiceConnectionStatus.Signalling,
              5_000,
            ),
            this.voice.entersState(
              connection,
              this.voice.VoiceConnectionStatus.Connecting,
              5_000,
            ),
          ]);
        } catch {
          await this.#destroySession(session).catch(() => {});
        }
      });
    }

    const destroyed = this.voice.VoiceConnectionStatus?.Destroyed;
    if (destroyed && connection.on) {
      connection.on(destroyed, () => {
        void this.#destroySession(session).catch(() => {});
      });
    }
    return session;
  }

  async #playNext(session) {
    if (
      this.sessions.get(session.guildId) !== session ||
      session.current ||
      !session.queue.length
    ) {
      if (!session.current && !session.queue.length) this.#armIdle(session);
      return;
    }

    clearTimeout(session.idleTimer);
    session.idleTimer = null;
    const track = session.queue.shift();
    const token = ++session.activeToken;
    session.current = track;

    try {
      const prepared =
        track.source === 'youtube'
          ? await this.#prepareYouTube(track, token).catch((error) =>
              this.#soundCloudFallback(session, track, token, error),
            )
          : await this.#prepareSoundCloud(session, track, token);

      if (
        this.sessions.get(session.guildId) !== session ||
        session.activeToken !== token ||
        session.current !== track
      ) {
        await cleanupPrepared(prepared);
        return;
      }

      session.prepared = prepared;
      session.player.play(prepared.resource);
      session.started = true;
      this.#notify(this.onTrackStart, {
        guildId: session.guildId,
        track: publicTrack(track),
      });
    } catch (error) {
      if (session.activeToken === token) this.#finish(session, token, error);
    }
  }

  async #prepareYouTube(track, token) {
    const lease = await this.cache.acquire(track);
    const stream = lease.stream();
    try {
      return {
        lease,
        stream,
        resource: this.voice.createAudioResource(stream, {
          inputType: this.voice.StreamType.OggOpus,
          metadata: { token },
        }),
      };
    } catch (error) {
      await closeStream(stream);
      await lease.release();
      throw error;
    }
  }

  // YouTube refuses some hosts with a bot check; play SoundCloud's best match
  // for the same title instead of skipping the track.
  async #soundCloudFallback(session, track, token, error) {
    if (!isBotCheck(error)) throw error;
    const [match] = await this.resolve(track.title, {
      source: 'soundcloud',
      ytDlpPath: this.ytDlpPath,
      run: this.run,
    });
    track.textChannel
      ?.send({
        content: `YouTube blocked **${safeTitle(track.title)}**, so I'm playing **${safeTitle(match.title)}** from SoundCloud instead.`,
        allowedMentions: { parse: [] },
      })
      .catch(() => {});
    return this.#prepareSoundCloud(session, match, token);
  }

  async #prepareSoundCloud(session, track, token) {
    const input = await this.resolveSoundCloud(track, {
      ytDlpPath: this.ytDlpPath,
      run: this.run,
    });
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      ...(input.headers ? ['-headers', `${input.headers}\r\n`] : []),
      '-i',
      input.url,
      '-map',
      '0:a:0',
      '-vn',
      '-ac',
      '2',
      '-ar',
      '48000',
      '-c:a',
      'libopus',
      '-f',
      'opus',
      'pipe:1',
    ];
    const child = this.spawn(this.ffmpegPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let resource;
    try {
      resource = this.voice.createAudioResource(child.stdout, {
        inputType: this.voice.StreamType.OggOpus,
        metadata: { token },
      });
    } catch (error) {
      stopProcess(child);
      throw error;
    }
    const prepared = {
      child,
      cancelled: false,
      stderr: '',
      exitCode: child.exitCode ?? null,
      playerIdle: false,
      resource,
    };

    child.stderr?.on('data', (chunk) => {
      if (prepared.stderr.length < 64 * 1024) {
        prepared.stderr += chunk.toString('utf8').slice(0, 64 * 1024 - prepared.stderr.length);
      }
    });
    child.once('error', (error) => {
      prepared.exitCode = -1;
      if (!prepared.cancelled) this.#finish(session, token, error, true);
    });
    child.once('close', (code) => {
      prepared.exitCode = code;
      if (prepared.cancelled) return;
      if (code !== 0) {
        this.#finish(
          session,
          token,
          new Error(prepared.stderr.trim() || `FFmpeg exited with code ${code}.`),
          true,
        );
      } else if (prepared.playerIdle) {
        this.#finish(session, token);
      }
    });
    return prepared;
  }

  #playerIdle(session, token) {
    if (!token || session.activeToken !== token || !session.current) return;
    const prepared = session.prepared;
    if (prepared?.child && prepared.exitCode === null) {
      prepared.playerIdle = true;
      return;
    }
    this.#finish(session, token);
  }

  #finish(session, token, error, stopPlayer = false) {
    if (!token || session.activeToken !== token || !session.current) return;

    const track = session.current;
    const prepared = session.prepared;
    const started = session.started;
    session.current = null;
    session.prepared = null;
    session.started = false;
    session.activeToken += 1;
    if (stopPlayer) session.player.stop(true);
    void cleanupPrepared(prepared).catch(() => {});
    if (error) void this.#report(error, track);
    if (started) {
      this.#notify(this.onTrackEnd, {
        guildId: session.guildId,
        track: publicTrack(track),
        reason: error ? playbackFailureReason(error) : null,
      });
    }
    queueMicrotask(() => void this.#playNext(session));
  }

  #armIdle(session) {
    if (session.idleTimer || this.sessions.get(session.guildId) !== session) return;
    session.idleTimer = setTimeout(() => {
      void this.#destroySession(session).catch(() => {});
    }, this.idleMs);
    session.idleTimer.unref?.();
  }

  async #destroySession(session) {
    if (this.sessions.get(session.guildId) !== session) return;
    this.sessions.delete(session.guildId);
    clearTimeout(session.idleTimer);
    session.queue.length = 0;
    session.activeToken += 1;
    const track = session.current;
    const started = session.started;
    session.current = null;
    session.started = false;
    session.player.stop(true);
    const cleanup = cleanupPrepared(session.prepared);
    session.prepared = null;
    if (session.connection.state?.status !== this.voice.VoiceConnectionStatus?.Destroyed) {
      session.connection.destroy();
    }
    if (started) {
      this.#notify(this.onTrackEnd, {
        guildId: session.guildId,
        track: publicTrack(track),
        reason: null,
      });
    }
    await cleanup;
  }

  async #report(error, track) {
    try {
      await this.onError(error, publicTrack(track), track.textChannel);
    } catch {
      // Reporting must not stop the queue.
    }
  }

  #notify(callback, event) {
    if (!callback) return;
    Promise.resolve().then(() => callback(event)).catch(() => {});
  }
}

function normalizeTrack(entry, source) {
  if (!entry || entry._type === 'url_transparent' && !entry.id) {
    throw new MusicError('UNAVAILABLE', 'A playlist entry is unavailable.');
  }
  if (entry.is_live || ['is_live', 'is_upcoming'].includes(entry.live_status)) {
    throw new MusicError('LIVE_UNSUPPORTED', 'Live and upcoming media are not supported.');
  }
  if (entry.availability === 'needs_auth') {
    throw new MusicError('AUTH_REQUIRED', 'The media provider requires sign-in.');
  }
  if (['premium_only', 'subscriber_only'].includes(entry.availability)) {
    throw new MusicError('SUBSCRIPTION_REQUIRED', 'The media requires a subscription.');
  }
  if (entry.availability === 'private') {
    throw new MusicError('PRIVATE', 'The media is private.');
  }
  if (entry.availability && !['public', 'unlisted'].includes(entry.availability)) {
    throw new MusicError('UNAVAILABLE', 'The media is unavailable.');
  }

  const duration = Number(entry.duration);
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_DURATION) {
    throw new MusicError('DURATION_UNSUPPORTED', 'Tracks must be no longer than two hours.');
  }

  const id = String(entry.id ?? '');
  const url =
    entry.webpage_url ??
    entry.original_url ??
    (/^https?:\/\//i.test(entry.url ?? '') ? entry.url : null) ??
    (source === 'youtube' && id ? `https://www.youtube.com/watch?v=${id}` : null);
  if (!id || !/^https?:\/\//i.test(url ?? '')) {
    throw new MusicError('UNAVAILABLE', 'The media URL is unavailable.');
  }

  return {
    id,
    title: String(entry.title || 'Untitled').slice(0, 200),
    duration,
    url,
    source,
    thumbnail: entry.thumbnail ?? null,
  };
}

function publicTrack(track) {
  return {
    id: track.id,
    title: track.title,
    duration: track.duration,
    url: track.url,
    source: track.source,
    thumbnail: track.thumbnail ?? null,
  };
}

async function cleanupPrepared(prepared) {
  if (!prepared) return;
  prepared.cancelled = true;
  stopProcess(prepared.child);
  await closeStream(prepared.stream);
  await prepared.lease?.release();
}

function closeStream(stream) {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once('close', resolve);
    if (!stream.destroyed) stream.destroy();
  });
}

async function defaultErrorReporter(error, track, channel) {
  const reason = playbackFailureReason(error);
  console.error(`Playback failed (${track.source}): ${reason}`);
  await channel?.send({
    content: `Could not play **${safeTitle(track.title)}**: ${reason}. Skipping it.`,
    allowedMentions: { parse: [] },
  });
}

export function playbackFailureReason(error) {
  const known = {
    AGE_RESTRICTED: 'age-restricted media requires sign-in',
    AUTH_REQUIRED: 'the provider requires sign-in or bot verification',
    RATE_LIMITED: 'the provider rate limit was reached',
    FORBIDDEN: 'the provider denied access (HTTP 403)',
    PRIVATE: 'the media is private',
    COPYRIGHT_RESTRICTED: 'the media is unavailable due to copyright restrictions',
    SUBSCRIPTION_REQUIRED: 'the media requires a subscription or membership',
    UNAVAILABLE: 'the media is unavailable or removed',
    REGION_RESTRICTED: 'the media is blocked in this region',
    PROVIDER_TIMEOUT: 'the provider timed out',
  };
  if (error instanceof MusicError && known[error.code]) return known[error.code];
  return classifyProviderFailure(error).reason;
}

function isBotCheck(error) {
  const code = error instanceof MusicError ? error.code : classifyProviderFailure(error).code;
  return code === 'AUTH_REQUIRED';
}

function providerRequestError(error, source, action) {
  const failure = classifyProviderFailure(error);
  const provider = source === 'youtube' ? 'YouTube' : 'SoundCloud';
  return new MusicError(
    failure.code,
    `Could not ${action} ${provider} media: ${failure.reason}.`,
  );
}

function specificProviderRequestError(stderr, source, action) {
  if (!stderr?.trim()) return null;
  const error = providerRequestError(new Error(stderr), source, action);
  return error.code === 'RESOLVE_FAILED' ? null : error;
}

function classifyProviderFailure(error) {
  const text = [
    error?.message,
    error?.stderr,
    error?.cause?.message,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  if (/age.?restrict|confirm your age|inappropriate for some users/.test(text)) {
    return {
      code: 'AGE_RESTRICTED',
      reason: 'age-restricted media requires sign-in',
    };
  }
  if (/too many requests|rate.?limit|http error 429|\b429\b/.test(text)) {
    return {
      code: 'RATE_LIMITED',
      reason: 'the provider rate limit was reached',
    };
  }
  if (
    /not (?:made .* )?available in your country|geo.?restrict|region.?restrict|blocked in (?:your|this) (?:country|region)/.test(
      text,
    )
  ) {
    return {
      code: 'REGION_RESTRICTED',
      reason: 'the media is blocked in this region',
    };
  }
  if (
    /sign in|log ?in|login required|cookies? required|confirm you.?re not a bot|authentication required|\b401 unauthorized\b/.test(
      text,
    )
  ) {
    return {
      code: 'AUTH_REQUIRED',
      reason: 'the provider requires sign-in or bot verification',
    };
  }
  if (/http error 403|\b403 forbidden\b|access forbidden|forbidden/.test(text)) {
    return {
      code: 'FORBIDDEN',
      reason: 'the provider denied access (HTTP 403)',
    };
  }
  if (/copyright/.test(text)) {
    return {
      code: 'COPYRIGHT_RESTRICTED',
      reason: 'the media is unavailable due to copyright restrictions',
    };
  }
  if (/private (?:video|track)|(?:video|track) is private/.test(text)) {
    return {
      code: 'PRIVATE',
      reason: 'the media is private',
    };
  }
  if (/members?.?only|premium.?only|subscription required|requires? a subscription/.test(text)) {
    return {
      code: 'SUBSCRIPTION_REQUIRED',
      reason: 'the media requires a subscription or membership',
    };
  }
  if (/unavailable|removed by|has been removed|account.*terminated/.test(text)) {
    return {
      code: 'UNAVAILABLE',
      reason: 'the media is unavailable or removed',
    };
  }
  if (/timed out|timeout/.test(text)) {
    return {
      code: 'PROVIDER_TIMEOUT',
      reason: 'the provider timed out',
    };
  }
  return {
    code: 'RESOLVE_FAILED',
    reason: 'the provider could not deliver the audio',
  };
}

function safeTitle(title) {
  return String(title)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
    .replace(/([\\`*_[\]~>|])/g, '\\$1');
}
