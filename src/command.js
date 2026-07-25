import {
  ChannelType,
  escapeMarkdown,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';

const guildCommand = (name, description) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild);

const providerOption = (required = false) => (option) =>
  option
    .setName('provider')
    .setDescription('Media provider.')
    .addChoices(
      { name: 'YouTube', value: 'youtube' },
      { name: 'SoundCloud', value: 'soundcloud' },
    )
    .setRequired(required);

export const commands = [
  guildCommand('play', 'Play or queue music.')
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('YouTube or SoundCloud URL, playlist, or search.')
        .setMaxLength(500)
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName('source')
        .setDescription('Search provider when query is not a URL.')
        .addChoices(
          { name: 'YouTube', value: 'youtube' },
          { name: 'SoundCloud', value: 'soundcloud' },
        ),
    ),
  guildCommand('search', 'Search for music and choose a result.')
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('Search terms.')
        .setMaxLength(500)
        .setRequired(true),
    )
    .addStringOption(providerOption(true)),
  guildCommand('queue', 'Show the current music queue.'),
  guildCommand('skip', 'Skip the current track.'),
  guildCommand('stop', 'Stop playback and clear the queue.'),
  guildCommand('leave', 'Clear the queue and leave voice.'),
  guildCommand('caption', 'Add a caption above an image or animated GIF.')
    .addStringOption((option) =>
      option
        .setName('text')
        .setDescription('Caption text.')
        .setMaxLength(200)
        .setRequired(true),
    )
    .addAttachmentOption((option) =>
      option
        .setName('gif')
        .setDescription('Image, GIF, or MP4 GIF to caption.')
        .setRequired(true),
    ),
  guildCommand('prefix', 'Change this server’s command prefix.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((option) =>
      option
        .setName('prefix')
        .setDescription('New prefix: 1–5 non-whitespace characters.')
        .setMinLength(1)
        .setMaxLength(5)
        .setRequired(true),
    ),
  guildCommand('ai-channel', 'Configure this server’s AI chat channel.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('AI chat channel. Defaults to the current channel.')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
    )
    .addBooleanOption((option) =>
      option
        .setName('enabled')
        .setDescription('Disable AI chat when set to false.'),
    ),
  guildCommand('ping', 'Show the bot and Discord API latency.'),
  guildCommand('help', 'DM the command list to you.'),
];

export const commandHelp = Object.freeze([
  {
    name: 'play',
    usage: '<youtube|soundcloud> <query>',
    description: 'Play or queue music.',
  },
  {
    name: 'search',
    usage: '<youtube|soundcloud> <query>',
    description: 'Search for music and choose from five results.',
  },
  { name: 'queue', usage: '', description: 'Show the current music queue.' },
  { name: 'skip', usage: '', description: 'Skip the current track.' },
  { name: 'stop', usage: '', description: 'Stop playback and clear the queue.' },
  { name: 'leave', usage: '', description: 'Clear the queue and leave voice.' },
  {
    name: 'caption',
    usage: '<text> + image/GIF attachment or reply',
    description: 'Add a caption above an image or animated GIF.',
  },
  {
    name: 'prefix',
    usage: '<new-prefix>',
    description: 'Change this server’s prefix. Administrators only.',
    administratorOnly: true,
  },
  {
    name: 'ai-channel',
    usage: '[#channel|off]',
    description: 'Configure this server’s AI chat channel. Administrators only.',
    administratorOnly: true,
  },
  { name: 'ping', usage: '', description: 'Show bot and Discord API latency.' },
  { name: 'help', usage: '', description: 'DM this command list to you.' },
]);

const helpByName = new Map(commandHelp.map((entry) => [entry.name, entry]));

export function parsePrefixCommand(content, prefix = '!') {
  if (typeof content !== 'string' || !content.startsWith(prefix)) return null;

  const body = content.slice(prefix.length).trim();
  if (!body) return null;

  const match = body.match(/^(\S+)(?:\s+([\s\S]*))?$/u);
  const name = match[1].toLowerCase();
  const argumentText = match[2]?.trim() || '';

  return {
    name,
    args: argumentText ? argumentText.split(/\s+/u) : [],
    argumentText,
    definition: helpByName.get(name) || null,
  };
}

export function formatCommandHelp(prefix = '!') {
  const textPrefix = escapeMarkdown(prefix);
  return commandHelp
    .map(({ name, usage, description }) => {
      const suffix = usage ? ` ${usage}` : '';
      return `/${name} · ${textPrefix}${name}${suffix}\n${description}`;
    })
    .join('\n\n');
}
