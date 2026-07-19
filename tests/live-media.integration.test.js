import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import test from 'node:test';
import { paths } from '../src/config.js';
import {
  resolveSoundCloudStream,
  resolveTracks,
  searchTracks,
} from '../src/music.js';
import { YouTubeCache } from '../src/youtube-cache.js';

test(
  'live YouTube cache, provider search, and SoundCloud stream resolution',
  { skip: process.env.RUN_LIVE_MEDIA_TESTS !== '1', timeout: 180_000 },
  async (t) => {
    const cache = new YouTubeCache({
      ytDlpPath: paths.ytDlp,
      ffmpegPath: paths.ffmpeg,
    });
    t.after(() => cache.close());

    const [youtube] = await resolveTracks(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      { ytDlpPath: paths.ytDlp },
    );
    const lease = await cache.acquire(youtube);
    assert.ok((await stat(lease.path)).size > 0);
    await lease.release();

    const youtubeResults = await searchTracks('test', {
      source: 'youtube',
      ytDlpPath: paths.ytDlp,
    });
    const soundcloudResults = await searchTracks('test', {
      source: 'soundcloud',
      ytDlpPath: paths.ytDlp,
    });
    assert.equal(youtubeResults.length, 5);
    assert.equal(soundcloudResults.length, 5);

    const [soundcloud] = soundcloudResults;
    const stream = await resolveSoundCloudStream(soundcloud, {
      ytDlpPath: paths.ytDlp,
    });
    assert.match(stream.url, /^https:/);
  },
);
