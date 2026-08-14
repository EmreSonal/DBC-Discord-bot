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

const pollCommand = guildCommand('poll', 'Create a poll with up to 10 options.')
  .setDefaultMemberPermissions(PermissionFlagsBits.SendPolls)
  .addStringOption((option) =>
    option
      .setName('question')
      .setDescription('Question to ask.')
      .setMinLength(1)
      .setMaxLength(300)
      .setRequired(true),
  );

for (let index = 1; index <= 10; index += 1) {
  pollCommand.addStringOption((option) =>
    option
      .setName(`option-${index}`)
      .setDescription(`Poll option ${index}.`)
      .setMinLength(1)
      .setMaxLength(55)
      .setRequired(index <= 2),
  );
}

pollCommand
  .addIntegerOption((option) =>
    option
      .setName('duration')
      .setDescription('Voting duration. Defaults to 24 hours.')
      .addChoices(
        { name: '1 hour', value: 1 },
        { name: '6 hours', value: 6 },
        { name: '12 hours', value: 12 },
        { name: '1 day', value: 24 },
        { name: '3 days', value: 72 },
        { name: '1 week', value: 168 },
        { name: '2 weeks', value: 336 },
        { name: '32 days', value: 768 },
      ),
  )
  .addBooleanOption((option) =>
    option
      .setName('multiple')
      .setDescription('Allow voters to select multiple options.'),
  );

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
  guildCommand('speechbubble', 'Cut a transparent speech bubble into an image or GIF.')
    .addAttachmentOption((option) =>
      option
        .setName('image')
        .setDescription('Image, GIF, or MP4 to turn into a speech-bubble GIF.')
        .setRequired(true),
    ),
  guildCommand('download', 'Download and post media from one or more URLs.')
    .addStringOption((option) =>
      option
        .setName('urls')
        .setDescription('One or more space/newline-separated media URLs (max 10).')
        .setMaxLength(1500)
        .setRequired(true),
    ),
  guildCommand('gif', 'Convert an attached image/video or a URL into a GIF.')
    .addAttachmentOption((option) =>
      option
        .setName('media')
        .setDescription('Image, GIF, or MP4 to convert.')
        .setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName('url')
        .setDescription('URL of media to convert.')
        .setRequired(false),
    ),
  pollCommand,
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
  guildCommand('llm-model', 'List or set the OpenRouter model for LLM chat.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((subcommand) =>
      subcommand
        .setName('list')
        .setDescription('List available OpenRouter chat models.'),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('set')
        .setDescription('Set the model used for LLM chat.')
        .addStringOption((option) =>
          option
            .setName('slug')
            .setDescription('Model slug, e.g. google/gemini-3.7-flash.')
            .setMaxLength(200)
            .setRequired(true),
        ),
    ),
  guildCommand('llm-ingest', 'Rebuild LLM memory from channel history.')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Channel to ingest. Defaults to the current channel.')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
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
    name: 'speechbubble',
    usage: '+ image/GIF attachment or reply',
    description: 'Cut a transparent speech bubble into an image or animated GIF.',
  },
  {
    name: 'download',
    usage: '<urls>',
    description: 'Download and post media from one or more URLs.',
  },
  {
    name: 'gif',
    usage: '<url> or attachment',
    description: 'Convert an attached image/video or a URL into a GIF.',
  },
  {
    name: 'poll',
    usage: '<question> <2–10 options> [duration] [multiple]',
    description: 'Create a native Discord poll. Slash command only.',
    slashOnly: true,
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
  {
    name: 'llm-model',
    usage: '<list|set <slug>>',
    description: 'List or set the OpenRouter model. Administrators only.',
    administratorOnly: true,
    slashOnly: true,
  },
  {
    name: 'llm-ingest',
    usage: '[#channel]',
    description: 'Rebuild LLM memory from channel history. Administrators only.',
    administratorOnly: true,
    slashOnly: true,
  },
  { name: 'ping', usage: '', description: 'Show bot and Discord API latency.' },
  { name: 'help', usage: '', description: 'DM this command list to you.' },
]);

const helpByName = new Map(
  commandHelp
    .filter(({ slashOnly }) => !slashOnly)
    .map((entry) => [entry.name, entry]),
);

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
    .map(({ name, usage, description, slashOnly }) => {
      const suffix = usage ? ` ${usage}` : '';
      const invocation = slashOnly
        ? `/${name}${suffix}`
        : `/${name} · ${textPrefix}${name}${suffix}`;
      return `${invocation}\n${description}`;
    })
    .join('\n\n');
}
