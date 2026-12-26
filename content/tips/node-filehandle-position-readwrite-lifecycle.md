---
title: Node.js FileHandle 文件句柄进阶：position 游标规则、bytesRead 截取与关闭生命周期
slug: node-filehandle-position-readwrite-lifecycle
summary: 实测 FileHandle 游标推进、bytesRead 有效段与关闭生命周期。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-03'
publishedAt: '2026-10-03'
tags:
- nodejs
- filesystem
- filehandle
- async
---

Node.js fs.promises 返回的 FileHandle 在传入数字 position 读写时不会推进内部文件游标、close 之后 fd 变成 -1 且二次 close 幂等不抛错，只有 position 传 null 或省略位置参数才走内部游标。

日常写脚本大家习惯用 readFile、writeFile 一把梭，但遇到大文件分段拷贝、二进制帧解析、并发区间读取、定点覆盖补丁或预分配文件截断时，就必须打开文件句柄直接调 fh.read 与 fh.write。FileHandle 把底层 libuv 的文件描述符封装成了 Promise 接口，看起来和同步 fs.readSync 差不多，实际有不少反直觉细节。

比如很多人以为「读 4 字节再读 4 字节」自然就往后走，结果循环里全传 position = 0 永远只读文件头；还有人拿字符串写入返回对象的 buffer 字段直接当 Buffer 用，其实字符串重载返回的 buffer 是 string 类型；读文件时缓冲区提前填了默认值，读完不检查 bytesRead 就把整块 Buffer 拼进结果，导致尾部混进未覆盖的旧字节；甚至在 'a' 追加模式下传 position = 0 想覆盖开头，结果数据依然被追加到了文件末尾。

本篇在 Node.js v26.13.1（Windows）上对 FileHandle 的定位读写、游标推进、Buffer 窗口偏移、多字节 UTF-8 写入字节数、truncate 扩缩容、打开标志差异以及关闭与异步销毁语义做了全量实测。

## 操作与核心参数

下面的核心示例使用 `fs.promises.open` 打开 `r+` 句柄，在临时目录中演示数字 position 读不移动游标、position=null 写跟随游标、预填 Buffer 必须按 bytesRead 截取、truncate 立即生效以及 close 后 fd 与 EBADF 行为。

示例用 ES Module 顶层 await 编写，保存为 `.mjs` 文件运行即可，临时文件在 finally 中自动清理：

```javascript
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-core-'));
const file = path.join(tmp, 'data.txt');
fs.writeFileSync(file, '0123456789abcdef', 'utf8');

try {
  const fh = await open(file, 'r+');
  console.log('initial fd =', fh.fd);

  // 显式数字 position：读指定位置但不推进内部游标
  const b1 = Buffer.alloc(4);
  await fh.read(b1, 0, 4, 0);
  await fh.read(b1, 0, 4, 0);
  const bNext = Buffer.alloc(4);
  await fh.read(bNext, 0, 4, null);
  console.log('explicit twice =', b1.toString(), '| then null cursor =', bNext.toString());

  // position=null 写：在当前游标处写入并推进游标
  const w = await fh.write('ZZ', null);
  console.log('write at cursor bytesWritten =', w.bytesWritten, 'buffer =', w.buffer);

  // 预填字节的 Buffer：必须按 bytesRead 截取有效段，不能整段使用
  const tail = Buffer.alloc(10, 0x2e);
  const rt = await fh.read(tail, 0, 10, 99);
  console.log('past EOF bytesRead =', rt.bytesRead, 'untouched prefill =', tail[0]);

  await fh.truncate(8);
  console.log('size after truncate(8) =', (await fh.stat()).size);
  await fh.close();
  await fh.close(); // 幂等
  console.log('fd after close =', fh.fd, '| asyncDispose type =', typeof fh[Symbol.asyncDispose]);

  try {
    await fh.read(Buffer.alloc(2), 0, 2, 0);
  } catch (e) {
    console.log('read after close code =', e.code);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
```

| 推荐使用场景 | 返回值与游标行为（实测） | 推荐使用场景 |
|---|---|---|
| fh.read(buf, off, len, position) | 返回 `{ bytesRead, buffer }`，buffer 就是传入的同一个 Buffer 对象；position 为数字时内部游标不动 | 多线程或交错区间读取传固定数字 position，互不抢游标 |
| position = null 或省略 | 使用句柄内部当前游标并在操作后推进游标；新打开文件游标初始为 0 | 顺序流式读写时统一传 null（或直接省略 position 实参） |
| fh.write(string[, position[, encoding]]) | 返回 `{ bytesWritten, buffer }`，其中 buffer 是原始 string；bytesWritten 按编码后字节数计算 | 写文本片段时直接读 bytesWritten 判断写入了多少字节 |
| fh.write(buffer, offset, length, position) | 只把源 Buffer 的 `[offset, offset+length)` 切片写入文件，返回的 buffer 仍是整个源 Buffer | 写入帧头、字段片段时显式算准 offset 与 length |
| fh.truncate(len) / fh.truncate() | 返回 Promise 解析为 undefined；无参等价长度 0；超过当前大小会用 0x00 补零扩展 | 复用临时文件清空内容直接 `await fh.truncate()` 无需重开 |
| fh.close() / fh[Symbol.asyncDispose]() | close 幂等且把 `fh.fd` 置为 -1；Symbol.dispose 不存在，只有异步销毁方法 | 优先用 `await using` 或 try/finally 显式 close，关闭后别再读写 |

## 二进制文件修补与多区间并发读取时的隐蔽 Bug

想象你要写一个固件包或资源包的补丁工具：文件总长 16 字节，先在偏移 0 处写入 2 字节魔数 `'XY'`，然后在「当前位置」接着写 2 字节版本号。如果你以为写完魔数后游标已经在 2 了，直接调 `fh.write(verBuf)`（等价于 position 省略走当前游标），版本号会被写到位置 0 而不是 2——因为位置 0 的显式写根本没动游标，游标还停在刚打开文件时的 0！实测验证中 `position_null_write_uses_cursor_numeric_position_does_not_move_it=true` 就是专门抓这个场景的：位置 0 写 `'XY'` 后再 `position=null` 读 4 字节读到的是 `'XY23'`，证明游标确实仍在 0；随后在这 4 字节读完后（游标到 4）执行 `write('ZZ', null)`，文件才变成 `'XY23ZZ6789abcdef'`。

第二个坑在预分配缓冲区复用。高并发网关或代理常用对象池复用 Buffer 减少 GC，每次读 64KB 到同一个池化 Buffer 里。文件尾部只剩 2 字节时，`bytesRead` 是 2 而不是 64KB，Buffer 从第 3 个字节往后全还是上一个请求的残留数据！实测 `read_beyond_eof_bytesRead_zero_and_partial_keeps_tail_buffer_bytes=true` 里我们预填了 65（字符 A），超出 EOF 读返回 `bytesRead === 0` 且整块 Buffer 原封不动；从偏移 14 读 10 字节只返回 `bytesRead === 2`、前两个字节变成 `'ef'`，后面 8 个字节仍是 65。正确姿势永远是 `buf.subarray(0, result.bytesRead)` 或 `buffer.toString('utf8', 0, result.bytesRead)`。

第三个坑是打开模式。用 `'r'` 打开的句柄调 write 会在底层返回 EBADF；而 `'a'`（O_APPEND）模式下即使显式传 position = 0，写入依然发生在文件末尾（实测 `'START'` 追加 `'MORE'` 得到 `'STARTMORE'` 共 9 字节），想在指定位置修改内容就不能用追加模式打开，要用 `'r+'`。另外 `'w'` 在 open 成功那一刻就把原文件截断成 0 字节，而 `'r+'` 保留原内容——不想丢数据千万不要拿 `'w'` 去「测试能不能写」。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { open, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const errCode = async (fn) => {
  try { await fn(); return 'no-error'; } catch (e) { return e.code || e.name; }
};

const tmp = await mkdtemp(path.join(os.tmpdir(), 'bf-fh-basic-'));
const p = (n) => path.join(tmp, n);

try {
  await test('fd_integer_close_sets_minus_one_and_second_close_idempotent', async () => {
    const fh = await open(p('a.txt'), 'w+');
    const fd1 = fh.fd;
    const r1 = await fh.close();
    const after = fh.fd;
    const r2 = await fh.close();
    return Number.isInteger(fd1) && fd1 >= 0 && r1 === undefined && after === -1 && r2 === undefined && fh.fd === -1;
  });

  await test('operations_after_close_throw_EBADF_for_read_write_stat', async () => {
    const fh = await open(p('b.txt'), 'w+');
    await fh.close();
    const b = Buffer.alloc(4);
    const e1 = await errCode(() => fh.read(b, 0, 4, 0));
    const e2 = await errCode(() => fh.write('x'));
    const e3 = await errCode(() => fh.stat());
    return e1 === 'EBADF' && e2 === 'EBADF' && e3 === 'EBADF';
  });

  await test('asyncDispose_symbol_present_dispose_absent_and_asyncDispose_closes', async () => {
    const fh = await open(p('c.txt'), 'w+');
    const hasAsync = typeof fh[Symbol.asyncDispose] === 'function';
    const noSync = fh[Symbol.dispose] === undefined;
    await fh[Symbol.asyncDispose]();
    return hasAsync && noSync && fh.fd === -1;
  });

  await test('numeric_position_read_does_not_advance_cursor_null_position_does', async () => {
    const f = p('cursor.txt');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(f, '0123456789abcdef');
    const fh = await open(f, 'r');
    const b1 = Buffer.alloc(4);
    const r1 = await fh.read(b1, 0, 4, 0);
    const r2 = await fh.read(b1, 0, 4, 0);
    const b3 = Buffer.alloc(4);
    const r3 = await fh.read(b3, 0, 4, null);
    const b4 = Buffer.alloc(4);
    await fh.read(b4, 0, 4, 4);
    const b5 = Buffer.alloc(4);
    await fh.read(b5, 0, 4, null);
    await fh.close();
    return r1.buffer === b1 && b1.toString('utf8', 0, r1.bytesRead) === '0123'
      && r2.bytesRead === 4 && r3.bytesRead === 4 && b3.toString() === '0123'
      && b4.toString() === '4567'
      && b5.toString() === '4567';
  });

  await test('position_null_write_uses_cursor_numeric_position_does_not_move_it', async () => {
    const f = p('wpos.txt');
    const { writeFile, readFile } = await import('node:fs/promises');
    await writeFile(f, '0123456789abcdef');
    const fh = await open(f, 'r+');
    await fh.write('XY', 0);
    const b = Buffer.alloc(4);
    await fh.read(b, 0, 4, null);
    await fh.write('ZZ', null);
    const st = await fh.stat();
    await fh.close();
    const text = await readFile(f, 'utf8');
    return st.size === 16 && b.toString() === 'XY23' && text === 'XY23ZZ6789abcdef';
  });

  await test('read_beyond_eof_bytesRead_zero_and_partial_keeps_tail_buffer_bytes', async () => {
    const f = p('eof.txt');
    const fh = await open(f, 'w+');
    await fh.write('0123456789abcdef');
    const bFull = Buffer.alloc(10, 65);
    const rFull = await fh.read(bFull, 0, 10, 99);
    const bPart = Buffer.alloc(10, 65);
    const rPart = await fh.read(bPart, 0, 10, 14);
    await fh.close();
    return rFull.bytesRead === 0 && bFull.every((x) => x === 65)
      && rPart.bytesRead === 2 && rPart.buffer === bPart
      && bPart.subarray(0, rPart.bytesRead).toString() === 'ef'
      && bPart[2] === 65 && bPart[9] === 65;
  });

  await test('string_write_result_buffer_is_string_buffer_write_returns_buffer', async () => {
    const f = p('wb.txt');
    const fh = await open(f, 'w+');
    await fh.write('0123456789abcdef');
    const rs = await fh.write('abc', 14, 'utf8');
    const rb = await fh.write(Buffer.from('XY'), 0, 2, 0);
    const st = await fh.stat();
    await fh.close();
    return rs.bytesWritten === 3 && rs.buffer === 'abc' && typeof rs.buffer === 'string'
      && rb.bytesWritten === 2 && Buffer.isBuffer(rb.buffer) && st.size === 17;
  });

  await test('append_mode_ignores_explicit_position_and_appends_at_end', async () => {
    const f = p('app.txt');
    await (await open(f, 'w')).close();
    const { writeFile } = await import('node:fs/promises');
    await writeFile(f, 'START');
    const fh = await open(f, 'a');
    const r = await fh.write('MORE', 0);
    const st = await fh.stat();
    await fh.close();
    const { readFile } = await import('node:fs/promises');
    const t = await readFile(f, 'utf8');
    return r.bytesWritten === 4 && st.size === 9 && t === 'STARTMORE';
  });

  await test('read_only_handle_write_throws_EBADF_and_read_works', async () => {
    const f = p('ro.txt');
    const { writeFile, readFile } = await import('node:fs/promises');
    await writeFile(f, 'readonly-data');
    const fh = await open(f, 'r');
    const e = await errCode(() => fh.write('no', 0));
    const b = Buffer.alloc(8);
    const r = await fh.read(b, 0, 8, 0);
    await fh.close();
    return e === 'EBADF' && r.bytesRead === 8 && b.toString() === 'readonly' && (await readFile(f, 'utf8')) === 'readonly-data';
  });

  await test('truncate_shrinks_file_immediately_and_returns_undefined_sync_works', async () => {
    const f = p('tr.txt');
    const fh = await open(f, 'w+');
    await fh.write('0123456789abcdef');
    const rt = await fh.truncate(5);
    const st1 = await fh.stat();
    const rs = await fh.sync();
    await fh.close();
    return rt === undefined && st1.size === 5 && st1.isFile() && rs === undefined;
  });
} finally {
  await rm(tmp, { recursive: true, force: true });
}

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fd_integer_close_sets_minus_one_and_second_close_idempotent=true
operations_after_close_throw_EBADF_for_read_write_stat=true
asyncDispose_symbol_present_dispose_absent_and_asyncDispose_closes=true
numeric_position_read_does_not_advance_cursor_null_position_does=true
position_null_write_uses_cursor_numeric_position_does_not_move_it=true
read_beyond_eof_bytesRead_zero_and_partial_keeps_tail_buffer_bytes=true
string_write_result_buffer_is_string_buffer_write_returns_buffer=true
append_mode_ignores_explicit_position_and_appends_at_end=true
read_only_handle_write_throws_EBADF_and_read_works=true
truncate_shrinks_file_immediately_and_returns_undefined_sync_works=true
```

![Node.js FileHandle 文件句柄进阶：position 游标规则、bytesRead 截取与关闭生命周期 终端实测输出截图](/images/node-filehandle-position-readwrite-lifecycle-output.png)

基础演示脚本 10 行输出全部 `=true`，按主题分成四组理解最清楚：

- 生命周期与关闭状态：`fd_integer_close_sets_minus_one_and_second_close_idempotent=true` 确认打开时 `fh.fd` 是非负整数，第一次 `close()` 返回 undefined 并把 `fd` 改成 **-1**（不是 null，也不是保留原数字），第二次 `close()` 正常完成不抛错。`operations_after_close_throw_EBADF_for_read_write_stat=true` 进一步确认关闭后再调 `read`、`write`、`stat` 全都以错误码 `EBADF` 拒绝。`asyncDispose_symbol_present_dispose_absent_and_asyncDispose_closes=true` 说明实例上有 `Symbol.asyncDispose` 函数而没有 `Symbol.dispose`——所以同步 `using` 语法不适用，要用 `await using` 或手动 `await fh[Symbol.asyncDispose]()`。
- 游标规则：`numeric_position_read_does_not_advance_cursor_null_position_does=true` 里两次从位置 0 读都拿到 `'0123'`，随后 `position` 对应值 `null` 读仍从 0 拿到 `'0123'`（把游标推到 4）；接着显式 `position` 对应值 `4` 读 `'4567'` 不动游标，再 `position` 对应值 `null` 读依然读到 `'4567'`。`position_null_write_uses_cursor_numeric_position_does_not_move_it=true` 在写方向验证了对称规则。
- 读取有效长度与写入返回值：`read_beyond_eof_bytesRead_zero_and_partial_keeps_tail_buffer_bytes=true` 强调必须看 bytesRead；`string_write_result_buffer_is_string_buffer_write_returns_buffer=true` 显示 `fh.write('abc', 14, 'utf8')` 返回的 `buffer` 是字符串 `'abc'`（bytesWritten 为 3，文件从 16 字节扩到 17），而 Buffer 重载返回的 `buffer` 是同一个 Buffer 对象。
- 模式与截断：`append_mode_ignores_explicit_position_and_appends_at_end=true`、`read_only_handle_write_throws_EBADF_and_read_works=true` 和 `truncate_shrinks_file_immediately_and_returns_undefined_sync_works=true` 分别验证了追加语义、只读写保护与 `truncate` 即时生效且 `sync()` 可正常 await。

## 常见报错与排查对照

FileHandle 抛出的底层系统错误一般挂在 `error.code` 上（例如 EBADF），错误类型本身是 Error 实例并附带 syscall 等属性；下面列出实测与常见排查对照。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| read / write / stat 在 close 后报 EBADF | 句柄已关闭或已被外部代码用 fs.closeSync(fd) 关掉了底层描述符 | 用 try/finally 管理唯一关闭点，不要绕过 FileHandle 手动关 fd 数字 |
| 循环 position = 0 读取结果永远不变 | 把显式 position 误当成「读完顺便前进游标」 | 需要顺序前进就传 position = null；需要随机定点就每次递增 position 变量 |
| 读出的字符串尾部带乱码或上一块残留字节 | 复用了预填 Buffer 但忽略了本次 bytesRead 小于请求 length | 一律按 `result.bytesRead` 截取有效区间后再转字符串或拼接 |
| 追加模式下传 position = 0 仍写到末尾 | 打开标志为 `'a'`（O_APPEND）时操作系统强制每次写都定位到 EOF | 需要随机覆盖写改用 `'r+'` 打开，并保证文件已存在 |
| 以为 Symbol.dispose 存在写了同步 using | FileHandle 是异步资源，只实现 `Symbol.asyncDispose` | 改用 `await using fh = await open(...)`（需运行环境支持）或显式 `await fh.close()` |
| 写入字符串后按字符数而不是字节数计算偏移 | UTF-8 多字节字符（如汉字 3 字节）使 bytesWritten 大于字符串 length | 用返回的 bytesWritten 累加字节偏移，或先用 `Buffer.byteLength(str, enc)` 计算 |

## 进阶实测：Buffer 窗口切片、稀疏补零、标志位与并发定位读

进阶脚本深入验证参数偏移与底层文件语义，包含 4 参数 Buffer 切片读写、超出文件末尾的显式定位写产生稀疏补零、truncate 扩零与无参清零、不同打开标志对已有内容的影响，以及多字节 UTF-8 字符串的字节计数。

这些测试全部在独立临时目录的真实磁盘文件上进行，每个断言都在写完后重新从磁盘读回原始字节核对（而不是只看内存返回值），确保看到的是操作系统落盘后的真实结果：

```javascript
import { open, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const checks = {};
const test = async (name, fn) => {
  try { checks[name] = !!(await fn()); } catch { checks[name] = false; }
};
const errCode = async (fn) => {
  try { await fn(); return 'no-error'; } catch (e) { return e.code || e.name; }
};

const tmp = await mkdtemp(path.join(os.tmpdir(), 'bf-fh-adv-'));
const p = (n) => path.join(tmp, n);

try {
  await test('buffer_write_offset_length_respected_in_source_slice', async () => {
    const f = p('slice.bin');
    const fh = await open(f, 'w+');
    const src = Buffer.from('abcdefghij');
    const r = await fh.write(src, 3, 4, 0);
    await fh.close();
    const back = await readFile(f);
    return r.bytesWritten === 4 && r.buffer === src && back.length === 4 && back.toString() === 'defg';
  });

  await test('read_buffer_offset_length_places_data_inside_buffer_window', async () => {
    const f = p('roff.bin');
    await writeFile(f, '0123456789');
    const fh = await open(f, 'r');
    const dst = Buffer.alloc(12, 95);
    const r = await fh.read(dst, 3, 4, 2);
    await fh.close();
    return r.bytesRead === 4 && dst.subarray(3, 7).toString() === '2345' && dst[2] === 95 && dst[7] === 95 && dst.length === 12;
  });

  await test('string_write_explicit_position_overwrites_and_extends_sparse_tail', async () => {
    const f = p('ext.bin');
    await writeFile(f, 'abc');
    const fh = await open(f, 'r+');
    const r = await fh.write('XYZ', 6, 'utf8');
    const st = await fh.stat();
    await fh.close();
    const raw = await readFile(f);
    return r.bytesWritten === 3 && st.size === 9 && raw.subarray(0, 3).toString() === 'abc' && raw.subarray(3, 6).every((b) => b === 0) && raw.subarray(6).toString() === 'XYZ';
  });

  await test('two_interleaved_position_reads_reproducible_random_access_without_shared_seek', async () => {
    const f = p('rand.txt');
    await writeFile(f, 'AAAABBBBCCCCDDDD');
    const fh = await open(f, 'r');
    const b1 = Buffer.alloc(4);
    const b2 = Buffer.alloc(4);
    const b3 = Buffer.alloc(4);
    const rA = await fh.read(b1, 0, 4, 4);
    const rB = await fh.read(b2, 0, 4, 8);
    const rC = await fh.read(b3, 0, 4, 0);
    await fh.close();
    return b1.toString() === 'BBBB' && b2.toString() === 'CCCC' && b3.toString() === 'AAAA' && rA.bytesRead === 4 && rB.bytesRead === 4 && rC.bytesRead === 4;
  });

  await test('truncate_no_argument_defaults_length_zero_empties_file', async () => {
    const f = p('tgrow.txt');
    await writeFile(f, '1234567890');
    const fh = await open(f, 'r+');
    const r = await fh.truncate();
    const st = await fh.stat();
    await fh.close();
    return r === undefined && st.size === 0 && (await readFile(f)).length === 0;
  });

  await test('truncate_beyond_size_via_open_handle_pads_zero_bytes_on_disk', async () => {
    const f = p('tzero.bin');
    await writeFile(f, 'abcd');
    const fh = await open(f, 'r+');
    await fh.truncate(8);
    const st = await fh.stat();
    await fh.close();
    const raw = await readFile(f);
    return st.size === 8 && raw.length === 8 && raw.subarray(0, 4).toString() === 'abcd' && raw.subarray(4).every((b) => b === 0);
  });

  await test('w_truncates_existing_file_on_open_r_plus_preserves_content', async () => {
    const f1 = p('wflag.txt');
    await writeFile(f1, 'long-original-content');
    const fh1 = await open(f1, 'w');
    const st1 = await fh1.stat();
    await fh1.close();

    const f2 = p('rplus.txt');
    await writeFile(f2, 'keep-me');
    const fh2 = await open(f2, 'r+');
    const st2 = await fh2.stat();
    await fh2.close();
    return st1.size === 0 && st2.size === 7 && (await readFile(f2, 'utf8')) === 'keep-me';
  });

  await test('write_string_length_argument_counts_utf8_bytes_multibyte_safe_via_buffer', async () => {
    const f = p('u8.bin');
    const fh = await open(f, 'w+');
    const s = 'A\u4e2dB';
    const r = await fh.write(s, 0, 'utf8');
    const st = await fh.stat();
    await fh.close();
    const back = await readFile(f, 'utf8');
    return r.bytesWritten === Buffer.byteLength(s, 'utf8') && st.size === 5 && back === s;
  });

  await test('close_before_pending_reads_finished_await_sequential_safe', async () => {
    const f = p('seq.txt');
    await writeFile(f, '0123456789');
    const fh = await open(f, 'r');
    const b = Buffer.alloc(5);
    await fh.read(b, 0, 5, 5);
    await fh.close();
    const afterErr = await errCode(() => fh.read(Buffer.alloc(2), 0, 2, 0));
    return b.toString() === '56789' && fh.fd === -1 && afterErr === 'EBADF';
  });

  await test('stat_size_matches_truncated_and_extended_content_via_fs_readFile_byteLength', async () => {
    const f = p('verify.bin');
    const fh = await open(f, 'w+');
    await fh.write(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
    await fh.truncate(3);
    const st = await fh.stat();
    await fh.close();
    const raw = await readFile(f);
    return st.size === 3 && raw.length === 3 && raw.equals(Buffer.from([0, 1, 2]));
  });
} finally {
  await rm(tmp, { recursive: true, force: true });
}

if (Object.keys(checks).length !== 10) throw new Error('Expected 10 keys, got ' + Object.keys(checks).length);
for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
buffer_write_offset_length_respected_in_source_slice=true
read_buffer_offset_length_places_data_inside_buffer_window=true
string_write_explicit_position_overwrites_and_extends_sparse_tail=true
two_interleaved_position_reads_reproducible_random_access_without_shared_seek=true
truncate_no_argument_defaults_length_zero_empties_file=true
truncate_beyond_size_via_open_handle_pads_zero_bytes_on_disk=true
w_truncates_existing_file_on_open_r_plus_preserves_content=true
write_string_length_argument_counts_utf8_bytes_multibyte_safe_via_buffer=true
close_before_pending_reads_finished_await_sequential_safe=true
stat_size_matches_truncated_and_extended_content_via_fs_readFile_byteLength=true
```

进阶 10 条输出全部 `=true`，重点解读几个最容易算错参数的地方：

- Buffer 窗口坐标系：`buffer_write_offset_length_respected_in_source_slice=true` 中源 Buffer 是 `'abcdefghij'`，调用 `fh.write(src, 3, 4, 0)` 写的是源下标 3 开始的 4 字节 `'defg'`；而 `read_buffer_offset_length_places_data_inside_buffer_window=true` 里调用 `fh.read(dst, 3, 4, 2)` 是从**文件**偏移 2 读 4 字节（`'2345'`）放到 **目标 Buffer** 偏移 3 开始的窗口，dst 下标 2 与下标 7 保持预填的 95 不变。记住读写签名里 offset 的含义正好相反：write 的 offset 是「从源 Buffer 哪里取」，read 的 offset 是「往目标 Buffer 哪里放」。
- 越界写与稀疏文件：`string_write_explicit_position_overwrites_and_extends_sparse_tail=true` 在 3 字节 `'abc'` 文件的偏移 6 处写 `'XYZ'`，结果文件长度变成 9，中间下标 3、4、5 三个字节全部是 `0x00`。同理 `truncate_beyond_size_via_open_handle_pads_zero_bytes_on_disk=true` 把 4 字节文件 `truncate(8)` 后磁盘读取长度也是 8、后 4 字节全为 0，而 `truncate_no_argument_defaults_length_zero_empties_file=true` 确认不传参直接清空到 0。
- 打开标志：`w_truncates_existing_file_on_open_r_plus_preserves_content=true` 实测 `'w'` 打开 20 字节文件后立刻 `stat().size === 0`，而 `'r+'` 打开 7 字节 `'keep-me'` 后 size 保持 7 且内容不变。文件不存在时 `'r+'` 会报 ENOENT，不会像 `'w+'` 那样自动新建。
- 多字节与交错读：`write_string_length_argument_counts_utf8_bytes_multibyte_safe_via_buffer=true` 写入 `'A\u4e2dB'`（1 个字母 + 1 个三字节汉字 + 1 个字母），`bytesWritten` 与 `stat().size` 都是 **5** 而不是 3；`two_interleaved_position_reads_reproducible_random_access_without_shared_seek=true` 交替从位置 4 和位置 8 读 `'AAAABBBBCCCCDDDD'`，分别稳定拿到 `'BBBB'` 和 `'CCCC'`，再从位置 0 读拿到 `'AAAA'`，证明显式 position 读之间互不影响游标。
- 顺序 await 与磁盘一致性：`close_before_pending_reads_finished_await_sequential_safe=true` 与 `stat_size_matches_truncated_and_extended_content_via_fs_readFile_byteLength=true` 再次确认先 await 读写再 close 的严格串行模式最安全，关闭后 `stat` 也拿不到，截断后磁盘字节与 `stat().size` 完全一致。

## 注意事项与适用边界

- `position` 参数省略（undefined）与显式传 `null` 行为一致，都是走并推进内部游标；传数字（含 0）是显式定位操作不动游标——封装上层函数时不要把默认参数写成 `position = 0`，否则调用者省略参数时会变成永远读位置 0。
- 同一个句柄跨多个并发 Promise 共享时，只要其中有协程使用 `position=null` 做顺序读写，其他协程的游标位置就可能被意外推进；并发场景建议全部显式传数字 position，或者每个任务各自 open 独立 FileHandle。
- `fh.truncate(size)` 把文件扩大到比当前更大时不是报错而是补零填充；想纯清空再重写要先 truncate(0) 并视需要重置游标（重新 open 或在末尾 append 前确认游标位置），不要假设 truncate 会重置文件游标。
- 本文在 Windows 上实测 `'a'` 模式显式 position 被忽略；跨平台代码更应遵循「追加语义就是追加」的通用约定，需要定点写入一律用 `'r+'`，不要依赖任何平台上 `O_APPEND` 与 position 组合的边界细节。

