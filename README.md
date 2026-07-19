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

```powershell
npm.cmd run deploy
npm.cmd start
```

## Commands

- `/play query:<URL or search> [source]`
- `/queue`, `/skip`, `/stop`, `/leave`
- `/caption text:<caption> gif:<attachment>`
- Reply to a GIF with `!caption <text>`

YouTube audio is downloaded lazily into a 10-file runtime cache. SoundCloud is
streamed without a disk cache. Public tracks and playlists are supported; each
playlist request is limited to 25 entries. The setup script installs yt-dlp's
nightly build because it carries current extractor fixes.

On Windows, the YouTube cache defaults to
`%TEMP%\death-by-bot\youtube`—normally
`C:\Users\<username>\AppData\Local\Temp\death-by-bot\youtube`.
