import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ActivityType,
  ChannelType,
  Client,
  escapeMarkdown,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
} from 'discord.js';
import { AiChannelStore } from './ai-config.js';
import { DiscordAssistant } from './assistant.js';
import {
  CaptionError,
  CaptionQueue,
  CaptionService,
  handleCaptionInteraction,
  handleCaptionMessage,
  resolveCaptionSource,
} from './caption.js';
import {
  commands,
  formatCommandHelp,
  parsePrefixCommand,
} from './command.js';
import { syncApplicationCommands } from './command-deployment.js';
import { paths, requireEnv } from './config.js';
import {
  DownloadError,
  DownloadService,
  downloadSummary,
  handleDownloadInteraction,
  handleDownloadMessage,
} from './download.js';
import {
  GifError,
  GifService,
  handleGifInteraction,
  handleGifMessage,
} from './gif.js';
import { MediaError, parseUrls } from './media.js';
import { MusicError, MusicManager } from './music.js';
import {
  NVIDIA_DEFAULT_FALLBACK_MODEL,
  NVIDIA_DEFAULT_MODEL,
  NVIDIA_DEFAULT_URL,
  NvidiaClient,
} from './nvidia.js';
import { PrefixStore } from './prefix.js';
import { handlePollInteraction, PollError } from './poll.js';
import { ensureToolExecutables, validateTools } from './process.js';
import {
  handleSpeechBubbleInteraction,
  handleSpeechBubbleMessage,
  SpeechBubbleError,
  SpeechBubbleService,
} from './speech-bubble.js';

const token = requireEnv('DISCORD_TOKEN');
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});
const activeTracks = new Map();
const pendingSearches = new Map();
const prefixes = new PrefixStore();
const aiChannels = new AiChannelStore();
const configuredNvidiaKey = process.env.NVIDIA_API_KEY?.trim();
const nvidia = new NvidiaClient({
  apiKey:
    configuredNvidiaKey && configuredNvidiaKey !== 'your_nvidia_api_key'
      ? configuredNvidiaKey
      : '',
  model: process.env.NVIDIA_MODEL?.trim() || NVIDIA_DEFAULT_MODEL,
  fallbackModel:
    process.env.NVIDIA_FALLBACK_MODEL?.trim() ||
    NVIDIA_DEFAULT_FALLBACK_MODEL,
  url: process.env.NVIDIA_API_URL?.trim() || NVIDIA_DEFAULT_URL,
  onFallback: ({ from, to }) => {
    console.warn(`AI model ${from} unavailable; using ${to}.`);
  },
});
const music = new MusicManager({
  ytDlpPath: paths.ytDlp,
  ffmpegPath: paths.ffmpeg,
  onTrackStart: ({ guildId, track }) => {
    activeTracks.delete(guildId);
    activeTracks.set(guildId, track);
    refreshActivity();
  },
  onTrackEnd: ({ guildId, track }) => {
    const current = activeTracks.get(guildId);
    if (current?.id === track.id && current.source === track.source) {
      activeTracks.delete(guildId);
      refreshActivity();
    }
  },
});
const mediaQueue = new CaptionQueue();
const captions = new CaptionService({
  ffmpegPath: paths.ffmpeg,
  ffprobePath: paths.ffprobe,
  fontPath: paths.font,
  queue: mediaQueue,
});
const speechBubbles = new SpeechBubbleService({
  ffmpegPath: paths.ffmpeg,
  ffprobePath: paths.ffprobe,
  queue: mediaQueue,
});
const downloads = new DownloadService({
  ytDlpPath: paths.ytDlp,
  ffmpegPath: paths.ffmpeg,
});
const gifs = new GifService({
  ffmpegPath: paths.ffmpeg,
  ffprobePath: paths.ffprobe,
  ytDlpPath: paths.ytDlp,
});
const assistant = new DiscordAssistant({
  nvidia,
  executeAction: executeAiAction,
  onError: (error) => logUnexpected('AI response failed', error),
});

client.once(Events.ClientReady, async (readyClient) => {
  try {
    await syncApplicationCommands(readyClient, commands);
  } catch (error) {
    console.error(
      'Could not update application commands; continuing startup:',
      error,
    );
  }
  console.log(`Ready as ${readyClient.user.tag}.`);
  refreshActivity();
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isStringSelectMenu()) {
    if (interaction.customId.startsWith('music-search:')) {
      await handleSearchSelection(interaction).catch((error) => {
        console.error('Search interaction failed:', error);
      });
    }
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  await handleSlashCommand(interaction);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild || !message.member) return;

  const prefix = prefixes.get(message.guild.id);
  const command = parsePrefixCommand(message.content, prefix);
  if (command) {
    if (!command.definition) {
      await message.reply({
        content: `Unknown command. Use ${inline(prefix)}help.`,
        allowedMentions: { repliedUser: false },
      }).catch(() => {});
      return;
    }

    try {
      await handlePrefixCommand(message, command, prefix);
    } catch (error) {
      logUnexpected('Prefix command failed', error);
      await message.reply({
        content: userError(error),
        allowedMentions: { repliedUser: false },
      }).catch(() => {});
    }
    return;
  }

  if (aiChannels.get(message.guild.id) !== message.channel.id) return;
  await assistant.handle(message).catch((error) => {
    logUnexpected('AI message failed', error);
  });
  if (aiChannels.get(message.guild.id) !== message.channel.id) {
    assistant.clear(message.channel.id);
  }
});

async function handleSlashCommand(interaction) {
  try {
    switch (interaction.commandName) {
      case 'play': {
        await interaction.deferReply();
        const result = await enqueueFrom(
          interaction,
          interaction.options.getString('query', true),
          interaction.options.getString('source') || 'youtube',
        );
        await respond(interaction, addedText(result));
        break;
      }
      case 'search':
        await interaction.deferReply();
        await startSearch({
          query: interaction.options.getString('query', true),
          source: interaction.options.getString('provider', true),
          userId: interaction.user.id,
          send: (payload) => interaction.editReply(payload),
        });
        break;
      case 'queue':
        await respond(interaction, formatQueue(music.getQueue(interaction.guildId)));
        break;
      case 'skip': {
        const track = await music.skip(interaction.guildId, interaction.member);
        await respond(interaction, `Skipped **${trackName(track)}**.`);
        break;
      }
      case 'stop': {
        const result = await music.stop(interaction.guildId, interaction.member);
        await respond(interaction, stoppedText(result));
        break;
      }
      case 'leave':
        await music.leave(interaction.guildId, interaction.member);
        await respond(interaction, 'Left the voice channel.');
        break;
      case 'caption':
        if (!interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles)) {
          throw new CommandError('I need Attach Files permission to caption images.');
        }
        await handleCaptionInteraction(interaction, captions, {
          onError: (error) => logUnexpected('Caption command failed', error),
        });
        break;
      case 'speechbubble':
        if (!interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles)) {
          throw new CommandError('I need Attach Files permission to create GIFs.');
        }
        await handleSpeechBubbleInteraction(interaction, speechBubbles, {
          onError: (error) => logUnexpected('Speech-bubble command failed', error),
        });
        break;
      case 'download':
        if (!interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles)) {
          throw new CommandError('I need Attach Files permission to download media.');
        }
        await handleDownloadInteraction(interaction, downloads, {
          onError: (error) => logUnexpected('Download command failed', error),
        });
        break;
      case 'gif':
        if (!interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles)) {
          throw new CommandError('I need Attach Files permission to create GIFs.');
        }
        await handleGifInteraction(interaction, gifs, {
          onError: (error) => logUnexpected('GIF command failed', error),
        });
        break;
      case 'poll':
        await handlePollInteraction(interaction);
        break;
      case 'prefix': {
        requireAdministrator(interaction.memberPermissions);
        const prefix = interaction.options.getString('prefix', true);
        await setPrefix(interaction.guildId, prefix);
        await respond(
          interaction,
          `Prefix changed to ${inline(prefix)}. Try ${inline(prefix)}help.`,
          true,
        );
        break;
      }
      case 'ai-channel': {
        requireAdministrator(interaction.memberPermissions);
        if (interaction.options.getBoolean('enabled') === false) {
          await disableAiChannel(interaction.guildId);
          await respond(interaction, 'AI chat disabled for this server.', true);
          break;
        }
        const channel =
          interaction.options.getChannel('channel') || interaction.channel;
        await enableAiChannel(interaction.guild, channel);
        await respond(interaction, aiChannelEnabledText(channel.id), true);
        break;
      }
      case 'ping':
        await slashPing(interaction);
        break;
      case 'help':
        await sendHelp(interaction.user, prefixes.get(interaction.guildId));
        await respond(interaction, 'I sent the command list to your DMs.', true);
        break;
    }
  } catch (error) {
    logUnexpected('Slash command failed', error);
    await respond(interaction, userError(error), true).catch(() => {});
  }
}

async function handlePrefixCommand(message, command, prefix) {
  switch (command.name) {
    case 'play': {
      const request = providerQuery(command.argumentText);
      const result = await enqueueFrom(message, request.query, request.source);
      await reply(message, addedText(result));
      break;
    }
    case 'search': {
      const request = providerQuery(command.argumentText);
      await startSearch({
        ...request,
        userId: message.author.id,
        send: (payload) => message.reply(payload),
      });
      break;
    }
    case 'queue':
      await reply(message, formatQueue(music.getQueue(message.guild.id)));
      break;
    case 'skip': {
      const track = await music.skip(message.guild.id, message.member);
      await reply(message, `Skipped **${trackName(track)}**.`);
      break;
    }
    case 'stop':
      await reply(
        message,
        stoppedText(await music.stop(message.guild.id, message.member)),
      );
      break;
    case 'leave':
      await music.leave(message.guild.id, message.member);
      await reply(message, 'Left the voice channel.');
      break;
    case 'caption':
      requireAttachFiles(message);
      await handleCaptionMessage(message, captions, {
        prefix: `${prefix}caption`,
        onError: (error) => logUnexpected('Caption command failed', error),
      });
      break;
    case 'speechbubble':
      requireAttachFiles(message);
      await handleSpeechBubbleMessage(message, speechBubbles, {
        onError: (error) => logUnexpected('Speech-bubble command failed', error),
      });
      break;
    case 'download':
      requireAttachFiles(message);
      await handleDownloadMessage(message, downloads, {
        prefix: `${prefix}download`,
        onError: (error) => logUnexpected('Download command failed', error),
      });
      break;
    case 'gif':
      requireAttachFiles(message);
      await handleGifMessage(message, gifs, {
        prefix: `${prefix}gif`,
        onError: (error) => logUnexpected('GIF command failed', error),
      });
      break;
    case 'prefix':
      requireAdministrator(message.member.permissions);
      await setPrefix(message.guild.id, command.argumentText);
      await reply(
        message,
        `Prefix changed to ${inline(command.argumentText)}. Try ${inline(command.argumentText)}help.`,
      );
      break;
    case 'ai-channel': {
      requireAdministrator(message.member.permissions);
      if (command.argumentText.toLowerCase() === 'off') {
        await disableAiChannel(message.guild.id);
        await reply(message, 'AI chat disabled for this server.');
        break;
      }
      const channel = await prefixAiChannel(message, command.argumentText);
      await enableAiChannel(message.guild, channel);
      await reply(message, aiChannelEnabledText(channel.id));
      break;
    }
    case 'ping':
      await messagePing(message);
      break;
    case 'help':
      await sendHelp(message.author, prefix);
      await reply(message, 'I sent the command list to your DMs.');
      break;
  }
}

async function executeAiAction({ name, arguments: args }, message, { signal } = {}) {
  try {
    requireActiveAiAction(signal);
    switch (name) {
      case 'play_music': {
        const result = await enqueueFrom(
          message,
          aiQuery(args.query),
          aiProvider(args.provider),
          signal,
        );
        return { ok: true, message: addedText(result) };
      }
      case 'search_music':
        await startSearch({
          query: aiQuery(args.query),
          source: aiProvider(args.provider),
          userId: message.author.id,
          send: (payload) => message.reply(payload),
          signal,
        });
        return { ok: true, message: 'Posted five music choices.' };
      case 'show_queue':
        return {
          ok: true,
          message: formatQueue(music.getQueue(message.guild.id)),
        };
      case 'skip_track': {
        const track = await music.skip(message.guild.id, message.member);
        return { ok: true, message: `Skipped ${plainTitle(track.title)}.` };
      }
      case 'stop_playback':
        return {
          ok: true,
          message: stoppedText(await music.stop(message.guild.id, message.member)),
        };
      case 'leave_voice':
        await music.leave(message.guild.id, message.member);
        return { ok: true, message: 'Left the voice channel.' };
      case 'caption_gif': {
        requireAttachFiles(message);
        const source = await resolveCaptionSource(message);
        const result = await captions.caption(source, args.text, { signal });
        requireActiveAiAction(signal);
        await message.reply({
          content: 'Captioned.',
          files: [{ attachment: result.buffer, name: result.name }],
          allowedMentions: { parse: [], repliedUser: false },
        });
        return { ok: true, message: 'Posted the captioned GIF.' };
      }
      case 'speech_bubble_gif': {
        requireAttachFiles(message);
        const source = await resolveCaptionSource(message);
        const result = await speechBubbles.create(source, { signal });
        requireActiveAiAction(signal);
        await message.reply({
          content: 'Speech-bubble GIF created.',
          files: [{ attachment: result.buffer, name: result.name }],
          allowedMentions: { parse: [], repliedUser: false },
        });
        return { ok: true, message: 'Posted the speech-bubble GIF.' };
      }
      case 'download_media': {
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
      }
      case 'convert_to_gif': {
        requireAttachFiles(message);
        const url = String(args.url || '').trim();
        const source = url ? { url } : await resolveCaptionSource(message);
        const result = await gifs.convert(source, { signal });
        requireActiveAiAction(signal);
        await message.reply({
          content: 'Converted.',
          files: [{ attachment: result.buffer, name: result.name }],
          allowedMentions: { parse: [], repliedUser: false },
        });
        return { ok: true, message: 'Posted the converted GIF.' };
      }
      case 'check_latency':
        return {
          ok: true,
          message: `Gateway latency: ${gatewayPing()} ms.`,
        };
      case 'send_help':
        await sendHelp(message.author, prefixes.get(message.guild.id));
        return { ok: true, message: 'Sent the command list by DM.' };
      case 'change_prefix': {
        requireAdministrator(message.member.permissions);
        await setPrefix(message.guild.id, args.prefix);
        return {
          ok: true,
          message: `Prefix changed to ${String(args.prefix)}.`,
        };
      }
      case 'configure_ai_channel': {
        requireAdministrator(message.member.permissions);
        if (args.enabled === false) {
          await disableAiChannel(message.guild.id, false);
          return { ok: true, message: 'AI chat disabled for this server.' };
        }
        const channelId = String(args.channel_id || '').trim();
        if (channelId && !/^\d+$/u.test(channelId)) {
          throw new CommandError('Choose a valid server channel.');
        }
        const channel = channelId
          ? message.guild.channels.cache.get(channelId) ||
            (await message.guild.channels.fetch(channelId).catch(() => null))
          : message.channel;
        if (!channel) throw new CommandError('I could not find that channel.');
        await enableAiChannel(message.guild, channel, false);
        return { ok: true, message: aiChannelEnabledText(channel.id) };
      }
      default:
        return { ok: false, error: 'That Discord action is unavailable.' };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    logUnexpected(`AI ${name} action failed`, error);
    return { ok: false, error: userError(error) };
  }
}

async function enqueueFrom(origin, query, source, signal) {
  const voiceChannel = requireVoice(origin);
  return music.enqueue({
    guild: origin.guild,
    voiceChannel,
    textChannel: origin.channel,
    query,
    source,
    signal,
  });
}

async function startSearch({ query, source, userId, send, signal }) {
  requireActiveAiAction(signal);
  const results = await music.search(query, source, { signal });
  requireActiveAiAction(signal);
  const customId = `music-search:${randomUUID()}`;
  const menu = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(`Choose a ${providerName(source)} result`)
    .addOptions(
      results.map((track, index) => ({
        label: [...plainTitle(track.title)].slice(0, 100).join(''),
        description: `${formatDuration(track.duration)} · ${providerName(track.source)}`,
        value: String(index),
      })),
    );
  const prompt = await send({
    content: `Choose one of the top ${results.length} ${providerName(source)} results:`,
    components: [new ActionRowBuilder().addComponents(menu)],
    allowedMentions: { parse: [] },
  });
  if (signal?.aborted) {
    if (typeof prompt.delete === 'function') {
      await prompt.delete().catch(() => {});
    }
    requireActiveAiAction(signal);
  }
  const timeout = setTimeout(async () => {
    if (!pendingSearches.delete(customId)) return;
    await prompt.edit({
      content: 'Search expired. Run the command again.',
      components: [],
    }).catch(() => {});
  }, 60_000);
  timeout.unref?.();
  pendingSearches.set(customId, { prompt, results, timeout, userId });
}

async function handleSearchSelection(interaction) {
  const pending = pendingSearches.get(interaction.customId);
  if (!pending) {
    await interaction.reply({
      content: 'That search expired. Run it again.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (interaction.user.id !== pending.userId) {
    await interaction.reply({
      content: 'Only the person who searched can choose this result.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const track = pending.results[Number(interaction.values[0])];
  pendingSearches.delete(interaction.customId);
  clearTimeout(pending.timeout);
  await interaction.deferUpdate();

  try {
    if (!track) throw new CommandError('That search result is invalid.');
    const result = await enqueueFrom(interaction, track.url, track.source);
    await interaction.editReply({
      content: `${addedText(result)} Selected **${trackName(track)}**.`,
      components: [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logUnexpected('Search selection failed', error);
    await interaction.editReply({
      content: userError(error),
      components: [],
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }
}

function requireVoice(origin) {
  const voiceChannel = origin.member?.voice?.channel;
  if (!voiceChannel) {
    throw new MusicError('VOICE_REQUIRED', 'Join a voice channel first.');
  }
  const me = origin.guild?.members?.me;
  const permissions = me && voiceChannel.permissionsFor(me);
  if (
    !permissions?.has(PermissionFlagsBits.Connect) ||
    !permissions.has(PermissionFlagsBits.Speak)
  ) {
    throw new MusicError(
      'VOICE_PERMISSIONS',
      'I need Connect and Speak permissions in your voice channel.',
    );
  }
  return voiceChannel;
}

function requireActiveAiAction(signal) {
  if (signal?.aborted) {
    throw new CommandError('The AI action was cancelled.');
  }
}

function requireAttachFiles(message) {
  const me = message.guild.members.me;
  if (!me || !message.channel.permissionsFor(me)?.has(PermissionFlagsBits.AttachFiles)) {
    throw new CommandError('I need Attach Files permission to create image results.');
  }
}

function requireAdministrator(permissions) {
  if (!permissions?.has(PermissionFlagsBits.Administrator)) {
    throw new CommandError('Only a server administrator can do that.');
  }
}

async function prefixAiChannel(message, argumentText) {
  if (!argumentText) return message.channel;
  const match = argumentText.match(/^<#(\d+)>$/u);
  if (!match) {
    throw new CommandError('Use this command with a channel mention or `off`.');
  }
  const channel =
    message.guild.channels.cache.get(match[1]) ||
    (await message.guild.channels.fetch(match[1]).catch(() => null));
  if (!channel) throw new CommandError('I could not find that channel.');
  return channel;
}

async function enableAiChannel(guild, channel, clearPrevious = true) {
  validateAiChannel(guild, channel);
  const previous = aiChannels.get(guild.id);
  await aiChannels.set(guild.id, channel.id);
  if (clearPrevious && previous && previous !== channel.id) {
    assistant.clear(previous);
  }
}

async function disableAiChannel(guildId, clearPrevious = true) {
  const previous = aiChannels.get(guildId);
  await aiChannels.clear(guildId);
  if (clearPrevious && previous) assistant.clear(previous);
}

function validateAiChannel(guild, channel) {
  if (
    !channel ||
    channel.guildId !== guild.id ||
    ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)
  ) {
    throw new CommandError('Choose a server text or announcement channel.');
  }
  const permissions = guild.members.me && channel.permissionsFor(guild.members.me);
  if (
    !permissions?.has(PermissionFlagsBits.ViewChannel) ||
    !permissions.has(PermissionFlagsBits.SendMessages) ||
    !permissions.has(PermissionFlagsBits.ReadMessageHistory)
  ) {
    throw new CommandError(
      'I need View Channel, Send Messages, and Read Message History there.',
    );
  }
}

function aiChannelEnabledText(channelId) {
  const setup = nvidia.enabled
    ? ''
    : ' Check `NVIDIA_API_KEY` and the HTTPS `NVIDIA_API_URL`, then restart.';
  return (
    `AI chat enabled in <#${channelId}>. Every non-command message, replied-to ` +
    `text, supported Discord image URL, and recent text context there is sent to ` +
    `NVIDIA; web queries go to DuckDuckGo.${setup}`
  );
}

async function setPrefix(guildId, prefix) {
  try {
    await prefixes.set(guildId, prefix);
  } catch (error) {
    if (error instanceof TypeError) throw new CommandError(error.message);
    throw error;
  }
}

function aiQuery(value) {
  const query = String(value || '').trim();
  if (!query) throw new CommandError('A music query is required.');
  if ([...query].length > 500) {
    throw new CommandError('Music queries cannot exceed 500 characters.');
  }
  return query;
}

function aiProvider(value) {
  const source = String(value || 'youtube').toLowerCase();
  if (!['youtube', 'soundcloud'].includes(source)) {
    throw new CommandError('Choose YouTube or SoundCloud.');
  }
  return source;
}

function providerQuery(text) {
  const match = text.match(/^(youtube|soundcloud)\s+([\s\S]+)$/iu);
  if (!match) {
    throw new CommandError('Use: <youtube|soundcloud> <query>.');
  }
  return { source: match[1].toLowerCase(), query: match[2].trim() };
}

async function slashPing(interaction) {
  const started = Date.now();
  await interaction.reply('Pinging…');
  await interaction.editReply(
    `Gateway: **${gatewayPing()} ms** · Round trip: **${Date.now() - started} ms**`,
  );
}

async function messagePing(message) {
  const started = Date.now();
  const sent = await reply(message, 'Pinging…');
  await sent.edit({
    content: `Gateway: **${gatewayPing()} ms** · Round trip: **${Date.now() - started} ms**`,
    allowedMentions: { parse: [] },
  });
}

async function sendHelp(user, prefix) {
  try {
    await user.send({
      content: `**death-by-bot commands**\nCurrent prefix: ${inline(prefix)}\n\n${formatCommandHelp(prefix)}`,
      allowedMentions: { parse: [] },
    });
  } catch {
    throw new CommandError(
      'I could not DM you. Enable direct messages for this server and try again.',
    );
  }
}

function refreshActivity() {
  if (!client.user) return;
  const track = [...activeTracks.values()].at(-1);
  client.user.setActivity(
    track ? [...plainTitle(track.title)].slice(0, 128).join('') : null,
    { type: ActivityType.Listening },
  );
}

function trackName(track) {
  return escapeMarkdown(plainTitle(track?.title)).slice(0, 150);
}

function plainTitle(title) {
  return String(title || 'Unknown track').replace(/\s+/gu, ' ').trim();
}

function formatQueue({ current, upcoming }) {
  if (!current && upcoming.length === 0) return 'The queue is empty.';
  const lines = current ? [`Now: **${trackName(current)}**`] : [];
  lines.push(
    ...upcoming.slice(0, 10).map((track, index) => `${index + 1}. ${trackName(track)}`),
  );
  if (upcoming.length > 10) lines.push(`…and ${upcoming.length - 10} more.`);
  return lines.join('\n');
}

function addedText(result) {
  const count = result.added.length;
  return `Added ${count} track${count === 1 ? '' : 's'} to the queue.`;
}

function stoppedText(result) {
  return `Stopped playback and cleared ${result.cleared} queued track${
    result.cleared === 1 ? '' : 's'
  }.`;
}

function providerName(source) {
  return source === 'youtube' ? 'YouTube' : 'SoundCloud';
}

function formatDuration(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0));
  const minutes = Math.floor(value / 60);
  return `${minutes}:${String(value % 60).padStart(2, '0')}`;
}

function gatewayPing() {
  return Math.max(0, Math.round(Number(client.ws.ping) || 0));
}

function inline(value) {
  return escapeMarkdown(String(value));
}

function userError(error) {
  if (
    error instanceof MusicError ||
    error instanceof CaptionError ||
    error instanceof SpeechBubbleError ||
    error instanceof PollError ||
    error instanceof DownloadError ||
    error instanceof GifError ||
    error instanceof MediaError ||
    error instanceof CommandError
  ) {
    return error.message;
  }
  return 'The command failed. Check the bot log for details.';
}

function logUnexpected(label, error) {
  if (
    !(error instanceof MusicError) &&
    !(error instanceof CommandError) &&
    !(error instanceof CaptionError) &&
    !(error instanceof SpeechBubbleError) &&
    !(error instanceof PollError) &&
    !(error instanceof DownloadError) &&
    !(error instanceof GifError) &&
    !(error instanceof MediaError)
  ) {
    console.error(`${label}:`, error);
  }
}

function respond(interaction, content, ephemeral = false) {
  const payload = {
    content,
    allowedMentions: { parse: [] },
    ...(ephemeral && !interaction.deferred ? { flags: MessageFlags.Ephemeral } : {}),
  };
  return interaction.deferred || interaction.replied
    ? interaction.editReply(payload)
    : interaction.reply(payload);
}

function reply(message, content) {
  return message.reply({
    content,
    allowedMentions: { repliedUser: false },
  });
}

class CommandError extends Error {}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const pending of pendingSearches.values()) clearTimeout(pending.timeout);
  pendingSearches.clear();
  assistant.clearAll();
  await music.shutdown();
  client.destroy();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown().finally(() => process.exit());
  });
}

try {
  await ensureToolExecutables(paths);
  const versions = await validateTools(paths);
  await Promise.all([music.init(), prefixes.load(), aiChannels.load()]);
  console.log(`Media tools: yt-dlp ${versions.ytDlp}; ${versions.ffmpeg}`);
  console.log(
    `AI: ${
      nvidia.enabled
        ? `${nvidia.model} (fallback ${nvidia.fallbackModel})`
        : 'disabled (check NVIDIA configuration)'
    }.`,
  );
  await client.login(token);
} catch (error) {
  await shutdown().catch(() => {});
  console.error(`Startup failed: ${error.message}`);
  process.exitCode = 1;
}
