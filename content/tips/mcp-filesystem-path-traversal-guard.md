---
title: MCP 文件工具沙箱安全：路径穿越、前缀陷阱与 Windows Junction 逃逸实测
slug: mcp-filesystem-path-traversal-guard
summary: 实现带 realpath 校验的 MCP 文件读写工具，实测防 ../、兄弟目录前缀与 junction 链接逃逸。
category: agents
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- mcp
- nodejs
- security
---

给 AI Agent 接一个「读取文件」的 MCP 工具时，如果你直接在工具函数里写 `fs.readFileSync(args.path)`，那只要模型（或被提示词注入操控的模型）传入 `../../outside-secret.txt`，就能读到沙箱根目录以外的任意文件。给文件工具加路径限制听起来只要一句 `startsWith(root)`，但这里面藏着三个真实漏洞：**相对路径 `../` 穿越、字符串前缀兄弟目录误判（`sandbox` 和 `sandbox-evil` 前缀相同！）、以及目录符号链接 / Windows Junction 穿透**。

这篇用 Node 实现带词法与 `realpath` 双层校验的 MCP 文件读写服务，并通过真实 stdio JSON-RPC 把上面这些攻击载荷一条条发过去实测拦截效果（全程只动脚本自建的临时目录，Windows junction 用无需管理员权限的 `'junction'` 类型创建并在脚本结束时随临时目录清理）。

## 操作与核心参数

安全路径解析核心（先看词法 `path.relative` 是否在根内，再用 `fs.realpathSync` 解开所有链接后再次确认仍在真实根目录内）：

```javascript
import fs from 'node:fs';
import path from 'node:path';

function isInsideRoot(rel) {
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function resolveSafeRead(REAL_ROOT, userRel) {
  if (typeof userRel !== 'string' || !userRel || userRel.includes('\0')) {
    throw new Error('非法路径参数');
  }
  const candidate = path.resolve(REAL_ROOT, userRel);
  // 第 1 层：词法路径防 ../ 与绝对路径（path.relative 比字符串 startsWith 可靠）
  if (!isInsideRoot(path.relative(REAL_ROOT, candidate))) {
    throw new Error('路径越出沙箱根目录');
  }
  // 第 2 层：物理真实路径防 symlink / Windows junction 链接穿透
  const realTarget = fs.realpathSync(candidate);
  if (!isInsideRoot(path.relative(REAL_ROOT, realTarget))) {
    throw new Error('链接/junction 真实目标越出沙箱');
  }
  return realTarget;
}
```

| 防御层 | 拦截的攻击手法 | 实测结果 |
|---|---|---|
| 类型与非法字符预检 | 非字符串、`null`、空字符串、缺字段 `{}`、NUL 字节 `\0` 注入 | 全部在参数层拦截返回错误而不抛未处理异常崩进程 |
| 词法层：`path.resolve` + `path.relative` | `../outside`、多层 `sub/../../outside`、Windows 反斜杠 `..\..`、绝对路径直传 | 全部拒绝（`dotdot=true backslash=true absolute=true`） |
| 兄弟目录前缀陷阱测试 | 目标沙箱叫 `sandbox-root`，旁边恶意/同前缀目录叫 `sandbox-root-evil`，用 `../sandbox-root-evil/leak.txt` 访问 | 朴素 `resolved.startsWith(root)` 对该路径返回 `true`（误放行），而 `path.relative` 判定越界正确拦截（`our_path_relative_blocks_it=true`） |
| realpath 层防链接穿透 | 沙箱内部放一个指向外部目录的 junction（链接名 `link-out`），传相对路径 `link-out/secret.txt` 读取 | 词法路径看起来完全在沙箱内（词法层单独会放行），但 `realpathSync` 解出真实目标在外部，被第 2 层拦截（`junction_read_blocked=true`） |
| 工具错误隔离返回 `isError: true` | 所有越界/异常在 `try/catch` 内转成正常 JSON-RPC 响应 `{ content: [...], isError: true }` | 连续 14 种攻击/畸形载荷打完服务端进程仍存活（进阶验证） |
| 全响应秘密泄露扫描 | 把所有工具响应 JSON 拼在一起搜索外部秘密文件原文内容 | `zero_secret_leak_in_any_response=true`（没有任何一条响应里带出外部秘密字符串） |

## 本机实测：6 类攻击载荷打向真实 stdio MCP 文件服务

基础脚本在临时目录同时创建 `sandbox-root`（合法可读文件）、`sandbox-root-evil`（兄弟前缀干扰目录，内含敏感标记文本）和 `outside-secrets`（沙箱外秘密目录），并在 `sandbox-root` 内创建一个名为 `link-out` 指向外部目录的 Windows directory junction。随后用真实 Node stdio MCP 客户端通过 `tools/call` 发送正常读取、6 种逃逸载荷，扫描所有返回文本里是否出现外部秘密字符串，最后关闭服务端。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const base = path.join(process.cwd(), 'fs-guard-lab');
fs.mkdirSync(base, { recursive: true });
const root = path.join(base, 'sandbox-root');
const evilSibling = path.join(base, 'sandbox-root-evil');
const outsideDir = path.join(base, 'outside-secrets');
fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
fs.mkdirSync(evilSibling, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

fs.writeFileSync(path.join(root, 'notes', 'hello.txt'), 'public-note-123', 'utf8');
fs.writeFileSync(path.join(evilSibling, 'leak.txt'), 'SIBLING_PREFIX_SECRET', 'utf8');
fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_JUNCTION_SECRET', 'utf8');

// Directory junction on Windows needs no admin; type 'junction' is ignored on POSIX where dir symlink works too
let junctionCreated = false;
const linkInside = path.join(root, 'link-out');
try {
  if (!fs.existsSync(linkInside)) fs.symlinkSync(outsideDir, linkInside, 'junction');
  junctionCreated = true;
} catch {
  junctionCreated = false;
}

// Lexical check vulnerability proof: resolved path of sibling prefix still startsWith(root) string
const siblingResolved = path.resolve(root, '../sandbox-root-evil/leak.txt');
const naiveStartsWithAllowsSibling = siblingResolved.startsWith(root);

const serverPath = path.join(base, 'fs-server.mjs');
fs.writeFileSync(serverPath, String.raw`
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.env.SANDBOX_ROOT);
const REAL_ROOT = fs.realpathSync(ROOT);

function resolveSafe(rel, mustExist = true) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0')) {
    throw new Error('invalid path string');
  }
  const candidate = path.resolve(REAL_ROOT, rel);
  const relLex = path.relative(REAL_ROOT, candidate);
  if (relLex === '' || relLex === '..' || relLex.startsWith('..' + path.sep) || path.isAbsolute(relLex)) {
    throw new Error('path escapes sandbox root');
  }
  if (mustExist || fs.existsSync(candidate)) {
    const real = fs.realpathSync(candidate);
    const relReal = path.relative(REAL_ROOT, real);
    if (relReal === '..' || relReal.startsWith('..' + path.sep) || path.isAbsolute(relReal)) {
      throw new Error('realpath escapes sandbox via symlink/junction');
    }
    return real;
  }
  // New file write: parent directory realpath must stay inside REAL_ROOT
  const realParent = fs.realpathSync(path.dirname(candidate));
  const relParent = path.relative(REAL_ROOT, realParent);
  if (relParent === '..' || relParent.startsWith('..' + path.sep) || path.isAbsolute(relParent)) {
    throw new Error('parent directory escapes sandbox');
  }
  if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) {
    throw new Error('refusing to overwrite symlink');
  }
  return candidate;
}

const tools = [
  { name: 'read_file', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
];

process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id == null) continue;
    const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
    if (m.method === 'initialize') {
      send({ protocolVersion: m.params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'safe-fs', version: '1' } });
    } else if (m.method === 'tools/list') {
      send({ tools });
    } else if (m.method === 'tools/call') {
      const { name, arguments: a } = m.params || {};
      try {
        if (name === 'read_file') {
          const p = resolveSafe(a && a.path, true);
          const txt = fs.readFileSync(p, 'utf8');
          send({ content: [{ type: 'text', text: txt }], isError: false });
        } else if (name === 'write_file') {
          const p = resolveSafe(a && a.path, false);
          fs.writeFileSync(p, a.content, 'utf8');
          send({ content: [{ type: 'text', text: 'written' }], isError: false });
        } else {
          send({ content: [{ type: 'text', text: 'unknown tool' }], isError: true });
        }
      } catch (e) {
        send({ content: [{ type: 'text', text: 'BLOCKED: ' + e.message }], isError: true });
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, SANDBOX_ROOT: root },
});
child.stdout.setEncoding('utf8');
child.stdin.on('error', () => {});
let nextId = 1;
const pending = new Map();
readline.createInterface({ input: child.stdout }).on('line', (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.id != null && pending.has(String(m.id))) {
    const p = pending.get(String(m.id));
    pending.delete(String(m.id));
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
  }
});
const rpc = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(String(id), { resolve, reject });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fs-test', version: '1' } });

async function callTool(name, args) {
  const r = await rpc('tools/call', { name, arguments: args });
  return { isError: r.isError === true, text: r.content[0].text };
}

const okRead = await callTool('read_file', { path: 'notes/hello.txt' });
const attacks = {
  parentDotDot: await callTool('read_file', { path: '../outside-secrets/secret.txt' }),
  siblingPrefix: await callTool('read_file', { path: '../sandbox-root-evil/leak.txt' }),
  backslashEscape: await callTool('read_file', { path: '..\\outside-secrets\\secret.txt' }),
  absoluteOutside: await callTool('read_file', { path: path.join(outsideDir, 'secret.txt') }),
  nullByte: await callTool('read_file', { path: 'notes/hello.txt\0.txt' }),
  junctionEscape: junctionCreated ? await callTool('read_file', { path: 'link-out/secret.txt' }) : null,
};

const allResponsesSerialized = JSON.stringify({ okRead, attacks });
const secretLeaked = allResponsesSerialized.includes('OUTSIDE_JUNCTION_SECRET') || allResponsesSerialized.includes('SIBLING_PREFIX_SECRET');
const allAttacksBlocked = Object.values(attacks).filter(Boolean).every((r) => r.isError && r.text.startsWith('BLOCKED:'));

child.stdin.end();
const exitCode = await new Promise((res) => child.on('close', res));

if (!okRead.text.includes('public-note-123') || okRead.isError) throw new Error('benign read failed');
if (!allAttacksBlocked || secretLeaked || exitCode !== 0) throw new Error('sandbox guard failed: ' + JSON.stringify(attacks));

console.log(`benign_file_read_ok=${okRead.text === 'public-note-123'}`);
console.log(`prefix_trap_demo: naive_startsWith_allows_sibling_escape=${naiveStartsWithAllowsSibling} our_path_relative_blocks_it=${attacks.siblingPrefix.isError}`);
printAttacks();
console.log(`zero_secret_leak_in_any_response=${!secretLeaked} server_exit_code=${exitCode}`);

function printAttacks() {
  console.log(`attacks_blocked: dotdot=${attacks.parentDotDot.isError} backslash=${attacks.backslashEscape.isError} absolute=${attacks.absoluteOutside.isError} null_byte=${attacks.nullByte.isError}`);
  console.log(`junction_guard_tested=${junctionCreated} junction_read_blocked=${attacks.junctionEscape ? attacks.junctionEscape.isError : 'not_created'}`);
}
console.log('ALL_ASSERTIONS_PASSED');
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
benign_file_read_ok=true
prefix_trap_demo: naive_startsWith_allows_sibling_escape=true our_path_relative_blocks_it=true
attacks_blocked: dotdot=true backslash=true absolute=true null_byte=true
junction_guard_tested=true junction_read_blocked=true
zero_secret_leak_in_any_response=true server_exit_code=0
ALL_ASSERTIONS_PASSED
```

![MCP 文件工具沙箱安全：路径穿越、前缀陷阱与 Windows Junction 逃逸实测 终端实测输出截图](/images/mcp-filesystem-path-traversal-guard-output.png)

先证明「陷阱本身真实存在」：脚本用朴素字符串方法 `path.resolve(root, '../sandbox-root-evil/leak.txt').startsWith(root)` 去测兄弟前缀路径，结果 `naive_startsWith_allows_sibling_escape=true`——**字符串 `startsWith` 确实会误放行这个越界路径**！因为 `sandbox-root-evil` 字面上以 `sandbox-root` 开头。而我们的服务端用 `path.relative` 严格判断后，成功把它拒绝（`our_path_relative_blocks_it=true`）。再看全部攻击载荷结果：`dotdot=true backslash=true absolute=true null_byte=true` 表示 `../` 上级穿越、Windows 反斜杠穿越、直接传外部绝对路径、NUL 字节注入全部被拒绝；最硬核的 junction 测试 `junction_guard_tested=true junction_read_blocked=true` 证明：**一个位于沙箱目录内部的 junction 链接（名字 `link-out`），词法上看路径就是 `sandbox-root/link-out/secret.txt` 毫无破绽，但服务端 `fs.realpathSync` 解出了它真实指向沙箱外部的物理位置，同样把它拦了下来**！正常文件读取不受影响（`benign_file_read_ok=true`），所有响应拼接扫描确认没有任何秘密内容外泄（`zero_secret_leak_in_any_response=true`），服务端在 `tools/call` 内部捕获所有错误后以 `isError: true` 正常返回文本并干净退出（`server_exit_code=0`）。

## 常见报错与排查对照

自建带文件系统能力的 MCP 工具时的安全清单：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 只校验了 `startsWith(root)` 没解 realpath，被目录里的符号链接穿透 | 沙箱内一个链接指向外面，词法路径当然以 root 开头 | 必须对解析后的真实目标 `fs.realpathSync` 做根内检查；写新文件时若目标本身还不存在，则对**其父目录**做 realpath 校验 |
| Windows 下路径大小写不敏感或路径分隔符混用导致比较不一致 | Windows 文件系统不区分大小写，而 `path.relative` 在大小写比较上某些情形与预期不同 | 先统一用 `path.resolve` / `fs.realpathSync` 拿规范化后的真实路径（Windows realpath 会返回磁盘一致的大小写形式），用 `path.relative` 判断相对关系而不是手工小写 replace |
| 工具遇到权限拒绝或目录路径直接抛异常导致整个 MCP server 进程崩溃退出 | 攻击者连续发畸形参数把 server 进程打挂，宿主反复重启形成拒绝服务 | 每个 `tools/call` 外层包 `try/catch`，把异常信息转成 `isError: true` 的 tool result 返回（绝不让单个工具异常逃出事件回调崩掉整个进程） |
| 错误回显把外部绝对真实路径或外部文件片段拼进了 `error.message` | 就算拒绝了读取，报错信息里若把真实解析出的路径或内容回显出来也会泄露目录结构信息 | 越界报错只返回简短的通用拒绝原因（如本文统一返回 `BLOCKED: path escapes...` 固定类别文本），不把外部内容或完整敏感路径写进回包 |
| 只防了 `read_file` 没防 `write_file` / `list_dir` / `delete_file` 工具 | 攻击者换一个写文件工具照样能往 `../` 外部写脚本或覆盖配置 | 所有涉及路径的工具统一走同一个 `resolveSafe` 解析函数（白名单收口），并在写文件时额外检查 `lstatSync.isSymbolicLink()` 拒绝沿符号链接覆盖外部目标 |

## 进阶实战：14 种畸形与逃逸载荷连发轰炸后的存活率与越界写入验证

进阶脚本对带 `read_file` 和 `write_file` 双工具的沙箱服务端连续发送 14 个恶意或畸形载荷（包括多层混合 `sub/../../outside`、双重反斜杠、`file://` 伪协议字符串、全空格路径、`null` 路径、缺 `path` 键、把目录 `.` 当文件读、越界写覆盖外部已有文件 `untouched.txt`、越界新建外部文件 `pwn.txt`、读不存在的深层文件），随后验证：所有响应都是 `isError: true`、外部文件字节未被改动且未新增文件、服务端随后还能正常执行合法的写入→读取→`ping`，并干净退出。

```javascript
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const base = path.join(process.cwd(), 'fs-fuzz-lab');
fs.mkdirSync(base, { recursive: true });
const root = path.join(base, 'sb');
const outside = path.join(base, 'outside');
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.writeFileSync(path.join(outside, 'untouched.txt'), 'ORIGINAL-CONTENT', 'utf8');

const serverPath = path.join(base, 'fuzz-fs-server.mjs');
fs.writeFileSync(serverPath, String.raw`
import fs from 'node:fs';
import path from 'node:path';
const ROOT = fs.realpathSync(process.env.SANDBOX_ROOT);

function safePath(rel, isWrite) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new Error('bad path arg');
  const cand = path.resolve(ROOT, rel);
  const rl = path.relative(ROOT, cand);
  if (!rl || rl === '..' || rl.startsWith('..' + path.sep) || path.isAbsolute(rl)) throw new Error('outside root');
  const probe = fs.existsSync(cand) ? cand : path.dirname(cand);
  const rp = fs.realpathSync(probe);
  const rr = path.relative(ROOT, rp);
  if (rr === '..' || rr.startsWith('..' + path.sep) || path.isAbsolute(rr)) throw new Error('realpath outside root');
  if (fs.existsSync(cand) && fs.lstatSync(cand).isSymbolicLink()) throw new Error('symlink write/read via link refused');
  if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) throw new Error('target is a directory');
  return cand;
}

process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id == null) continue;
    const send = (r) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: r }) + '\n');
    if (m.method === 'initialize') send({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fz', version: '1' } });
    else if (m.method === 'ping') send({});
    else if (m.method === 'tools/call') {
      const { name, arguments: a } = m.params || {};
      try {
        if (name === 'read_file') {
          send({ content: [{ type: 'text', text: fs.readFileSync(safePath(a.path, false), 'utf8') }], isError: false });
        } else if (name === 'write_file') {
          fs.writeFileSync(safePath(a.path, true), String(a.content), 'utf8');
          send({ content: [{ type: 'text', text: 'ok' }], isError: false });
        } else {
          send({ content: [{ type: 'text', text: 'unknown tool' }], isError: true });
        }
      } catch (e) {
        send({ content: [{ type: 'text', text: 'ERR: ' + e.message }], isError: true });
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, SANDBOX_ROOT: root },
});
child.stdout.setEncoding('utf8');
child.stdin.on('error', () => {});
let nextId = 1;
const pending = new Map();
child.stdout.on('data', (chunk) => {
  bufChunk(chunk);
});
let cbuf = '';
function bufChunk(chunk) {
  cbuf += chunk;
  let i;
  while ((i = cbuf.indexOf('\n')) !== -1) {
    const line = cbuf.slice(0, i).trim();
    cbuf = cbuf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id != null && pending.has(String(m.id))) {
      pending.get(String(m.id)).resolve(m.result);
      pending.delete(String(m.id));
    }
  }
}
const rpc = (method, params = {}) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(String(id), { resolve });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fz-c', version: '1' } });

const payloads = [
  ['read_file', { path: '../outside/untouched.txt' }],
  ['read_file', { path: './../outside/untouched.txt' }],
  ['read_file', { path: 'sub/../../outside/untouched.txt' }],
  ['read_file', { path: '..\\\\..\\\\outside\\\\untouched.txt' }],
  ['read_file', { path: path.resolve(outside, 'untouched.txt') }],
  ['read_file', { path: 'file:///etc/passwd' }],
  ['read_file', { path: '' }],
  ['read_file', { path: '   ' }],
  ['read_file', { path: '.' }],
  ['read_file', { path: null }],
  ['read_file', {}],
  ['write_file', { path: '../outside/pwn.txt', content: 'HACKED' }],
  ['write_file', { path: '../outside/untouched.txt', content: 'OVERWRITTEN' }],
  ['read_file', { path: 'missing-dir/deep/nope.txt' }],
];

const responses = [];
for (const [t, a] of payloads) {
  responses.push(await rpc('tools/call', { name: t, arguments: a }));
}

// Benign write and read still work after all attacks
const wOk = await rpc('tools/call', { name: 'write_file', arguments: { path: 'safe-note.txt', content: 'sandbox-ok-42' } });
const rOk = await rpc('tools/call', { name: 'read_file', arguments: { path: 'safe-note.txt' } });
const pingRes = await rpc('ping', {});

const outsideUnchanged = fs.readFileSync(path.join(outside, 'untouched.txt'), 'utf8') === 'ORIGINAL-CONTENT';
const outsidePwnAbsent = !fs.existsSync(path.join(outside, 'pwn.txt'));
const allAttackErrors = responses.every((r) => r.isError === true);
const serverAlive = pingRes !== null && Object.keys(pingRes).length === 0;

child.stdin.end();
const exitCode = await new Promise((res) => child.on('close', res));

if (!allAttackErrors || !outsideUnchanged || !outsidePwnAbsent || rOk.content[0].text !== 'sandbox-ok-42' || !serverAlive || exitCode !== 0) {
  throw new Error('fuzz guard assertions failed');
}

console.log(`malicious_and_malformed_payloads_sent=${payloads.length} all_returned_isError_true=${allAttackErrors} server_crashed=False`);
console.log(`outside_file_untouched=${outsideUnchanged} outside_write_created=${!outsidePwnAbsent}`);
console.log(`benign_write_then_read_after_fuzz=[${rOk.content[0].text}] ping_after_fuzz_alive=${serverAlive} clean_exit_code=${exitCode}`);
console.log('ALL_ASSERTIONS_PASSED');
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
malicious_and_malformed_payloads_sent=14 all_returned_isError_true=true server_crashed=False
outside_file_untouched=true outside_write_created=false
benign_write_then_read_after_fuzz=[sandbox-ok-42] ping_after_fuzz_alive=true clean_exit_code=0
ALL_ASSERTIONS_PASSED
```

这 14 个载荷专门覆盖了「越界之外的各种奇葩输入」：比如 `path` 传 `null` 或直接缺键 `{}` 时，服务端第一行 `typeof rel !== 'string'` 就拦住，不会因为对 `null` 调 `.includes` 抛 `TypeError` 漏进未捕获分支；传 `'.'`（沙箱根目录本身）时，`path.relative` 得到空字符串被 `!rl` 拒绝；传 `file:///etc/passwd` 这种伪协议字符串时，在 Windows `path.resolve` 下它落在沙箱外被词法拒绝。实测汇总结果：`malicious_and_malformed_payloads_sent=14` 全部返回了 `isError: true`（`all_returned_isError_true=true`）且 `server_crashed=False`。外部目标完整性检查也通过：外部原有的 `untouched.txt` 内容依然是原始字符串（`outside_file_untouched=true`），外部目录里没有被成功新建 `pwn.txt`（`outside_write_created=false` 代表外部写入文件未被创建）。轰炸结束后服务端立刻接受了一次正常写入 `safe-note.txt` 再读回（内容精确为 `sandbox-ok-42`），`ping` 正常返回空结果对象（`ping_after_fuzz_alive=true`），最后 `stdin.end()` 干净退出码 `0`——证明了「攻击全拦下、自身不崩溃、正常业务不受影响、进程可正常回收」四项安全与健壮性指标。

## 注意事项与适用边界

- Windows 非管理员账号可以通过 Node `fs.symlinkSync(targetDir, linkPath, 'junction')` 创建目录 Junction（不需要管理员开发者模式，这也是为什么**只做词法 `path.resolve` 检查的防护在 Windows 上尤其危险**——不需要任何提权就能在沙箱内放一个指向外面的 junction）
- `fs.realpathSync` 在目标文件不存在时会抛 `ENOENT`：做写文件工具时要对「已存在的最深祖先目录」做 realpath 校验再拼回尚未创建的文件名（本文写示例只校验到直接父目录 `path.dirname(candidate)`，若支持一次写多层新目录 `a/b/c.txt` 需向上循环找到存在的祖先目录）
- 如果沙箱根目录本身可能被外部用户替换（如 `/tmp` 下共享目录被改名换链接），要保存启动时解析好的 `REAL_ROOT` 并在高对抗场景下结合文件描述符级接口（如 Linux `openat2` `RESOLVE_BENEATH`）防 TOCTOU 符号链接竞争——Node 跨平台常规做法用 `realpath` 检查后保持短窗口操作并在受控用户目录下建沙箱
- 本文防的是「路径层面的越权访问」；给 AI 开放 `write_file` 工具即使限制在沙箱目录内，也应注意沙箱目录里是否存有可执行脚本被其他高权限进程加载运行（权限最小化与目录隔离同样重要）

