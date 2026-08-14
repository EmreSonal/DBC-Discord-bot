# death-by-bot

A small Discord music, image caption, and polling bot.

## Setup

Requires Node.js 24.7 or newer. The bundled automatic media-tool installer
requires Windows x64; Linux setup is described below.

```powershell
npm.cmd install
npm.cmd run setup
Copy-Item .env.example .env
```

On Linux, install `yt-dlp`, `ffmpeg`, and `ffprobe` with the system package
manager instead of running `npm run setup`. The bot automatically finds common
DejaVu Sans, Liberation Sans, and Noto Sans bold-font installations. Otherwise,
set `FONT_PATH` to the absolute path of an installed bold TTF/OTF file; on
Debian/Ubuntu, install `fonts-dejavu-core` and use
`/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf`. Startup rejects a
missing font instead of letting FFmpeg silently substitute a regular font.
Tool discovery uses `yt-dlp.exe` on Windows and `yt-dlp` on Linux;
`YTDLP_PATH` can override either location. When a local Linux media tool was
uploaded without executable permission, startup repairs that permission before
validating the tool.

Put the bot token in `.env`. To enable AI chat, also add an NVIDIA hosted API
key as `NVIDIA_API_KEY`; [Kimi K2.6 on NVIDIA Build](https://build.nvidia.com/moonshotai/kimi-k2.6?nim=hosted)
is preferred. If NVIDIA cannot route Kimi for the account, the bot automatically
uses [Mistral Small 4](https://build.nvidia.com/mistralai/mistral-small-4-119b-2603),
which supports the same chat, coding, image, and tool-calling workflow. In the
Discord Developer Portal, enable Message Content Intent. Invite the bot with
View Channels, Send Messages, Send Polls, Attach Files, Read Message History,
Connect, and Speak permissions.

[Invite death-by-bot](https://discord.com/oauth2/authorize?client_id=1528389493340635166&scope=bot%20applications.commands&permissions=562949956668416)

Use the complete link above. A bare `authorize?client_id=...` link relies on the
Developer Portal defaults and will not add the bot unless **Installation →
Default Install Settings → Guild Install** includes both `bot` and
`applications.commands` with permission value `562949956668416`. Existing bot
roles must also be granted **Send Polls** in the server or channel permissions.

```powershell
npm.cmd start
```

Every startup attempts to replace the global command list and remove
guild-scoped commands left behind by older projects that used the same Discord
application. A Discord registration failure is logged without stopping the bot;
the previously registered commands remain available. `npm.cmd run deploy`
remains available as a strict one-shot manual sync.

After setup, you can also double-click `run.bat` to start the bot.

## Commands

Most commands have a slash and text form. The text prefix defaults to `!` and
is stored per server in `.data/prefixes.json`. Poll creation is slash-only.

- `/play`, `!play <youtube|soundcloud> <query>`
- `/search`, `!search <youtube|soundcloud> <query>`
- `/queue`, `/skip`, `/stop`, `/leave` and their `!` forms
- `/caption`, or `!caption <text>` with a PNG, JPEG, WebP, GIF, or MP4 attachment/reply
- `/speechbubble`, or `!speechbubble` with a PNG, JPEG, WebP, GIF, or MP4 attachment/reply
- `/poll` with a question, 2–10 options, optional duration, and optional multi-select
- `/prefix`, `/ai-channel`, `/ping`, `/help` and their `!` forms

`/search` and `!search` return five results for the requester to choose from.
`/poll` creates a native Discord poll and defaults to 24 hours and one choice
per voter. Both the member creating it and the bot need **Send Polls**
permission in that channel.
Static caption inputs are converted to GIF output after the caption is added.
Speech-bubble output is always a GIF: a wide bubble and downward tail are cut
out of the top as real transparency, while animated inputs remain animated.
The prefix and AI-channel commands require Administrator permission. `/help`
and `!help` DM the full command list.

## AI chat

An administrator can select one AI channel per server with `/ai-channel`
(optionally choose a channel) or `!ai-channel [#channel]`. Use
`/ai-channel enabled:false` or `!ai-channel off` to disable it. The selection
persists in `.data/ai-channels.json`; `AI_CHANNEL_STORE_PATH` can override that
location.

In that channel, the AI assistant can answer questions, understand supported
attached images, search the web, format code with Discord Markdown, and perform
the shared slash/text bot commands from natural-language requests.
Administrator checks still apply to prefix and AI-channel changes. It replies
selectively, so ordinary conversation not directed at the bot may receive no
response. Slash and prefix commands continue to work normally.

Every eligible non-command message, replied-to text, supported Discord-hosted
JPEG/PNG/WebP URL, and recent in-memory text history in that channel is sent to
NVIDIA so the model can decide whether to reply. Web-search queries are sent to
DuckDuckGo. Set `NVIDIA_MODEL` or `NVIDIA_API_URL` only for a different
compatible hosted endpoint. `NVIDIA_FALLBACK_MODEL` controls the automatic
404 fallback; `NVIDIA_API_URL` must use HTTPS.

YouTube audio is downloaded lazily into a 10-file runtime cache. SoundCloud is
streamed without a disk cache. Public tracks and playlists are supported; each
playlist request is limited to 25 entries. The setup script installs yt-dlp's
nightly build because it carries current extractor fixes.

On Windows, the YouTube cache defaults to
`%TEMP%\death-by-bot\youtube`—normally
`C:\Users\<username>\AppData\Local\Temp\death-by-bot\youtube`.
