import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

/** Recent TikTok fallback outcomes, exposed by the health endpoint for debugging. */
export const reelDiagnostics = [];
function noteDiag(entry) {
  reelDiagnostics.push({ at: new Date().toISOString(), ...entry });
  if (reelDiagnostics.length > 20) reelDiagnostics.shift();
}

const INSTAGRAM_PATHS = /^\/(?:reel|reels|p|tv)\//i;
const TIKTOK_PATH = /^\/(?:@[^/]+\/(?:video|photo)\/\d+|t\/[A-Za-z0-9]+)\/?$/i;
const TIKTOK_SHORT_PATH = /^\/[A-Za-z0-9]{5,}\/?$/i;
const TIKTOK_SHORT_HOSTS = new Set(['vm.tiktok.com', 'vt.tiktok.com']);
const YOUTUBE_SHORTS_PATH = /^\/shorts\/[A-Za-z0-9_-]+\/?$/i;

export function platformFor(url) {
  const host = new URL(url).hostname.toLowerCase();
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok';
  if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) return 'youtube';
  return 'instagram';
}

export function isSupportedVideoUrl(url) {
  const host = url.hostname.toLowerCase();
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
    return INSTAGRAM_PATHS.test(url.pathname);
  }
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
    if (TIKTOK_SHORT_HOSTS.has(host)) return TIKTOK_SHORT_PATH.test(url.pathname);
    return TIKTOK_PATH.test(url.pathname);
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    return YOUTUBE_SHORTS_PATH.test(url.pathname);
  }
  return false;
}

export function extractReelUrls(content) {
  const urls = [];
  const matches = String(content || '').match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (const raw of matches) {
    try {
      const url = new URL(raw.replace(/[),.;!?]+$/, ''));
      if (!isSupportedVideoUrl(url)) continue;
      url.hash = '';
      urls.push(url.toString());
    } catch {
      // not a URL
    }
  }
  return [...new Set(urls)];
}

export const extractVideoUrls = extractReelUrls;

let ffmpegChecked = false;
let ffmpegAvailable = false;

export function hasFfmpeg() {
  if (!ffmpegChecked) {
    ffmpegChecked = true;
    const bin = process.env.FFMPEG_PATH || 'ffmpeg';
    try {
      const result = spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 10_000 });
      ffmpegAvailable = result.status === 0;
    } catch {
      ffmpegAvailable = false;
    }
  }
  return ffmpegAvailable;
}

function ytDlpArgs(url, tempDir, maxBytes) {
  const outputTemplate = path.join(tempDir, 'reel.%(ext)s');
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--quiet',
    '--format',
    'best[ext=mp4]/best',
    '--output',
    outputTemplate,
    '--write-info-json',
    '--write-subs',
    '--write-auto-subs',
    '--sub-format',
    'vtt/best',
    '--sub-langs',
    process.env.SUBS_LANGS || 'en.*,tr.*,en,tr',
    '--socket-timeout',
    '20',
    '--retries',
    '3',
    '--max-filesize',
    String(maxBytes)
  ];

  if (hasFfmpeg()) {
    args.push('--write-thumbnail', '--convert-thumbnails', 'jpg');
  }
  if (process.env.IG_COOKIES_FILE) {
    args.push('--cookies', process.env.IG_COOKIES_FILE);
  } else if (process.env.IG_COOKIES_FROM_BROWSER) {
    args.push('--cookies-from-browser', process.env.IG_COOKIES_FROM_BROWSER);
  }

  args.push(url);
  return args;
}

async function readInfo(tempDir) {
  const entries = await fs.readdir(tempDir);
  const infoFile = entries.find((name) => name.endsWith('.info.json'));
  if (!infoFile) return {};
  try {
    const text = await fs.readFile(path.join(tempDir, infoFile), 'utf8');
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export function parseSubtitle(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    if (/^WEBVTT/i.test(text)) continue;
    if (/^NOTE\b/i.test(text)) continue;
    if (text.includes('-->')) continue;
    if (/^Kind:|^Language:/i.test(text)) continue;
    if (/^\d+$/.test(text)) continue;
    const cleaned = text
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .trim();
    if (!cleaned) continue;
    if (kept[kept.length - 1] !== cleaned) kept.push(cleaned);
  }
  return kept.join(' ').replace(/\s+/g, ' ').trim();
}

async function readTranscript(tempDir) {
  const entries = await fs.readdir(tempDir);
  const subtitleFiles = entries.filter((name) => /\.(vtt|srt)$/i.test(name));
  const chunks = [];
  for (const name of subtitleFiles) {
    try {
      const parsed = parseSubtitle(await fs.readFile(path.join(tempDir, name), 'utf8'));
      if (parsed) chunks.push(parsed);
    } catch {
      // ignore unreadable subtitle file
    }
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

function isVideoFile(name) {
  return /\.(mp4|mov|m4v|webm|mkv)$/i.test(name);
}

async function makeFrames(videoPath, tempDir, maxFrames) {
  if (!hasFfmpeg()) return [];
  const framePattern = path.join(tempDir, 'frame-%02d.jpg');
  const args = [
    '-y',
    '-ss',
    '0.4',
    '-i',
    videoPath,
    '-vf',
    'fps=1/2,scale=640:-2',
    '-frames:v',
    String(Math.max(1, Math.min(maxFrames, 12))),
    '-q:v',
    '4',
    framePattern
  ];
  try {
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', args, {
      timeout: 90_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    });
  } catch (error) {
    console.warn(`[reel] frame extraction failed: ${error.message}`);
    return [];
  }
  const entries = await fs.readdir(tempDir);
  return entries
    .filter((name) => /^frame-\d+\.jpg$/i.test(name))
    .sort()
    .map((name) => path.join(tempDir, name));
}

function shortError(error) {
  const text = String(error?.stderr || error?.message || error || '');
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errLine = lines.find((line) => /^ERROR:/i.test(line));
  return (errLine || lines[0] || 'unknown error').slice(0, 300);
}

function makeReelResult(url, tempDir, fields) {
  return {
    url,
    platform: platformFor(url),
    tempDir,
    videoPath: null,
    thumbnailPath: null,
    frames: [],
    sizeBytes: 0,
    title: 'Reel',
    description: '',
    altText: '',
    transcript: '',
    uploader: '',
    duration: 0,
    thumbnailUrl: '',
    ...fields,
    cleanup: async () => {
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failures
      }
    }
  };
}

async function downloadToFile(url, filePath, maxBytes) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(60_000)
  });
  if (!res.ok) throw new Error(`download ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (maxBytes && buffer.length > maxBytes) throw new Error('file too large');
  await fs.writeFile(filePath, buffer);
  return buffer.length;
}

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.tikwm.com/',
  Origin: 'https://www.tikwm.com'
};

/** Probe public TikTok resolvers and record what each returns (for health diagnostics). */
export async function probeTikTok(url) {
  const encoded = encodeURIComponent(url);
  const variants = [
    ['tikwm-www', `https://www.tikwm.com/api/?url=${encoded}&hd=1`, {}],
    ['tikwm-noWww', `https://tikwm.com/api/?url=${encoded}&hd=1`, {}],
    ['tikwm-post', 'https://www.tikwm.com/api/', { method: 'POST', body: new URLSearchParams({ url, hd: '1' }) }],
    ['tikwm-get-plain', `https://www.tikwm.com/api/?url=${encoded}`, { headers: { 'User-Agent': 'Mozilla/5.0' } }],
    ['tiklydown', `https://api.tiklydown.eu.org/api/download?url=${encoded}`, {}],
    ['tikwm-jina', `https://r.jina.ai/https://www.tikwm.com/api/?url=${encoded}&hd=1`, {}]
  ];
  for (const [name, endpoint, extra] of variants) {
    try {
      const res = await fetch(endpoint, {
        ...extra,
        headers: { ...BROWSER_HEADERS, ...(extra.headers || {}) },
        signal: AbortSignal.timeout(25_000)
      });
      const text = await res.text();
      let summary = text.slice(0, 180).replace(/\s+/g, ' ');
      try {
        const json = JSON.parse(text);
        summary = `code=${json.code ?? json.status_code ?? '?'} msg=${String(json.msg || json.message || '').slice(0, 80)} images=${json.data?.images?.length ?? json.images?.length ?? '?'}`;
      } catch {
        // keep text summary
      }
      noteDiag({ probe: name, url, status: res.status, summary });
    } catch (error) {
      noteDiag({ probe: name, url, error: error.message });
    }
  }
  return reelDiagnostics.slice(-6);
}

/**
 * Fallback for TikTok when yt-dlp fails (notably photo/slideshow posts).
 * Uses tikwm's public JSON API to get slide images or a direct video URL.
 */
function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(raw.slice(start, end + 1));
    throw new Error(`non-JSON response: ${raw.slice(0, 100).replace(/\s+/g, ' ')}`);
  }
}

async function fetchTikwmPayload(url) {
  const encoded = encodeURIComponent(url);
  let res = null;
  let lastText = '';
  for (const endpoint of [
    `https://www.tikwm.com/api/?url=${encoded}&hd=1`,
    `https://tikwm.com/api/?url=${encoded}&hd=1`
  ]) {
    res = await fetch(endpoint, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(25_000)
    });
    lastText = await res.text();
    if (res.ok) {
      try {
        const payload = parseJsonLoose(lastText);
        if (payload?.code === 0 && payload?.data) return payload;
      } catch {
        // try next endpoint
      }
    }
  }
  const reason = `tikwm ${res?.status || 'error'}: ${lastText.slice(0, 100).replace(/\s+/g, ' ')}`;
  // Render/cloud IPs are often blocked by tikwm's Cloudflare; fetch through Jina reader.
  const jinaEndpoint = `https://r.jina.ai/https://www.tikwm.com/api/?url=${encoded}&hd=1`;
  try {
    const jinaRes = await fetch(jinaEndpoint, {
      headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'], Accept: 'text/plain' },
      signal: AbortSignal.timeout(60_000)
    });
    const jinaText = await jinaRes.text();
    if (jinaRes.ok) {
      const payload = parseJsonLoose(jinaText);
      if (payload?.code === 0 && payload?.data) {
        noteDiag({ url, fallback: 'tikwm-via-jina', ok: true });
        return payload;
      }
      throw new Error(`jina payload: ${String(payload?.msg || 'no data')}`);
    }
    throw new Error(`jina ${jinaRes.status}: ${jinaText.slice(0, 100).replace(/\s+/g, ' ')}`);
  } catch (jinaError) {
    throw new Error(`${reason} | ${jinaError.message}`);
  }
}

async function fetchTikTokTikwm(url, tempDir, { maxFrames, maxBytes }) {
  const payload = await fetchTikwmPayload(url);
  if (payload?.code !== 0 || !payload?.data) throw new Error(`tikwm: ${payload?.msg || 'no data'}`);
  const d = payload.data;
  const title = String(d.title || '').trim();
  const base = {
    title: title || 'TikTok post',
    description: title,
    uploader: d.author?.unique_id || d.author?.nickname || '',
    thumbnailUrl: d.cover || ''
  };

  const images = Array.isArray(d.images) ? d.images.filter(Boolean) : [];
  if (images.length > 0) {
    const slides = [];
    for (let i = 0; i < Math.min(images.length, 10); i++) {
      const file = path.join(tempDir, `slide-${String(i + 1).padStart(2, '0')}.jpg`);
      try {
        await downloadToFile(images[i], file, maxBytes);
        slides.push(file);
      } catch (error) {
        console.warn(`[reel] TikTok slide ${i + 1} failed: ${error.message}`);
      }
    }
    if (slides.length === 0) throw new Error('tikwm returned slides but none downloaded');
    return makeReelResult(url, tempDir, {
      ...base,
      slides,
      thumbnailPath: slides[0],
      frames: slides.slice(0, Math.max(1, maxFrames)),
      isSlideshow: true
    });
  }

  const videoUrl = d.hdplay || d.play || d.wmplay;
  if (!videoUrl || /mime_type=audio/i.test(videoUrl) || /\/music\//i.test(videoUrl)) {
    throw new Error('tikwm returned no usable video');
  }
  const videoPath = path.join(tempDir, 'reel.mp4');
  const sizeBytes = await downloadToFile(videoUrl, videoPath, maxBytes);
  const frames = await makeFrames(videoPath, tempDir, maxFrames);
  let thumbnailPath = null;
  if (d.cover) {
    const coverPath = path.join(tempDir, 'cover.jpg');
    try {
      await downloadToFile(d.cover, coverPath, 5 * 1024 * 1024);
      thumbnailPath = coverPath;
    } catch {
      // cover is optional
    }
  }
  return makeReelResult(url, tempDir, {
    ...base,
    videoPath,
    sizeBytes,
    thumbnailPath,
    frames: frames.length > 0 ? frames : thumbnailPath ? [thumbnailPath] : []
  });
}

function parseTikTokPageItem(html) {
  const match = html.match(
    /<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i
  );
  if (!match) throw new Error('page: universal data script missing');
  const data = JSON.parse(match[1]);
  const scope = data?.__DEFAULT_SCOPE__ || {};
  const detail = scope['webapp.video-detail'] || {};
  const item = detail.itemInfo?.itemStruct || detail.itemInfo?.itemStruct || null;
  if (!item) throw new Error('page: itemStruct missing (captcha or redirect?)');
  const meta = (name) => {
    const re = new RegExp(
      `<meta[^>]+(?:property|name)=["']${name}["'][^>]+content=["']([^"']*)["']`,
      'i'
    );
    return html.match(re)?.[1] || '';
  };
  return {
    item,
    ogTitle: meta('og:title'),
    ogDescription: meta('og:description'),
    ogImage: meta('og:image')
  };
}

/**
 * Second TikTok fallback: read public post page metadata directly.
 * Handles photo/slideshows that yt-dlp does not support.
 */
async function fetchTikTokPage(url, tempDir, { maxFrames, maxBytes }) {
  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000)
  });
  if (!res.ok) throw new Error(`page ${res.status}`);
  const html = await res.text();
  const { item, ogTitle, ogDescription, ogImage } = parseTikTokPageItem(html);

  const desc = String(item.desc || ogDescription || '').trim();
  const author = item.author?.uniqueId || '';
  const title = desc || ogTitle || 'TikTok post';
  const base = {
    title,
    description: desc || ogTitle,
    uploader: author,
    thumbnailUrl: item.video?.cover || ogImage || ''
  };

  const slideUrls = (item.imagePost?.images || [])
    .map((img) => {
      const list = img?.imageURL?.urlList;
      return Array.isArray(list) && list.length > 0 ? list[0] : '';
    })
    .filter((u) => /^https?:\/\//i.test(u));

  if (slideUrls.length > 0) {
    const slides = [];
    for (let i = 0; i < Math.min(slideUrls.length, 10); i++) {
      const file = path.join(tempDir, `slide-${String(i + 1).padStart(2, '0')}.jpg`);
      try {
        await downloadToFile(slideUrls[i], file, maxBytes);
        slides.push(file);
      } catch (error) {
        console.warn(`[reel] TikTok page slide ${i + 1} failed: ${error.message}`);
      }
    }
    if (slides.length === 0) throw new Error('page: slides found but none downloaded');
    return makeReelResult(url, tempDir, {
      ...base,
      slides,
      thumbnailPath: slides[0],
      frames: slides.slice(0, Math.max(1, maxFrames)),
      isSlideshow: true
    });
  }

  const videoUrl = item.video?.playAddr || item.video?.downloadAddr || '';
  if (!/^https?:\/\//i.test(videoUrl) || /mime_type=audio/i.test(videoUrl)) {
    throw new Error('page: no usable video or slides');
  }
  const videoPath = path.join(tempDir, 'reel.mp4');
  const sizeBytes = await downloadToFile(videoUrl, videoPath, maxBytes);
  const frames = await makeFrames(videoPath, tempDir, maxFrames);
  return makeReelResult(url, tempDir, {
    ...base,
    videoPath,
    sizeBytes,
    frames: frames.length > 0 ? frames : []
  });
}

export async function downloadReel(url, options = {}) {
  const maxVideoMb = options.maxVideoMb ?? 50;
  const maxFrames = options.maxFrames ?? 8;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'discord-reel-'));
  const maxBytes = Math.max(1, maxVideoMb) * 1024 * 1024;
  const isTikTok = /tiktok/i.test(url);

  try {
    const { stdout, stderr } = await execFileAsync(
      process.env.YTDLP_PATH || 'yt-dlp',
      ytDlpArgs(url, tempDir, maxBytes),
      {
        timeout: 180_000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024
      }
    );
    if (stdout) console.log(`[reel] yt-dlp: ${stdout.trim()}`);
    if (stderr) console.log(`[reel] yt-dlp: ${stderr.trim()}`);

    const info = await readInfo(tempDir);
    const entries = await fs.readdir(tempDir);
    const videoName = entries.find(isVideoFile);
    const thumbnailName = entries.find((name) => /\.(jpg|jpeg|png|webp)$/i.test(name));
    const videoPath = videoName ? path.join(tempDir, videoName) : null;
    const thumbnailPath = thumbnailName ? path.join(tempDir, thumbnailName) : null;

    let sizeBytes = 0;
    if (videoPath) {
      const stat = await fs.stat(videoPath);
      sizeBytes = stat.size;
      if (sizeBytes > maxBytes) {
        throw new Error(`video is larger than ${maxVideoMb} MB`);
      }
    }
    if (!videoPath && !thumbnailPath) {
      throw new Error('yt-dlp produced no video or thumbnail (Instagram may require cookies/login)');
    }

    const frames = videoPath ? await makeFrames(videoPath, tempDir, maxFrames) : [];
    const images = frames.length > 0 ? frames : thumbnailPath ? [thumbnailPath] : [];
    const transcript = await readTranscript(tempDir);

    return makeReelResult(url, tempDir, {
      videoPath,
      thumbnailPath,
      frames: images,
      sizeBytes,
      title: info.title || info.description?.slice(0, 120) || 'Reel',
      description: info.description || '',
      altText: info.alt_text || '',
      transcript,
      uploader: info.uploader || info.channel || '',
      duration: Number(info.duration) || 0,
      thumbnailUrl: info.thumbnail || ''
    });
  } catch (error) {
    if (isTikTok) {
      const clearTemp = async () => {
        try {
          for (const name of await fs.readdir(tempDir)) {
            await fs.rm(path.join(tempDir, name), { recursive: true, force: true }).catch(() => {});
          }
        } catch {
          // ignore cleanup failures
        }
      };
      await clearTemp();
      const failures = [];
      const tryFallback = async (name, fn) => {
        try {
          const reel = await fn();
          noteDiag({ url, fallback: name, ok: true, slideshow: Boolean(reel.isSlideshow), slides: reel.slides?.length || 0 });
          console.log(
            `[reel] TikTok fallback via ${name} used${reel.isSlideshow ? ` (slideshow, ${reel.slides.length} slide(s))` : ''}: ${url}`
          );
          return reel;
        } catch (fallbackError) {
          failures.push(`${name}: ${fallbackError.message}`);
          console.warn(`[reel] TikTok fallback ${name} failed: ${fallbackError.message}`);
          await clearTemp();
          return null;
        }
      };
      const tikwm = process.env.SKIP_TIKWM
        ? null
        : await tryFallback('tikwm', () => fetchTikTokTikwm(url, tempDir, { maxFrames, maxBytes }));
      if (tikwm) return tikwm;
      const page = await tryFallback('page', () => fetchTikTokPage(url, tempDir, { maxFrames, maxBytes }));
      if (page) return page;
      noteDiag({ url, ok: false, error: failures.join(' | '), ytdlp: shortError(error) });
      if (/photo|slideshow|Unsupported URL/i.test(`${error.message}\n${error.stderr || ''}`)) {
        console.log(`[reel] TikTok photo/slideshow post unavailable; routing to default category: ${url}`);
        return makeReelResult(url, tempDir, {
          title: 'TikTok photo post',
          description: '',
          unavailable: true
        });
      }
    }
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
    throw new Error(shortError(error));
  }
}
