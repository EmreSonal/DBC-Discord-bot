import { InteractionContextType, SlashCommandBuilder } from 'discord.js';

const guildCommand = (name, description) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setContexts(InteractionContextType.Guild);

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
  guildCommand('queue', 'Show the current music queue.'),
  guildCommand('skip', 'Skip the current track.'),
  guildCommand('stop', 'Stop playback and clear the queue.'),
  guildCommand('leave', 'Clear the queue and leave voice.'),
  guildCommand('caption', 'Add a caption above an animated GIF.')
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
        .setDescription('Animated GIF to caption.')
        .setRequired(true),
    ),
];
