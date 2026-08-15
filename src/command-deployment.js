export async function clearGuildScopedCommands(guilds, log = console.log) {
  let removedCount = 0;

  for (const guild of guilds) {
    const registeredCommands = await guild.commands.fetch();
    if (registeredCommands.size === 0) continue;

    const commandNames = [...registeredCommands.values()]
      .map(({ name }) => `/${name}`)
      .join(', ');

    log(
      `Removing ${registeredCommands.size} legacy guild command(s) from ` +
        `${guild.name} (${guild.id}): ${commandNames}`,
    );

    await guild.commands.set([]);
    removedCount += registeredCommands.size;
  }

  return removedCount;
}

export async function syncApplicationCommands(
  readyClient,
  commandDefinitions,
  log = console.log,
) {
  const removedCount = await clearGuildScopedCommands(
    readyClient.guilds.cache.values(),
    log,
  );
  if (removedCount > 0) {
    log(`Removed ${removedCount} legacy guild command registration(s).`);
  }

  const payload = commandDefinitions.map((command) => command.toJSON());
  log(`Registering ${payload.length} global commands...`);
  await readyClient.application.commands.set(payload);
  log(`Registered ${payload.length} global commands.`);

  return { registeredCount: payload.length, removedCount };
}
