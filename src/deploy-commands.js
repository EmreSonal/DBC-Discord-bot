import { Client, Events, GatewayIntentBits } from 'discord.js';
import { commands } from './command.js';
import { syncApplicationCommands } from './command-deployment.js';
import { requireEnv } from './config.js';

const token = requireEnv('DISCORD_TOKEN');
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, async (readyClient) => {
  try {
    await syncApplicationCommands(readyClient, commands);
  } catch (error) {
    console.error('Could not deploy application commands:', error);
    process.exitCode = 1;
  } finally {
    readyClient.destroy();
  }
});

client.login(token).catch((error) => {
  console.error('Could not log in to Discord:', error);
  process.exitCode = 1;
});
