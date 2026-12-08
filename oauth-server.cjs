'use strict';

const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash, createHmac, randomBytes, sign, timingSafeEqual } = require('node:crypto');

const api = 'https://api.github.com';
const github = 'https://github.com';
const file = '/repos/sinnyan/todo-db/contents/data/todo.json';
const statuses = ['未开始', '进行中', '有问题', '已完成'];
const accountId = 58349080; // GitHub's immutable ID for sinnyan.
const sessionCookie = '__Host-todo_session';
const flowCookie = '__Host-todo_oauth';
const sessionSeconds = 30 * 24 * 60 * 60;

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

function cookie(name, value, maxAge) {
  return name + '=' + value + '; Path=/; Max-Age=' + maxAge + '; HttpOnly; Secure; SameSite=Lax';
}

function createHandler(env = process.env, requestGitHub = fetch) {
  const { TODO_ORIGIN, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_INSTALLATION_ID,
    GITHUB_PRIVATE_KEY, TODO_SESSION_SECRET } = env;
  if (!TODO_ORIGIN || new URL(TODO_ORIGIN).origin !== TODO_ORIGIN || !TODO_ORIGIN.startsWith('https://')
      || !GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET || !/^\d+$/.test(GITHUB_INSTALLATION_ID || '')
      || !GITHUB_PRIVATE_KEY || !TODO_SESSION_SECRET || TODO_SESSION_SECRET.length < 43) {
    throw new Error('Configure TODO_ORIGIN, the GitHub App credentials and a random TODO_SESSION_SECRET.');
  }
  const page = readFileSync(join(__dirname, 'todo-dashboard-oauth.html'), 'utf8');
  const callback = TODO_ORIGIN + '/auth/callback';
  let installation;
  let renewing;

  function seal(data) {
    const body = Buffer.from(JSON.stringify(data)).toString('base64url');
    return body + '.' + createHmac('sha256', TODO_SESSION_SECRET).update(body).digest('base64url');
  }

  function session(req, name) {
    const value = req.headers.cookie?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
    if (!value || !/^[\w-]+\.[\w-]{43}$/.test(value)) return null;
    const [body] = value.split('.');
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url'));
      if (timingSafeEqual(Buffer.from(value), Buffer.from(seal(data))) && data.expires > Date.now()) return data;
    } catch { /* An invalid cookie starts a new login. */ }
    return null;
  }

  async function githubJson(url, options = {}) {
    let response;
    try {
      response = await requestGitHub(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (response.ok) return await response.json();
    } catch {
      throw failure(502, '暂时无法访问 GitHub，请重试。');
    }
    throw failure(response.status === 409 ? 409 : 502, 'GitHub 暂时无法完成请求，请重试。');
  }

  function headers(token) {
    return { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token, 'X-GitHub-Api-Version': '2026-03-10' };
  }

  async function installationToken() {
    if (installation?.expires > Date.now() + 60000) return installation.token;
    if (!renewing) {
      renewing = (async () => {
        const now = Math.floor(Date.now() / 1000);
        const prefix = Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url') + '.'
          + Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: GITHUB_CLIENT_ID })).toString('base64url');
        const jwt = prefix + '.' + sign('RSA-SHA256', Buffer.from(prefix),
          GITHUB_PRIVATE_KEY.replace(/\\n/g, '\n')).toString('base64url');
        const minted = await githubJson(api + '/app/installations/' + GITHUB_INSTALLATION_ID + '/access_tokens', {
          method: 'POST',
          headers: { ...headers(jwt), 'Content-Type': 'application/json' },
          body: JSON.stringify({ repositories: ['todo-db'], permissions: { contents: 'write' } })
        });
        if (!minted.token || !Number.isFinite(Date.parse(minted.expires_at))) {
          throw failure(502, '无法取得待办仓库的授权。');
        }
        installation = { token: minted.token, expires: Date.parse(minted.expires_at) };
        return installation.token;
      })().finally(() => { renewing = undefined; });
    }
    return renewing;
  }

  async function readTodos() {
    const result = await githubJson(api + file + '?ref=main', { headers: headers(await installationToken()) });
    const data = JSON.parse(Buffer.from(result.content, 'base64').toString('utf8'));
    if (!result.sha || data.version !== 1 || typeof data.updated_at !== 'string' || !Array.isArray(data.items)
        || data.items.some(item => typeof item?.id !== 'string' || typeof item.title !== 'string' || !statuses.includes(item.status))
        || new Set(data.items.map(item => item.id)).size !== data.items.length) {
      throw failure(502, '待办文件格式不正确。');
    }
    return { data, sha: result.sha };
  }

  async function changeTodo({ id, status } = {}) {
    if (typeof id !== 'string' || !id || (status !== null && !statuses.includes(status))) {
      throw failure(400, '待办编号或状态无效。');
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, sha } = await readTodos();
      const item = data.items.find(entry => entry.id === id);
      if (!item || item.status === status) return { database: data, changed: false };
      if (status === null) data.items = data.items.filter(entry => entry.id !== id);
      else item.status = status;
      data.updated_at = new Date().toISOString();
      try {
        await githubJson(api + file, {
          method: 'PUT',
          headers: { ...headers(await installationToken()), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            branch: 'main', sha, message: status === null ? 'Delete todo' : 'Update todo status',
            content: Buffer.from(JSON.stringify(data, null, 2) + '\n').toString('base64')
          })
        });
        return { database: data, changed: true };
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
    throw failure(409, '待办文件被同时修改，请刷新后重试。');
  }

  async function body(req) {
    if (req.body !== undefined) {
      if (Buffer.byteLength(typeof req.body === 'string' ? req.body : JSON.stringify(req.body)) > 4096) throw failure(413, '请求太大。');
      try { return typeof req.body === 'string' ? JSON.parse(req.body) : req.body; }
      catch { throw failure(400, '请求内容无效。'); }
    }
    let incoming = '';
    for await (const chunk of req) {
      incoming += chunk;
      if (Buffer.byteLength(incoming) > 4096) throw failure(413, '请求太大。');
    }
    try { return JSON.parse(incoming); }
    catch { throw failure(400, '请求内容无效。'); }
  }

  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    const redirect = (to, setCookie) => res.writeHead(303, { Location: to, 'Set-Cookie': setCookie }).end();
    try {
      const url = new URL(req.url, TODO_ORIGIN);
      const route = req.method + ' ' + url.pathname;
      if (route === 'GET /') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
      if (route === 'GET /api/session') return json(200, { signedIn: session(req, sessionCookie)?.user === accountId });
      if (route === 'GET /auth/login') {
        const state = randomBytes(32).toString('base64url');
        const verifier = randomBytes(32).toString('base64url');
        const params = new URLSearchParams({
          client_id: GITHUB_CLIENT_ID, redirect_uri: callback, state, allow_signup: 'false',
          code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')
        });
        return redirect(github + '/login/oauth/authorize?' + params, cookie(flowCookie,
          seal({ state, verifier, expires: Date.now() + 600000 }), 600));
      }
      if (route === 'GET /auth/callback') {
        const clear = cookie(flowCookie, '', 0);
        const flow = session(req, flowCookie);
        const code = url.searchParams.get('code');
        if (!flow || !code || !flow.state || flow.state !== url.searchParams.get('state')) {
          return redirect('/?login=retry', clear);
        }
        try {
          const exchanged = await githubJson(github + '/login/oauth/access_token', {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, client_secret: GITHUB_CLIENT_SECRET,
              code, redirect_uri: callback, code_verifier: flow.verifier })
          });
          if (!exchanged.access_token) return redirect('/?login=retry', clear);
          const user = await githubJson(api + '/user', { headers: headers(exchanged.access_token) });
          if (user.id !== accountId) return redirect('/?login=denied', clear);
          const signed = seal({ user: accountId, expires: Date.now() + sessionSeconds * 1000 });
          return redirect('/', [clear, cookie(sessionCookie, signed, sessionSeconds)]);
        } catch {
          return redirect('/?login=unavailable', clear);
        }
      }
      if (route === 'GET /api/todos' || route === 'POST /api/todos' || route === 'POST /auth/logout') {
        if (req.method === 'POST' && req.headers.origin !== TODO_ORIGIN) return json(403, { error: '请从待办网页操作。' });
        if (route === 'POST /auth/logout') {
          res.setHeader('Set-Cookie', cookie(sessionCookie, '', 0));
          return json(200, {});
        }
        if (session(req, sessionCookie)?.user !== accountId) return json(401, { error: '请使用 GitHub 登录。' });
        if (route === 'GET /api/todos') return json(200, { database: (await readTodos()).data });
        if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(415, { error: '请求格式无效。' });
        return json(200, await changeTodo(await body(req) ?? {}));
      }
      return json(404, { error: '未找到页面。' });
    } catch (error) {
      return json(error.status || 500, { error: error.status ? error.message : '待办服务暂时无法完成请求。' });
    }
  };
}

module.exports = { createHandler };
if (require.main === module) {
  const port = Number(process.env.PORT || 8080);
  createServer({ requestTimeout: 20000, headersTimeout: 10000 }, createHandler()).listen(port);
}
