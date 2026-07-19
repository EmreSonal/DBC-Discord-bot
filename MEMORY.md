# Project memory

- The bot is an ECMAScript-module Node.js project targeting Node 24.17 or newer.
- Runtime dependencies are intentionally limited to `discord.js` and `@discordjs/voice`.
- Command behavior should stay consistent between slash commands and the guild-configurable text prefix.
- Guild prefixes default to `!` and persist in `.data/prefixes.json`; `/prefix` and its text form require Administrator.
- Music search returns five provider-specific YouTube or SoundCloud choices and only the requester can select one.
- `MusicManager` emits per-guild track start/end events; the runtime uses them to show the most recently started active track in the bot activity.
- Playback failures are translated into safe provider reasons for the requesting text channel.
- The install link must request both `bot` and `applications.commands` with permission bitfield `3247104`.
- Message Content Intent is required for text commands and reply-based GIF captioning.
- `npm run setup` installs validated yt-dlp, FFmpeg, and FFprobe binaries under `.tools/bin`.
- YouTube audio uses a bot-wide 10-track LRU cache at `%TEMP%\death-by-bot\youtube`; startup and shutdown clear it.
- SoundCloud playback streams directly through FFmpeg instead of entering the YouTube cache.
- Caption inputs must be Discord-hosted GIF/MP4 media, at most 10 MiB, 20 seconds, and 16 megapixels.
- Caption panel text is centered line-by-line, including multiline captions with uneven line lengths.
- Standard tests run with `npm test`; real FFmpeg tests use `RUN_MEDIA_TESTS=1`, and network media tests use `RUN_LIVE_MEDIA_TESTS=1`.
