import { Client, Events, GatewayIntentBits } from 'discord.js';
import { testCommand } from './command.js';
import { requireEnv } from './config.js';

const token = requireEnv('DISCORD_TOKEN');
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, async (readyClient) => {
  try {
    console.log('Registering the global /test command...');

    await readyClient.application.commands.set([testCommand.toJSON()]);

    console.log('The global /test command was registered successfully.');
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
