---
title: fs 独占创建 'wx' 与 O_EXCL 原子防覆盖及锁原语实测
slug: node-fs-exclusive-create-wx-eexist
summary: '''wx'' 在 open 阶段原子拒绝已存在文件抛 EEXIST，原内容不被截断。'
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-29'
publishedAt: '2026-08-29'
tags:
- nodejs
- fs
- wx
- eexist
- atomic-write
---

fs 的写入标志 'wx' 把检查文件不存在与创建文件合并进一次 open 系统调用，在目标已存在时由操作系统内核原子地拒绝并抛出 EEXIST，既不会像默认 'w' 那样静默截断旧内容，也不会留下先查后写的竞态窗口。

本篇不讲常规读写 API 的入门流程，专攻多进程、多实例或重跑脚本场景下防覆盖与防重复任务抢跑的原子独占创建语义。Node 文件 API 默认打开标志是 `'w'`：本机 Node v26.13.1 实测 `fs.writeFileSync(fp, 'FIRST', { encoding: 'utf8', flag: 'w' })` 成功时返回值是 `undefined`，文件内容为 `'FIRST'`；紧接着用 `fs.writeFileSync(fp, 'SECOND', 'utf8')`（第二个参数直接传编码字符串时走选项归一化，默认 `flag` 仍然是 `'w'`）再次写入，整个过程不抛任何异常、不给任何提示，原文件被静默截断改写为 `'SECOND'`（文件大小精确为 6 字节）。即使你写成选项对象形式 `{ encoding: 'utf8' }` 却忘了写 `flag` 字段，默认值依然是 `'w'`，照样把旧内容截断——这就是多实例跑批或重跑初始化脚本时旧状态文件被悄悄冲掉的根源。

把 `flag` 改成 `'wx'`（字符串尾字母 `x` 表示 exclusive 独占）后行为立刻反转。对已存在且内容为 `'SECOND'` 的目标文件执行写入 `'THIRD'`，同步调用当场抛出 `Error` 实例，错误对象上的 `.code` 精确为字符串 `'EEXIST'`、`.syscall` 精确为 `'open'`，底层 `.errno` 字段是 `number` 类型；最关键的是报错之后读回文件内容仍然是 `'SECOND'`、大小仍是 6 字节，待写入的 `'THIRD'` 一个字节都没有落盘。这背后的原理是 `'wx'` 在打开文件系统调用 `open` 阶段就携带了排他创建标志：内核看到路径已存在便直接让 `open` 失败返回，根本没有进入「打开文件句柄、截断长度、写入数据」的后续步骤，所以不存在「先被截成 0 字节再报错」的惨状，原数据得到了完整保护。反过来，当目标路径尚不存在时，`'wx'` 并不是拒绝写文件——实测对全新路径写入 `'NEW_OK'` 正常创建并读回 `'NEW_OK'`，它的语义准确说是「仅当不存在时创建，存在即失败」。

为什么不能用「先 `fs.existsSync(fp)` 判断再普通 `writeFileSync`」替代 `'wx'`？因为两次独立的系统调用之间存在时间差（经典的 TOCTOU，即检查时刻与使用时刻之间的竞态窗口）：进程 A 刚检查完路径不存在，进程 B 抢先创建并写入了数据，随后进程 A 的 `'w'` 写入照样会覆盖 B 的成果。本文进阶脚本用确定性的顺序交错模拟了这一场景：先确认 `existsSync` 检查为不存在（真），接着模拟另一写入者抢先写入 `'B_DATA'`，再执行本方 `'wx'` 写入 `'A_DATA'`——结果本方拿到 `EEXIST`，文件内容保持 `'B_DATA'` 不变。`'wx'` 由内核在单次 `open` 里完成判断与创建，从机制上关掉了这个交错窗口。除了文件 `'wx'`，本文还对比了目录 `mkdirSync`（带不带 `recursive: true` 结果天差地别）和硬链接 `linkSync` 三种原子占位原语，以及 `'ax'` 追加独占标志、数值位掩码 `O_WRONLY | O_CREAT | O_EXCL` 等价性和异步 `fs.promises` 的拒绝处理规则，全部测试在 `fs.mkdtempSync` 临时目录内完成并在 `finally` 中彻底清理。

## 操作与核心参数

下面这段核心代码在 `fs.mkdtempSync` 临时目录内用同步 API 演示，外层 `try/finally` 用 `fs.rmSync` 清理目录，所有 `openSync` 句柄都在内层 `finally` 关闭，避免 Windows 下残留占用。

代码对比 `'w'` 覆盖与 `'wx'` 抛 `EEXIST` 保留旧内容、fd 写 5 字节与数值标志等价、`'ax'` 拒绝追加已有文件、`mkdirSync` 递归开关差异、`linkSync` 第二次 `EEXIST` 与释放重抢，输出 9 行固定 ASCII 短行。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-wx-core-'));
const out = [];
try {
  const fp = path.join(tmp, 'state.txt');
  fs.writeFileSync(fp, 'FIRST', 'utf8');
  fs.writeFileSync(fp, 'SECOND', 'utf8');
  out.push('after_w_default: ' + fs.readFileSync(fp, 'utf8'));
  let e1 = null;
  try { fs.writeFileSync(fp, 'THIRD', { flag: 'wx' }); } catch (e) { e1 = e; }
  out.push('wx_on_existing: code=' + (e1 && e1.code) + ' syscall=' + (e1 && e1.syscall));
  out.push('content_after_wx_fail: ' + fs.readFileSync(fp, 'utf8'));
  const fdPath = path.join(tmp, 'fd.txt');
  const fd = fs.openSync(fdPath, 'wx');
  let wn = 0;
  try { wn = fs.writeSync(fd, 'FD_OK'); } finally { fs.closeSync(fd); }
  out.push('fd_wx_write_bytes_and_read: ' + wn + ' ' + fs.readFileSync(fdPath, 'utf8'));
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  let e2 = null, fdX = null;
  try { fdX = fs.openSync(fdPath, flags); } catch (e) { e2 = e; } finally { if (fdX !== null) fs.closeSync(fdX); }
  out.push('numeric_flags_on_existing_code: ' + (e2 && e2.code));
  let eAx = null;
  try { fs.writeFileSync(fp, 'APP', { flag: 'ax' }); } catch (e) { eAx = e; }
  out.push('ax_on_existing: code=' + (eAx && eAx.code) + ' content=' + fs.readFileSync(fp, 'utf8'));
  const dLock = path.join(tmp, 'dlock');
  fs.mkdirSync(dLock);
  let eMk = null;
  try { fs.mkdirSync(dLock); } catch (e) { eMk = e; }
  fs.mkdirSync(dLock, { recursive: true });
  out.push('mkdir_second_code: ' + (eMk && eMk.code) + ' recursive_ok=' + fs.existsSync(dLock));
  const src = path.join(tmp, 'src.txt'), lnk = path.join(tmp, 'hard.txt');
  fs.writeFileSync(src, 'LOCK', 'utf8');
  fs.linkSync(src, lnk);
  let eLk = null;
  try { fs.linkSync(src, lnk); } catch (e) { eLk = e; }
  out.push('link_second_code: ' + (eLk && eLk.code) + ' shared=' + fs.readFileSync(lnk, 'utf8'));
  const lkFile = path.join(tmp, 'app.lock');
  fs.writeFileSync(lkFile, 'A', { flag: 'wx' });
  fs.unlinkSync(lkFile);
  fs.writeFileSync(lkFile, 'B', { flag: 'wx' });
  out.push('unlink_then_wx_reacquire: ' + fs.readFileSync(lkFile, 'utf8'));
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
for (const line of out) console.log(line);
```

| Node 26.13.1 本机实测结果 | 底层语义与默认行为 | Node 26.13.1 本机实测结果 |
|---|---|---|
| `flag: 'w'`（默认） | 存在则截断后写入、不存在则新建；`writeFileSync` 成功返回 `undefined` | 写入 `'FIRST'` 后再写 `'SECOND'` 不报错，文件大小变为 6 且内容为 `'SECOND'` |
| `flag: 'wx'` | 排他创建（exclusive）：仅当路径不存在时创建，已存在则原子失败 | 已存在时报 `Error` 且 `code` 为 `'EEXIST'`、`syscall` 为 `'open'`、`errno` 为数值，原内容不变 |
| `flag: 'ax'` | 追加独占：语义基于追加模式加排他创建，目标已存在时拒绝追加 | 对已存在 `'SECOND'` 写入 `'APPENDX'` 抛 `EEXIST` 且原内容不变；对新路径正常创建 `'AX_NEW'` |
| `O_WRONLY` 等三常量按位或 | `fs.constants` 中 `O_WRONLY`、`O_CREAT`、`O_EXCL` 按位或组合数值标志 | 组合结果含 `O_EXCL` 且不含 `O_TRUNC`；对已有文件 `openSync` 同样抛 `EEXIST`，新文件可写 |
| `fs.openSync` 与 `writeSync` | `openSync` 成功返回非负整数 fd；`writeSync` 返回实际写入字节数整数 | `openSync(path, 'wx')` 得整数 fd，`writeSync` 写 `'FD_OK'` 返回 5，关闭后读回 `'FD_OK'` |
| `fs.promises.open` / `writeFile` | 返回 Promise：成功 resolve，失败 reject 带 `.code` 的 `Error` 对象 | 已存在时抛带 `EEXIST` 的拒绝；新路径 `writeFile` 成功 resolve 为 `undefined` |
| `mkdirSync`（递归开关） | 不带 `recursive` 存在即抛错；带 `recursive: true` 已存在时幂等成功 | 不带选项第二次抛 `EEXIST`；`recursive: true` 不抛错返回 `undefined`；父目录不存在不带选项抛 `ENOENT` |
| `fs.linkSync` 硬链接 | 原子创建新目录项指向已有文件实体，目标名已存在则不覆盖 | 首次返回 `undefined` 且源与链接内容联动，`nlink` 不少于 2；第二次抛 `EEXIST` |

## 多实例跑批任务的状态文件防覆盖初始化

假设你有多个 worker 实例跑同一套 Node 定时同步任务，每个实例启动时都要初始化一份本地状态清单文件（例如 `sync-manifest.json`）或抢占一个本地任务占位标记，要求「如果其他实例已经写好或正在写这份文件，我绝不能把它覆盖掉；只有我是第一个时我才创建它」。最常见的错误写法是写前判断 `if (!fs.existsSync(fp)) { fs.writeFileSync(fp, JSON.stringify(init)) }`——这段代码在单进程手动点两下运行时一切正常，一旦两个实例在同一毫秒附近启动，两个进程都在对方落盘前完成了 `existsSync` 检查得到 `false`，接着双双执行写入，后写者直接覆盖先写者的状态。把写入改为 `fs.writeFileSync(fp, payload, { encoding: 'utf8', flag: 'wx' })` 并在外面包一层对 e.code === 'EEXIST' 的捕获，第二次竞争的实例拿到的不是覆盖许可而是一个干净的拒绝信号，原文件内容纹丝不动。

实际操作时建议按以下步骤搭建可靠的本机独占初始化流程。第一步明确文件路径与父目录：`fs.mkdirSync(path.dirname(fp), { recursive: true })` 确保父目录先存在（注意这里是给「父目录」建目录，跟把 `mkdirSync` 本身当锁用是两回事——后者绝不能加 `recursive: true`）。第二步执行独占写入：对一次性初始化的状态文件直接用 `writeFileSync` 带 `'wx'` 最简洁；如果写入内容很大、需要流式或分块写并确保异常时不留半句柄，则用 const fd = fs.openSync(fp, 'wx') 打开整数句柄，在内层 `try` 中 `fs.writeSync(fd, ...)`（检查返回的写入字节数是否符合预期），并在内层 `finally` 中调用 `fs.closeSync(fd)` 关句柄。第三步写捕获分支：只在 `catch (e)` 中判断 e.code === 'EEXIST' 来走「已被其他实例占用/已初始化」分支（例如读取现有文件内容并比对是否兼容、或直接跳过本次抢占），其他错误码原样 `throw` 抛出不要吞掉。千万不要用 `e.message.includes('file already exists')` 或比对完整 `e.message` 来判断：实测两个不同路径触发的 `e.message` 字符串互不相等，因为消息里嵌入了具体路径文本，而 `.code` 恒为 `'EEXIST'`。

第三步处理锁文件或占位标记的生命周期收尾。如果你把 `'wx'` 创建出来的文件当互斥锁用（比如写入所有者标识字符串 `'OWNER_A'`），释放锁必须在业务逻辑的 `finally` 块里用 `fs.unlinkSync` 删除自己创建的锁文件——本机实测释放后再用 `'wx'` 写入 `'OWNER_B'` 可以立刻重新获取成功。但要清楚它的硬边界：`O_EXCL` 没有任何租约或自动过期机制，如果持有进程被强杀或机器断电，锁文件会以旧内容残留在磁盘上（本文脚本模拟未清理的 `'PID_1001'` 锁文件，后续 `'wx'` 重试一直拿 `EEXIST` 且旧内容不变）。对于简单的本机批处理，配合进程退出清理钩子、下次启动时核对锁文件内记录的进程标识或时间戳已经失效后再人工或受控清理即可；不建议在不校验持有者存活的情况下写「遇到 `EEXIST` 就直接删掉重试」的代码，那会把活着的持锁者的锁删掉，重新制造并发覆盖。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-wx-'));
const results = [];
function rec(name, cond) {
  results.push([name, Boolean(cond)]);
}

try {
  const fp = path.join(tmp, 'main.txt');
  const rW1 = fs.writeFileSync(fp, 'FIRST', { encoding: 'utf8', flag: 'w' });
  rec('write_flag_w_returns_undefined', rW1 === undefined && fs.readFileSync(fp, 'utf8') === 'FIRST');

  const rW2 = fs.writeFileSync(fp, 'SECOND', 'utf8');
  rec('write_default_silently_truncates', rW2 === undefined && fs.readFileSync(fp, 'utf8') === 'SECOND' && fs.statSync(fp).size === 6);

  let errWx = null;
  try {
    fs.writeFileSync(fp, 'THIRD', { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    errWx = e;
  }
  rec('wx_existing_throws_eexist_open', errWx instanceof Error && errWx.code === 'EEXIST' && errWx.syscall === 'open' && typeof errWx.errno === 'number');
  rec('wx_failure_preserves_old_content', fs.readFileSync(fp, 'utf8') === 'SECOND' && fs.statSync(fp).size === 6);

  const newFp = path.join(tmp, 'brand_new.txt');
  const rNew = fs.writeFileSync(newFp, 'NEW_OK', { encoding: 'utf8', flag: 'wx' });
  rec('wx_missing_creates_new_file', rNew === undefined && fs.readFileSync(newFp, 'utf8') === 'NEW_OK');

  const fdFp = path.join(tmp, 'fd_wx.txt');
  const fd = fs.openSync(fdFp, 'wx');
  let fdInt = Number.isInteger(fd) && fd >= 0;
  let wn = -1;
  try {
    wn = fs.writeSync(fd, 'FD_OK');
  } finally {
    fs.closeSync(fd);
  }
  rec('open_sync_wx_fd_write_close', fdInt && wn === 5 && fs.readFileSync(fdFp, 'utf8') === 'FD_OK');

  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  let errNum = null;
  let fdBad = null;
  try {
    fdBad = fs.openSync(fdFp, flags);
  } catch (e) {
    errNum = e;
  } finally {
    if (fdBad !== null) fs.closeSync(fdBad);
  }
  const numNew = path.join(tmp, 'num_new.txt');
  let numOk = false;
  const fdNum = fs.openSync(numNew, flags);
  try {
    numOk = fs.writeSync(fdNum, 'NUM_OK') === 6;
  } finally {
    fs.closeSync(fdNum);
  }
  const bitsOk = (flags & fs.constants.O_EXCL) !== 0 && (flags & fs.constants.O_TRUNC) === 0;
  rec('numeric_o_excl_flags_equivalent', bitsOk && errNum !== null && errNum.code === 'EEXIST' && numOk && fs.readFileSync(numNew, 'utf8') === 'NUM_OK');

  let errAx = null;
  try {
    fs.writeFileSync(fp, 'APPENDX', { flag: 'ax' });
  } catch (e) {
    errAx = e;
  }
  const axNew = path.join(tmp, 'ax_new.txt');
  fs.writeFileSync(axNew, 'AX_NEW', { flag: 'ax' });
  rec('flag_ax_append_exclusive_rules', errAx !== null && errAx.code === 'EEXIST' && fs.readFileSync(fp, 'utf8') === 'SECOND' && fs.readFileSync(axNew, 'utf8') === 'AX_NEW');

  let errPo = null;
  let fhPo = null;
  try {
    fhPo = await fs.promises.open(fp, 'wx');
  } catch (e) {
    errPo = e;
  } finally {
    if (fhPo !== null) await fhPo.close();
  }
  rec('promises_open_wx_existing_rejects', errPo !== null && errPo instanceof Error && errPo.code === 'EEXIST' && errPo.syscall === 'open' && fs.readFileSync(fp, 'utf8') === 'SECOND');

  const apFp = path.join(tmp, 'async_wx.txt');
  const pr = await fs.promises.writeFile(apFp, 'ASYNC_OK', { encoding: 'utf8', flag: 'wx' });
  let errAp2 = null;
  try {
    await fs.promises.writeFile(apFp, 'OTHER', { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    errAp2 = e;
  }
  rec('promises_writefile_wx_create_and_eexist', pr === undefined && errAp2 !== null && errAp2.code === 'EEXIST' && fs.readFileSync(apFp, 'utf8') === 'ASYNC_OK');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const okAll = results.length === 10 && results.every(([, v]) => v === true);
process.stdout.write(results.map(([k, v]) => k + '=' + (v ? 'true' : 'false')).join('\n') + '\n');
if (!okAll) process.exitCode = 1;
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
write_flag_w_returns_undefined=true
write_default_silently_truncates=true
wx_existing_throws_eexist_open=true
wx_failure_preserves_old_content=true
wx_missing_creates_new_file=true
open_sync_wx_fd_write_close=true
numeric_o_excl_flags_equivalent=true
flag_ax_append_exclusive_rules=true
promises_open_wx_existing_rejects=true
promises_writefile_wx_create_and_eexist=true
```

![fs 独占创建 'wx' 与 O_EXCL 原子防覆盖及锁原语实测 终端实测输出截图](/images/node-fs-exclusive-create-wx-eexist-output.png)

basic 脚本全部文件操作都在 `fs.mkdtempSync(path.join(os.tmpdir(), 'dt-wx-'))` 生成的独立临时目录内进行，最外层 `try` 结束后在 `finally` 中调用 `fs.rmSync(tmp, { recursive: true, force: true })` 清理，脚本不写仓库、不碰相对路径，stdout 只输出 10 行 key=true 纯 ASCII 布尔行。前两行 `write_flag_w_returns_undefined=true` 与 `write_default_silently_truncates=true` 先把默认覆盖行为基线钉死。向 `fp` 用 `{ encoding: 'utf8', flag: 'w' }` 写入 `'FIRST'`，`fs.writeFileSync` 返回值严格为 `undefined`（它不返回文件描述符也不返回写入字节数），读回内容精确为 `'FIRST'`。紧接着用第二参数为字符串 `'utf8'` 的简写形式写入 `'SECOND'`，脚本断言返回值也是 `undefined`、没有抛异常、读回内容精确为 `'SECOND'` 且 `fs.statSync(fp).size` 精确为 6——原先 `'FIRST'` 的字节被静默截断清空后替换成了 `'SECOND'`。这里的 `'utf8'` 字符串选项只是 `{ encoding: 'utf8' }` 的语法糖，不会改变默认 `flag` 为 `'w'` 的事实。

接下来三行验证 `'wx'` 在已有文件与新文件上的核心三铁律。`wx_existing_throws_eexist_open=true` 对内容已是 `'SECOND'` 的 `fp` 执行 `fs.writeFileSync(fp, 'THIRD', { encoding: 'utf8', flag: 'wx' })`，在 `try/catch` 中捕获异常对象后逐项断言：`errWx instanceof Error` 为真、`errWx.code` 严格等于字符串 `'EEXIST'`、`errWx.syscall` 严格等于 `'open'`、`typeof errWx.errno` 严格为 `'number'`。这里每个字段都有讲究：`.code` 是 Node 跨平台统一暴露的稳定错误码标识（libuv 把底层系统错误映射为统一字符串码），`.syscall` 为 `'open'` 直接证明失败发生在打开文件这一步而非后续 `write` 写入步骤；而 `.errno` 数值在不同操作系统/libuv 平台上编码可能不同，所以只断言它是数字类型而不硬编码具体负数值，跨平台判断业务分支永远用 e.code === 'EEXIST'。`wx_failure_preserves_old_content=true` 接着确认报错后 `fs.readFileSync(fp, 'utf8')` 仍是 `'SECOND'` 且文件大小仍为 6——`'THIRD'` 完全没有落盘，内核在 `open` 带 `O_CREAT` 加排他语义发现文件已存在时直接返回错误，没有发生打开后截断。`wx_missing_creates_new_file=true` 则从正面证明 `'wx'` 不是「禁止写文件」：对全新路径写入 `'NEW_OK'` 正常返回 `undefined`，读回内容精确为 `'NEW_OK'`。

`open_sync_wx_fd_write_close=true` 与 `numeric_o_excl_flags_equivalent=true` 把字符串标志和底层 fd、数值位掩码的关系讲透。脚本调用 const fd = fs.openSync(fdFp, 'wx')，断言 Number.isInteger(fd) && fd >= 0（拿到的是合法整数文件描述符），在内层 `try` 中执行 `fs.writeSync(fd, 'FD_OK')` 得到返回值 `wn` 精确为 5（与 `writeFileSync` 返回 `undefined` 不同，`writeSync` 返回本次实际写入的字节数整数），并在 `finally` 中调用 `fs.closeSync(fd)` 关闭句柄；关闭后读回文件内容精确为 `'FD_OK'`。铁律强调：在 Windows 上只要 `openSync` 成功拿到了 fd 就必须关闭（而且放在 `finally` 里防止中间写入抛错漏关），否则未关闭的文件句柄在 NTFS 上可能持有文件锁，导致后续清理临时目录时遇到 `EBUSY` 或 `EPERM` 失败。

随后数值组合部分构造 flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL，脚本先按位核对 (flags & O_EXCL) !== 0 且 (flags & O_TRUNC) === 0（确认组合里只有写权限、创建和独占，没有截断位），再对两个方向实测：对已经存在的 `fdFp` 调 `fs.openSync(fdFp, flags)` 捕获到的错误 `.code` 是 `'EEXIST'`（脚本用 `fdBad` 变量加 `finally` 兜底保证万一意外返回 fd 也会关闭）；对新的 `numNew` 路径用同一数值 `flags` 打开并 `writeSync` 写入 `'NUM_OK'`（6 字节）成功，读回内容精确为 `'NUM_OK'`。这直接证明了字符串 `'wx'` 在底层就是 `O_WRONLY | O_CREAT | O_EXCL` 这组标志的语法糖，行为完全等价。

`flag_ax_append_exclusive_rules=true` 把标志家族命名规律补全。字母 `w` 代表 write（截断写/新建写），字母 `a` 代表 append（追加写，写入位置总在文件末尾），后缀 `x` 代表 exclusive（独占检查）。所以 `'ax'` 的含义是「追加语义但只针对新建文件——目标已存在就拒绝」。脚本对已含 `'SECOND'` 的 `fp` 执行 `fs.writeFileSync(fp, 'APPENDX', { flag: 'ax' })`，捕获到错误 `.code` 为 `'EEXIST'`，且随后读回内容仍为 `'SECOND'`——既不是普通 `'a'` 那样把 `'APPENDX'` 拼在末尾变成 `'SECONDAPPENDX'`，也不是报错前截断文件；接着对新路径用 `'ax'` 写入 `'AX_NEW'` 正常创建成功，读回内容精确为 `'AX_NEW'`。普通 `'a'` 允许追加到已有日志末尾，而 `'ax'` 适合「只允许唯一首个写入者从空文件开始追加、后来者一律不得往已有文件追加」的特殊边界场景。

最后两行 `promises_open_wx_existing_rejects=true` 与 `promises_writefile_wx_create_and_eexist=true` 验证异步 Promise 版本的语义。脚本在 `.mjs` 顶层用 `await` 调用 `fs.promises.open(fp, 'wx')`（对已存在的 `fp`），Promise 进入拒绝（reject）状态被 `catch` 捕获，断言捕获值 `instanceof Error` 为真、`.code` 为 `'EEXIST'`、`.syscall` 为 `'open'`，同时文件内容仍为 `'SECOND'`；脚本还用 let fhPo = null 先接住可能 resolve 的句柄并在 `finally` 中检查 if (fhPo !== null) await fhPo.close()——虽然正常路径走不到这句，但这种写法能保证一旦未来测试条件变化意外成功打开了 `FileHandle`，句柄也一定会被正确关闭，绝不泄漏。第二项对新路径 `apFp` 执行 `await fs.promises.writeFile(apFp, 'ASYNC_OK', { encoding: 'utf8', flag: 'wx' })`，断言 Promise resolve 的值 `pr` 严格为 `undefined` 且文件内容精确为 `'ASYNC_OK'`；紧接着对同一路径再 `'wx'` 写入 `'OTHER'`，捕获到 `.code` 为 `'EEXIST'` 的拒绝错误且原内容保持 `'ASYNC_OK'`。

这里最重要的异步铁律是：同步 API 是当场 `throw` 可用普通 `try/catch` 接住，而 Promise API 是返回的 Promise 被 `reject`——如果你在 `async` 函数里忘了 `await` 就直接写 `fs.promises.writeFile(fp, ..., { flag: 'wx' })`，外面的 `try/catch` 根本抓不到稍后发生的拒绝，未处理的 Promise 拒绝在 Node 默认设置下会触发 `unhandledRejection` 甚至让整个进程非零退出，同时向 stderr 打印大量错误文本。要么显式 `await`，要么在 Promise 链上显式挂 `.catch()`，两者缺一不可。

## 常见报错与排查对照

下表整理 Node `fs` 独占创建与原子占位实践中最高发的报错码和逻辑陷阱、具体成因与稳妥解决办法，覆盖 `EEXIST`、`ENOENT`、句柄占用清理失败和异步拒绝遗漏四类问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `'wx'` 写入抛出 `EEXIST` 错误 | 目标路径在 `open` 系统调用时已存在，排他创建语义拒绝覆盖 | 需要更新已存在文件时改用 `'w'` 或先读后写流程；做锁用捕获 `e.code` 走等待/跳过逻辑 |
| 用 `e.message` 文本比对判断文件已存在 | `e.message` 内嵌完整文件路径，不同路径或目录下字符串每次不同 | 统一判断 e.code === 'EEXIST'，不要解析或比对本地化/含路径的 `.message` 字符串 |
| 想避免覆盖却用 `existsSync` 加 `'w'` 两步写 | 先查存在再打开写入分属两次系统调用，中间存在 TOCTOU 竞态窗口 | 直接用单次 `'wx'` 让内核原子完成「检查不存在加创建」 |
| `mkdirSync` 加 `recursive: true` 当互斥锁失效 | `recursive: true` 遇到已存在目录幂等成功，吞掉了 `EEXIST` | 目录锁只用不带 `recursive`（或显式 `recursive: false`）的 `mkdirSync` 并确保父目录存在 |
| 非递归 `mkdirSync` 首次占位抛 `ENOENT` | 不带 `recursive` 时不会自动创建缺失的父目录 | 先用普通 `mkdirSync(..., { recursive: true })` 建好锁文件的父目录，再创建具体锁目录 |
| 清理临时目录或删除文件报 `EBUSY`/`EPERM` | `openSync` 拿到的 fd 或 `promises.open` 的 FileHandle 未关闭，Windows 上占用文件 | 所有 fd 在 `finally` 中 `closeSync`，异步 FileHandle 用 `await fh.close()` 显式关闭 |
| 异步 `'wx'` 失败导致进程非零退出或报错刷屏 | 调用 `fs.promises` 后既没 `await` 也没挂 `.catch`，产生未处理拒绝 | 在 `async` 函数里显式 `await` 并用 `try/catch` 捕获，或链式调用显式追加 `.catch` |

## 三种原子占位原语与锁生命周期对照

adv 脚本对比 `'wx'`、`mkdirSync` 与 `linkSync` 三种原子占位原语，实测 `'wx'` 释放重抢、陈旧锁无自动过期，以及 `recursive: true` 吞掉 `EEXIST` 导致目录锁失效的陷阱。

随后验证硬链接共享文件实体与删除链接不删源文件、模拟 `existsSync` 竞态窗口被 `'wx'` 关闭、多路径 `e.message` 不同而 `e.code` 恒为 `'EEXIST'`，以及省略 `flag` 回退 `'w'`。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-wx-'));
const results = [];
function rec(name, cond) {
  results.push([name, Boolean(cond)]);
}

try {
  const lockFile = path.join(tmp, 'app.lock');
  fs.writeFileSync(lockFile, 'OWNER_A', { flag: 'wx' });
  let conflictErr = null;
  try {
    fs.writeFileSync(lockFile, 'OWNER_B_TRY', { flag: 'wx' });
  } catch (e) {
    conflictErr = e;
  }
  const stillOwnerA = fs.readFileSync(lockFile, 'utf8') === 'OWNER_A';
  fs.unlinkSync(lockFile);
  fs.writeFileSync(lockFile, 'OWNER_B', { flag: 'wx' });
  rec('wx_lock_release_and_reacquire', conflictErr !== null && conflictErr.code === 'EEXIST' && stillOwnerA && fs.readFileSync(lockFile, 'utf8') === 'OWNER_B');
  fs.unlinkSync(lockFile);

  const staleLock = path.join(tmp, 'stale.lock');
  fs.writeFileSync(staleLock, 'PID_1001', { flag: 'wx' });
  let staleErr = null;
  try {
    fs.writeFileSync(staleLock, 'PID_2002', { flag: 'wx' });
  } catch (e) {
    staleErr = e;
  }
  const staleIntact = fs.readFileSync(staleLock, 'utf8') === 'PID_1001';
  fs.unlinkSync(staleLock);
  rec('wx_stale_lock_has_no_auto_expiry', staleErr !== null && staleErr.code === 'EEXIST' && staleIntact && !fs.existsSync(staleLock));

  const dLock = path.join(tmp, 'dlock_plain');
  const m1 = fs.mkdirSync(dLock);
  let m2Err = null;
  try {
    fs.mkdirSync(dLock);
  } catch (e) {
    m2Err = e;
  }
  rec('mkdir_nonrecursive_second_eexist', m1 === undefined && fs.statSync(dLock).isDirectory() && m2Err !== null && m2Err.code === 'EEXIST');

  let mRecNoErr = false;
  let mRecRet = 'sentinel';
  try {
    mRecRet = fs.mkdirSync(dLock, { recursive: true });
    mRecNoErr = true;
  } catch {
    mRecNoErr = false;
  }
  rec('mkdir_recursive_true_is_not_lock', mRecNoErr && mRecRet === undefined && fs.statSync(dLock).isDirectory());

  const nestedLock = path.join(tmp, 'absent_parent_zz', 'child_lock');
  let mnErr = null;
  try {
    fs.mkdirSync(nestedLock);
  } catch (e) {
    mnErr = e;
  }
  fs.mkdirSync(nestedLock, { recursive: true });
  rec('mkdir_nonrecursive_needs_existing_parent', mnErr !== null && mnErr.code === 'ENOENT' && fs.statSync(nestedLock).isDirectory());

  const srcFile = path.join(tmp, 'src.txt');
  const subDir = path.join(tmp, 'sub');
  fs.mkdirSync(subDir);
  const linkFile = path.join(subDir, 'hardlock.txt');
  fs.writeFileSync(srcFile, 'LOCK_CONTENT', 'utf8');
  const l1 = fs.linkSync(srcFile, linkFile);
  let l2Err = null;
  try {
    fs.linkSync(srcFile, linkFile);
  } catch (e) {
    l2Err = e;
  }
  fs.writeFileSync(srcFile, 'SHARED_UPDATE', 'utf8');
  rec('link_sync_shared_inode_and_eexist', l1 === undefined && l2Err !== null && l2Err.code === 'EEXIST' && fs.readFileSync(linkFile, 'utf8') === 'SHARED_UPDATE' && fs.statSync(srcFile).nlink >= 2);

  fs.unlinkSync(linkFile);
  const srcStillThere = fs.readFileSync(srcFile, 'utf8') === 'SHARED_UPDATE' && !fs.existsSync(linkFile);
  fs.unlinkSync(srcFile);
  rec('link_sync_unlink_keeps_source_file', srcStillThere && !fs.existsSync(srcFile));

  const raceFp = path.join(tmp, 'race.txt');
  const checkedAbsent = !fs.existsSync(raceFp);
  fs.writeFileSync(raceFp, 'B_DATA', { flag: 'w' });
  let raceErr = null;
  try {
    fs.writeFileSync(raceFp, 'A_DATA', { flag: 'wx' });
  } catch (e) {
    raceErr = e;
  }
  rec('wx_closes_exists_check_race_window', checkedAbsent && raceErr !== null && raceErr.code === 'EEXIST' && fs.readFileSync(raceFp, 'utf8') === 'B_DATA');

  const msgA = path.join(tmp, 'msg_a.txt');
  const msgB = path.join(tmp, 'sub', 'msg_b.txt');
  fs.writeFileSync(msgA, 'x', 'utf8');
  fs.writeFileSync(msgB, 'y', 'utf8');
  const eA = (() => { try { fs.writeFileSync(msgA, 'z', { flag: 'wx' }); return null; } catch (e) { return e; } })();
  const eB = (() => { try { fs.writeFileSync(msgB, 'z', { flag: 'wx' }); return null; } catch (e) { return e; } })();
  let pErrObj = null;
  let fhP = null;
  try {
    fhP = await fs.promises.open(msgA, 'wx');
  } catch (e) {
    pErrObj = e;
  } finally {
    if (fhP !== null) await fhP.close();
  }
  rec('code_stable_while_message_embeds_path', eA !== null && eB !== null && pErrObj !== null && eA.code === 'EEXIST' && eB.code === 'EEXIST' && pErrObj.code === 'EEXIST' && eA.message !== eB.message && typeof eA.errno === 'number' && eA.syscall === 'open');

  const defFp = path.join(tmp, 'defaults.txt');
  fs.writeFileSync(defFp, 'ABC');
  fs.writeFileSync(defFp, 'DE', { encoding: 'utf8' });
  let defWxErr = null;
  try {
    fs.writeFileSync(defFp, 'XYZ', { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    defWxErr = e;
  }
  rec('omitted_flag_in_options_defaults_to_w', fs.readFileSync(defFp, 'utf8') === 'DE' && fs.statSync(defFp).size === 2 && defWxErr !== null && defWxErr.code === 'EEXIST');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const okAll = results.length === 10 && results.every(([, v]) => v === true);
process.stdout.write(results.map(([k, v]) => k + '=' + (v ? 'true' : 'false')).join('\n') + '\n');
if (!okAll) process.exitCode = 1;
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
wx_lock_release_and_reacquire=true
wx_stale_lock_has_no_auto_expiry=true
mkdir_nonrecursive_second_eexist=true
mkdir_recursive_true_is_not_lock=true
mkdir_nonrecursive_needs_existing_parent=true
link_sync_shared_inode_and_eexist=true
link_sync_unlink_keeps_source_file=true
wx_closes_exists_check_race_window=true
code_stable_while_message_embeds_path=true
omitted_flag_in_options_defaults_to_w=true
```

前两行 `wx_lock_release_and_reacquire=true` 与 `wx_stale_lock_has_no_auto_expiry=true` 把 `'wx'` 当简易锁用的完整生命周期（正常流转与异常残留）都演示了出来。第一项在临时目录创建 `app.lock` 用 `'wx'` 写入所有者标记 `'OWNER_A'`，接着模拟竞争实例用 `'wx'` 尝试写入 `'OWNER_B_TRY'`：竞争写入抛出 `EEXIST`（conflictErr.code === 'EEXIST'），原锁文件内容读取仍为 `'OWNER_A'`（`stillOwnerA` 为真）。随后模拟持锁者正常释放，执行 `fs.unlinkSync(lockFile)` 删掉锁文件，再用 `'wx'` 写入新的所有者标记 `'OWNER_B'`——这次写入成功，读回内容精确等于 `'OWNER_B'`。这验证了「只有持有锁的一方删除锁文件，下一个 `'wx'` 创建才能成功」的互斥与交接闭环。

第二项则模拟持有进程异常崩溃的场景：写入 `'stale.lock'`（内容 `'PID_1001'`）后故意不删除，让第二个请求用 `'wx'` 写 `'PID_2002'` 去抢，结果 `staleErr.code` 仍为 `'EEXIST'` 且锁文件内容仍是 `'PID_1001'`（`staleIntact` 为真），旧锁原封不动留在磁盘上。`O_EXCL` 是纯粹的「路径名创建排他」原语，不包含任何超时租约、心跳续期或崩溃自动回收能力；因此拿它做锁时必须把锁文件删除放进业务 `finally` 中（脚本演示完也清理了 `stale.lock` 保证临时目录可删净），生产环境若要抗崩溃死锁还需额外记录所有者身份并谨慎判断陈旧锁。中间三行 `mkdir_nonrecursive_second_eexist=true`、`mkdir_recursive_true_is_not_lock=true` 与 `mkdir_nonrecursive_needs_existing_parent=true` 把目录占位原语最容易踩的三个参数陷阱一次性说透。第一个陷阱边界：对不存在的目录路径 `dLock` 调用不带 `recursive` 的 `fs.mkdirSync(dLock)`，返回值 `m1` 严格为 `undefined`，目录真实建成；第二次对同一路径再调不带 `recursive` 的 `fs.mkdirSync(dLock)`，捕获到错误 `.code` 精确为 `'EEXIST'`——不带 `recursive` 的 `mkdirSync` 跟 `'wx'` 一样，是「不存在才创建、存在即原子失败」的操作，因此可以充当目录形态的原子锁。

第二个致命陷阱：对同一个已经存在的 `dLock` 改调 `fs.mkdirSync(dLock, { recursive: true })`，脚本在 `try` 里设置成功标记 mRecNoErr = true 且接住返回值 `mRecRet`——结果完全不抛异常，`mRecNoErr` 为真，`mRecRet` 严格为 `undefined`（本机 Node 26.13.1 对已存在目录的递归创建返回 `undefined`），目录依然存在。`recursive: true` 的本意是「把整条路径建到存在为止，已存在的中间目录跳过」，所以它会主动吞掉 `EEXIST` 做幂等处理。如果你写分布式或本机互斥锁获取时顺手加上了 `{ recursive: true }`，所有并发进程都会安静成功返回，个个都以为自己抢到了锁，互斥瞬间失效。第三个边界是父目录前提：对父目录尚不存在的嵌套路径调不带 `recursive` 的 `mkdirSync`，抛出的错误码不是 `EEXIST` 而是 `'ENOENT'`（脚本精确断言 mnErr.code === 'ENOENT'）；随后改用 `{ recursive: true }` 创建同一路径则成功（因为递归模式自动补齐了父目录，但代价就是上面说的锁语义失效）。结论很干脆：用 `mkdirSync` 当锁必须不带 `recursive`（保持默认 `recursive: false`）并事先确保父目录已存在。

`link_sync_shared_inode_and_eexist=true` 与 `link_sync_unlink_keeps_source_file=true` 实测硬链接原子占位的底层机制。脚本先写源文件 `src.txt` 内容为 `'LOCK_CONTENT'`，在同一临时目录下的子目录 `sub` 里选好目标路径 `hardlock.txt`（证明同一文件系统卷内跨子目录硬链接没问题），首次 `fs.linkSync(srcFile, linkFile)` 返回 `undefined`；第二次对同一对路径再调 `fs.linkSync(srcFile, linkFile)` 抛出 `.code` 为 `'EEXIST'` 的错误——硬链接创建新目录项时绝不覆盖已存在的目标名字，因此在原子占位上与 `'wx'` 同效。更本质的证据是脚本随后用 `fs.writeFileSync(srcFile, 'SHARED_UPDATE', 'utf8')` 改写源文件路径的内容后，通过链接路径 `linkFile` 读到的内容也变成了 `'SHARED_UPDATE'`（精确相等），且 fs.statSync(srcFile).nlink >= 2（硬链接计数至少为 2）为真。这证明两个路径指向磁盘上同一个文件实体（同一 inode/文件记录），不是复制出来的两份独立文件。

释放时调用 `fs.unlinkSync(linkFile)` 只移除 `linkFile` 这一个目录项：脚本确认 `!fs.existsSync(linkFile)` 为真而源文件 `srcFile` 内容仍是 `'SHARED_UPDATE'` 完好可读；最后再 `unlinkSync(srcFile)` 源路径才消失。对比 `'wx'` 锁文件（删锁文件路径即删整个文件）与 `linkSync` 锁（删锁链接只减链接计数、源文件还在）的释放差异非常直观。历史上早期部分 NFS 实现 `O_EXCL` 语义不够可靠时，`link` 的服务端原子性更受信任，因而流行过 `link` 加 `unlink` 的文件锁惯用法；今天在本机 NTFS 上做原子占位直接用 `'wx'` 最简单直观，`linkSync` 与 `mkdirSync` 作为原理对照与特殊场景备选即可（硬链接不能跨不同磁盘卷使用）。

后三行 `wx_closes_exists_check_race_window=true`、`code_stable_while_message_embeds_path=true` 与 `omitted_flag_in_options_defaults_to_w=true` 从原理闭环与工程判断细节收尾。第一项用确定性的顺序交错把 TOCTOU 窗口摆到台面上：脚本先执行 const checkedAbsent = !fs.existsSync(raceFp) 得到 `true`（模拟进程 A 检查时刻确实不存在文件），紧接着不执行任何本方写入而是模拟另一个进程抢先 `fs.writeFileSync(raceFp, 'B_DATA', { flag: 'w' })` 写入 `'B_DATA'`，然后进程 A 才姗姗来迟地用 `'wx'` 写入 `'A_DATA'`——结果 `raceErr.code` 精确为 `'EEXIST'`，`raceFp` 内容仍是 `'B_DATA'`。假如进程 A 这时用的还是普通默认 `'w'`， `'B_DATA'` 就会被覆盖成 `'A_DATA'`；正是 `'wx'` 把「检查不存在」与「创建」合并进一次内核 `open` 原子操作，才消除了先查后写之间被人插队的空隙。

第二项用两个不同路径 `msg_a.txt` 和子目录下的 `msg_b.txt` 验证报错文本与错误码的差别：三次触发（两次同步 `writeFileSync` 加一次异步 `await fs.promises.open`）的错误对象 `.code` 全部严格为 `'EEXIST'`，但两个不同路径对应的 `eA.message` 与 `eB.message` 用严格不等比较结果为 `true`（两条 message 字符串确实不同）——因为 Node 系统错误的 `.message` 里拼了 `open '完整路径'` 文本，路径不同消息就不同；脚本同时确认 `typeof eA.errno` 为 `'number'`、`eA.syscall` 为 `'open'`，异步异常对象 `pErrObj` 走 `try/catch/finally` 写法保证意外打开句柄时也会关闭。所以写断言或业务分支匹配 `e.code` 唯一稳定，匹配 message 既脆弱又不可跨环境复现。最后一项 `omitted_flag_in_options_defaults_to_w=true` 补上开头强调的选项归一化细节：先用默认形式写入 `'ABC'`，再传 `{ encoding: 'utf8' }`（只写编码不写 `flag` 字段）写入 `'DE'`，结果文件被静默改成 `'DE'`（长度 2 字节，statSync().size === 2）；此时再补加 `'wx'` 写 `'XYZ'` 才得到 `EEXIST` 且文件仍为 `'DE'`。这提醒我们代码审查时不能只看「传了 options 对象」就以为指定了标志——`flag` 键一旦省略就回落 `'w'`，防覆盖必须显式写出 `'wx'`。

## 注意事项与适用边界

- 'wx' 在内核 `open` 阶段原子拒绝已存在路径，原文件不被截断；但 `O_EXCL` 无租约或自动过期机制，持锁进程崩溃后锁文件会残留，需设计好清理策略。
- 用 `mkdirSync` 做目录锁绝不能加 `{ recursive: true }`，否则已存在目录幂等成功、并发进程都会误判抢到锁；不带递归时须先确保父目录存在。
- 所有 `openSync` fd 必须在 `finally` 中 `closeSync`，异步 FileHandle 必须 `await fh.close()`，否则 Windows NTFS 下句柄占用会导致删除文件失败。
- 异步 `fs.promises` 失败走 reject 而非同步 throw，须显式 `await` 配 `try/catch` 或挂 `.catch`；判断错误看 `e.code`，不要匹配含路径的 `e.message`。

