import { Client, Events, GatewayIntentBits } from 'discord.js';
import { requireEnv } from './config.js';

const token = requireEnv('DISCORD_TOKEN');
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Ready! Logged in as ${readyClient.user.tag}.`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'test') {
    return;
  }

  try {
    await interaction.reply('Test');
  } catch (error) {
    console.error('Could not reply to /test:', error);
  }
});

client.login(token).catch((error) => {
  console.error('Could not log in to Discord:', error);
  process.exitCode = 1;
});
