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
