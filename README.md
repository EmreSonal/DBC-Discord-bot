# death-by-bot

A small Discord music and GIF caption bot.

## Setup

Requires Windows x64 and Node.js 24.17 or newer.

```powershell
npm.cmd install
npm.cmd run setup
Copy-Item .env.example .env
```

Put the bot token in `.env`. In the Discord Developer Portal, enable Message
Content Intent. Invite the bot with View Channels, Send Messages, Attach Files,
Read Message History, Connect, and Speak permissions.

[Invite death-by-bot](https://discord.com/oauth2/authorize?client_id=1528389493340635166&scope=bot%20applications.commands&permissions=3247104)

```powershell
npm.cmd run deploy
npm.cmd start
```

## Commands

Every command has a slash and text form. The text prefix defaults to `!` and is
stored per server in `.data/prefixes.json`.

- `/play`, `!play <youtube|soundcloud> <query>`
- `/search`, `!search <youtube|soundcloud> <query>`
- `/queue`, `/skip`, `/stop`, `/leave` and their `!` forms
- `/caption`, or `!caption <text>` with a GIF attachment/reply
- `/prefix`, `/ping`, `/help` and their `!` forms

`/search` and `!search` return five results for the requester to choose from.
`/prefix` and `!prefix` require Administrator permission. `/help` and `!help`
DM the full command list.

YouTube audio is downloaded lazily into a 10-file runtime cache. SoundCloud is
streamed without a disk cache. Public tracks and playlists are supported; each
playlist request is limited to 25 entries. The setup script installs yt-dlp's
nightly build because it carries current extractor fixes.

On Windows, the YouTube cache defaults to
`%TEMP%\death-by-bot\youtube`—normally
`C:\Users\<username>\AppData\Local\Temp\death-by-bot\youtube`.
