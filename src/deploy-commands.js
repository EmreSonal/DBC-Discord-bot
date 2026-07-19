import { Client, Events, GatewayIntentBits } from 'discord.js';
import { commands } from './command.js';
import { requireEnv } from './config.js';

const token = requireEnv('DISCORD_TOKEN');
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, async (readyClient) => {
  try {
    console.log('Registering global commands...');
    await readyClient.application.commands.set(commands.map((command) => command.toJSON()));
    console.log('Commands registered.');
  } catch (error) {
    console.error('Could not register the slash command:', error);
    process.exitCode = 1;
  } finally {
    readyClient.destroy();
  }
});

client.login(token).catch((error) => {
  console.error('Could not log in to Discord:', error);
  process.exitCode = 1;
});
