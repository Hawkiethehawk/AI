import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleFishCommand } from './fish/adapters/onebot.mjs';
import { handleJmCommand } from './jm/adapters/onebot.mjs';
import { plainTextOfSegments } from './jm/src/jmcomic.js';

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));
let activeContext = null;

const DEFAULT_CONFIG = {
  enabled: true,
  fish: {
    enabled: true,
    engines: ['saucenao', 'tracemoe'],
    timeoutMs: 45000,
    maxAccounts: 3,
    strictConsensus: true,
    proxy: '',
    browserExe: '',
    foundImage: '',
    sendOnMiss: false,
    cooldownSec: 30
  },
  jm: {
    enabled: true,
    exe: './.venv/bin/jmcomic',
    option: './jm/option.yml',
    flag: './.disabled',
    outDir: './漫画',
    pythonPath: './.venv/bin/python',
    sendMode: 'pdf',
    maxImages: 20,
    imagesPerMessage: 3,
    maxPdfBytes: 104857600,
    timeoutMs: 600000,
    maxJobLogChars: 6000,
    keepBusinessDays: 0,
    maxAlbums: 0,
    pruneCount: 4,
    shred: true
  }
};

function readConfig(context) {
  let saved = {};
  try {
    if (fs.existsSync(context.configPath)) {
      saved = JSON.parse(fs.readFileSync(context.configPath, 'utf8'));
    }
  } catch (error) {
    context.logger.warn('Invalid config.json, using defaults:', error?.message ?? error);
  }
  const config = {
    ...DEFAULT_CONFIG,
    ...saved,
    fish: { ...DEFAULT_CONFIG.fish, ...(saved.fish ?? {}) },
    jm: { ...DEFAULT_CONFIG.jm, ...(saved.jm ?? {}) }
  };
  for (const key of ['exe', 'option', 'flag', 'outDir', 'pythonPath']) {
    if (typeof config.jm[key] === 'string' && config.jm[key] && !path.isAbsolute(config.jm[key])) {
      config.jm[key] = path.resolve(PLUGIN_ROOT, config.jm[key]);
    }
  }
  if (config.fish.foundImage && !path.isAbsolute(config.fish.foundImage)) {
    config.fish.foundImage = path.resolve(PLUGIN_ROOT, config.fish.foundImage);
  }
  return config;
}

function textOfEvent(event) {
  if (Array.isArray(event?.message)) return plainTextOfSegments(event.message);
  return String(event?.raw_message ?? event?.message ?? '')
    .replace(/\[CQ:[^\]]+\]/g, '')
    .trim();
}

function targetKey(event) {
  if (event?.message_type === 'group' && event.group_id != null) {
    return `group:${event.group_id}`;
  }
  if (event?.user_id != null) return `private:${event.user_id}`;
  return '';
}

function onebot(context) {
  return (action, params) => context.actions.call(
    action,
    params,
    context.adapterName,
    context.pluginManager.config
  );
}

async function sendFailure(context, key, message) {
  const [kind, id] = key.split(':');
  const action = kind === 'group' ? 'send_group_msg' : 'send_private_msg';
  const params = kind === 'group'
    ? { group_id: Number(id), message }
    : { user_id: Number(id), message };
  try {
    await context.actions.call(action, params, context.adapterName, context.pluginManager.config);
  } catch (error) {
    context.logger.warn('Failed to send error message:', error?.message ?? error);
  }
}

export async function plugin_init(context) {
  activeContext = context;
  context.logger.info('Loaded. Commands: /鱼鱼找鸡 and /jm');
}

export async function plugin_onmessage(context, event) {
  if (activeContext && activeContext !== context) return;
  if (event?.post_type && event.post_type !== 'message') return;
  if (event?.message_sent_type === 'self' || event?.post_type === 'message_sent') return;
  const key = targetKey(event);
  if (!key) return;

  const config = readConfig(context);
  if (config.enabled === false) return;
  const text = textOfEvent(event);
  if (!text) return;

  const bridge = onebot(context);
  try {
    const fish = await handleFishCommand({
      text,
      key,
      event,
      onebot: bridge,
      config: config.fish
    });
    if (fish.handled) return;

    await handleJmCommand({
      text,
      key,
      onebot: bridge,
      config: config.jm
    });
  } catch (error) {
    context.logger.error('Command failed:', error?.stack ?? error);
    await sendFailure(context, key, `插件处理失败：${error?.message ?? '未知错误'}`);
  }
}

export async function plugin_cleanup(context) {
  if (activeContext === context) activeContext = null;
}
