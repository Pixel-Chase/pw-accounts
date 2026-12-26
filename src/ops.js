import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CONFIG_DIR,
  CONFIG_FILE,
  boundProjects,
  ensureProfileDir,
  isLoginPage,
  resolveTarget,
  saveProject,
  validateAccountName,
  validatePattern,
  validateSelector,
  validateUrl,
} from './config.js';
import {
  closeSession,
  findSession,
  gotoUrl,
  inspectPage,
  listSessions,
  openSession,
  saveCookies,
  writeCookiesSnapshot,
} from './pwcli.js';
import { PWA_HOME, PwaError, readJson } from './util.js';

export async function accountStatus(project) {
  const sessions = await listSessions();
  return Object.entries(project.cfg.accounts).map(([name, entry]) => {
    const session = sessions.find((s) => s.name === name);
    return {
      name,
      url: entry.url ?? '',
      desc: entry.desc ?? '',
      hasProfile: fs.existsSync(path.join(project.home, name)),
      session: session ? (session.headed ? 'headed' : 'headless') : null,
    };
  });
}

export async function closeIfOpen(account, { save = true } = {}) {
  if (!(await findSession(account))) return false;
  await closeSession(account, { save });
  return true;
}

function authFailureReason(account, state) {
  if (isLoginPage(account, state.url)) return 'url';
  if (account.loggedInSelector && !state.loggedIn) return 'selector';
  return null;
}

export async function login(project, account, { log = console.log } = {}) {
  if (!process.stdin.isTTY) {
    throw new PwaError('login 需要交互式终端，请在自己的终端里执行（不要通过 agent 执行）');
  }
  // profile 同一时间只能被一个浏览器使用
  if (await closeIfOpen(account)) log(`已关闭原有会话 ${account.session}`);
  ensureProfileDir(project, account);
  await openSession(account, account.url, { headed: true });
  log(`已在浏览器窗口中打开 ${account.url}`);

  let how;
  let lastCookies;
  try {
    ({ how, lastCookies } = await waitForLogin(account));
  } catch (e) {
    await closeIfOpen(account, { save: false }).catch(() => {});
    throw e;
  }
  if (how === 'cancel') {
    await closeIfOpen(account, { save: false });
    throw new PwaError('已取消登录');
  }
  // 窗口被手动关闭：playwright-cli 守护进程在管道断开时可能强杀浏览器导致 Cookies 未落盘，用轮询缓存的快照兜底
  if (how === 'closed') {
    if (lastCookies) writeCookiesSnapshot(account, lastCookies);
    return { verified: false };
  }
  const state = await inspectPage(account, { includeCookies: true });
  if (state?.cookies) writeCookiesSnapshot(account, state.cookies);
  else if (lastCookies) writeCookiesSnapshot(account, lastCookies);
  await closeIfOpen(account);
  if (!state) return { verified: false };
  const reason = authFailureReason(account, state);
  if (reason === 'url') throw new PwaError(`页面仍停留在登录页（${state.url}），登录未完成`, 3);
  if (reason === 'selector') {
    throw new PwaError(`页面未检测到已登录元素 ${account.loggedInSelector}（${state.url}），登录未完成`, 3);
  }
  return { verified: true, url: state.url };
}

// 页面进入过未登录态、随后变为已登录并稳定几秒，视为登录完成自动保存；任何时候也可以按回车保存。
// how: 'auto' | 'enter' | 'closed'（窗口被关闭）| 'cancel'（Ctrl-C）
async function waitForLogin(account) {
  const ac = new AbortController();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const canAutoDetect = Boolean(account.loginPattern || account.loggedInSelector);
  const hint = canAutoDetect
    ? '完成登录（含验证码）后会自动保存，也可以随时按回车保存'
    : '完成登录（含验证码）后按回车保存';

  let lastCookies = null;
  const byKey = new Promise((resolve) => {
    rl.on('SIGINT', () => resolve('cancel'));
    rl.question(`${hint}… `, { signal: ac.signal }).then(() => resolve('enter'), () => {});
  });
  const byPolling = (async () => {
    let sawLogin = false;
    let last = null;
    let stable = 0;
    while (!ac.signal.aborted) {
      await sleep(1000);
      if (ac.signal.aborted) return;
      const state = await inspectPage(account, { includeCookies: true });
      if (state === null) {
        // 跳转途中查询可能失败，只有会话确实没了才算窗口被关闭
        if (!(await findSession(account))) return 'closed';
        continue;
      }
      if (state.cookies) lastCookies = state.cookies;
      if (canAutoDetect) {
        if (authFailureReason(account, state)) {
          sawLogin = true;
          stable = 0;
        } else if (sawLogin) {
          stable = state.url === last ? stable + 1 : 0;
          if (stable >= 3) return 'auto';
        }
      }
      last = state.url;
    }
  })();

  let how;
  try {
    how = await Promise.race([byKey, byPolling]);
  } finally {
    ac.abort();
    rl.close();
    await byPolling.catch(() => {});
  }
  if (how !== 'enter') process.stdout.write('\n');
  return { how, lastCookies };
}

const LOGIN_URL_TIMEOUT_MS = 20_000;

// 用一次性登录链接登录：链接会经过 SSO、业务系统多次跳转，页面连续几秒停在已登录状态才算成功
export async function openWithLoginUrl(project, account, loginUrl, { headed = false } = {}) {
  if (validateUrl(loginUrl)) throw new PwaError('--login-url 只支持 http / https 地址');
  const created = !fs.existsSync(account.profile);
  ensureProfileDir(project, account);
  let state = null;
  try {
    if (await findSession(account)) await gotoUrl(account, loginUrl);
    else await openSession(account, loginUrl, { headed });

    const deadline = Date.now() + LOGIN_URL_TIMEOUT_MS;
    let last = null;
    let stable = 0;
    while (Date.now() < deadline) {
      await sleep(1000);
      state = await inspectPage(account);
      const ok = state && !authFailureReason(account, state);
      stable = ok && state.url === last ? stable + 1 : 0;
      last = ok ? state.url : null;
      if (stable >= 2) {
        await saveCookies(account);
        return state.url;
      }
    }
  } catch (e) {
    if (created) await reset(account).catch(() => {});
    if (e instanceof PwaError) throw new PwaError(e.message.replaceAll(loginUrl, '登录链接'), e.code);
    throw e;
  }
  // 首次登录就失败时不留下空 profile，避免被当成已有登录态
  if (created) await reset(account);
  // 链接等同于凭据，报错只给出不含查询参数的地址
  const where = state?.url ? state.url.split(/[?#]/)[0] : '未知';
  throw new PwaError(`账号 ${account.name} 使用登录链接后仍未登录（当前页面 ${where}）。链接可能已使用或过期，请重新获取`, 3);
}

export async function open(account, target, { headed = false, warn = console.error } = {}) {
  if (!fs.existsSync(account.profile)) {
    throw new PwaError(`账号 ${account.name} 尚未登录过。请人工执行: pwa login ${account.name}`);
  }
  const url = resolveTarget(account, target);
  const session = await findSession(account);
  if (session) {
    if (headed && !session.headed) warn(`会话已以无界面方式打开，--headed 未生效；需要先 pwa close ${account.name}`);
    await gotoUrl(account, url);
  } else {
    await openSession(account, url, { headed });
  }
  // SPA 的路由守卫或用户信息渲染可能在 load 之后才完成，稍等再判断
  const maxChecks = account.loggedInSelector ? 3 : 1;
  let state = null;
  for (let i = 0; i < maxChecks; i++) {
    await sleep(1000);
    state = await inspectPage(account);
    if (!state || isLoginPage(account, state.url) || state.loggedIn) break;
  }
  if (state) {
    const reason = authFailureReason(account, state);
    if (reason === 'url') {
      throw new PwaError(
        `账号 ${account.name} 未登录或登录态已失效（当前页面 ${state.url}）。请人工执行: pwa login ${account.name}`,
        3,
      );
    }
    if (reason === 'selector') {
      throw new PwaError(
        `账号 ${account.name} 未登录或登录态已失效（当前页面 ${state.url}，未检测到 ${account.loggedInSelector}）。请人工执行: pwa login ${account.name}`,
        3,
      );
    }
  }
  return state?.url ?? null;
}

export async function reset(account) {
  await closeIfOpen(account, { save: false });
  const existed = fs.existsSync(account.profile);
  fs.rmSync(account.profile, { recursive: true, force: true });
  return existed;
}

export function addAccount(project, name, { url, desc, loggedInSelector }) {
  const err = validateAccountName(project, name) ?? validateUrl(url) ?? validateSelector(loggedInSelector);
  if (err) throw new PwaError(err);
  project.cfg.accounts[name] = {
    url,
    ...(desc && { desc }),
    ...(loggedInSelector && { loggedInSelector }),
  };
  saveProject(project);
}

export function updateAccount(project, name, { url, desc, loginPattern, loggedInSelector }) {
  const err = validateUrl(url) ?? validatePattern(loginPattern) ?? validateSelector(loggedInSelector);
  if (err) throw new PwaError(err);
  project.cfg.accounts[name] = {
    url,
    ...(desc && { desc }),
    ...(loginPattern && { loginPattern }),
    ...(loggedInSelector && { loggedInSelector }),
  };
  saveProject(project);
}

export async function removeAccount(project, account) {
  await reset(account);
  delete project.cfg.accounts[account.name];
  saveProject(project);
}

// 找出不再被任何项目使用的 profile：整个 id 目录（项目已删除、重新初始化或来源不明），
// 或者 id 目录下已从配置中移除的账号
export function scanStaleProfiles() {
  if (!fs.existsSync(PWA_HOME)) return [];
  const stale = [];
  for (const d of fs.readdirSync(PWA_HOME, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = path.join(PWA_HOME, d.name);
    const projects = boundProjects(dir);
    // 绑定过的项目里，配置仍指向这个 id 的才算还在用
    const live = projects
      .map((root) => ({ root, cfg: readJson(path.join(root, CONFIG_DIR, CONFIG_FILE)) }))
      .filter((p) => p.cfg?.id === d.name);
    if (!projects.length) {
      stale.push({ dir, label: d.name, reason: '来源不明', orphan: false });
    } else if (!live.length) {
      stale.push({ dir, label: d.name, reason: `项目已删除或已重新初始化：${projects.join('、')}`, orphan: true });
    } else {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() && !live.some((p) => Object.hasOwn(p.cfg.accounts ?? {}, e.name))) {
          const where = live.map((p) => p.root).join('、');
          stale.push({ dir: path.join(dir, e.name), label: `${d.name}/${e.name}`, reason: `账号已从 ${where} 的配置中移除`, orphan: true });
        }
      }
    }
  }
  return stale;
}

// 仍有浏览器在用的目录跳过，避免删掉正被锁定的 profile
export async function deleteProfiles(dirs) {
  const inUse = (await listSessions({ all: true })).map((s) => s.userDataDir).filter(Boolean);
  const deleted = [];
  const skipped = [];
  for (const dir of dirs) {
    if (inUse.some((u) => u === dir || u.startsWith(dir + path.sep))) {
      skipped.push(dir);
      continue;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    deleted.push(dir);
  }
  return { deleted, skipped };
}
