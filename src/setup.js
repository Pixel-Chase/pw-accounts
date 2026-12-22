import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_VERSION, pwcli, systemChrome } from './pwcli.js';
import { PwaError } from './util.js';

const SKILL_SRC = fileURLToPath(new URL('../skill/SKILL.md', import.meta.url));
const IGNORE_LINES = ['.playwright/', '.playwright-cli/'];

async function chromiumPath() {
  const { stdout } = await pwcli(['install-browser', 'chromium', '--no-shell', '--dry-run']);
  return stdout.match(/\(playwright chromium v\d+\)\s*\n\s*Install location:\s*(.+)/)?.[1].trim() ?? null;
}

// 装了系统 Chrome 就直接用，不需要再下载 Chromium
async function browserStatus() {
  const chrome = systemChrome();
  if (chrome) return { name: '系统 Chrome', path: chrome, ok: true };
  const chromium = await chromiumPath();
  return { name: 'Chromium', path: chromium, ok: Boolean(chromium && fs.existsSync(chromium)) };
}

async function installBrowser() {
  const { code } = await pwcli(['install-browser', 'chromium', '--no-shell'], { inherit: true });
  if (code !== 0) throw new PwaError('Chromium 安装失败');
}

// 各 agent 会读取的用户级 skill 目录，第一个是默认安装位置；Codex 同时读取 ~/.codex/skills 与 ~/.agents/skills
const AGENTS = [
  { root: '.claude', skillDirs: ['.claude/skills'] },
  { root: '.codex', skillDirs: ['.codex/skills', '.agents/skills'] },
];

// 每个 agent 已装在哪里就用哪里（多处都有则都要保持最新），都没装且该 agent 存在时用默认位置。
// 这些目录之间常互相软链，返回去重后的真实路径
function skillTargets() {
  const home = os.homedir();
  const targets = new Set();
  for (const { root, skillDirs } of AGENTS) {
    const dirs = skillDirs.map((d) => path.join(home, d));
    const installed = dirs.map((d) => path.join(d, 'pw-accounts', 'SKILL.md')).filter((f) => fs.existsSync(f));
    if (installed.length) {
      for (const f of installed) targets.add(fs.realpathSync(f));
    } else if (fs.existsSync(path.join(home, root))) {
      const dir = fs.existsSync(dirs[0]) ? fs.realpathSync(dirs[0]) : dirs[0];
      targets.add(path.join(dir, 'pw-accounts', 'SKILL.md'));
    }
  }
  return [...targets];
}

const skillUpToDate = (target) =>
  fs.existsSync(target) && fs.readFileSync(target, 'utf8') === fs.readFileSync(SKILL_SRC, 'utf8');

function installSkill() {
  const targets = skillTargets();
  for (const target of targets) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(SKILL_SRC, target);
  }
  return targets;
}

// 返回全局 gitignore 文件及缺少的条目；没装 git 时返回 null
function ignoreStatus() {
  const r = spawnSync('git', ['config', '--global', 'core.excludesFile'], { encoding: 'utf8' });
  if (r.error) return null;
  const configured = r.stdout.trim().replace(/^~(?=$|\/)/, os.homedir());
  const file =
    configured || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'git', 'ignore');
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()) : [];
  return { file, missing: IGNORE_LINES.filter((l) => !lines.includes(l)) };
}

function setupGitignore() {
  const status = ignoreStatus();
  if (!status?.missing.length) return status;
  fs.mkdirSync(path.dirname(status.file), { recursive: true });
  const prev = fs.existsSync(status.file) ? fs.readFileSync(status.file, 'utf8') : '';
  const sep = prev && !prev.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(status.file, `${sep}${status.missing.join('\n')}\n`);
  return status;
}

// 刚安装或升级后还没执行 pwa setup 的迹象：既没有系统 Chrome 也缺 Chromium，或已装的 agent skill 不是当前版本
export async function pendingSetup() {
  const pending = [];
  if (!(await browserStatus()).ok) pending.push('Chromium 未安装');
  const targets = skillTargets();
  if (targets.length && !targets.every(skillUpToDate)) pending.push('agent skill 未安装或不是当前版本');
  return pending;
}

export async function setup(log = console.log) {
  const browser = await browserStatus();
  if (browser.ok) {
    log(`${browser.name} 已安装：${browser.path}`);
  } else {
    log('下载 Chromium（约 120 MB）…');
    await installBrowser();
  }

  const targets = installSkill();
  if (targets.length) for (const t of targets) log(`已安装 agent skill：${t}`);
  else log('未发现 ~/.claude 或 ~/.codex，跳过 agent skill 安装');

  const ignore = setupGitignore();
  if (!ignore) log('未找到 git，跳过全局 gitignore');
  else if (ignore.missing.length) log(`已写入全局 gitignore ${ignore.file}：${ignore.missing.join(' ')}`);
  else log(`全局 gitignore 已包含 ${IGNORE_LINES.join(' ')}`);
}

// 每项 { name, ok, detail, fix? }
export async function doctor() {
  const checks = [];
  const [major, minor] = process.versions.node.split('.').map(Number);
  checks.push({
    name: 'Node.js',
    ok: major > 20 || (major === 20 && minor >= 12),
    detail: process.version,
    fix: '需要 Node.js 20.12 及以上',
  });

  const browser = await browserStatus();
  checks.push({
    name: browser.name,
    ok: browser.ok,
    detail: `@playwright/cli ${CLI_VERSION}${browser.path ? `，${browser.path}` : ''}`,
    fix: '安装 Google Chrome，或执行 pwa setup 下载 Chromium',
  });

  if (process.platform === 'linux') {
    checks.push({
      name: '图形界面',
      ok: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
      detail: `DISPLAY=${process.env.DISPLAY ?? ''}`,
      fix: 'pwa login 需要弹出浏览器窗口。WSL 下确认 WSLg 可用，异常时在 Windows 侧执行 wsl --shutdown 后重开终端',
    });
  }

  const targets = skillTargets();
  checks.push({
    name: 'agent skill',
    ok: targets.length > 0 && targets.every(skillUpToDate),
    detail: targets.join('，') || '未发现 ~/.claude 或 ~/.codex',
    fix: '执行 pwa setup',
  });

  const ignore = ignoreStatus();
  checks.push({
    name: '全局 gitignore',
    ok: Boolean(ignore && !ignore.missing.length),
    detail: ignore ? ignore.file : '未找到 git',
    fix: '执行 pwa setup',
  });

  return checks;
}
