// 接入命令：加入、关联和安装。普通的 hook 不需要加载安装器或改动工作区配置。

import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import { generateDeviceKeys } from '../shared/crypto.ts';
import { DEVICE_UNKNOWN, memberNameError } from '../shared/protocol.ts';
import { normalizeGitUrl, parse, USAGE_OF } from './arguments.ts';
import { call, ClientError } from './client.ts';
import { git, identityFor, loadIdentities, readRepoConfig, REPO_CONFIG, repoRoot, saveIdentity, writeRepoConfig, type Identity } from './config.ts';
import { ensureLauncher, installClaude, installCodex, installedTools, type Installed } from './install.ts';

const UNSUPPORTED = '已不支持，用 teamlink install codex 或 teamlink install claude';

async function joinServer(server: string, opts: { invite: string; name: string; device?: string }, out: (s: string) => void): Promise<Identity> {
  const why = memberNameError(opts.name);
  if (why) throw new Error(why);
  const keys = generateDeviceKeys();
  const res = await call(server, null, 'join', {
    invite: opts.invite,
    name: opts.name,
    publicKey: keys.publicKey,
    deviceName: opts.device ?? hostname(),
  });
  const identity = { server, memberId: res.memberId, deviceId: res.deviceId, name: opts.name, privateKey: keys.privateKey };
  saveIdentity(identity);
  out(`已以 ${opts.name} 的身份加入 ${server}。私钥只保存在本机。`);
  return identity;
}

/** 服务器已经不认这台设备了；连不上、别的错误（比如本机时间不对导致的 401）都不算。 */
async function revoked(server: string, identity: Identity): Promise<boolean> {
  try {
    await call(server, identity, 'whoami', undefined);
    return false;
  } catch (e) {
    return e instanceof ClientError && e.status === 401 && e.message.startsWith(DEVICE_UNKNOWN);
  }
}

/** 在仓库根目录写 .teamlink.json；没指定仓库 ID 时按 origin 地址匹配服务器上登记的仓库。 */
async function linkRepo(root: string, server: string, identity: Identity, repoId: string | undefined, out: (s: string) => void): Promise<string> {
  if (!repoId) {
    const repos = await call(server, identity, 'repos', undefined);
    if (repos.length === 0) throw new Error('服务器上还没有登记任何仓库，请管理员先运行 teamlink-server add-repo --repo <仓库地址>');
    const origin = git(root, ['remote', 'get-url', 'origin']);
    const match = (origin ? repos.find((r) => normalizeGitUrl(r.url) === normalizeGitUrl(origin)) : undefined) ?? (repos.length === 1 ? repos[0] : undefined);
    if (!match) throw new Error(`服务器上找不到和 origin（${origin ?? '未设置'}）对应的仓库，请用 --repo-id 指定：\n${repos.map((r) => `  ${r.id}  ${r.url}`).join('\n')}`);
    repoId = match.id;
  }
  const cur = readRepoConfig(root);
  if (cur?.server !== server.replace(/\/+$/, '') || cur?.repoId !== repoId) writeRepoConfig(root, { ...(cur ?? {}), server, repoId });
  out(`已关联仓库 ${repoId}（${REPO_CONFIG}，团队共用，可以提交）。`);
  return repoId;
}

const CODEX_TRUST = '在 Codex 里运行 /hooks，信任 teamlink 的 5 条 hook（SessionStart、UserPromptSubmit、PostToolUse、Stop、SessionEnd）后才会生效。';

function installed(label: string, r: Installed): string {
  return [`${label}：${r.changed ? '已写入' : '已是最新，没有改动'} ${r.path}`, ...r.notes.map((n) => `  注意：${n}`)].join('\n');
}

export async function runSetup(cmd: 'join' | 'link' | 'setup' | 'install', rest: string[], cwd: string, out: (s: string) => void): Promise<number> {
  switch (cmd) {
    case 'join': {
      const { values, positionals } = parse(cmd, () =>
        parseArgs({
          args: rest,
          allowPositionals: true,
          // --email、--handle 照收、忽略：管理员发出去的一键接入命令和旧脚本还带着它们
          options: { invite: { type: 'string' }, name: { type: 'string' }, device: { type: 'string' }, email: { type: 'string' }, handle: { type: 'string' } },
        }),
      );
      const server = positionals[0]?.replace(/\/+$/, '');
      if (!server || !values.invite || !values.name) throw new Error(`用法：${USAGE_OF.join}`);
      await joinServer(server, { invite: values.invite, name: values.name, device: values.device }, out);
      out('下一步：进入仓库目录，运行 teamlink link，再运行 teamlink install。');
      return 0;
    }

    case 'link': {
      const { values } = parse(cmd, () => parseArgs({ args: rest, options: { 'repo-id': { type: 'string' }, server: { type: 'string' } } }));
      const root = repoRoot(cwd);
      if (!root) throw new Error('当前目录不在 git 仓库里');
      const servers = Object.keys(loadIdentities());
      const server = values.server?.replace(/\/+$/, '') ?? (servers.length === 1 ? servers[0] : undefined);
      if (!server) throw new Error(servers.length === 0 ? '先运行 teamlink join' : `本机加入了多个服务器，请用 --server 指定：${servers.join('、')}`);
      const identity = identityFor(server);
      if (!identity) throw new Error(`本机还没有加入 ${server}，先运行 teamlink join`);
      await linkRepo(root, server, identity, values['repo-id'], out);
      return 0;
    }

    case 'setup': {
      // 一键接入（install.sh 最后一步调用的也是它）：写启动脚本 → 加入团队 → 关联当前仓库 → 安装 hook。重复运行没有副作用。
      // 启动脚本最先写：后面哪一步出错，PATH 里的 teamlink 也已经能用
      ensureLauncher();
      const { values } = parse(cmd, () =>
        parseArgs({
          args: rest,
          options: {
            server: { type: 'string' },
            invite: { type: 'string' },
            name: { type: 'string' },
            device: { type: 'string' },
            'repo-id': { type: 'string' },
            codex: { type: 'boolean' },
            claude: { type: 'boolean' },
            mcp: { type: 'boolean' },
            email: { type: 'string' },
            handle: { type: 'string' },
          },
        }),
      );
      if (values.mcp) throw new Error(UNSUPPORTED);
      const server = values.server?.replace(/\/+$/, '');
      if (!server) throw new Error(`用法：${USAGE_OF.setup}`);
      let identity = identityFor(server);
      if (!identity) {
        if (!values.invite || !values.name) {
          out(`teamlink 已安装。加入团队需要管理员给的邀请码，在团队仓库目录里运行：\n  teamlink setup --server ${server} --invite <邀请码> --name <你的名字>`);
          return 0;
        }
        identity = await joinServer(server, { invite: values.invite, name: values.name, device: values.device }, out);
      } else if (values.invite && values.name && (await revoked(server, identity))) {
        // 这台设备被吊销了（或者成员被移出了），又带着新的邀请码：重新加入，换一把新密钥
        out(`本机原来在 ${server} 的身份（${identity.name}）已经失效，用这个邀请码重新加入。`);
        identity = await joinServer(server, { invite: values.invite, name: values.name, device: values.device }, out);
      } else {
        out(`本机已经以 ${identity.name} 的身份加入过 ${server}。`);
      }
      const root = repoRoot(cwd);
      if (!root) {
        out(`当前目录不是 git 仓库。进入团队仓库目录后再运行一次：\n  teamlink setup --server ${server}`);
        return 0;
      }
      await linkRepo(root, server, identity, values['repo-id'], out);
      // 这个工作区已经装过的工具一起更新（重跑这一条就是升级）；什么都没装过、也没写工具时装 Codex
      const have = installedTools(root);
      const claude = values.claude || have.includes('claude');
      const codex = values.codex || have.includes('codex') || !claude;
      const codexHooks = codex ? installCodex(root) : null;
      if (codexHooks) out(installed('Codex', codexHooks));
      if (claude) out(installed('Claude Code', installClaude(root)));
      const who = await call(server, identity, 'whoami', undefined);
      // 管理员给改过名：本机记的名字跟着改（notify 用它去掉点名里的自己）
      if (who.member.name !== identity.name) saveIdentity({ ...identity, name: who.member.name });
      out(`服务器连接正常，身份 ${who.member.name}。`);
      if (git(root, ['status', '--porcelain', '--', REPO_CONFIG, 'AGENTS.md', 'CLAUDE.md'])) {
        out(`\n${REPO_CONFIG} 和 AGENTS.md 有改动，请提交一次（全队只需要一个人提交）。`);
      }
      // Codex 的 hook 配置真的改了才要去信任（没改动时，之前的信任照样有效）
      if (codexHooks?.changed) {
        out(
          [
            '',
            '最后一步，在 Codex 里完成：',
            '  1. 在这个仓库目录里打开 Codex。第一次会问是否信任这个目录，选信任。',
            '  2. 运行 /hooks，信任 teamlink 的 5 条 hook（SessionStart、UserPromptSubmit、PostToolUse、Stop、SessionEnd）。',
            '之后队友发给你的消息会在 Codex 操作时自动转给它；要告诉队友什么、问队友什么，Codex 会按 AGENTS.md 用 teamlink notify、ask。',
          ].join('\n'),
        );
      }
      return 0;
    }

    case 'install': {
      const { values, positionals } = parse(cmd, () =>
        parseArgs({
          args: rest,
          allowPositionals: true,
          // 旧写法 --claude、--codex 照收；--generic、--mcp 两种已经删掉了
          options: { claude: { type: 'boolean' }, codex: { type: 'boolean' }, generic: { type: 'boolean' }, mcp: { type: 'boolean' } },
        }),
      );
      if (values.generic || values.mcp || positionals.some((p) => p === 'generic' || p === 'mcp')) throw new Error(UNSUPPORTED);
      const unknown = positionals.filter((p) => p !== 'claude' && p !== 'codex');
      if (unknown.length > 0) throw new Error(`不认识的工具：${unknown.join('、')}\n用法：${USAGE_OF.install}`);
      const root = repoRoot(cwd);
      if (!root) throw new Error('当前目录不在 git 仓库里');
      const claude = values.claude || positionals.includes('claude');
      const codex = values.codex || positionals.includes('codex');
      if (claude || !codex) out(installed('Claude Code', installClaude(root)));
      if (codex || !claude) {
        const r = installCodex(root);
        out(installed('Codex', r));
        if (r.changed) out(`  ${CODEX_TRUST}`);
      }
      out(`启动脚本：${ensureLauncher()}（hook 命令和 AI 用的 teamlink 命令都走它）`);
      if (git(root, ['status', '--porcelain', '--', 'AGENTS.md', 'CLAUDE.md'])) out('AGENTS.md 里加了一段使用说明，建议提交，让团队所有 AI 都能看到。');
      return 0;
    }
  }
}
