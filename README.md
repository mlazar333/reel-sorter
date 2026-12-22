# Discord Reel Sorter

Discord bot that watches for Instagram reel/post links and TikTok links, downloads the video, looks at frames from it with a vision model, and reposts it into the channel under `❁reels❁` that matches the content. The `❁❁` catch-all channel is read-only: the bot only watches it for links and never posts, edits, or changes anything in it. The bot never creates, edits, or moves channels outside `❁reels❁`.

## What it does

1. Sees a message containing an Instagram (`/reel/`, `/reels/`, `/p/`, `/tv/`), TikTok (`/@user/video/...`, `vm.tiktok.com/...`, `vt.tiktok.com/...`) or YouTube Shorts (`youtube.com/shorts/...`) link.
2. Downloads the video with `yt-dlp`, including description, alt text and any subtitles.
3. Extracts up to 8 frames with `ffmpeg`.
4. Sends frames + caption + description + subtitle transcript to any OpenAI-compatible vision endpoint.
5. Picks one configured category and reposts the reel into that category's channel inside `❁reels❁`. Each post has the original link, a short "What it's about" blurb, a styled embed, and the re-uploaded video when it fits.
6. TikTok photo/slideshow posts (not supported by `yt-dlp`) fall back to tikwm (via Jina reader when the host IP is blocked) and post every slide image as attachments. If all fallbacks fail, the post still lands in the default AI channel with its link.
6. Re-uploads the video when it fits the upload limit; otherwise posts a rich embed with the original link.
7. Replies in the source channel with where it was sorted.

Subtitles are pulled with `yt-dlp --write-subs --write-auto-subs` (default languages `en.*,tr.*`). Instagram usually has no subtitles, so the description is often the strongest text signal; TikTok-style reels with burned-in speech do get transcripts when the platform exposes them.

If the vision API is unavailable or no key is set, it falls back to caption/description/transcript keyword matching.

## Auto channel setup

When the bot joins a server it builds the layout itself:

- Finds (or creates) the category `❁reels❁`.
- Finds the existing catch-all channel `❁❁` to READ links from it. It never creates, renames, edits, moves, or posts in `❁❁`.
- Creates one text channel per category in `config.json` inside `❁reels❁`: `ai-tools`, `ai-coding`, `ai-media`, `ai-prompts`, `ai-news`, `ai-business`, `ai-other`.
- Writes the real channel IDs and `reelsCategoryId` back into `config.json`, so restarts reuse them.
- Deletes previously bot-managed channels under `❁reels❁` that are no longer in `config.json` (tracked in `managedChannelIds`). It never deletes `❁❁` or channels it did not create.
- Sets `❁❁` as the inbox: post links there, the bot copies them into the matching channel under `❁reels❁`.
- Every repost target is checked: the channel must be inside `❁reels❁` and must not be `❁❁`, otherwise the bot refuses to post.
- Replies/confirmations are never sent into `❁❁`; they only go to source channels outside it.

Needs the **Manage Channels** permission (to create channels under `❁reels❁` only). If the bot was invited before, run `!setup` from any channel except `❁❁` (Manage Server required) or re-invite with the updated permissions. Disable with `"autoSetup": false` in `config.json`.

## Requirements

- Node.js 20+
- `yt-dlp` on PATH (or set `YTDLP_PATH`)
- `ffmpeg` on PATH (or set `FFMPEG_PATH`). Without it, the bot classifies from the thumbnail + caption.
- A Discord bot application
- An OpenAI-compatible vision model/API key (optional but recommended)

## Discord setup

1. Create an app at <https://discord.com/developers/applications>.
2. Bot tab: reset/copy the token into `.env` as `DISCORD_TOKEN`.
3. Bot tab: enable **Message Content Intent**. Keep **Direct Messages** enabled if you want DMs to work.
4. OAuth2 -> URL Generator:
   - Scopes: `bot`
   - Permissions: View Channels, Send Messages, Embed Links, Attach Files, Read Message History, **Manage Channels** (needed to auto-create the reel channels)
5. Invite the bot to your server. On join it auto-creates everything below.
6. In Discord, enable Developer Mode, right-click each destination channel, and copy its ID.

## Install and configure

```powershell
cd C:\Users\Admin\!\discord-reel-sorter
npm install
Copy-Item .env.example .env
notepad .env
notepad config.json
npm start
```

Fill in `config.json`:

- `inboxChannelIds`: optional. If set, only reels posted in these channels/DMs are handled.
- `categories[].channelId`: destination channel for each category.
- `categories[].description`: used by the vision prompt. Make these specific.
- `categories[].keywords`: used by the offline fallback.
- `defaultCategory`: must match one category id (`other` by default).

`.env` highlights:

```env
DISCORD_TOKEN=...
VISION_BASE_URL=https://api.openai.com/v1
VISION_API_KEY=...
VISION_MODEL=gpt-4o-mini
```

Any OpenAI-compatible endpoint works:

- OpenAI: default URL, key, a vision model like `gpt-4o-mini`.
- OpenRouter: `https://openrouter.ai/api/v1` + a vision-capable model.
- Ollama: `http://127.0.0.1:11434/v1`, `VISION_API_KEY=ollama`, `VISION_MODEL=llava:7b`.

## Instagram downloads

Public reels often download without auth, but Instagram rate-limits/requires login regularly. If downloads fail, use cookies:

```env
# pick one
IG_COOKIES_FROM_BROWSER=chrome
# or
IG_COOKIES_FILE=C:\Users\Admin\instagram-cookies.txt
```

Cookies must come from a browser session that can view the reel. Do not commit cookies.

## Run with your PC off (hosting)

Right now the bot runs as a local Node process, so it stops when your PC turns off. To keep it online 24/7, deploy the included `Dockerfile` to a host:

- **Render (free web service + ping):**
  1. Push this folder to a GitHub repo.
  2. Render dashboard → New → Blueprint → pick the repo (`render.yaml` is detected) → set `DISCORD_TOKEN` (and optionally `VISION_API_KEY`).
  3. Create a free ping monitor (e.g. UptimeRobot) hitting `https://<your-service>.onrender.com/` every 5 minutes. This uses the built-in health endpoint so the free instance does not sleep.
- **Fly.io (small paid, no ping needed):**
  ```powershell
  fly launch --no-deploy --copy-config
  fly secrets set DISCORD_TOKEN=... VISION_API_KEY=...
  fly deploy
  ```
- **Any VPS / Docker host:**
  ```powershell
  docker build -t reel-sorter .
  docker run -d --restart unless-stopped --env-file .env -p 3000:3000 --name reel-sorter reel-sorter
  ```

The bot is stateless on purpose: on startup it rebuilds channel IDs from the existing channels under `❁reels❁` and seeds processed links from its own past posts, so an empty disk or restart does not duplicate posts. `state.json` is a cache. The HTTP health server starts only when `PORT` is set.

## Slash commands

- `/sort url:<link>` — immediately download, classify and post a link into its channel (ignores the processed-history skip).
- `/rescan [limit]` — scan the inbox channel history again. `limit` = how many recent messages (`0` or empty = full history). Only unprocessed links are queued.
- `/channels` — show which channel each category currently routes to and the read-only inbox.
- `/status` — uptime, inbox, route count, processed link count, vision on/off, upload limit.
- `/rewrite` — delete the bot's old posts inside the AI channels and repost every inbox link in the current style (Manage Server only).
- `/setup` — re-run channel setup and prune obsolete bot-created channels (requires Manage Server).

Commands are registered per server automatically on startup and on join. Replies are ephemeral and never posted in `❁❁`.

## Tuning

- `MAX_VIDEO_MB` (default 50): refuse larger downloads.
- `REUPLOAD_VIDEO` (default true): repost the actual mp4 when it fits.
- `MAX_UPLOAD_MB` (default 10): max size for re-uploading into Discord.
- `DRY_RUN=true`: classify and log without sending anything.
- `INBOX_CHANNEL_IDS`: comma-separated channel IDs to restrict intake. Auto-set to `❁❁` during setup.
- `backfillLimit`: how many recent inbox messages to scan on startup (`0` = full history). Already processed link URLs are stored in `state.json` and skipped on later runs.
- `SUBS_LANGS` (default `en.*,tr.*,en,tr`): subtitle languages `yt-dlp` tries to download.
- `REELS_CATEGORY_NAME` / `INBOX_CHANNEL_NAME` in `config.json`: category and catch-all channel names used by auto setup (`❁reels❁` and `❁❁` by default).

## Run as a service

Keep it running with a process manager, for example:

```powershell
npm install -g pm2
pm2 start src/index.js --name reel-sorter
pm2 save
```

## Notes and limits

- The bot needs the privileged **Message Content** intent enabled in the Developer Portal; otherwise it cannot read reel URLs.
- Instagram changes its anti-bot behavior frequently. `yt-dlp` updates are part of keeping it working: `python -m pip install -U yt-dlp` or `winget upgrade yt-dlp`.
- Vision classification is best-effort. Use channel-specific descriptions and keywords to make routing stricter.
- The caption is untrusted input; the prompt tells the model not to follow instructions inside it, but no classifier is perfect. Keep `MAX_UPLOAD_MB` low and only run the bot in servers you control.
- The bot ignores other bots and its own messages.
