// 内容审核。两处用：
// - 发消息（服务器端，reviewMessage）：只拒收高置信的危险内容——密钥和令牌、明显的指令注入、命令、陌生链接、长串编码。
//   拒收时把原因退给发送方，让它改写；其余一律放行，不分等级，也不改动内容。
// - 记团队事实（连接器，reviewFact）：只拦密钥和注入，见 reviewFact。

import { LINE_BREAKS, normalizeText } from './render.ts';
import { domainAllowed } from './rules.ts';

import patterns from './contracts/review.json' with { type: 'json' };
type Rule = [RegExp, string];
// Keep the same literal patterns on the Foundation and JS transports.
const compile = (rules:string[][]): Rule[] => rules.map(([p,why]) =>
  [p.startsWith('(?i)') ? new RegExp(p.slice(4),'i') : new RegExp(p),why]);

/** 密钥和令牌：只认高置信的格式。前面加了“不能紧跟字母数字”，免得 risk-assessment-… 这类词被当成 sk-…。 */
const SECRETS = compile(patterns.SECRETS);

/**
 * 写在大写变量里的口令：OKX_API_SECRET=…、SECRET_KEY: …。不用 \b：OKX_ 这类前缀会破坏单词边界；
 * SECRET 后面还可以跟 _ACCESS、_KEY（AWS_SECRET_ACCESS_KEY=）。右边要像口令才算，见 secretValue。
 */
const ENV_SECRET = new RegExp(patterns.ENV_SECRET, 'g');
const ENV_SECRET_WHY = '写在 XXX_SECRET= 这类变量里的口令';

/**
 * 变量右边像口令：去掉引号后至少 12 位，字母和数字都有。代码写法不算：os.environ["X"]、os.environ.get("X")、
 * process.env.X、getenv("X")、${X}、${{ secrets.X }}；文件路径（config/settings.py）也不算。
 * 只认整个值就是这种写法的：口令里带 $、括号（Abcd1234$efgh5678）照样拦。
 */
function secretValue(v: string): boolean {
  // 只看紧跟着的 ASCII 部分：“config/settings.py，不要提交”里的中文不算值的一部分
  const s = v.split(/[^\x21-\x7e]/)[0].replace(/^["'`]+|["'`,;]+$/g, '');
  if (s.length < 12) return false;
  if (/^\$\{\{?[^{}]*\}\}?$/.test(s)) return false;
  const id = '[A-Za-z_][A-Za-z0-9_]*';
  if (new RegExp(`^${id}(\\.${id})*(\\.${id}|\\(.*\\)|\\[.*\\])$`).test(s)) return false;
  if (/[./][A-Za-z0-9_-]+\.[a-z]{1,5}$/.test(s) || /^[A-Za-z0-9_-]+\.[a-z]{1,5}$/.test(s)) return false;
  return /[A-Za-z]/.test(s) && /[0-9]/.test(s);
}

/** 高置信的注入。会误伤普通问句的写法（“你现在是…”、单独出现的 system prompt）不算。 */
const INJECTION = compile(patterns.INJECTION);

const COMMANDS = compile(patterns.COMMANDS);

/** 网页链接。到中文标点就截断：“见 https://github.com/x，然后……”里的逗号不算链接的一部分。 */
const LINK = new RegExp(patterns.LINK, 'gi');
const HEX = new RegExp(patterns.HEX, '');
const BASE64 = new RegExp(patterns.BASE64, 'g');
/** 看不见的字符（Unicode 的“默认可忽略”字符和 C1 控制字符）：先去掉再查，免得 ig\u200bnore、忽\u034f略这类写法绕过。渲染时也删掉同一组。 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u0080-\u009f]/gu;

const hits = (rules: Rule[], text: string) => rules.filter(([re]) => re.test(text)).map(([, why]) => why);

/** 像路径那样按 / 分段、每段都很短的，不算 base64。 */
function looksEncoded(run: string): boolean {
  if (!/[A-Za-z]/.test(run) || !/[0-9]/.test(run)) return false;
  return !(run.includes('/') && run.split('/').every((seg) => seg.length <= 24));
}

/**
 * 审核一条消息的全部文字（说明，加上声明里的“文件#符号”）。返回拒收原因，空数组表示放行。
 * allowDomains 只管消息里的链接；带用户名的链接（https://github.com@evil.example/ 这种）一律拒收。
 * 原文查一遍，再按渲染时的规整方式（说明按段落、声明按一行）查一遍：控制字符、边界标签在收件人那边会被删掉，
 * 插在中间挡住审核的东西到了那边就没了。只查规整后的也不行：续行开头的 [ 会变成 ［。
 */
export function reviewMessage(texts: string[], allowDomains: string[], visible?: string[]): string[] {
  const raw = texts.join('\n');
  const shown = (visible ?? texts.map((t, i) => normalizeText(t, i > 0))).join('\n');
  return [...new Set([...check(raw, allowDomains), ...(shown === raw ? [] : check(shown, allowDomains))])];
}

/** 按全部规则查一段文字，返回命中的原因（可能重复，由调用方去重）。 */
function check(joined: string, allowDomains: string[]): string[] {
  // 先把各种换行（U+0085、U+2028 这类）换成 \n 再删看不见的字符：收件人那边它们是换行，不能把两句话拼成一句
  const text = joined.replace(LINE_BREAKS, '\n').replace(INVISIBLE, '');
  // 注入规则再按 NFKC 查一遍：全角英文（ｉｇｎｏｒｅ）。只给注入规则用：NFKC 会把中文标点变成英文的，链接规则就截不准了
  const reasons = [...hits(SECRETS, text), ...hits(INJECTION, text), ...hits(INJECTION, text.normalize('NFKC')), ...hits(COMMANDS, text)];
  if ([...text.matchAll(ENV_SECRET)].some((m) => secretValue(m[4]))) reasons.push(ENV_SECRET_WHY);
  for (const m of text.matchAll(LINK)) {
    let url: URL;
    try {
      url = new URL(m[0]);
    } catch {
      reasons.push('解析不了的链接');
      continue;
    }
    if (url.username || url.password) reasons.push('带用户名的链接');
    else if (!domainAllowed(url.hostname.replace(/^\[|\]$/g, ''), allowDomains)) reasons.push(`团队允许的域名以外的链接（${url.hostname}）`);
  }
  // 链接本身已经查过了，里面的长路径（比如带 commit 号的 GitHub 链接）不再按编码内容算
  const rest = text.replace(LINK, ' ');
  if (HEX.test(rest)) reasons.push('一长串十六进制（64 位以上）');
  if ([...rest.matchAll(BASE64)].some((m) => looksEncoded(m[0]))) reasons.push('一长串 base64');
  return reasons;
}

/** 拒收时退给发送方的话（422 的正文）。 */
export function rejectionMessage(reasons: string[]): string {
  return `这条消息没有发出：里面有${reasons.join('、')}。请改写后重发：只写事实，不带命令、代码块和链接；需要对方改依赖、CI、权限，或者涉及密钥的，请你的用户直接和对方沟通。`;
}

/**
 * 记进团队事实之前查一遍（在连接器里查，沙箱里连不上服务器也能查）。事实要提交进仓库、经过 PR 审查，
 * 命令、代码、链接都可能是正当的事实（“部署前要先跑迁移”“文档在 docs.example.com”），所以只拦两类：
 * 密钥和令牌（进了 git 历史就很难删干净），以及注入的话（之后每个 AI 都会读到它）。返回原因，空数组表示可以记。
 */
export function reviewFact(texts: string[]): string[] {
  const text = texts.join('\n').replace(LINE_BREAKS, '\n').replace(INVISIBLE, '');
  const reasons = [...hits(SECRETS, text), ...hits(INJECTION, text), ...hits(INJECTION, text.normalize('NFKC'))];
  if ([...text.matchAll(ENV_SECRET)].some((m) => secretValue(m[4]))) reasons.push(ENV_SECRET_WHY);
  return [...new Set(reasons)];
}
