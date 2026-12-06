/**
 * S-07：资源目录的防手滑校验。
 *
 * 面板上「媒体目录」填一个路径就保存——但如果填的是 `C:\`、`C:\Windows`、
 * `%USERPROFILE%` 这种宽目录，等于把整块盘交给"查找本地媒体 / 发送文件"的扫描与发送逻辑。
 * 虽然发送侧还有黑名单兜底（S-01），但**宽目录本身就不该被接受**：扫一次要几秒，
 * 索引会塞满无关文件，还会把私人文件暴露成"可以发出去"的候选。
 *
 * 这里只做"明显不该填的"拦截，正常子目录一律放行，避免误伤。
 */

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, parse, resolve, sep } from 'node:path';

export type DirCheck = { ok: true; path: string } | { ok: false; reason: string };

function stripWinExtendedPrefix(p: string): string {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

function norm(value: string): string {
  let target = resolve(value);
  try {
    // 展开符号链接 / junction，防止通过软链绕过盘符根或系统目录校验
    target = realpathSync.native(target);
  } catch {
    // 路径不存在时退回 resolve
  }
  const unified = stripWinExtendedPrefix(target).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

function isUncPath(value: string): boolean {
  return /^(\\\\|\/\/)/.test(value) || /^\\\\\?\\unc\\/i.test(value);
}

/** 系统目录清单（存在才比较，避免在别的平台上乱拦）。 */
function systemRoots(): string[] {
  if (process.platform === 'win32') {
    const names = ['WINDIR', 'SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData'];
    return names
      .map((name) => process.env[name])
      .filter((value): value is string => Boolean(value && isAbsolute(value)))
      .map(norm);
  }
  return ['/etc', '/usr', '/bin', '/sbin', '/lib', '/var', '/boot', '/System', '/Library']
    .filter((dir) => existsSync(dir))
    .map(norm);
}

/** 用户主目录及其父目录（如 `C:\Users\xxx`、`C:\Users`、`/home/xxx`、`/home`、`/Users`、`/root`）。 */
function homeRoots(): string[] {
  const out = new Set<string>();
  const home = process.env.USERPROFILE || process.env.HOME;
  if (home && isAbsolute(home)) {
    out.add(norm(home));
    const parent = dirname(resolve(home));
    if (parent && parent !== resolve(home) && norm(parent) !== norm(parse(parent).root)) {
      out.add(norm(parent));
    }
  }
  for (const extra of process.platform === 'win32' ? [] : ['/home', '/Users', '/root']) {
    if (existsSync(extra)) out.add(norm(extra));
  }
  return [...out];
}

/**
 * 校验一个资源目录能不能用。
 *
 * 拒绝：盘符根（`C:\`）、跨盘符联接到根、UNC 共享根或管理共享（`\\host\C$`）、
 * 系统目录及其子目录、用户主目录及其父目录（`C:\Users` / `/home`）。
 * 允许：普通子目录（例如 `D:\media\output`）。
 */
export function checkResourceDir(raw: string): DirCheck {
  const value = (raw ?? '').trim();
  if (!value) return { ok: false, reason: '路径为空' };
  if (!isAbsolute(value)) return { ok: false, reason: '要填绝对路径（例如 D:\\output）' };

  // UNC 共享根或管理共享（\\server、\\server\share、\\localhost\C$、//server/share）
  if (isUncPath(value)) {
    const cleaned = value.replace(/^\\\\\?\\unc\\/i, '').replace(/^[\\/]+/, '');
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    if (parts.length <= 2) return { ok: false, reason: '这是网络共享的根目录，太宽了' };
    if (parts.some((p) => p.endsWith('$'))) return { ok: false, reason: '不能使用 Windows 管理共享路径（如 C$）' };
  }

  const parsed = parse(value);
  // `C:\` 或 `/` 这种本身就是根的
  if (norm(value) === norm(parsed.root)) {
    return { ok: false, reason: '这是盘符根目录，太宽了；请填具体的子目录' };
  }

  if (!existsSync(value)) return { ok: false, reason: '这个路径不存在' };
  try {
    if (!statSync(value).isDirectory()) return { ok: false, reason: '这是文件，不是目录' };
  } catch {
    return { ok: false, reason: '这个路径读不了（权限不足？）' };
  }

  // 解析规范真实路径，防止跨盘符软链/联接绕过盘符根或系统目录校验
  let canonical = resolve(value);
  try {
    canonical = stripWinExtendedPrefix(realpathSync.native(canonical));
  } catch {
    // 回落到 resolve
  }
  if (isUncPath(canonical)) {
    const cleaned = canonical.replace(/^[\\/]+/, '');
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    if (parts.length <= 2 || parts.some((p) => p.endsWith('$'))) {
      return { ok: false, reason: '这是受限的网络共享路径，太宽了' };
    }
  }
  const canonicalParsed = parse(canonical);
  if (norm(canonical) === norm(canonicalParsed.root)) {
    return { ok: false, reason: '这是盘符根目录（或指向根目录的链接），太宽了；请填具体的子目录' };
  }

  const target = norm(canonical);
  for (const root of systemRoots()) {
    if (target === root || target.startsWith(`${root}${sep}`)) {
      return { ok: false, reason: '系统目录不能当资源目录' };
    }
  }
  for (const home of homeRoots()) {
    if (target === home) return { ok: false, reason: '用户主目录本身太宽，请选它下面的具体文件夹' };
  }
  return { ok: true, path: canonical };
}

/** 目录里文件特别多时给一句提醒（不拦，只提醒；限制扫描深度与目录数，不阻塞主线程）。 */
export function dirSizeHint(dir: string, limit = 5000): string | undefined {
  const MAX_DIRS = 500;
  const MAX_DEPTH = 4;
  let count = 0;
  let visitedDirs = 0;
  const stack: Array<{ path: string; depth: number }> = [{ path: dir, depth: 0 }];
  while (stack.length && count <= limit && visitedDirs < MAX_DIRS) {
    const current = stack.pop()!;
    visitedDirs += 1;
    let entries;
    try {
      entries = readdirSync(current.path, { withFileTypes: true });
    } catch {
      // 单个无权限子目录跳过，不中断整体统计
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (current.depth < MAX_DEPTH) stack.push({ path: `${current.path}${sep}${entry.name}`, depth: current.depth + 1 });
      } else {
        count += 1;
      }
      if (count > limit) break;
    }
  }
  return count > limit ? `这个目录文件很多（>${limit}），扫描会慢，建议选更具体的子目录` : undefined;
}

/** 目录的显示名（面板/日志用）：末两级，避免暴露完整路径。 */
export function dirLabel(dir: string): string {
  const clean = resolve(dir);
  const parent = dirname(clean);
  return parent === clean ? clean : `${parent.split(sep).pop()}${sep}${clean.split(sep).pop()}`;
}
