import { SlashCommandBuilder } from 'discord.js';

export const testCommand = new SlashCommandBuilder()
  .setName('test')
  .setDescription('Replies with Test.');
