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
validating the tool. A local yt-dlp in `.tools/bin` updates itself to the
nightly channel at every startup; a failed update is logged and ignored.

YouTube blocks anonymous downloads from many datacenter IPs (including
PebbleHost) with "Sign in to confirm you're not a bot". Without any account,
the bot does two things about it. At startup it installs the
[bgutil PO-token provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider)
into `.tools/bgutil` and `.tools/yt-dlp-plugins` in the background (about 200 MB,
needs `tar` and npm; a failure is logged and the bot keeps running), and every
yt-dlp call uses it once it is ready. When YouTube still refuses, music
searches and queued tracks fall back to the best SoundCloud match for the same
title; direct YouTube links cannot fall back. If that is not enough, export a Netscape-format `cookies.txt` for youtube.com from a browser signed in
to a throwaway Google account, upload it as `.data/youtube-cookies.txt`, and set
`YTDLP_COOKIES=.data/youtube-cookies.txt` in `.env`. Every yt-dlp call then uses
it. Don't use your main account: YouTube may restrict accounts used this way.

Put the bot token in `.env`. To enable LLM chat, also add an OpenRouter API key
as `OPENROUTER_API_KEY`; the bot talks to the OpenRouter API
(`https://openrouter.ai/api/v1`) using Node's built-in `fetch`. The default
model is the multimodal `google/gemini-3.7-flash`; set `LLM_MODEL` or use
`/llm-model` in-server to switch. Requests default to low reasoning and a
4,096-token completion cap; `LLM_REASONING_EFFORT=low|medium|high` and
`LLM_MAX_TOKENS` can override them. In the Discord Developer Portal, enable
Message Content Intent. Invite the bot with View Channels, Send Messages, Send
Polls, Attach Files, Read Message History, Connect, and Speak permissions.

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
- `/download`, or `!download <url>` for media links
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

For public X/Twitter posts, use the original post link. If X reports an age
restriction or yt-dlp cannot find a video, the bot retries once using the post
ID and [FxTwitter's direct-media endpoint](https://docs.fxembed.com/guide/url-modifiers/direct-media/).
This works without account cookies when FxTwitter can serve the media.

## LLM chat

An administrator can select one LLM channel per server with `/ai-channel`
(optionally choose a channel) or `!ai-channel [#channel]`. Use
`/ai-channel enabled:false` or `!ai-channel off` to disable it. The selection
persists in `.data/ai-channels.json`; `AI_CHANNEL_STORE_PATH` can override that
location.

In that channel, @-mention the bot to talk to it. It answers questions,
understands attached images, video, audio, text files, and PDFs when the active
model advertises those input modalities, searches the web with
DuckDuckGo, and exposes server capabilities as natural-language tools: play
music, create a GIF (via the ffmpeg gif/caption pipeline), download media
(through the SSRF guard proxy), and create polls. Slash and prefix commands
continue to work normally.

Memory is durable and recency-weighted under `.data/llm/<guildId>/`. Every new
message in the configured channel is appended to a channel NDJSON archive, not
only @-mentions, and copied into the archive/profile of every involved user.
Profiles are keyed by stable Discord user ID and keep current and former display
names/usernames. Untagged name references can therefore load and update multiple
relevant profiles. Per-user and channel working windows periodically fold older
text into summaries; the append-only archives are not truncated, and explicitly
changed preferences replace stale facts. Attachment bytes are kept in a bounded
local pending batch (2 MiB trigger, 16 MiB hard cap), described in one
multimodal request after the size/age threshold, and then wiped. Direct images
remain capped at 10 MiB; videos may download up to 64 MiB and are transcoded to
a maximum 12 MiB MP4 with their audio preserved before being sent to the model.
`/llm-ingest [#channel]` can rebuild up to 10,000 historical messages per run, still bounded
by time and attachment-byte limits (administrator only). `/llm-model list` and
`/llm-model set <slug>` switch models at runtime
(validated against OpenRouter's model registry; administrator only).

Set `OPENROUTER_BASE_URL` (default `https://openrouter.ai/api/v1`) and
`LLM_MODEL` (default `google/gemini-3.7-flash`) in `.env` only if you need
different values. To force Gemini 3.7 Flash through Google's less-expensive
interactive endpoint first, set
`OPENROUTER_PROVIDER_ONLY=google-vertex/global,google-ai-studio` and
`OPENROUTER_ALLOW_FALLBACKS=true`. Requests prefer regular Vertex and can use
regular AI Studio only when Vertex is unavailable. The further-discounted
`google-vertex/global/flex` tier has higher latency and lower availability, so
it is not recommended for interactive Discord chat.

YouTube audio is downloaded lazily into a 10-file runtime cache. SoundCloud is
streamed without a disk cache. Public tracks and playlists are supported; each
playlist request is limited to 25 entries. The setup script installs yt-dlp's
nightly build because it carries current extractor fixes. If YouTube accepts
metadata but returns HTTP 403 during the full `bestaudio` download, the cache
automatically retries once through the `mweb` muxed-audio fallback.

On Windows, the YouTube cache defaults to
`%TEMP%\death-by-bot\youtube`—normally
`C:\Users\<username>\AppData\Local\Temp\death-by-bot\youtube`.
