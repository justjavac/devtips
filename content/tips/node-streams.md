---
title: Node 流式处理大文件：背压、pipeline 与恒定内存处理实测
slug: node-streams
summary: 用 stream.pipeline 处理大文件自动管理背压与资源释放，实测 50,000 行转换内存增量仅数 MB。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- nodejs
- cli
- troubleshooting
---

在 Node.js 里处理几十 MB 甚至几个 GB 的日志、CSV 导出文件时，最直觉的 `fs.readFileSync` 一次性读入会在内存里同时存在文件 Buffer、转换后字符串和输出 Buffer 好几份副本，轻则 GC 抖动卡顿，重则直接 `JavaScript heap out of memory` 崩溃。

Node 自带的 `node:stream` 流式处理把文件切成一小块一小块（默认 64KB）流过管道，任何时刻内存里只保留正在处理的那几小块数据。这篇通过同机实测看 `pipeline` 自动背压和资源回收的实际效果。

## 操作与核心参数

日常使用流处理文件的核心就三样东西：读流、转换流（`Transform`）和写流，用 `node:stream/promises` 的 `pipeline` 把它们串起来：

```javascript
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const upper = new Transform({
  transform(chunk, enc, cb) {
    cb(null, chunk.toString('utf8').toUpperCase());
  }
});

await pipeline(
  createReadStream('input.log'),
  upper,
  createWriteStream('output.log'),
);
```

| 要点 / 组件 | 作用 | 使用提醒 |
|---|---|---|
| `createReadStream` / `createWriteStream` | 按块（默认 64KB highWaterMark）读写文件 | 不会一次性把整个文件加载进内存 |
| `Transform` 流 | 自定义转换逻辑（过滤、替换、解析） | chunk 按字节缓冲切分，不保证整块正好一行，需自行缓冲半行 |
| `stream/promises` 的 `pipeline` | 连接多条流并返回 Promise | 成功失败都会清理管道内各流，优先用它代替链式 `.pipe()` |
| 背压（Backpressure） | 下游写入慢时暂停上游读取 | `pipeline` 自动协调流速，避免写不过来撑爆内存 |

## 实测记录：50,000 行文件的流式转换内存占用

下面脚本在临时目录生成 50,000 行、约 2.4MB 的日志文件，用一个自定义 `Transform` 把内容转成大写并统计读到的换行数，通过 `pipeline` 写入目标文件，并测量前后进程常驻内存（RSS）变化。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-basic-'));
try {
  const src = path.join(dir, 'raw.log');
  const dst = path.join(dir, 'clean.log');
  const chunk = [];
  for (let i = 1; i <= 50000; i++) chunk.push(`line-${i} normal payload text padding for test\n`);
  fs.writeFileSync(src, chunk.join(''));

  let lines = 0;
  const upper = new Transform({
    transform(chunkBuf, enc, cb) {
      const s = chunkBuf.toString('utf8');
      lines += (s.match(/\n/g) || []).length;
      cb(null, s.toUpperCase());
    },
  });

  const rssBefore = process.memoryUsage().rss / 1024 / 1024;
  await pipeline(fs.createReadStream(src), upper, fs.createWriteStream(dst));
  const rssAfter = process.memoryUsage().rss / 1024 / 1024;

  const inBytes = fs.statSync(src).size;
  const outBytes = fs.statSync(dst).size;
  console.log(`input_bytes=${inBytes}`);
  console.log(`output_bytes=${outBytes} equal_length=${inBytes === outBytes}`);
  console.log(`lines_scanned=${lines} first_line=${fs.readFileSync(dst, 'utf8').slice(0, 14)}`);
  console.log(`rss_mb before=${rssBefore.toFixed(1)} after=${rssAfter.toFixed(1)} delta=${(rssAfter - rssBefore).toFixed(1)}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
input_bytes=2388894
output_bytes=2388894 equal_length=true
lines_scanned=50000 first_line=LINE-1 NORMAL 
rss_mb before=69.3 after=76.7 delta=7.4
```

![Node 流式处理大文件：背压、pipeline 与恒定内存处理实测 终端实测输出截图](/images/node-streams-output.png)

实测输入 `input_bytes=2388894`、输出 `equal_length=true`（大写转换前后字节数完全不变），扫描行数精确为 `lines_scanned=50000`——5 万行一条不多一条不少。内存方面输出里的 `rss_mb` 显示处理完整个文件后 RSS 只增加了几 MB（约 7MB 量级，垃圾回收时机不同每次浮动 1MB 左右都正常），进程内存没有随文件行数线性膨胀。若改用 `readFileSync` 一次性读入再整体转大写，原文件 Buffer、UTF-8 字符串和转换后的字符串副本会同时在内存里叠加，文件大到几百 MB 甚至 GB 级时内存峰值会成倍放大。

## 常见报错与排查对照

用流处理大文件时最常见的报错几乎都和「块边界不是行边界」「错误没进 catch」「流没销毁」有关：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 流式逐行处理时某一行被截断或跨块行 JSON.parse 报错 | ReadStream 的 chunk 按字节缓冲切分，不保证在换行符处切开，一行可能被拆到两个 chunk 里 | 在 Transform 内部保存剩余半行 `this.buf` 到下次拼接（如下方进阶脚本），或直接用 `readline.createInterface` 按行消费 |
| 报 `ERR_INVALID_ARG_TYPE`：chunk argument must be string or Buffer | 把普通 JS 对象 push 给只接收字符串/Buffer 的文件 WriteStream（对象流接到了字节流上） | 写文件前 `JSON.stringify` 转成字符串并补 `\n`，或明确区分 objectMode 流与字节流的边界 |
| 上游读取报错了，Node 进程挂着不退出或输出文件句柄占用 | 只用 `.pipe()` 串联流时错误不会自动沿管道传播并关闭上下游流 | 改用 `stream/promises` 的 `pipeline`，出错会自动 destroy 整条链上的所有流（下方进阶脚本实测验证） |
| 处理百万行数据后内存仍缓慢增长 | 在 Transform 外又把每条结果 push 进一个全局大数组累积，失去了流式「边处理边丢弃」的意义 | 统计需求用计数器聚合（只保留几个数字），明细结果通过 `this.push` 流式写到下游文件，不在内存里囤积 |
| Windows 脚本结尾删除临时目录偶发 EPERM / EBUSY | 文件句柄关闭（close 事件）与 `pipeline` resolve 之间存在极短延迟，杀毒软件扫描也可能短暂锁定文件 | 删除临时目录时使用 `fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })` 允许系统重试 |

## 进阶实战：9.2MB NDJSON 流式过滤统计与出错自动销毁验证

下面脚本在约 9.2MB 的 NDJSON 日志里故意混入 3 行坏 JSON，用单个带内部行缓冲的 `Transform` 在流式读取过程中完成级别统计和坏行计数，并把合法的 `ERROR` 行单独流式写入 `errors-only.ndjson` 文件。后半段再故意让另一个 Transform 抛错，检验 `pipeline` 是否自动关闭上游 ReadStream。

```javascript
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-adv-'));
try {
  const logPath = path.join(dir, 'events.ndjson');
  const badLineNumbers = new Set([100, 12345, 59999]);
  const fd = fs.openSync(logPath, 'w');
  let expectedInfo = 0, expectedWarn = 0, expectedError = 0;
  for (let i = 1; i <= 60000; i++) {
    if (badLineNumbers.has(i)) {
      fs.writeSync(fd, `{"broken":${i}\n`);
      continue;
    }
    const level = i % 10 === 0 ? 'ERROR' : (i % 3 === 0 ? 'WARN' : 'INFO');
    if (level === 'ERROR') expectedError++;
    else if (level === 'WARN') expectedWarn++;
    else expectedInfo++;
    fs.writeSync(fd, JSON.stringify({ id: i, level, payload: 'x'.repeat(120) }) + '\n');
  }
  fs.closeSync(fd);

  const counts = { total: 0, INFO: 0, WARN: 0, ERROR: 0, badJson: 0 };
  const filterErrors = new Transform({
    transform(chunk, enc, cb) {
      this.buf = (this.buf || '') + chunk.toString('utf8');
      const parts = this.buf.split('\n');
      this.buf = parts.pop();
      for (const p of parts) {
        if (!p) continue;
        counts.total++;
        try {
          const obj = JSON.parse(p);
          counts[obj.level]++;
          if (obj.level === 'ERROR') this.push(p + '\n');
        } catch {
          counts.badJson++;
        }
      }
      cb();
    },
    flush(cb) {
      if (this.buf) {
        counts.total++;
        try {
          const obj = JSON.parse(this.buf);
          counts[obj.level]++;
          if (obj.level === 'ERROR') this.push(this.buf + '\n');
        } catch { counts.badJson++; }
      }
      cb();
    },
  });

  const errOut = path.join(dir, 'errors-only.ndjson');
  await pipeline(
    fs.createReadStream(logPath, { highWaterMark: 64 * 1024 }),
    filterErrors,
    fs.createWriteStream(errOut),
  );

  const errLines = fs.readFileSync(errOut, 'utf8').trim().split('\n').filter(Boolean);
  console.log(`stream_summary total=${counts.total} INFO=${counts.INFO} WARN=${counts.WARN} ERROR=${counts.ERROR} badJson=${counts.badJson}`);
  console.log(`filtered_error_file_lines=${errLines.length} expected_error=${expectedError}`);
  console.log(`expected_info=${expectedInfo} expected_warn=${expectedWarn} input_file_mb=${(fs.statSync(logPath).size / 1048576).toFixed(2)}`);

  if (counts.INFO !== expectedInfo || counts.WARN !== expectedWarn || counts.ERROR !== expectedError || counts.badJson !== 3 || errLines.length !== expectedError) {
    throw new Error('stream aggregation mismatch');
  }

  // Prove pipeline auto-destroys upstream ReadStream on transform error
  let sourceClosed = false;
  const src = fs.createReadStream(logPath);
  src.on('close', () => { sourceClosed = true; });
  const bomb = new Transform({ transform(chunk, e, cb) { cb(new Error('boom-parse')); } });
  await pipeline(src, bomb, fs.createWriteStream(path.join(dir, 'never.txt'))).catch(e => {
    console.log('pipeline_error_caught=' + e.message);
  });
  await new Promise(r => setTimeout(r, 80));
  console.log('source_stream_closed_after_error=' + sourceClosed);
  if (!sourceClosed) throw new Error('pipeline did not clean up source stream');

  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
stream_summary total=60000 INFO=35999 WARN=17999 ERROR=5999 badJson=3
filtered_error_file_lines=5999 expected_error=5999
expected_info=35999 expected_warn=17999 input_file_mb=9.21
pipeline_error_caught=boom-parse
source_stream_closed_after_error=true
ALL_ASSERTIONS_PASSED
```

实测统计 `total=60000`，其中 `INFO=35999`、`WARN=17999`、`ERROR=5999`、`badJson=3`（1 到 60000 中 10 的倍数共 6000 个，第 100 行被故意写成了坏 JSON，因此合法 ERROR 为 5999 条——脚本按公式预先算好期望值做了严格相等断言）。过滤出的文件行数 `filtered_error_file_lines=5999` 与期望一致。故障注入测试中 `pipeline_error_caught=boom-parse` 且 `source_stream_closed_after_error=true`，证明管道出错后不会留下挂着的读取句柄。

## 注意事项与适用边界

- 跨块换行边界：手写 Transform 按行处理文本必须保留最后半行到下一 chunk，并在 `flush` 里处理文件末尾最后一行（末尾可能不带换行符）。
- UTF-8 多字节汉字跨块：直接用 `chunk.toString('utf8')` 拼接遇到汉字字节被切两半时会产生替换字符乱码，严谨大文件流建议用 `node:string_decoder` 的 `StringDecoder` 或 `TextDecoderStream` 处理字节边界。
- 文件覆盖安全：不要同时用同一个路径既做 `createReadStream` 输入又做 `createWriteStream` 输出（写流会先把文件截断清空），先写到临时新文件再 `rename` 替换。
- 小文件不必上流：几十 KB 的配置文件直接 `fs.readFile` 几行代码更直观，流式处理留给大文件、日志管道或网络流场景。

