import fs from 'node:fs';
import { ChannelType, PermissionsBitField } from 'discord.js';

const PLACEHOLDER = '000000000000000000';

function normalizeName(value) {
  return String(value || '')
    .replace(/[\uFE0E\uFE0F]/g, '')
    .toLowerCase()
    .trim();
}

function channelSlug(label) {
  return String(label || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90) || 'channel';
}

function saveConfig(configPath, config) {
  const tmp = `${configPath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, configPath);
}

function findTextUnder(guild, parent, name) {
  const wanted = normalizeName(name);
  return guild.channels.cache.find(
    (channel) =>
      channel.type === ChannelType.GuildText &&
      normalizeName(channel.name) === wanted &&
      (!parent || channel.parentId === parent.id)
  );
}

async function findOrCreateText(guild, parent, name, options = {}) {
  const existing = findTextUnder(guild, parent, name);
  if (existing) return { channel: existing, created: false };
  if (options.dryRun) return { channel: null, created: true };
  const channel = await guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: parent || null,
    reason: 'Reel sorter automatic setup'
  });
  return { channel, created: true };
}

async function findOrCreateCategory(guild, name, options = {}) {
  const wanted = normalizeName(name);
  const existing = guild.channels.cache.find(
    (channel) => channel.type === ChannelType.GuildCategory && normalizeName(channel.name) === wanted
  );
  if (existing) return { channel: existing, created: false };
  if (options.dryRun) return { channel: null, created: true };
  const channel = await guild.channels.create({
    name,
    type: ChannelType.GuildCategory,
    reason: 'Reel sorter automatic setup'
  });
  return { channel, created: true };
}

/**
 * Ensure one text channel per configured category exists INSIDE the reel
 * category. The catch-all links channel (❁❁) is only ever read: never created,
 * renamed, edited, or used as a repost target.
 */
export async function ensureServerSetup({ guild, config, configPath, dryRun = false, log = console }) {
  const categoryName = process.env.REELS_CATEGORY_NAME || config.reelsCategoryName || '❁reels❁';
  const inboxName = process.env.INBOX_CHANNEL_NAME || config.inboxChannelName || '❁❁';
  const tag = `[setup:${guild.name}]`;
  const result = { guild: guild.name, created: [], linked: [], skipped: [], deleted: [], inbox: null, parentId: null };

  let parent = null;
  try {
    const found = await findOrCreateCategory(guild, categoryName, { dryRun });
    parent = found.channel;
    if (found.created) result.created.push(`category ${JSON.stringify(categoryName)}`);
  } catch (error) {
    log.warn(`${tag} could not create/read category ${JSON.stringify(categoryName)}: ${error.message}`);
    result.skipped.push(`category ${error.message}`);
  }
  if (parent) {
    config.reelsCategoryId = parent.id;
    result.parentId = parent.id;
  } else if (config.reelsCategoryId && guild.channels.cache.has(config.reelsCategoryId)) {
    parent = guild.channels.cache.get(config.reelsCategoryId);
    result.parentId = parent.id;
  }

  // Catch-all links channel: READ ONLY. Locate it, never modify it.
  const inbox =
    (parent && findTextUnder(guild, parent, inboxName)) ||
    guild.channels.cache.find(
      (channel) => channel.type === ChannelType.GuildText && normalizeName(channel.name) === normalizeName(inboxName)
    ) ||
    null;
  if (inbox) {
    result.inbox = { id: inbox.id, name: inbox.name, parentId: inbox.parentId || null };
    config.inboxChannelIds = [inbox.id];
    result.linked.push(`inbox (read-only) ${inbox.name} -> ${inbox.id}`);
  } else {
    config.inboxChannelIds = [];
    log.warn(`${tag} catch-all channel ${JSON.stringify(inboxName)} not found; it will not be created or modified.`);
  }

  for (const category of config.categories || []) {
    const label = category.label || category.id;
    const wantedName = channelSlug(label);

    // Never route anything into the read-only catch-all channel.
    if (category.channelId && inbox && category.channelId === inbox.id) {
      category.channelId = PLACEHOLDER;
    }

    try {
      const found = await findOrCreateText(guild, parent, wantedName, { dryRun });
      if (found.channel) {
        category.channelId = found.channel.id;
        result.linked.push(`${category.id} -> #${found.channel.name}`);
        if (found.created) result.created.push(`#${found.channel.name}`);
      } else {
        result.created.push(`#${wantedName} (dry-run)`);
      }
    } catch (error) {
      log.warn(`${tag} could not create channel for ${category.id}: ${error.message}`);
      result.skipped.push(`${category.id} ${error.message}`);
    }
  }

  // Remove previously bot-managed channels that are no longer in config.
  // Only channels this bot created and that sit inside the reel category are touched.
  const activeIds = new Set(
    (config.categories || []).map((category) => category.channelId).filter((id) => id && id !== PLACEHOLDER)
  );
  const previouslyManaged = (config.managedChannelIds || []).filter(Boolean);
  for (const id of previouslyManaged) {
    if (activeIds.has(id) || (inbox && id === inbox.id)) continue;
    const channel = guild.channels.cache.get(id);
    if (!channel) continue;
    if (channel.type !== ChannelType.GuildText || !parent || channel.parentId !== parent.id) {
      log.warn(`${tag} skipping stale channel ${JSON.stringify(channel.name)}: not a text channel inside the reel category`);
      continue;
    }
    if (dryRun) {
      result.deleted.push(`#${channel.name} (dry-run)`);
      continue;
    }
    try {
      await channel.delete('Reel sorter: removing obsolete category channel');
      result.deleted.push(`#${channel.name}`);
    } catch (error) {
      log.warn(`${tag} could not delete #${channel.name}: ${error.message}`);
      result.skipped.push(`delete ${channel.name} ${error.message}`);
    }
  }
  config.managedChannelIds = [...activeIds];

  if (!dryRun) {
    try {
      saveConfig(configPath, config);
      log.info(`${tag} saved ${configPath}`);
    } catch (error) {
      log.warn(`${tag} could not save config: ${error.message}`);
    }
  }

  log.info(
    `${tag} done: ${result.created.length} created, ${result.linked.length} linked, ` +
      `${result.deleted.length} deleted, ${result.skipped.length} untouched`
  );
  return result;
}

export async function ensureSetupForGuild(guild, context) {
  const permissions = guild.members?.me?.permissions;
  if (!permissions?.has(PermissionsBitField.Flags.ManageChannels)) {
    context.log.warn(
      `[setup:${guild.name}] missing Manage Channels permission; invite the bot again with the setup permission.`
    );
    return { guild: guild.name, created: [], linked: [], skipped: ['missing permission'] };
  }
  return ensureServerSetup({ guild, ...context });
}

export { channelSlug };
