# Project learnings

- Use the yt-dlp nightly channel: the stable build previously failed SoundCloud extraction after an upstream site change.
- Pass media arguments as arrays with `shell: false`; never interpolate user input into a command string.
- Keep raw yt-dlp/FFmpeg errors and signed media URLs out of Discord responses; translate known failures into useful reasons.
- With yt-dlp `--ignore-errors`, retain stderr even on exit code zero so an empty result can still be classified without exposing the raw output.
- For FFmpeg-backed voice resources, wait for both player Idle and the process result; Idle can arrive before a nonzero FFmpeg exit.
- Discord activity is global even when playback is per guild, so track active media by guild and display the most recently started remaining track.
- Truncate Discord labels by Unicode code point and escape configurable prefixes before inserting them into Markdown.
- When new global commands appear in Discord's API and Web client but not Desktop, treat it as a Desktop command-cache issue; do not redeploy or rewrite working commands blindly.
- Ogg Opus resources can be sent to Discord voice without adding a native Opus encoder dependency.
- FFmpeg `drawtext` needs a full-panel `boxw`/`boxh` plus `text_align=C+M` to center each line; centering `text_w` only centers the multiline block while leaving shorter lines left-aligned.
- On Windows, use `npm.cmd` when PowerShell execution policy blocks `npm.ps1`.
- Keep temporary media bounded and clean it in success, failure, startup, and shutdown paths.
