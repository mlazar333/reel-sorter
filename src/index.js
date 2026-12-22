import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AttachmentBuilder,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionsBitField,
  SlashCommandBuilder
} from 'discord.js';
import { classifyReel } from './classify.js';
import { downloadReel, extractReelUrls, hasFfmpeg, probeTikTok, reelDiagnostics } from './reel.js';
import { ensureSetupForGuild } from './setup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const configPath = path.resolve(rootDir, process.env.CONFIG_PATH || 'config.json');
const statePath = path.resolve(rootDir, process.env.STATE_PATH || 'state.json');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
}

function loadConfig() {
  const configPath = path.resolve(rootDir, process.env.CONFIG_PATH || 'config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error(`Missing ${configPath}. Copy config.example.json to config.json first.`);
  }
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!Array.isArray(config.categories) || config.categories.length === 0) {
    throw new Error('config.json must contain a non-empty categories array.');
  }
  const ids = new Set();
  for (const category of config.categories) {
    if (!category.id || !category.channelId) {
      throw new Error('Every category needs an id and channelId.');
    }
    if (ids.has(category.id)) throw new Error(`Duplicate category id: ${category.id}`);
    ids.add(category.id);
  }
  const defaultCategory = config.defaultCategory || 'other';
  if (!ids.has(defaultCategory)) {
    throw new Error(`defaultCategory "${defaultCategory}" is not in categories.`);
  }
  config.defaultCategory = defaultCategory;
  return config;
}

function categoryMap(config) {
  return new Map(config.categories.map((category) => [category.id, category]));
}

function truncate(text, max) {
  const value = String(text || '').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

const PLATFORM_LABELS = {
  tiktok: 'TikTok',
  youtube: 'YouTube Shorts',
  instagram: 'Instagram'
};

function platformLabel(reel) {
  return PLATFORM_LABELS[reel.platform] || 'Video';
}

function cleanCaption(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/#[\p{Letter}\p{Number}_]+/gu, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeBlurb(reel, result) {
  if (reel.unavailable) return 'TikTok photo/slideshow post — slides couldn\'t be downloaded, so only the link is saved here.';
  const candidates = [];
  if (result?.source === 'vision' && result.summary) candidates.push(result.summary);
  candidates.push(cleanCaption(reel.description), cleanCaption(reel.transcript), cleanCaption(reel.title));
  for (const candidate of candidates) {
    const text = String(candidate || '').trim();
    if (text.length < 10) continue;
    if (text.length <= 200) return text;
    const cut = text.slice(0, 200);
    return `${cut.replace(/\s+\S*$/, '')}…`;
  }
  if (reel.isSlideshow) {
    const count = reel.slides?.length || 0;
    const by = reel.uploader ? ` by @${reel.uploader}` : '';
    return `TikTok photo post${by} with ${count} image${count === 1 ? '' : 's'} — slides attached below.`;
  }
  if (reel.unavailable) return 'Post could not be downloaded, so it was filed here with its link.';
  return 'No caption or subtitles available to summarize — linked as-is.';
}

function buildSourceText(reel, result) {
  const blurb = makeBlurb(reel, result);
  return `🔗 ${reel.url}\n**What it's about:** ${blurb}`;
}

function buildEmbed({ message, reel, result, category }) {
  const confidence = Number.isFinite(result.confidence)
    ? `${Math.round(result.confidence * 100)}%`
    : 'unknown';
  const caption = cleanCaption(reel.description);
  const blurb = makeBlurb(reel, result);
  const descriptionParts = [];
  if (caption && caption !== blurb) descriptionParts.push(`> ${truncate(caption, 700)}`);
  if (reel.transcript && result.source === 'vision') {
    descriptionParts.push(`-# Transcript: ${truncate(reel.transcript, 300)}`);
  }

  const embed = new EmbedBuilder()
    .setColor(Number.isInteger(category.color) ? category.color : 0x5865f2)
    .setTitle(truncate(cleanCaption(reel.title) || `${platformLabel(reel)} clip`, 240))
    .setURL(reel.url)
    .addFields(
      { name: 'Category', value: truncate(category.label || category.id, 80), inline: true },
      { name: 'Platform', value: platformLabel(reel), inline: true },
      {
        name: 'Analyzed via',
        value: result.source === 'vision' ? 'Frames + text' : 'Caption keywords',
        inline: true
      }
    )
    .setFooter({
      text: `Sent by ${message.author.username} • ${confidence} confidence`,
      iconURL: message.author.displayAvatarURL?.({ extension: 'png' })
    })
    .setTimestamp(new Date());

  if (descriptionParts.length > 0) {
    embed.setDescription(truncate(descriptionParts.join('\n\n'), 3900));
  }
  if (reel.thumbnailUrl && /^https?:\/\//i.test(reel.thumbnailUrl)) {
    embed.setThumbnail(reel.thumbnailUrl);
  }
  return embed;
}

function buildInviteUrl(client) {
  // View Channel, Send Messages, Embed Links, Attach Files, Read History, Manage Channels
  const permissions = 1024 | 2048 | 16384 | 32768 | 65536 | 16;
  return `https://discord.com/oauth2/authorize?client_id=${client.user.id}&scope=bot&permissions=${permissions}`;
}

function warnAboutConfig(config) {
  const placeholder = '000000000000000000';
  const missing = config.categories.filter((category) => category.channelId === placeholder);
  if (missing.length > 0) {
    console.warn(
      `[config] ${missing.length} categories still use the placeholder channelId. ` +
        'Set real channel IDs in config.json before expecting those routes to work.'
    );
  }
}

loadDotEnv(path.join(rootDir, '.env'));
const config = loadConfig();
warnAboutConfig(config);

const maxVideoMb = Number(process.env.MAX_VIDEO_MB || config.maxVideoMb || 50);
const maxUploadMb = Number(process.env.MAX_UPLOAD_MB || config.maxUploadMb || 10);
const reuploadVideo = String(process.env.REUPLOAD_VIDEO ?? config.reuploadVideo ?? true) !== 'false';
const replyInSource = String(process.env.REPLY_IN_SOURCE ?? config.replyInSource ?? true) !== 'false';
const dryRun = String(process.env.DRY_RUN || 'false').toLowerCase() === 'true';
let inboxChannelIds = new Set(
  (process.env.INBOX_CHANNEL_IDS || (config.inboxChannelIds || []).join(','))
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
);
let categories = categoryMap(config);

function refreshRoutes() {
  categories = categoryMap(config);
  inboxChannelIds = new Set(
    (process.env.INBOX_CHANNEL_IDS || (config.inboxChannelIds || []).join(','))
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  );
}

if (!process.env.DISCORD_TOKEN) {
  console.error('DISCORD_TOKEN is missing. Put it in .env (see .env.example).');
  process.exit(1);
}
if (!hasFfmpeg()) {
  console.warn('[startup] ffmpeg not found. Classification will fall back to thumbnails/caption keywords.');
}
if (!process.env.VISION_API_KEY) {
  console.warn('[startup] VISION_API_KEY is empty. Bot will use caption keyword fallback only.');
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages
  ],
  partials: [Partials.Channel, Partials.Message]
});

let queue = Promise.resolve();

function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

async function sendSafely(channel, payload) {
  if (dryRun) {
    console.log(`[dry-run] would send to #${channel?.name || channel?.id}: ${payload.content || payload.embeds?.[0]?.data?.title}`);
    return null;
  }
  return channel.send(payload);
}

function isInboxChannel(channelId) {
  return Boolean(channelId) && inboxChannelIds.has(channelId);
}

async function safeReply(message, payload) {
  if (isInboxChannel(message.channel.id)) {
    console.log(`[reel] inbox is read-only, skipped reply: ${String(payload.content || '').slice(0, 200)}`);
    return null;
  }
  return message.reply(payload).catch(() => null);
}

function reelsCategoryIdFor(guild) {
  if (!guild) return null;
  if (config.reelsCategoryId && guild.channels.cache.has(config.reelsCategoryId)) {
    return config.reelsCategoryId;
  }
  const name = String(config.reelsCategoryName || '❁reels❁')
    .replace(/[\uFE0E\uFE0F]/g, '')
    .toLowerCase()
    .trim();
  const found = guild.channels.cache.find(
    (channel) =>
      channel.type === ChannelType.GuildCategory &&
      String(channel.name || '')
        .replace(/[\uFE0E\uFE0F]/g, '')
        .toLowerCase()
        .trim() === name
  );
  return found?.id || null;
}

function assertTargetAllowed(target, guild) {
  if (isInboxChannel(target.id)) {
    throw new Error('refusing to post into the read-only catch-all links channel');
  }
  const categoryId = reelsCategoryIdFor(guild);
  if (!categoryId) {
    throw new Error('category ❁reels❁ not found; refusing to post outside it');
  }
  if (target.parentId !== categoryId) {
    throw new Error(`channel #${target.name || target.id} is not inside category ❁reels❁; refusing to post`);
  }
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return { processedUrls: new Set(Array.isArray(parsed.processedUrls) ? parsed.processedUrls : []) };
  } catch {
    return { processedUrls: new Set() };
  }
}

const state = loadState();

function saveState() {
  try {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ processedUrls: [...state.processedUrls] }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, statePath);
  } catch (error) {
    console.warn(`[state] could not save ${statePath}: ${error.message}`);
  }
}

async function handleReel(message, url, options = {}) {
  if (!options.force && state.processedUrls.has(url)) {
    console.log(`[reel] skip already processed ${url}`);
    return { ok: false, skipped: true, error: 'already processed' };
  }
  console.log(`[reel] ${message.author.tag || message.author.username}: ${url}`);
  let reel;
  let succeeded = false;

  try {
    reel = await downloadReel(url, {
      maxVideoMb,
      maxFrames: Number(config.maxFrames) || 8
    });

    const result = await classifyReel(reel, config);
    const category = categories.get(result.category) || categories.get(config.defaultCategory);
    if (!category) throw new Error('classification returned no usable category');

    if (dryRun) {
      console.log(`[dry-run] ${url} -> ${category.id} (${Math.round((result.confidence || 0) * 100)}%) ${result.reason}`);
      console.log(`[dry-run] blurb: ${makeBlurb(reel, result)}`);
      await sendSafely(null, { content: `[dry-run] ${category.id}` });
      return { ok: true, dryRun: true, category: category.id, result, reel };
    }

    let target;
    try {
      target = await client.channels.fetch(category.channelId);
    } catch {
      throw new Error(`channel ${category.channelId} for category "${category.id}" could not be fetched`);
    }
    if (!target || !target.isTextBased()) {
      throw new Error(`channel ${category.channelId} for category "${category.id}" is not text-based`);
    }
    assertTargetAllowed(target, target.guild || message.guild);

    if (target.id === message.channel.id) {
      await safeReply(message, {
        content: `✅ This reel already belongs in ${target}.`,
        allowedMentions: { repliedUser: false }
      });
      return { ok: true, already: true, category: category.id, target };
    }

    const embed = buildEmbed({ message, reel, result, category });
    const payload = { content: buildSourceText(reel, result), embeds: [embed] };

    if (
      reuploadVideo &&
      reel.isSlideshow &&
      Array.isArray(reel.slides) &&
      reel.slides.length > 0
    ) {
      payload.files = reel.slides
        .slice(0, 10)
        .map((filePath, index) =>
          new AttachmentBuilder(filePath, { name: `tiktok-slide-${index + 1}.jpg` })
        );
      embed.setImage('attachment://tiktok-slide-1.jpg');
    }

    if (
      reuploadVideo &&
      reel.videoPath &&
      reel.sizeBytes > 0 &&
      reel.sizeBytes <= maxUploadMb * 1024 * 1024
    ) {
      const fileNames = { tiktok: 'tiktok-video.mp4', youtube: 'youtube-short.mp4', instagram: 'instagram-reel.mp4' };
      payload.files = [
        new AttachmentBuilder(reel.videoPath, {
          name: fileNames[reel.platform] || 'reel.mp4',
          description: reel.title
        })
      ];
    }

    const sent = await sendSafely(target, payload);
    console.log(`[reel] sorted ${url} -> #${target.name || target.id} (${category.id})`);
    succeeded = true;

    if (replyInSource && sent) {
      await safeReply(message, {
        content: `✅ Sorted to ${target} as **${category.label || category.id}**.`,
        allowedMentions: { repliedUser: false }
      });
    }
    return { ok: true, category: category.id, categoryLabel: category.label || category.id, target, url, result, reel };
  } catch (error) {
    console.error(`[reel] failed ${url}: ${error.stack || error.message}`);
    if (!dryRun) {
      await safeReply(message, {
        content: `❌ Could not sort that reel: ${truncate(error.message, 300)}`,
        allowedMentions: { repliedUser: false }
      });
    }
    return { ok: false, error: error.message };
  } finally {
    if (reel?.cleanup) await reel.cleanup();
    if (succeeded) {
      state.processedUrls.add(url);
      saveState();
    }
  }
}

const backfilledGuilds = new Set();

async function backfillInbox(guild, options = {}) {
  if (!guild) return { scanned: 0, queued: 0, duplicates: 0 };
  const manual = Boolean(options.manual);
  if (!manual && backfilledGuilds.has(guild.id)) return { scanned: 0, queued: 0, duplicates: 0 };
  backfilledGuilds.add(guild.id);
  const inboxId = (config.inboxChannelIds || [])[0];
  if (!inboxId) return { scanned: 0, queued: 0, duplicates: 0, error: 'no inbox channel configured' };
  const rawLimit = options.limit ?? process.env.BACKFILL_LIMIT ?? config.backfillLimit ?? 0;
  const limit = Number(rawLimit);
  const maxMessages = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  const stats = { scanned: 0, queued: 0, duplicates: 0 };
  const waitForJobs = [];
  if (manual) backfilledGuilds.delete(guild.id);

  try {
    const channel = await client.channels.fetch(inboxId);
    if (!channel || !channel.isTextBased()) return { ...stats, error: 'inbox channel is not text-based' };

    const messages = [];
    let lastId = null;
    while (maxMessages === 0 || messages.length < maxMessages) {
      const batchSize = maxMessages === 0 ? 100 : Math.min(100, maxMessages - messages.length);
      const batch = await channel.messages.fetch({
        limit: batchSize,
        ...(lastId ? { before: lastId } : {})
      });
      if (batch.size === 0) break;
      for (const msg of batch.values()) messages.push(msg);
      lastId = batch.last().id;
      if (batch.size < batchSize) break;
    }
    messages.reverse();

    for (const msg of messages) {
      if (!msg.author || msg.author.bot || msg.author.id === client.user?.id || msg.system) continue;
      stats.scanned += 1;
      for (const url of extractReelUrls(msg.content)) {
        if (state.processedUrls.has(url)) {
          stats.duplicates += 1;
          continue;
        }
        stats.queued += 1;
        const job = enqueue(() => handleReel(msg, url));
        if (manual) waitForJobs.push(job);
      }
    }
    if (manual && waitForJobs.length > 0) {
      const results = await Promise.allSettled(waitForJobs);
      stats.failed = results.filter((r) => r.status === 'rejected' || (r.value && r.value.ok === false)).length;
    }
    console.log(
      `[backfill] scanned ${messages.length} message(s) in #${channel.name}: ` +
        `${stats.queued} new link(s) queued, ${stats.duplicates} already processed` +
        (stats.failed ? `, ${stats.failed} failed` : '')
    );
    backfilledGuilds.add(guild.id);
    return stats;
  } catch (error) {
    backfilledGuilds.add(guild.id);
    console.warn(`[backfill] failed: ${error.message}`);
    return { ...stats, error: error.message };
  }
}

async function seedProcessedFromPosts(guild) {
  if (!guild) return 0;
  let found = 0;
  for (const category of config.categories || []) {
    if (!category.channelId || category.channelId === '000000000000000000') continue;
    if (isInboxChannel(category.channelId)) continue;
    const channel =
      guild.channels.cache.get(category.channelId) ||
      (await client.channels.fetch(category.channelId).catch(() => null));
    if (!channel || !channel.isTextBased()) continue;
    let before = null;
    for (let page = 0; page < 5; page++) {
      const batch = await channel.messages
        .fetch({ limit: 100, ...(before ? { before } : {}) })
        .catch(() => null);
      if (!batch || batch.size === 0) break;
      for (const msg of batch.values()) {
        if (msg.author?.id !== client.user.id) continue;
        const urls = new Set(extractReelUrls(msg.content));
        if (msg.embeds?.[0]?.url) urls.add(msg.embeds[0].url);
        for (const url of urls) {
          if (!state.processedUrls.has(url)) {
            state.processedUrls.add(url);
            found += 1;
          }
        }
      }
      before = batch.last().id;
      if (batch.size < 100) break;
    }
  }
  if (found > 0) {
    saveState();
    console.log(`[state] seeded ${found} processed link(s) from existing posts`);
  }
  return found;
}

async function rewriteAllPosts(guild) {
  if (!guild) return { error: 'no guild' };
  let deleted = 0;
  const categoryId = reelsCategoryIdFor(guild);
  for (const category of config.categories || []) {
    if (!category.channelId || category.channelId === '000000000000000000' || isInboxChannel(category.channelId)) {
      continue;
    }
    const channel =
      guild.channels.cache.get(category.channelId) ||
      (await client.channels.fetch(category.channelId).catch(() => null));
    if (!channel || !channel.isTextBased() || channel.parentId !== categoryId) continue;
    let before = null;
    for (let page = 0; page < 10; page++) {
      const batch = await channel.messages
        .fetch({ limit: 100, ...(before ? { before } : {}) })
        .catch(() => null);
      if (!batch || batch.size === 0) break;
      for (const msg of batch.values()) {
        if (msg.author?.id !== client.user?.id) continue;
        const ok = await msg
          .delete()
          .then(() => true)
          .catch(() => false);
        if (ok) deleted += 1;
      }
      before = batch.last().id;
      if (batch.size < 100) break;
    }
  }
  state.processedUrls.clear();
  saveState();
  console.log(`[rewrite] deleted ${deleted} old post(s); rescanning inbox...`);
  const scan = await backfillInbox(guild, { manual: true });
  const result = { ...scan, deleted };
  console.log(
    `[rewrite] done: deleted ${deleted}, scanned ${scan.scanned} message(s), ` +
      `queued ${scan.queued}, already processed ${scan.duplicates}` +
      (scan.failed ? `, failed ${scan.failed}` : '')
  );
  return result;
}

async function runServerSetup(guild, { force = false } = {}) {
  if (!guild) return null;
  if (config.autoSetup === false && !force) return null;
  try {
    const result = await ensureSetupForGuild(guild, {
      config,
      configPath,
      dryRun,
      log: console
    });
    refreshRoutes();
    return result;
  } catch (error) {
    console.error(`[setup] ${guild.name} failed: ${error.stack || error.message}`);
    return null;
  }
}

const commandDefs = [
  new SlashCommandBuilder()
    .setName('sort')
    .setDescription('Sort a link into the right channel right now')
    .addStringOption((option) =>
      option
        .setName('url')
        .setDescription('Instagram, TikTok or YouTube Shorts link')
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('rescan')
    .setDescription('Scan the inbox channel history again for unsorted links')
    .addIntegerOption((option) =>
      option
        .setName('limit')
        .setDescription('How many recent messages to scan (0 = full history)')
        .setMinValue(0)
    ),
  new SlashCommandBuilder()
    .setName('channels')
    .setDescription('Show where each category currently routes'),
  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Show bot status, config and how many links were processed'),
  new SlashCommandBuilder()
    .setName('rewrite')
    .setDescription('Delete old bot posts in the AI channels and repost every inbox link in the new style'),
  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Re-run channel setup and remove obsolete bot-created channels')
];

async function registerGuildCommands(guild) {
  try {
    await guild.commands.set(commandDefs.map((command) => command.toJSON()));
    console.log(`[commands] registered ${commandDefs.length} slash commands in ${guild.name}`);
  } catch (error) {
    console.warn(`[commands] could not register in ${guild.name}: ${error.message}`);
  }
}

function canManageServer(interaction) {
  const flags = PermissionsBitField.Flags;
  const permissions = interaction.memberPermissions;
  return Boolean(
    permissions?.has(flags.ManageGuild) ||
      permissions?.has(flags.Administrator) ||
      interaction.user?.id === interaction.guild?.ownerId
  );
}

async function interactionReply(interaction, content) {
  const payload = { content: truncate(content, 1900), flags: MessageFlags.Ephemeral };
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply({ content: payload.content }).catch(() => {});
  } else {
    await interaction.reply(payload).catch(() => {});
  }
}

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  try {
    if (interaction.commandName === 'sort') {
      const input = interaction.options.getString('url', true);
      const urls = extractReelUrls(input);
      if (urls.length === 0) {
        await interaction.reply({
          content: '❌ That is not a supported Instagram / TikTok / YouTube Shorts link.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const virtualMessage = {
        author: interaction.user,
        guild: interaction.guild,
        channel: interaction.channel,
        reply: async () => null
      };
      const result = await enqueue(() => handleReel(virtualMessage, urls[0], { force: true }));
      if (result.ok && result.dryRun) {
        await interaction.editReply({ content: `🧪 Dry-run: would sort to **${result.category}**.` });
      } else if (result.ok) {
        const where = `<#${result.target.id}>`;
        await interaction.editReply({
          content: result.already
            ? `✅ This link already belongs in ${where}.`
            : `✅ Sorted to ${where} as **${result.categoryLabel || result.category}**.`
        });
      } else {
        await interaction.editReply({ content: `❌ Could not sort that link: ${truncate(result.error || 'unknown error', 1000)}` });
      }
      return;
    }

    if (interaction.commandName === 'rescan') {
      if (!interaction.guild) {
        await interaction.reply({ content: '❌ Only works inside the server.', flags: MessageFlags.Ephemeral });
        return;
      }
      const limit = interaction.options.getInteger('limit');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const stats = await backfillInbox(interaction.guild, {
        manual: true,
        ...(limit === null || limit === undefined ? {} : { limit })
      });
      if (stats.error) {
        await interaction.editReply({ content: `❌ Rescan failed: ${truncate(stats.error, 800)}` });
      } else {
        await interaction.editReply({
          content:
            `✅ Rescan done. Scanned ${stats.scanned} message(s): ` +
            `${stats.queued} new link(s) queued, ${stats.duplicates} already processed` +
            (stats.failed ? `, ${stats.failed} failed` : '') +
            '.'
        });
      }
      return;
    }

    if (interaction.commandName === 'channels') {
      const lines = (config.categories || []).map((category) => {
        const channel = interaction.guild?.channels.cache.get(category.channelId);
        return `-# ${category.label || category.id}\n> ${channel ? `<#${channel.id}>` : '⚠️ missing channel'}`;
      });
      const inboxId = (config.inboxChannelIds || [])[0];
      const inboxLine = inboxId ? `\n📥 Read-only inbox: <#${inboxId}>` : '';
      await interaction.reply({
        content: truncate(`**${config.reelsCategoryName || '❁reels❁'} routing**\n${lines.join('\n')}${inboxLine}`, 1900),
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (interaction.commandName === 'status') {
      const uptimeMinutes = Math.floor(client.uptime / 60000);
      const inboxId = (config.inboxChannelIds || [])[0];
      const lines = [
        `**🤖 ${client.user.username} status**`,
        `- Uptime: ${Math.floor(uptimeMinutes / 60)}h ${uptimeMinutes % 60}m`,
        `- Inbox: ${inboxId ? `<#${inboxId}>` : '⚠️ not configured'}`,
        `- Category: ${config.reelsCategoryName || '❁reels❁'} with ${(config.categories || []).length} routes`,
        `- Processed links: ${state.processedUrls.size}`,
        `- Vision: ${process.env.VISION_API_KEY ? `on (${process.env.VISION_MODEL || 'model'})` : 'off (caption keywords only)'}`,
        `- Re-upload video: ${reuploadVideo ? `on (≤ ${maxUploadMb} MB)` : 'off'}`,
        `- Backfill limit: ${Number(config.backfillLimit ?? 0) === 0 ? 'full history' : config.backfillLimit}`
      ];
      await interaction.reply({ content: truncate(lines.join('\n'), 1900), flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.commandName === 'rewrite') {
      if (!interaction.guild || !canManageServer(interaction)) {
        await interaction.reply({
          content: '❌ You need Manage Server to rewrite posts.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await rewriteAllPosts(interaction.guild);
      await interaction.editReply({
        content: result.error
          ? `❌ Rewrite failed: ${truncate(result.error, 800)}`
          : `✅ Rewrite done. Deleted ${result.deleted} old post(s), re-posted ${result.queued} link(s)` +
              (result.failed ? `, ${result.failed} failed` : '') +
              (result.duplicates ? `, skipped ${result.duplicates} already-posted` : '') +
              '.'
      });
      return;
    }

    if (interaction.commandName === 'setup') {
      if (!interaction.guild || !canManageServer(interaction)) {
        await interaction.reply({
          content: '❌ You need Manage Server to run setup.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await runServerSetup(interaction.guild, { force: true });
      await registerGuildCommands(interaction.guild);
      await interaction.editReply({
        content: result
          ? `✅ Setup done. Created: ${result.created.length}, linked: ${result.linked.length}, deleted: ${result.deleted.length}, untouched: ${result.skipped.length}.`
          : '❌ Setup failed. Check the console log.'
      });
      return;
    }
  } catch (error) {
    console.error(`[commands] ${interaction.commandName} failed: ${error.stack || error.message}`);
    await interactionReply(interaction, `❌ Command failed: ${truncate(error.message, 500)}`);
  }
});

client.once('ready', async () => {
  console.log(`[startup] logged in as ${client.user.tag}`);
  console.log(`[startup] invite URL: ${buildInviteUrl(client)}`);
  const rewriteOnce = ['1', 'true', 'yes'].includes(String(process.env.RUN_REWRITE_ONCE || '').toLowerCase());
  if (process.env.PROBE_URL) {
    await probeTikTok(process.env.PROBE_URL).catch((error) => console.warn(`[probe] ${error.message}`));
    console.log(`[probe] ${JSON.stringify(reelDiagnostics.slice(-6))}`);
  }
  for (const guild of client.guilds.cache.values()) {
    await runServerSetup(guild);
    await registerGuildCommands(guild);
    if (rewriteOnce) {
      console.log(`[rewrite] RUN_REWRITE_ONCE set: rewriting all posts in ${guild.name}`);
      await rewriteAllPosts(guild);
    } else {
      await seedProcessedFromPosts(guild);
      await backfillInbox(guild);
    }
  }
});

client.on('guildCreate', async (guild) => {
  console.log(`[setup] joined ${guild.name} (${guild.id})`);
  const result = await runServerSetup(guild);
  await registerGuildCommands(guild);
  await seedProcessedFromPosts(guild);
  await backfillInbox(guild);
  if (!result || dryRun) return;
  const summary = result.created.length
    ? `Created ${result.created.length} channel(s) and linked ${result.linked.length} route(s).`
    : 'Channels already existed; routes linked.';
  const notifyId = categories.get(config.defaultCategory)?.channelId;
  const target = notifyId ? guild.channels.cache.get(notifyId) : null;
  if (target && target.isTextBased() && !isInboxChannel(target.id)) {
    await target
      .send({
        content:
          `✅ Reel sorter ready. ${summary}\n` +
          'Post Instagram or TikTok links in the catch-all channel and I will sort them into the channels under this category.'
      })
      .catch(() => {});
  }
});

client.on('messageCreate', async (message) => {
  if (!message || message.author?.bot || message.author?.id === client.user?.id) return;
  if (message.system) return;

  if (message.guild && /^!(setup|reelsetup)\b/i.test(message.content.trim())) {
    const member = message.member;
    const flags = PermissionsBitField.Flags;
    const allowed =
      member?.permissions?.has(flags.ManageGuild) ||
      member?.permissions?.has(flags.Administrator) ||
      member?.id === message.guild.ownerId;
    if (!allowed) {
      await safeReply(message, { content: '❌ You need Manage Server to run setup.', allowedMentions: { repliedUser: false } });
      return;
    }
    await safeReply(message, { content: '⏳ Setting up reel channels…', allowedMentions: { repliedUser: false } });
    const result = await runServerSetup(message.guild, { force: true });
    await safeReply(message, {
      content: result
        ? `✅ Setup done. Created: ${result.created.length}, linked: ${result.linked.length}, untouched: ${result.skipped.length}.`
        : '❌ Setup failed. Check the console log.',
      allowedMentions: { repliedUser: false }
    });
    return;
  }

  if (inboxChannelIds.size > 0 && message.guild && !inboxChannelIds.has(message.channel.id)) {
    return;
  }

  const urls = extractReelUrls(message.content);
  if (urls.length === 0) return;

  enqueue(async () => {
    if (!isInboxChannel(message.channel.id)) {
      await message.react('👀').catch(() => {});
    }
    for (const url of urls) {
      await handleReel(message, url);
    }
  });
});

client.on('error', (error) => console.error('[discord] client error:', error));
process.on('unhandledRejection', (error) => console.error('[process] unhandled rejection:', error));

const healthPort = Number(process.env.PORT);
if (Number.isFinite(healthPort) && healthPort > 0) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        user: client.user?.tag || null,
        uptimeSeconds: Math.round(process.uptime()),
        processed: state.processedUrls.size,
        diag: reelDiagnostics.slice(-6)
      })
    );
  });
  server.listen(healthPort, '0.0.0.0', () => {
    console.log(`[health] listening on 0.0.0.0:${healthPort}`);
  });
  const publicUrl = process.env.RENDER_EXTERNAL_URL;
  if (publicUrl) {
    const pingMs = Math.max(60_000, Number(process.env.SELF_PING_SECONDS || 600) * 1000);
    setInterval(() => {
      fetch(`${publicUrl.replace(/\/+$/, '')}/`, { signal: AbortSignal.timeout(15_000) })
        .then((res) => console.log(`[health] self-ping ${res.status}`))
        .catch((error) => console.warn(`[health] self-ping failed: ${error.message}`));
    }, pingMs).unref?.();
    console.log(`[health] self-ping enabled every ${Math.round(pingMs / 1000)}s for ${publicUrl}`);
  }
}

client.login(process.env.DISCORD_TOKEN).catch((error) => {
  console.error(`[startup] login failed: ${error.message}`);
  process.exit(1);
});
