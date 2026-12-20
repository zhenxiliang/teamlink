// HTTP 接口。除了健康检查、安装脚本、连接器包和加入团队，所有请求都要用设备私钥签名，并带协议头。
// 这一版的连接器只用 /api/v2/ 下的路径：旧服务器没有这些路径，验签之前就回 404，不会记送达、建成员。
// 旧路径只给没带协议头（或版本更低）的旧连接器：不执行处理逻辑、不记送达，按接口给出升级提示；带着协议头来的返回 404。

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { verifyRequest } from '../shared/crypto.ts';
import { ENDPOINTS } from '../shared/endpoints.ts';
import { DEVICE_UNKNOWN, FEATURES_BASIS, FEATURES_HEADER, PROTOCOL, PROTOCOL_HEADER, type LegacyInboxResponse } from '../shared/protocol.ts';
import { createRoutes, join, jsonObject } from './routes.ts';
import type { MemberRow } from './db.ts';
import type { Engine } from './engine.ts';
import { ApiError } from './service.ts';

const MAX_BODY = 1024 * 1024;
const CLOCK_SKEW_MS = 5 * 60_000;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      if (size > MAX_BODY) return; // 超过上限以后只排空，不再缓存
      size += c.length;
      if (size > MAX_BODY) {
        chunks.length = 0;
        // 不能 destroy 请求：和响应共用连接，客户端会收到断线而不是 413。
        reject(new ApiError(413, '请求体太大'));
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (size <= MAX_BODY) resolve(Buffer.concat(chunks, size).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/** 每个响应都带协议版本头，连接器据此知道服务器是哪一版。 */
function send(res: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', [PROTOCOL_HEADER]: String(PROTOCOL) });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const INSTALL_SCRIPT = fileURLToPath(new URL('./install.sh', import.meta.url));
const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** 安装脚本里的服务器地址来自 Host 头，会写进 shell 脚本，所以只接受主机名或 IP 加端口。 */
const SAFE_HOST = /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:\d{1,5})?$/;

/** 请求是不是走 HTTPS 来的：服务器自己开着 HTTPS，或者经过 HTTPS 反向代理。这个头只会让地址从 http 变成 https，伪造了也没有好处。 */
const httpsVia = (req: IncomingMessage) => (req.socket as Partial<TLSSocket>).encrypted === true || req.headers['x-forwarded-proto'] === 'https';

/** 这台服务器在请求方眼里的地址；Host 不合法时返回 null。 */
function serverAddress(req: IncomingMessage): string | null {
  const host = req.headers.host ?? '';
  return SAFE_HOST.test(host) ? `${httpsVia(req) ? 'https' : 'http'}://${host}` : null;
}

/** 升级时让用户在仓库目录重跑的接入命令。 */
const installCommand = (req: IncomingMessage) => `curl -fsSL ${serverAddress(req) ?? '<服务器地址>'}/install.sh | bash`;

/** 开工、收尾检查和 426 共用的升级提示。 */
function upgradeText(req: IncomingMessage): string {
  return `本机的 teamlink 连接器太旧，消息先在服务器上排队。请你的用户在仓库目录运行 ${installCommand(req)} 升级；用 Codex 的，升级后在 /hooks 里重新信任一次。`;
}

/**
 * 旧连接器的请求，按接口分别处理：
 * 开工、收尾检查返回旧结构，旧版 renderInbox 能原样渲染出升级提示；每次操作的 activity 返回空的旧结构，免得每次都插一遍；
 * 发消息返回 429（旧发件箱会留着文件，升级后由新连接器补发；旧命令行把正文打给 AI，所以正文要说清楚没发出、升级后重发）；其余接口返回 426。
 */
function legacy(req: IncomingMessage, res: ServerResponse, route: string) {
  const text = upgradeText(req);
  switch (route) {
    case 'POST /api/sessions/start':
    case 'POST /api/sessions/stop-check':
      return send(res, 200, { notices: [], retractions: [], overflow: [{ id: 'teamlink', title: text }] } satisfies LegacyInboxResponse);
    case 'POST /api/activity':
      return send(res, 200, { notices: [], retractions: [], overflow: [] } satisfies LegacyInboxResponse);
    case 'POST /api/notices':
      return send(res, 429, { error: `这条消息没有发出：本机的 teamlink 连接器太旧。请你的用户在仓库目录运行 ${installCommand(req)} 升级，升级后重发这条。` });
    default:
      return send(res, 426, { error: text });
  }
}

/** HTTPS 用的证书和私钥（PEM 文本）。 */
export interface TlsMaterial {
  cert: string;
  key: string;
}

/** 给了证书就开 HTTPS（Node 自带的 https，同一套处理逻辑），没给就是 HTTP。 */
export function createApi(engine: Engine, tls?: TlsMaterial): Server {
  const store = engine.store;
  // 防重放：签名在有效期内只能用一次
  const seen = new Map<string, number>();

  function authenticate(req: IncomingMessage, path: string, raw: string): MemberRow {
    const deviceId = req.headers['x-tl-device'];
    const ts = req.headers['x-tl-ts'];
    const sig = req.headers['x-tl-sig'];
    if (typeof deviceId !== 'string' || typeof ts !== 'string' || typeof sig !== 'string') throw new ApiError(401, '缺少签名');
    // 只接受纯数字：别的写法转成 NaN，下面的比较永远不成立，等于不查过期
    if (!/^\d{1,15}$/.test(ts) || Math.abs(store.clock() - Number(ts)) > CLOCK_SKEW_MS) throw new ApiError(401, '签名已过期，检查本机时间');
    // 只接受标准写法的 base64：Buffer 解码时会忽略空白和多余的补位，换种写法就能绕过下面的防重放
    if (Buffer.from(sig, 'base64').toString('base64') !== sig) throw new ApiError(401, '签名格式不对');
    const device = store.device(deviceId);
    // 设备被吊销、成员被移出以后走到这里：说清楚，不然只看到“签名无效”，不知道要重新加入
    if (!device) throw new ApiError(401, `${DEVICE_UNKNOWN}：找管理员要一个邀请码，重新运行接入命令`);
    if (!verifyRequest(device.public_key, req.method ?? 'GET', path, ts, raw, sig)) throw new ApiError(401, '签名无效');
    const now = store.clock();
    // 固定保留期，按到达次序只清掉过期前缀，不在每个请求上遍历整个窗口。
    // 系统时间回拨最多让后面的条目多留一会儿，不提前丢弃。
    for (const [key, expires] of seen) {
      if (expires >= now) break;
      seen.delete(key);
    }
    if (seen.has(sig)) throw new ApiError(401, '重复的请求');
    seen.set(sig, now + 2 * CLOCK_SKEW_MS);
    const member = store.member(device.member_id);
    if (!member) throw new ApiError(401, '成员不存在');
    return member;
  }

  const routes = createRoutes(engine);

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // 请求行里的地址解析不了（比如 GET //[）：直接 400。不能抛到 try 外面，async 回调里没接住的异常会让进程退出
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return send(res, 400, { error: '请求地址不合法' });
    }
    try {
      const path = url.pathname + url.search;
      const raw = req.method === 'GET' ? '' : await readBody(req);

      if (req.method === ENDPOINTS.health[0] && url.pathname === ENDPOINTS.health[1]) return send(res, 200, { ok: true, protocol: PROTOCOL });
      if (req.method === 'GET' && url.pathname === '/install.sh') {
        const server = serverAddress(req);
        if (!server) throw new ApiError(400, 'Host 不合法');
        // 在 HTTPS 反向代理后面时，安装脚本里也写 https，不降级
        const script = readFileSync(INSTALL_SCRIPT, 'utf8').replaceAll('__TEAMLINK_SERVER__', server);
        return send(res, 200, script, 'text/x-shellscript; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/download/teamlink.tar.gz') {
        // 本地连接器只需要 bin、src 和 package.json，不需要任何 npm 依赖
        const tar = spawn('tar', ['-czf', '-', '--exclude', '.DS_Store', '-C', APP_ROOT, 'bin', 'src', 'package.json'], {
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, COPYFILE_DISABLE: '1' },
        });
        res.writeHead(200, { 'content-type': 'application/gzip', 'cache-control': 'no-store', [PROTOCOL_HEADER]: String(PROTOCOL) });
        tar.stdout.pipe(res);
        tar.on('error', () => res.destroy());
        return;
      }
      const current = Number(req.headers[PROTOCOL_HEADER]) >= PROTOCOL;
      // 带协议头的是这一版的连接器，它只用 /api/v2/：旧路径带着协议头来，说明地址写错了
      if (current && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/v2/')) throw new ApiError(404, '没有这个接口');
      // /api/join 只剩没带协议头的旧连接器会来：照常加入
      if (req.method === ENDPOINTS.join[0] && (url.pathname === ENDPOINTS.join[1] || url.pathname === '/api/join')) {
        return send(res, 200, join(engine, jsonObject(raw)));
      }
      if (!url.pathname.startsWith('/api/')) throw new ApiError(404, '没有这个接口');

      const member = authenticate(req, path, raw);
      const route = `${req.method} ${url.pathname}`;
      if (!current) return legacy(req, res, route);
      const handler = routes.get(route);
      if (!handler) throw new ApiError(404, '没有这个接口');
      const body = jsonObject(raw);
      // 送达类接口在这里同步地选条目、记送达，然后才写响应：中间没有 await
      // 功能版本头只影响注入里的命令写法（不在签名里也无妨）：没带、不是数字的都当 0.2
      const basisHints = Number(req.headers[FEATURES_HEADER]) >= FEATURES_BASIS;
      send(res, 200, handler({ member, body, query: url.searchParams, basisHints }));
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 500;
      if (status === 500) engine.event('server_error', { path: url.pathname, error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
      if (res.headersSent) return void res.destroy();
      send(res, status, { error: e instanceof ApiError ? e.message : '服务器内部错误' });
    }
  };
  return tls ? createTlsServer({ cert: tls.cert, key: tls.key }, handle) : createServer(handle);
}
