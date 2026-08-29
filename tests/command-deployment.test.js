import assert from 'node:assert/strict';
import test from 'node:test';
import { syncApplicationCommands } from '../src/command-deployment.js';

test('startup command sync clears guild registrations and replaces globals', async () => {
  const calls = [];
  const guild = {
    id: '1',
    name: 'Test guild',
    commands: {
      fetch: async () =>
        new Map([
          ['old', { name: 'old-command' }],
        ]),
      set: async (payload) => calls.push(['guild', payload]),
    },
  };
  const readyClient = {
    guilds: { cache: new Map([[guild.id, guild]]) },
    application: {
      commands: {
        set: async (payload) => calls.push(['global', payload]),
      },
    },
  };
  const definitions = [
    { toJSON: () => ({ name: 'ping', description: 'Ping.' }) },
    { toJSON: () => ({ name: 'help', description: 'Help.' }) },
  ];
  const logs = [];

  const result = await syncApplicationCommands(
    readyClient,
    definitions,
    (message) => logs.push(message),
  );

  assert.deepEqual(result, { registeredCount: 2, removedCount: 1 });
  assert.deepEqual(calls, [
    ['guild', []],
    [
      'global',
      [
        { name: 'ping', description: 'Ping.' },
        { name: 'help', description: 'Help.' },
      ],
    ],
  ]);
  assert.match(logs.join('\n'), /Registered 2 global commands/u);
});
