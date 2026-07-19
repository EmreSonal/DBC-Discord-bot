import {
  Client,
  escapeMarkdown,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import {
  CaptionService,
  handleCaptionInteraction,
  handleCaptionMessage,
} from './caption.js';
import { paths, requireEnv } from './config.js';
import { MusicError, MusicManager } from './music.js';
import { validateTools } from './process.js';

const token = requireEnv('DISCORD_TOKEN');
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});
const music = new MusicManager({
  ytDlpPath: paths.ytDlp,
  ffmpegPath: paths.ffmpeg,
});
const captions = new CaptionService({
  ffmpegPath: paths.ffmpeg,
  ffprobePath: paths.ffprobe,
  fontPath: paths.font,
});

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Ready as ${readyClient.user.tag}.`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'caption') {
    if (!interaction.appPermissions?.has(PermissionFlagsBits.AttachFiles)) {
      await respond(interaction, 'I need Attach Files permission to caption GIFs.', true);
      return;
    }
    await handleCaptionInteraction(interaction, captions).catch((error) => {
      console.error('Caption command failed:', error);
    });
    return;
  }

  try {
    switch (interaction.commandName) {
      case 'play': {
        await interaction.deferReply();
        const voiceChannel = interaction.member?.voice?.channel;
        if (!voiceChannel) throw new MusicError('VOICE_REQUIRED', 'Join a voice channel first.');
        const permissions = voiceChannel.permissionsFor(interaction.guild.members.me);
        if (
          !permissions?.has(PermissionFlagsBits.Connect) ||
          !permissions.has(PermissionFlagsBits.Speak)
        ) {
          throw new MusicError(
            'VOICE_PERMISSIONS',
            'I need Connect and Speak permissions in your voice channel.',
          );
        }
        const result = await music.enqueue({
          guild: interaction.guild,
          voiceChannel,
          textChannel: interaction.channel,
          query: interaction.options.getString('query', true),
          source: interaction.options.getString('source') || 'youtube',
        });
        await respond(
          interaction,
          `Added ${result.added.length} track${
            result.added.length === 1 ? '' : 's'
          } to the queue.`,
        );
        break;
      }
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
        await respond(
          interaction,
          `Stopped playback and cleared ${result.cleared} queued track${
            result.cleared === 1 ? '' : 's'
          }.`,
        );
        break;
      }
      case 'leave':
        await music.leave(interaction.guildId, interaction.member);
        await respond(interaction, 'Left the voice channel.');
        break;
    }
  } catch (error) {
    if (!(error instanceof MusicError)) console.error('Music command failed:', error);
    await respond(interaction, userError(error), true).catch(() => {});
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  await handleCaptionMessage(message, captions).catch((error) => {
    console.error('Caption reply failed:', error);
  });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  client.destroy();
  await music.shutdown();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown().finally(() => process.exit());
  });
}

try {
  const versions = await validateTools(paths);
  await music.init();
  console.log(`Media tools: yt-dlp ${versions.ytDlp}; ${versions.ffmpeg}`);
  await client.login(token);
} catch (error) {
  await shutdown().catch(() => {});
  console.error(`Startup failed: ${error.message}`);
  process.exitCode = 1;
}

function trackName(track) {
  return escapeMarkdown(String(track?.title || 'Unknown track')).slice(0, 150);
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

function userError(error) {
  if (error instanceof MusicError) return error.message;
  return 'The command failed. Check the bot log for details.';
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
