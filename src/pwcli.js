import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PwaError, readJson } from './util.js';

const require = createRequire(import.meta.url);
// 用依赖里锁定版本的 playwright-cli，不走 npx：首次调用无需下载，各人机器上的浏览器版本也一致
const CLI = require.resolve('@playwright/cli/playwright-cli.js');
export const CLI_VERSION = require('@playwright/cli/package.json').version;

// 与 playwright-core 中 chrome 通道的查找位置一致
const CHROME_PATHS = {
  linux: ['/opt/google/chrome/chrome'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  win32: [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']]
    .filter(Boolean)
    .map((dir) => path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')),
};

export const systemChrome = () => (CHROME_PATHS[process.platform] ?? []).find((p) => fs.existsSync(p)) ?? null;

export function pwcli(args, { inherit = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => (stdout += d));
    child.stderr?.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function run(args, what) {
  const r = await pwcli(args);
  if (r.code !== 0) throw new PwaError(`${what}失败：${(r.stderr || r.stdout).trim()}`);
  return r;
}

// 默认只列出当前工作区（项目）的会话；all 时列出所有项目的
export async function listSessions({ all = false } = {}) {
  const { code, stdout } = await pwcli(['list', '--json', ...(all ? ['--all'] : [])]);
  if (code !== 0) return [];
  try {
    return JSON.parse(stdout).browsers ?? [];
  } catch {
    return [];
  }
}

export async function findSession(account) {
  return (await listSessions()).find((s) => s.name === account.session) ?? null;
}

function launchError(account, r) {
  const out = (r.stderr || r.stdout).trim();
  // 原始报错建议执行 playwright-cli install-browser，而这里没有全局的 playwright-cli
  if (out.includes('is not installed; expected executable')) return new PwaError('Chromium 未安装，请执行 pwa setup');
  // 去掉 daemon 的堆栈，只保留错误行
  const errors = out.split('\n').filter((l) => l.startsWith('Error: ') && !l.includes('Daemon pid='));
  return new PwaError(`打开会话 ${account.session} 失败：${errors.length ? errors.join('\n') : out}`);
}

async function launchBrowser(account, url, { headed = false } = {}) {
  const browser = systemChrome() ? 'chrome' : 'chromium';
  const args = [`-s=${account.session}`, 'open', ...(url ? [url] : []), '--browser', browser, '--profile', account.profile];
  const r = await pwcli(headed ? [...args, '--headed'] : args);
  if (r.code !== 0) throw launchError(account, r);
  return r;
}

export function writeCookiesSnapshot(account, cookies) {
  if (!Array.isArray(cookies) || !fs.existsSync(account.profile)) return;
  const tmp = `${account.cookiesFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cookies, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, account.cookiesFile);
}

export function touchCookiesSnapshot(account) {
  if (!fs.existsSync(account.cookiesFile)) return;
  const now = new Date();
  fs.utimesSync(account.cookiesFile, now, now);
}

function readSavedCookies(account) {
  if (!fs.existsSync(account.cookiesFile)) return null;
  const raw = readJson(account.cookiesFile);
  if (!Array.isArray(raw)) return null;
  const nowSec = Date.now() / 1000;
  const cookies = raw.filter(
    (c) => c && typeof c.name === 'string' && (!c.expires || c.expires < 0 || c.expires > nowSec),
  );
  const snapMtime = fs.statSync(account.cookiesFile).mtimeMs;
  const dbPath = path.join(account.profile, 'Default', 'Cookies');
  const dbMtime = fs.existsSync(dbPath) ? fs.statSync(dbPath).mtimeMs : 0;
  // 快照不早于 Default/Cookies（留 5s 余量）时以快照为准；若会话曾因空闲超时自行退出，Default/Cookies 更新，只补齐会话 cookie 等缺失项
  return { cookies, authoritative: snapMtime + 5000 >= dbMtime };
}

async function restoreCookies(account, saved) {
  const tmpScript = path.join(account.profile, `.pwa-restore-${process.pid}.js`);
  const code = `async (page) => {
    const saved = ${JSON.stringify(saved.cookies)};
    if (${JSON.stringify(saved.authoritative)}) {
      await page.context().clearCookies();
      if (saved.length) await page.context().addCookies(saved);
      return;
    }
    if (!saved.length) return;
    const existing = await page.context().cookies();
    const keys = new Set(existing.map((c) => \`\${c.name}\\0\${c.domain}\\0\${c.path}\`));
    const missing = saved.filter((c) => !keys.has(\`\${c.name}\\0\${c.domain}\\0\${c.path}\`));
    if (missing.length) await page.context().addCookies(missing);
  }`;
  try {
    fs.writeFileSync(tmpScript, code, { mode: 0o600 });
    await run([`-s=${account.session}`, 'run-code', `--filename=${tmpScript}`, '--raw'], `恢复会话 ${account.session} 的 cookie `);
  } finally {
    fs.rmSync(tmpScript, { force: true });
  }
}

// 优先用系统 Chrome；没装时显式指定 chromium，用 pwa setup 下载的 Playwright Chromium。
// 有旁路 cookie 快照时先打开空白页注入 cookie 再跳转，避免首屏无 cookie 请求直接被重定向到登录页。
export async function openSession(account, url, { headed = false } = {}) {
  const saved = readSavedCookies(account);
  if (!saved || (!saved.cookies.length && !saved.authoritative)) {
    return launchBrowser(account, url, { headed });
  }
  await launchBrowser(account, null, { headed });
  try {
    await restoreCookies(account, saved);
    return await gotoUrl(account, url);
  } catch (e) {
    await pwcli([`-s=${account.session}`, 'close']).catch(() => {});
    throw e;
  }
}

export const gotoUrl = (account, url) => run([`-s=${account.session}`, 'goto', url], `跳转到 ${url} `);

export async function saveCookies(account) {
  const { code, stdout } = await pwcli([
    `-s=${account.session}`,
    'run-code',
    '--raw',
    'async (page) => await page.context().cookies()',
  ]);
  if (code !== 0) return null;
  try {
    const cookies = JSON.parse(stdout.trim());
    if (!Array.isArray(cookies)) return null;
    writeCookiesSnapshot(account, cookies);
    return cookies;
  } catch {
    return null;
  }
}

export async function closeSession(account, { save = true } = {}) {
  if (save) await saveCookies(account);
  const r = await run([`-s=${account.session}`, 'close'], `关闭会话 ${account.session} `);
  if (save) touchCookiesSnapshot(account);
  return r;
}

export async function inspectPage(account, { includeCookies = false } = {}) {
  const code = `async (page) => {
    const url = page.url();
    const cookies = ${includeCookies} ? await page.context().cookies() : undefined;
    const sel = ${JSON.stringify(account.loggedInSelector || '')};
    if (!sel) return { url, loggedIn: true, cookies };
    const check = await page.evaluate((s) => {
      try { return { loggedIn: Boolean(document.querySelector(s)) }; }
      catch (e) { return { selectorError: e.message }; }
    }, sel).catch(() => ({ loggedIn: false }));
    return { url, ...check, cookies };
  }`;
  const { code: exitCode, stdout } = await pwcli([`-s=${account.session}`, 'run-code', '--raw', code]);
  if (exitCode !== 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (parsed?.selectorError) {
    throw new PwaError(`账号 ${account.name} 的 loggedInSelector 无效（${account.loggedInSelector}）：${parsed.selectorError}`);
  }
  return parsed ?? null;
}

export async function currentUrl(account) {
  return (await inspectPage(account))?.url ?? null;
}
