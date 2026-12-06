/**
 * 语音条转换。
 *
 * Telegram 的 voice message 只认 ogg/opus（单声道、opus 编码）。Coopanion 侧的 TTS
 * （gpt-sovits / RVC）通常产出 wav，直接发只会变成「音频文件」，不是语音条。
 * 所以这里用本机 ffmpeg 转一道；ffmpeg 不在时如实报错，不假装已转换。
 */

import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, unlinkSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const ALREADY_OGG = /\.(ogg|opus)$/i;
export const AUDIO_EXT_RE = /\.(ogg|oga|opus|wav|mp3|m4a|flac|aac|wma|weba|amr)$/i;

/** 读取文件前 4 字节校验是否为真实 Ogg 容器（`OggS`），防止非音频文件改后缀为 `.ogg` 绕过校验。 */
export function hasOggMagic(filePath: string): boolean {
  try {
    const fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    try {
      const n = readSync(fd, buf, 0, 4, 0);
      return n === 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** 音频文件判定（用于语音条/唱歌策略放行，避免把文档/压缩包伪装成语音或唱歌外发）。 */
export function isAudioFilePath(filePath: string): boolean {
  if (!AUDIO_EXT_RE.test(filePath)) return false;
  if (ALREADY_OGG.test(filePath)) return hasOggMagic(filePath);
  return true;
}

export interface VoiceConvertResult {
  /** 可以直接发送的文件路径。 */
  path: string;
  /** 是否真的转过码。 */
  converted: boolean;
  /** 给人看的说明（回执里带上）。 */
  note?: string;
}

export interface VoiceConvertOptions {
  /** ffmpeg 可执行文件，默认 `ffmpeg`（走 PATH）。 */
  ffmpegPath?: string;
  /** 转码产物放在哪，默认与源文件同目录。 */
  outDir?: string;
  /** 码率，默认 48 kbps——语音条够用且体积小。 */
  bitrateKbps?: number;
  /** 单次转码超时，默认 120 秒。 */
  timeoutMs?: number;
}

export class FfmpegMissingError extends Error {
  constructor() {
    super('本机没有可用的 ffmpeg，无法把音频转成语音条（ogg/opus）；可以在配置里填写 ffmpegPath，或先自行转成 .ogg');
    this.name = 'FfmpegMissingError';
  }
}

/** ffmpeg 是否可用（只缓存 true，避免瞬时超时或运行中刚装好 ffmpeg 后永久判死）。 */
const availability = new Set<string>();
let voiceSeq = 0;

export async function ffmpegAvailable(ffmpegPath = 'ffmpeg'): Promise<boolean> {
  if (availability.has(ffmpegPath)) return true;
  try {
    await run(ffmpegPath, ['-version'], { timeout: 10_000, windowsHide: true });
    availability.add(ffmpegPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 保证返回一个 ogg/opus 文件。
 * - 已经是 ogg/opus：原样返回
 * - 其他格式：调 ffmpeg 转码（`-application voip` 让 Telegram 认成语音）
 */
export async function ensureVoiceOgg(inputPath: string, opts: VoiceConvertOptions = {}): Promise<VoiceConvertResult> {
  if (!existsSync(inputPath)) throw new Error(`文件不存在：${inputPath}`);
  if (ALREADY_OGG.test(inputPath)) {
    if (!hasOggMagic(inputPath)) {
      throw new Error('该 .ogg/.opus 文件不是有效的 Ogg 音频容器，已拒绝当作语音条发送');
    }
    return { path: inputPath, converted: false };
  }

  const ffmpegPath = opts.ffmpegPath?.trim() || 'ffmpeg';
  if (!(await ffmpegAvailable(ffmpegPath))) throw new FfmpegMissingError();

  const outDir = opts.outDir ?? join(inputPath, '..');
  mkdirSync(outDir, { recursive: true });
  const stem = basename(inputPath, extname(inputPath)).replace(/[^\w.-]+/g, '_');
  voiceSeq = (voiceSeq + 1) % 100_000;
  const out = join(outDir, `${stem}-voice-${Date.now()}-${voiceSeq}.ogg`);

  const args = [
    '-y',
    '-i', inputPath,
    '-vn',
    '-c:a', 'libopus',
    '-b:a', `${opts.bitrateKbps ?? 48}k`,
    '-ar', '48000',
    '-ac', '1',
    '-application', 'voip',
    out,
  ];

  const cleanupPartial = (): void => {
    try {
      if (existsSync(out)) unlinkSync(out);
    } catch {
      // 忽略清理失败
    }
  };

  try {
    await run(ffmpegPath, args, { timeout: opts.timeoutMs ?? 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  } catch (error) {
    cleanupPartial();
    const stderr = (error as { stderr?: string }).stderr ?? '';
    const tail = stderr.trim().split('\n').slice(-3).join(' | ');
    throw new Error(`ffmpeg 转码失败${tail ? `：${tail}` : `：${(error as Error).message}`}`);
  }

  if (!existsSync(out) || statSync(out).size === 0) {
    cleanupPartial();
    throw new Error('ffmpeg 跑完了但没产出文件');
  }
  return { path: out, converted: true, note: `已转码为语音条（opus ${opts.bitrateKbps ?? 48}kbps）` };
}
