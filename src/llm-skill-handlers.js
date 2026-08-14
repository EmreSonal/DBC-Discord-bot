// Skill handlers for the LLM natural-language tool registry. Kept separate from
// the Discord runtime (src/index.js) so the handler wiring can be unit-tested
// with mocked music/caption/GIF/speech-bubble/download services.
import { isAllowedDiscordUrl } from './caption.js';
import { downloadSummary } from './download.js';
import { parseUrls } from './media.js';
import { searchWeb } from './web-search.js';

// Registers every skill handler on the given SkillRegistry. All services and
// runtime helpers are injected so tests can substitute mocks; index.js passes
// the live instances.
export function registerSkillHandlers(registry, deps) {
  const {
    music,
    captions,
    gifs,
    speechBubbles,
    downloads,
    enqueueFrom,
    startSearch,
    formatQueue,
    trackName,
    stoppedText,
    addedText,
    aiQuery,
    aiProvider,
    resolveCaptionSource,
    requireActiveAiAction,
    requireAttachFiles,
    requireSendPolls,
    buildPollFromArgs,
  } = deps;

  registry.register('play_music', async (args, { message, signal }) => {
    requireActiveAiAction(signal);
    const result = await enqueueFrom(
      message,
      aiQuery(args.query),
      aiProvider(args.provider),
      signal,
    );
    return { ok: true, message: addedText(result) };
  });

  registry.register('web_search', async (args, { signal }) => {
    requireActiveAiAction(signal);
    const results = await searchWeb(args.query, { signal });
    return {
      ok: true,
      results,
      message: `Found ${results.length} result${results.length === 1 ? '' : 's'}.`,
    };
  });

  registry.register('create_gif', async (args, { message, signal }) => {
    requireAttachFiles(message);
    const text = String(args.text || '').trim();
    if (text) {
      const source = await resolveCaptionSource(message);
      const result = await captions.caption(source, text, { signal });
      requireActiveAiAction(signal);
      await message.reply({
        content: 'Captioned.',
        files: [{ attachment: result.buffer, name: result.name }],
        allowedMentions: { parse: [], repliedUser: false },
      });
      return { ok: true, message: 'Posted the captioned GIF.' };
    }
    const url = String(args.url || '').trim();
    const source = url ? { url } : await resolveCaptionSource(message);
    const result = await gifs.convert(source, { signal });
    requireActiveAiAction(signal);
    await message.reply({
      content: 'Converted.',
      files: [{ attachment: result.buffer, name: result.name }],
      allowedMentions: { parse: [], repliedUser: false },
    });
    return { ok: true, message: 'Posted the GIF.' };
  });

  registry.register('download_media', async (args, { message, signal }) => {
    requireAttachFiles(message);
    const { urls, omitted } = parseUrls(String(args.urls || ''));
    const { results, downloaded, failed } = await downloads.downloadMany(urls, {
      signal,
    });
    requireActiveAiAction(signal);
    const files = results
      .filter((result) => result.ok)
      .map((result) => ({ attachment: result.buffer, name: result.name }));
    const summary = downloadSummary(downloaded, failed, results, omitted);
    await message.reply({
      content: summary,
      files,
      allowedMentions: { parse: [], repliedUser: false },
    });
    return { ok: true, message: summary };
  });

  registry.register('create_poll', async (args, { message, signal }) => {
    requireActiveAiAction(signal);
    requireSendPolls(message);
    const poll = buildPollFromArgs(args);
    await message.channel.send({ poll, allowedMentions: { parse: [] } });
    return { ok: true, message: 'Created the poll.' };
  });

  registry.register('music_search', async (args, { message, signal }) => {
    requireActiveAiAction(signal);
    const query = aiQuery(args.query);
    const source = aiProvider(args.provider);
    await startSearch({
      query,
      source,
      userId: message.author.id,
      send: (payload) => message.reply(payload),
      signal,
    });
    return { ok: true, message: 'Posted search results for you to choose from.' };
  });

  registry.register('queue', async (args, { message, signal }) => {
    requireActiveAiAction(signal);
    return { ok: true, message: formatQueue(music.getQueue(message.guild.id)) };
  });

  registry.register('skip', async (args, { message, signal }) => {
    requireActiveAiAction(signal);
    const track = await music.skip(message.guild.id, message.member);
    return { ok: true, message: `Skipped **${trackName(track)}**.` };
  });

  registry.register('stop', async (args, { message, signal }) => {
    requireActiveAiAction(signal);
    const result = await music.stop(message.guild.id, message.member);
    return { ok: true, message: stoppedText(result) };
  });

  registry.register('leave', async (args, { message, signal }) => {
    requireActiveAiAction(signal);
    await music.leave(message.guild.id, message.member);
    return { ok: true, message: 'Left the voice channel.' };
  });

  registry.register('speechbubble', async (args, { message, signal }) => {
    requireAttachFiles(message);
    const text = String(args.text || '').trim();
    if (text) {
      const source = await resolveCaptionSource(message);
      const result = await captions.caption(source, text, { signal });
      requireActiveAiAction(signal);
      await message.reply({
        content: 'Captioned.',
        files: [{ attachment: result.buffer, name: result.name }],
        allowedMentions: { parse: [], repliedUser: false },
      });
      return { ok: true, message: 'Posted the captioned speech-bubble GIF.' };
    }
    const url = String(args.url || '').trim();
    const source = url
      ? speechBubbleSource(url)
      : await resolveCaptionSource(message);
    const result = await speechBubbles.create(source, { signal });
    requireActiveAiAction(signal);
    await message.reply({
      content: 'Speech-bubble GIF created.',
      files: [{ attachment: result.buffer, name: result.name }],
      allowedMentions: { parse: [], repliedUser: false },
    });
    return { ok: true, message: 'Posted the speech-bubble GIF.' };
  });
}

// SpeechBubbleService.create accepts only Discord-hosted media and needs a
// source type; derive one from the URL extension, mirroring create_gif's URL
// branch (which delegates type inference to the GIF service instead).
function speechBubbleSource(url) {
  const type = String(url || '')
    .toLowerCase()
    .match(/\.(gif|mp4|png|jpe?g|webp)(?:$|[?#])/i)?.[1];
  if (type && isAllowedDiscordUrl(url)) {
    return { url, type: type === 'jpeg' ? 'jpg' : type };
  }
  return { url };
}
