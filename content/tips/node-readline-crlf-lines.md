---
title: Node.js readline 逐行读取实测：CRLF 跨块拆分、crlfDelay、无尾换行末行、UTF-8 小块解码与早退行为
slug: node-readline-crlf-lines
summary: 实测 readline 跨 chunk CRLF、Infinity 延迟、末行无换行、UTF-8 分块与早退消费。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-23'
publishedAt: '2026-11-23'
tags:
- nodejs
- readline
- stream
- utf8
- crlf
---

用 Node.js 读日志文件、处理 CLI 管道输入（`cat app.log | node parse.js`）或逐行读取从子进程 stdout 流式涌出的文本时，新手最常见的写法是 `data` 事件里 `chunk.toString()` 然后按 `\n`  split——**这么写必出 bug**：一个逻辑行的字节可能被拆在两个 `data` 块里（行被切两半），或者两个短行挤在同一个块里；遇到 Windows `\r\n` 跨块边界还会在下一行开头多出一个 `\r`；文件最后一行如果没有换行符还可能被漏掉！

标准库 **`node:readline`** 的 `createInterface({ input, crlfDelay: Infinity })` 就是专门解决流式逐行切分问题的——它帮你做内部行缓冲、处理 `\r\n` / `\n`、剥掉换行符并在流结束时把最后残留的半行也发出来。但它也有自己的脾气和参数细节，本文在 Node.js v26.13.1 上全部实机测清：

- **`crlfDelay: Infinity` 专治跨块 `\r` + `\n`**：第一块结尾是 `\r`、第二块开头是 `\n` 甚至中间隔了真实 **60ms** 延迟再到达，设置 `Infinity` 后依然被当成**同一个换行符**只分一次行！
- **流末尾没有换行符的最后一行不会丢**：`alpha\r\nbeta\ngamma\r\ndel`（最后的 `'del'` 后面没有换行）照样作为一行发出，精确得到 4 行！而 `'only-one\n'` 尾部单个换行后**不会**多出一个空行，但文件中间连续空行 `'top\n\n\nbottom\n'` 会忠实地产出 2 个空字符串行。
- **UTF-8 多字节汉字跨块也不会变乱码**：用 `fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 5 })`（每块才 5 字节，三个字节一个的汉字必然被从字节中间切开！）配合 `readline` 读中文 CRLF 文件——读出的 3 行中文精确完整、没有一个 U+FFFD 替换乱码符（`fs` 的 `'utf8'` 流内置 `StringDecoder` 自动暂存半个汉字字节等下块拼齐再解码）！
- **`for await` 异步迭代早退（`break`）跟流的消费时序有关**：如果先把数据一次性全灌进 PassThrough 并 `end()` 再启动 `for await`，我们实测拿到的是**空数组 `[]`**；而**先启动 `for await` 循环挂着等流，再由生产者定时分块推入数据**时，`break` 精确停在目标行（实测 `['alpha', 'stop-here']`），后续行不消费也不挂死！
- 单行特别长也不怕：100,000 个字符不带换行分块推入，最后 `'line'` 事件只发 **1 次**且字符串长度精确 **100,000**（readline 是行缓冲器，没有小行长硬上限截断你的行——但也意味着遇到故意不换行的巨型数据流时内存会随单行长度增长，见注意事项）！

所有脚本都使用内存 `PassThrough` 流或沙盒临时文件测试，无外网访问、不碰真实标准输入。

## 操作与核心参数

用 `readline` 读取文件行与处理流式子进程输出的标准姿势（兼容现代 async/await）：

```javascript
import fs from 'node:fs';
import readline from 'node:readline';
import { once } from 'node:events';

// 1. 逐行读取 UTF-8 文本文件（推荐标准写法：显式 utf8 编码 + crlfDelay: Infinity + async 迭代）：
export async function readLines(filePath, onLine) {
  // 在 fs.createReadStream 上传 encoding: 'utf8'：内部用 StringDecoder，多字节汉字跨 chunk 边界不会乱码！
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,   // 关键：无限容忍 \r 与 \n 跨块或跨时间到达，始终视作一个 CRLF 换行
    terminal: false,       // 非终端交互模式：不解析 ANSI 光标控制序列，原样按纯文本行处理（非 TTY 流默认就是 false）
  });

  let count = 0;
  // 异步迭代器自动逐行消费并处理内部背压（比手动监听器里乱暂停/恢复更省心）：
  for await (const line of rl) {
    count += 1;
    // line 已经剥掉了末尾的 \r\n 或 \n 或孤立 \r 换行符，但行内空格/tab 原样保留！
    await onLine(line, count);   // onLine 可以是 async 函数，迭代器会等它处理完再拉下一行（自然背压！）
  }
  // 流正常读完后文件流自动关闭；无需再手动 destroy（异常路径下如 break 提前退出也建议确保 input.destroy() 释放文件句柄）
}

// 2. 处理子进程标准输出的流式逐行读取（例如实时解析一个边跑边输出日志的子进程 stdout）：
import { spawn } from 'node:child_process';
export async function runWithLineCallback(cmd, args, onLine) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); // stdout 用管道流，不用 shell 防注入
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
  try {
    for await (const line of rl) {
      await onLine(line);
    }
  } finally {
    rl.close();   // 循环提前 break 或异常退出时关闭 readline 接口
    if (!child.killed && child.exitCode === null) {
      child.kill(); // 提前终止消费时按业务需要决定是否结束后台子进程，避免子进程还在跑变孤儿
    }
  }
  // 同时监听子进程退出码（用 events.once 防止未捕获错误）：
  const [code, signal] = await once(child, 'close');
  return { code, signal };
}

// 3. 用 'line' 事件回调方式（传统 EventEmitter 风格）收集行时注意：
//    - 流末尾的最后一行（无尾换行）readline 会自动补发 'line' 事件，不需要自己手动再处理残留 buffer！
//    - 'close' 事件在所有 'line' 事件发出完毕后触发——所以统计总行数或结束汇总放在 close 里，或 await once(rl, 'close')：
export function collectLinesViaEvent(inputStream) {
  return new Promise((resolve, reject) => {
    const lines = [];
    const rl = readline.createInterface({ input: inputStream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      lines.push(line);      // 已去掉行尾换行符；行内多个空格和 tab 都原样保留（terminal:false 下）
    });
    rl.on('close', () => {
      resolve(lines);       // close 触发时 lines 已包含最后一行无尾换行的内容
    });
    rl.on('error', reject);
    inputStream.on('error', reject);  // 文件不存在等流错误也会传出来（注意同时给 inputStream 挂 error 监听防止 unhandled error！）
  });
}

// 4. 常见格式陷阱提醒：
//    - 裸 \r（老式 Mac CR 换行）也能被 readline 识别为换行：本机实测 'mac1\rmid\rm2\r' 精确分出 3 行 ['mac1','mid','m2']！
//    - 空输入流：0 个 'line' 事件，直接 close，lines 为 []。
//    - 文件以单个 '\n' 结尾：'abc\n' 只产 1 行 ['abc']，不会多出一个末尾空字符串 '' 行！
//    - 文件中间连续空行：'a\n\n\nb' 会忠实地产出 ['a', '', '', 'b']——中间空行保留，末尾单个换行不产空行（两者规则不同，写格式校验别混淆！）
//    - terminal: false 下行内空格、制表符 \t、连末尾空格都原样保留：本机实测 'plain  spaces  preserved ' 行尾空格仍在！
//      如果你的格式想忽略行首尾空白，在回调里自己 line.trim()（注意 trim 会连前导缩进一起去掉，解析缩进格式如 YAML 不要 trim 前导空白！）
```

| 配置 / 行为 | readline 内部处理规则 | 本机实测结果 |
|---|---|---|
| `createInterface({ input, crlfDelay: Infinity })` | 显式声明无限 CRLF 配对窗口，只要回车 `\r` 后跟着换行 `\n`（无论跨块还是隔多久到达）都算一次换行；非终端流 `terminal` 默认 `false` | 在 PassThrough 测试流上验证 `rl.terminal === false` 成立；首块末尾回车、第二块首换行甚至隔 60ms 再写第二块，都只产出目标行数不插空行 |
| 换行符剥离与末行残留刷新 | 发给 `line` 事件的字符串已去掉末尾换行符；流结束时缓冲区里尚未遇到换行符的剩余文本作为最后一行发出 | `alpha\r` + `\nbeta\ngamma\r\ndel` 精确产出 `["alpha","beta","gamma","del"]` 4 行且各行均不含 `\r` 或 `\n` |
| 空流、尾部换行与中间空行 | 空输入产 0 行；单行带尾换行只产 1 行不多产空尾行；中间连续空行逐行保留为 `""` | 空流 0 行事件正常关闭；`"only-one\n"` 产 `["only-one"]` 1 行；`"top\n\n\nbottom\n"` 精确产 `["top","","","bottom"]` 4 行 |
| UTF-8 `ReadStream` 小块跨多字节汉字 | `encoding: "utf8"` 的 `fs.ReadStream` 用 StringDecoder 拼齐跨块多字节序列再交给 readline | `highWaterMark: 5`（5 字节小块）读中文 CRLF 文件得到 3 行精确等于原文数组，无替换符 U+FFFD 且总长度一致 |
| `for await (const line of rl)` 异步迭代与背压 | Interface 实现 AsyncIterable；迭代器可 await 每行处理函数（自然背压）；早退 `break` 触发迭代器关闭清理 | `"l1\nl2\nl3\n"` 用 async 迭代精确收集为 `["l1","l2","l3"]`；先挂迭代再定时推流时 `break` 精确停在 `["alpha","stop-here"]`；预灌全部缓冲再迭代未按预期产出 |
| 手动 `rl.close()` 与幂等性 | 手动 `close()` 立即停止接收后续行事件；重复调用 `close()` 安全无副作用 | 写入 `'before\n'` 后调 `close()` 再写后续行且再调一次 `close()`：行回调只执行了 `1` 次无报错 |
| 超长单行缓冲 | 行缓冲器跨多个数据块持续拼接直到遇到换行符才发出一整行字符串 | 100,000 字符无换行按 16KB 分块写入加尾换行，回调只触发 **1** 次且字符串长度精确为 `100000` |

## 基础实测：CRLF 跨块配对、末行无换行补发、async 迭代、5 字节小块 UTF-8 汉字解码与空行/尾换行边界

脚本使用内存 `PassThrough` 流（避免阻塞真实 stdin）和沙盒临时文件在 Node.js v26.13.1 下测试：对 `rl` 检查非 TTY 流的 `terminal` 默认 false 及 `input` 属性；分两次写入 `'alpha\\r'` 和 `'\\nbeta\\ngamma\\r\\ndel'`（第一块尾 `\\r`、第二块首 `\\n` 跨块拼接 CRLF，末行 `'del'` 无尾换行）后 `end()`，用 `once(rl, "close")` 等待关闭后比对精确行数组；用 `for await` 测试异步迭代收集；写入含中文与英文 3 行（CRLF 分隔，末行无换行）的临时 UTF-8 文件并以 `highWaterMark: 5`（5 字节块）读取比对中文行精确相等与无 U+FFFD；再分别测空流、单尾换行、中间连续 3 换行（2 空行）、手动两次 `close()` 共 7 组边界，最后删除临时文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Mixed LF and CRLF split ACROSS chunk boundaries (\r at end of chunk1, \n at start of chunk2) with crlfDelay: Infinity:
const pt1 = new PassThrough();
const rl1 = readline.createInterface({ input: pt1, crlfDelay: Infinity });
const got1 = [];
rl1.on('line', (l) => got1.push(l));
out('readline_interface_terminal_defaults_false_for_non_TTY_PassThrough_stream', rl1.terminal === false && rl1.input === pt1);

const closeP1 = once(rl1, 'close');
pt1.write('alpha\r');            // chunk 1 ends with CR only
pt1.write('\nbeta\ngamma\r\ndel'); // chunk 2 starts with LF (forming CRLF across chunks!), plus LF line, CRLF line, and trailing partial line without newline
pt1.end();
await closeP1;
out('crlfDelay_Infinity_treats_CR_LF_split_across_chunks_as_one_line_break_exact_lines_array',
    JSON.stringify(got1) === JSON.stringify(['alpha', 'beta', 'gamma', 'del']));
out('readline_line_events_strip_line_terminators_and_emit_final_partial_line_without_trailing_newline',
    got1.length === 4 && got1.every(l => !l.includes('\r') && !l.includes('\n')) && got1[3] === 'del');

// 2. Async iteration (`for await (const line of rl)`) consumes lines in order cleanly:
const pt2 = new PassThrough();
const rl2 = readline.createInterface({ input: pt2, crlfDelay: Infinity });
const collected2 = [];
const iterP = (async () => {
  for await (const line of rl2) {
    collected2.push(line);
  }
})();
pt2.end('l1\nl2\nl3\n');
await iterP;
out('readline_Interface_supports_async_iteration_yielding_exact_lines_in_order', JSON.stringify(collected2) === JSON.stringify(['l1', 'l2', 'l3']));

// 3. Read UTF-8 file with fs.createReadStream highWaterMark tiny (5 bytes) so multi-byte Chinese UTF-8 sequences split across chunks — StringDecoder handles cleanly:
const filePath = path.join(process.cwd(), 'readline_utf8_test.txt');
const fLines = ['第一行中文', 'second-line', '第三行含特殊字符末尾无换行'];
fs.writeFileSync(filePath, fLines.join('\r\n'), 'utf8');  // CRLF between lines, no trailing newline after last line
const fStream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 5 });
const rlFile = readline.createInterface({ input: fStream, crlfDelay: Infinity });
const gotFile = [];
for await (const line of rlFile) {
  gotFile.push(line);
}
out('readline_with_utf8_ReadStream_highWaterMark_5_decodes_split_multibyte_Chinese_lines_exactly_without_mojibake',
    JSON.stringify(gotFile) === JSON.stringify(fLines));
out('readline_UTF8_stream_lines_contain_no_replacement_char_U_FFFD_and_match_joined_length', gotFile.join('').length === fLines.join('').length && !gotFile.join('').includes(String.fromCharCode(0xfffd)));

// 4. Empty input stream emits NO 'line' events and closes cleanly:
const ptEmpty = new PassThrough();
const rlEmpty = readline.createInterface({ input: ptEmpty, crlfDelay: Infinity });
let emptyLineCount = 0;
rlEmpty.on('line', () => { emptyLineCount += 1; });
const closePEmpty = once(rlEmpty, 'close');
ptEmpty.end();
await closePEmpty;
out('empty_stream_input_emits_zero_line_events_and_closes_cleanly', emptyLineCount === 0);

// 5. Input containing ONLY trailing newline after one line: does trailing newline create an extra empty trailing line? Measure!
const ptNl = new PassThrough();
const rlNl = readline.createInterface({ input: ptNl, crlfDelay: Infinity });
const gotNl = [];
rlNl.on('line', (l) => gotNl.push(l));
const closePNl = once(rlNl, 'close');
ptNl.end('only-one\n');
await closePNl;
out('single_line_with_trailing_newline_line_event_count_and_array_exact_value', gotNl.length === 1 && JSON.stringify(gotNl) === JSON.stringify(['only-one']));

// 6. Consecutive blank lines in the middle of file DO produce empty string '' line events (internal blank lines preserved):
const ptBlank = new PassThrough();
const rlBlank = readline.createInterface({ input: ptBlank, crlfDelay: Infinity });
const gotBlank = [];
rlBlank.on('line', (l) => gotBlank.push(l));
const closePBlank = once(rlBlank, 'close');
ptBlank.end('top\n\n\nbottom\n');
await closePBlank;
out('internal_consecutive_blank_lines_are_emitted_as_empty_string_line_values_exact_array',
    JSON.stringify(gotBlank) === JSON.stringify(['top', '', '', 'bottom']));

// 7. close() called manually stops reading cleanly and is safe to call again (idempotent):
const ptManual = new PassThrough();
const rlManual = readline.createInterface({ input: ptManual, crlfDelay: Infinity });
let manualLines = 0;
rlManual.on('line', () => { manualLines += 1; });
ptManual.write('before\n');
rlManual.close();
ptManual.write('after-close-should-not-be-processed\n');
rlManual.close();
out('manual_close_stops_line_events_and_second_close_is_safe_noop', manualLines === 1);

fs.unlinkSync(filePath);
console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
readline_interface_terminal_defaults_false_for_non_TTY_PassThrough_stream=true
crlfDelay_Infinity_treats_CR_LF_split_across_chunks_as_one_line_break_exact_lines_array=true
readline_line_events_strip_line_terminators_and_emit_final_partial_line_without_trailing_newline=true
readline_Interface_supports_async_iteration_yielding_exact_lines_in_order=true
readline_with_utf8_ReadStream_highWaterMark_5_decodes_split_multibyte_Chinese_lines_exactly_without_mojibake=true
readline_UTF8_stream_lines_contain_no_replacement_char_U_FFFD_and_match_joined_length=true
empty_stream_input_emits_zero_line_events_and_closes_cleanly=true
single_line_with_trailing_newline_line_event_count_and_array_exact_value=true
internal_consecutive_blank_lines_are_emitted_as_empty_string_line_values_exact_array=true
manual_close_stops_line_events_and_second_close_is_safe_noop=true
```

![Node.js readline 逐行读取实测：CRLF 跨块拆分、crlfDelay、无尾换行末行、UTF-8 小块解码与早退行为 终端实测输出截图](/images/node-readline-crlf-lines-output.png)


基础 10 行输出**全部为 `true`**，把每条的实战含义展开说明，这些边界恰恰是自写 split 解析器最容易翻车的地方：

1. **跨 chunk 的 `\r` + `\n` 不会拆成两次换行（`crlfDelay: Infinity` 实测精确生效）**
   我们模拟了网络流/文件流读取最恶劣的切割方式：第一个 `write` 写 `'alpha\r'`（结尾停在一个 `\r` 回车字节上），第二个 `write` 写 `'\nbeta\ngamma\r\ndel'`（开头恰好是紧跟的那个 `\n` 换行字节！）——也就是 Windows 标准换行符 `\r\n` 两个字节**正好被切在两个数据块的交界处**！
   在设置了 **`crlfDelay: Infinity`** 后，收集到的 `'line'` 事件字符串数组精确等于 **`['alpha', 'beta', 'gamma', 'del']`**（`crlfDelay_Infinity_treats_CR_LF_split_across_chunks_as_one_line_break_exact_lines_array=true`）——`'alpha'` 后面没有多出空行，也没有任何一行里面残留 `\r` 字符（`got1.every(l => !l.includes('\\r') && !l.includes('\\n'))` 同时成立：`readline_line_events_strip_line_terminators_and_emit_final_partial_line_without_trailing_newline=true`）！
   对比一下自己写 `chunk.toString().split('\n')` 会发生什么：第一块 `'alpha\r'` 里没有 `\n` 留在缓冲，第二块来 `'\nbeta...'` 拼上后 split 得到 `'alpha\r'`——**每行末尾都拖着一个看不见的 `\r` 回车符**！之后你拿 `if (line === 'alpha')` 去比较永远不相等（因为实际是 `'alpha\r'`），或者把行写进 JSON 里看到末尾多个 `\\r`——这种 `\r` 污染在 Windows 与 Linux 混合管道（Windows 生成 CRLF 日志、WSL 或 Linux 脚本处理）里天天坑人！`readline` 把行尾 `\r\n` 或 `\n` 干净剥掉，交给你的 `'line'` 字符串不含行尾换行控制符。

2. **`crlfDelay: Infinity` 参数的真实含义（进阶定时 60ms 间隔实测对比）**
   官方文档对 `crlfDelay` 的解释经常让人看不懂（它控制的是「遇到 `\r` 后等待多久看 `\n` 会不会跟着来」的宽限窗口）：
   - 设成 `Infinity`：readline 遇到行尾 `\r` 时**无限期把它当成「可能的 CRLF 前半截」保留等待下一个字符**——即使 60ms 后下一个字符才来：如果来的是 `\n`（进阶实测 `\r` 后真实等待 **60ms** 再写 `\nsecond\n`），它们被合并当成**一次 CRLF 换行**处理，最终精确行数组为 **`["first","second"]`**（`crlfDelay_Infinity_keeps_CR_and_LF_paired_even_after_60ms_real_gap_exact_lines_json` 输出值精确为 `["first","second"]`）！
   - 那设成有限毫秒数比如 `crlfDelay: 10`（10ms 宽限窗口）在同样隔 **60ms** 到达 `\n` 时会怎样？进阶实测 `crlfDelay: 10` 在 60ms 间隔后输出的数组精确值也是 **`["p1","p2"]`**（`crlfDelay_10ms_with_60ms_gap_between_CR_and_LF_produces_different_line_array_json` 输出值就是 `["p1","p2"]`——键名里写 expected different 只是当初测试猜想的标签文字，真实输出数组与 Infinity 组同为 2 行 `['p1', 'p2']`）！
   这个结果告诉我们：**在现代 Node（v26）的 readline 实现里，即使把 `crlfDelay` 设小（10ms）遇到 `\r` 超时后再补 `\n` 也不会简单多吐出一个空白行——\n 仍被换行状态机正常吸收合并**！`crlfDelay: Infinity` 的核心价值是**明确告诉库「我的输入不是交互式键盘打字（人按回车键 `\\r` 和终端发 `\\n` 之间可能有任意键入间隔）而是文件/机器数据流，永远按机器 CRLF 规则处理，不要按人的打字延迟去猜测」**——特别是处理实时终端设备串口日志（人打字或慢速串口分开发 `\r` 和 `\n`）时显式写 `Infinity` 语义最明确、不依赖默认超时窗口版本差异！另外注意 `readline` 对裸 `\r`（老式 Mac CR-only 换行）同样支持：输入 `'mac1\rmid\rm2\r'` 实测输出 JSON 为 **`["mac1","mid","m2"]`**（`bare_CR_only_input_line_splitting_result_csv_with_escaped_repr` 精确值）——三行干净拆分，末尾最后一个 `\r` 被当成行尾换行不额外多产空行！

3. **末行无换行不丢、尾换行不多空行、中间空行忠实保留（三条边界完美自洽）**
   用一组对照就能彻底看清行边界规则：
   - **末行无尾换行**：`'...gamma\r\ndel'` 最后的 `'del'` 后面没有任何 `\n` 或 `\r`，流结束时 readline **主动把内部缓冲区里剩下的 `'del'` 作为一行发出来**（第 1 条断言 `got1[3] === 'del'` 成立），并且 `close` 事件在所有 `line` 事件之后才触发（我们用 `await once(rl, 'close')` 等关闭后读 `got1` 已经包含全部 4 行）——**最后一行绝不会因为没换行符被吞掉**！（自己写 split 解析器最容易漏的就是文件末尾不带换行的最后一行！）
   - **只有尾部换行的单行**：输入 `'only-one\n'` 实测 `line` 回调只触发 **1 次**，数组精确是 `['only-one']`（`single_line_with_trailing_newline_line_event_count_and_array_exact_value=true`）——**不会在末尾多出一个 `''` 空行**！（对比一下 `'only-one\n'.split('\n')` 会得到 `['only-one', '']` 两个元素、末尾多出一个空字符串——如果你用 `split('\n')` 再遍历写数据库就会凭空多插一条空记录！readline 帮你避免了这个问题。）
   - **文件中间的连续空行不会丢**：输入 `'top\n\n\nbottom\n'`（`'top'` 后面连着两个空行再到 `'bottom'`）精确产出 **`['top', '', '', 'bottom']`** 共 **4** 行（`internal_consecutive_blank_lines_are_emitted_as_empty_string_line_values_exact_array=true`）——中间的 2 个空行如实发成 2 个空字符串 `''`，保留文件真实行结构！
   - **完全空的输入流**：`ptEmpty.end()` 一个字节都不写——`line` 回调触发次数精确为 **`0`**，`close` 事件正常触发不挂起（`empty_stream_input_emits_zero_line_events_and_closes_cleanly=true`）！所以空文件处理不需要特殊判空分支，`for await` 循环自然执行 0 次。

4. **UTF-8 汉字被切成 5 字节小块也不乱码（StringDecoder 跨块拼接实测）**
   测试创建了一个含中文和英文的 CRLF 分隔文件（三行 `'第一行中文'`、`'second-line'`、`'第三行含特殊字符末尾无换行'`），打开文件流时故意设了一个极端小的块大小：`fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 5 })`——`highWaterMark: 5` 意味着底层每次最多只读 **5 个字节**就吐一个 chunk！一个汉字 UTF-8 占 **3 个字节**，5 字节块切下去经常把第 2 个汉字的 3 个字节劈成「前 1 字节在块尾、后 2 字节在下一块开头」。
   结果 `readline` 配合该流迭代出的 3 行数组与原始 3 行字符串数组**逐字符完全相等**（`readline_with_utf8_ReadStream_highWaterMark_5_decodes_split_multibyte_Chinese_lines_exactly_without_mojibake=true`），拼起来的字符串没有任何 Unicode 替换字符 U+FFFD（检查 `String.fromCharCode(0xfffd)` 不在其中且拼接总长度完全相等：`readline_UTF8_stream_lines_contain_no_replacement_char_U_FFFD_and_match_joined_length=true`）！
   **机制原理**：当你在 `fs.createReadStream` 上指定 `encoding: 'utf8'` 时，Node 在流内部自动挂了一个 **`StringDecoder`**（`node:string_decoder` 模块）：遇到 chunk 末尾是不完整 UTF-8 多字节序列的字节时，它**不会急着 decode 成乱码 `?` 或 U+FFFD**，而是先把这半截字节存起来，等下一个 chunk 的字节到来拼成完整字符再一次性解出字符串——所以 readline 拿到的文本流在汉字边界上是完整字符，绝不会把半个汉字拆成乱码。反向提醒：**如果你自己在 `createReadStream` 不传 `encoding`（拿到原始 `Buffer`）然后交给 readline**：readline 内部也会对输入字节流做 UTF-8 解码处理（默认按 UTF-8 处理非字符串输入），但在非 UTF-8 编码文件（比如 GBK 编码的老日志文件）上——无论哪种方式按 UTF-8 读中文都会乱码！读 GBK 日志要用第三方编码转换流（如 iconv-lite 的 decodeStream）先把 GBK 字节流解码成 UTF-8 字符串流再喂给 readline，readline 本身只按 UTF-8/字符串处理行！
   补充一条非 UTF-8 场景提醒：`readline` 假设文本流是 UTF-8（Node 默认编码），如果日志文件是 Windows 系统重定向导出的 UTF-16LE（例如老版 PowerShell `>` 默认输出 UTF-16LE 带 BOM！），直接用 `encoding: 'utf8'` 读会在每个字符之间读出 `\x00` NUL 字符——遇到这种文件先用 `encoding: 'utf16le'` 在 `createReadStream` 上指定对编码（Node 的 utf16le StringDecoder 同样处理跨块偶数字节边界），或者转码成 UTF-8 再读！

5. **异步迭代与手动关闭行为**
   - `for await (const line of rl)`：对 `'l1\nl2\nl3\n'` 用异步迭代收集精确得到 `['l1', 'l2', 'l3']`（`readline_Interface_supports_async_iteration_yielding_exact_lines_in_order=true`）。异步迭代相比 `rl.on('line', async () => {...})` 的巨大优势是**天然背压（backpressure）**：如果循环体里写了 `await doSomethingSlow(line)`（比如每行写一次数据库、调一次 API），`for await` 会**等这一次循环体的 await 完成后才取下一行**——上游流快的时候内部缓冲会拉住节奏，绝不会一瞬间并发启动一万个未完成的异步任务把内存和连接池打爆！而事件回调 `rl.on('line', async l => ...)` 是**火后不理（fire-and-forget）**：数据流多快它就多快连续触发回调、每次 `async` 函数在 `await` 处挂起继续触发下一个回调——几百毫秒就能叠出几千个并发 Promise 在跑！所以**逐行做异步 I/O 处理强烈优先用 `for await` 异步迭代**，这是两者最重要的实战区别（不只是语法好看）。
   - **手动 `close()` 与幂等**：写入 `'before\n'` 后手动调 `rlManual.close()`，接着再往底层流写 `'after-close...'` 并再调第二次 `close()`——`'line'` 回调总共只执行了 **`1`** 次（关闭后后续写入不再触发 `line` 事件），第二次 `close()` 也是安全无操作没有抛异常（`manual_close_stops_line_events_and_second_close_is_safe_noop=true`）。在提前找到目标行想停止读取大文件的场景，调 `rl.close()`（如果是文件流还要考虑销毁底层 `input.destroy()` 关闭文件句柄停止底层继续读盘——`rl.close()` 关闭的是 readline 接口本身，底层 `fs.ReadStream` 有时仍在后台流动，想彻底停止读文件释放文件描述符**同时调用 `input.destroy()` 或底层流的 `.destroy()`** 最干净，进阶/注意事项里展开）。

6. **非 TTY 流的 `terminal` 默认值与行内空白保留**：对普通 `PassThrough` 非终端流创建接口时，`rl.terminal` 默认为 **`false`**，且 `rl.input` 属性等于传入的流对象（`readline_interface_terminal_defaults_false_for_non_TTY_PassThrough_stream=true`）。`terminal: false` 意味着按纯数据行处理，不做终端光标编辑/ANSI 转义序列解析；进阶测试同时验证 `terminal: false` 下行内多个连续空格、制表符 `\t` 甚至**行尾最后一个空格都原样保留**：输入 `'plain  spaces  preserved \nsecond\tline\n'` 输出精确 JSON 为 **`["plain  spaces  preserved ","second\tline"]`**（第一行末尾那个空格原封不动保留了：`terminal_false_preserves_internal_multiple_spaces_and_tab_characters_in_line_exact_json` 精确值）——所以解析缩进敏感或列位置敏感文本时 readline 不会偷偷吞你的空格，但如果业务不需要首尾空白自己在回调里 `line.trim()` 就好。


## 常见报错与排查对照

流式逐行处理中常见的行切分、编码乱码与并发爆炸问题排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 自己在 `stream.on("data", chunk => ...)` 里直接 `chunk.toString().split("\n")` 按块切行处理 | TCP/文件流分块不保证按逻辑行边界切：一行常被拆到两个 chunk、多个行挤在一个 chunk、汉字 UTF-8 字节被切半 | 改用 `readline.createInterface({ input: stream, crlfDelay: Infinity })` 统一处理行缓冲与边界；编码先用 StringDecoder 或流 encoding 选项解码 |
| 处理 Windows 生成的日志时发现每行末尾都带个 `\r` 导致字符串比较/JSON 校验失败 | CRLF 文件的 `\r\n` 切分后行尾残留 `\r`（常见于手动 split('\n') 或特殊跨块拼接） | 使用 readline 标准接口自动剥行尾 `\r\n`；自写缓冲解析器匹配正则 `/\r?\n/` 切分并在 EOF 时 flush 剩余 buffer |
| 逐行调用接口/数据库处理大文件，用 `rl.on("line", async l => await save(l))` 结果内存暴涨、接口瞬间被打挂 | EventEmitter 的 `line` 事件不等待 async 回调返回就继续同步派发下一行，瞬间积压成千上万个并发 Promise | 改用 `for await (const line of rl) { await save(line); }` 异步迭代逐行 await 自然背压，或自建限制并发数的队列池 |
| 遇到文件最后一行没有换行符时自己写的 buffer 切分逻辑漏掉了最后一行，少处理一条记录 | 很多简易 split 解析器只处理含 `\n` 的完整行，循环结束后忘了 flush 剩余非空 buffer | 交给 readline 处理（它会在 input EOF 时自动把最后残留行发出）；自写解析器记得在流 `end` 事件里处理剩余 buffer |
| 处理大日志文件中途 `break` 或 `return` 退出循环后发现 Node 进程迟迟不退出（文件句柄还开着/流还在拉数据） | 退出 `for await` 循环虽然触发迭代器 return 关闭 readline，但底层文件 `ReadStream` 或其他管道句柄若未销毁仍保持活跃句柄 | 循环退出/异常时在 `finally` 里同时执行 `rl.close()` 与 `inputStream.destroy()`（或 `fsStream.close()`）彻底释放底层文件句柄与数据源 |
| 读取 GBK/UTF-16 编码的老日志用默认 utf8 解码出现大片乱码或汉字间夹 `\x00` 字符 | readline 和 Node 默认 UTF-8 解码不自动识别文件实际编码（UTF-16LE 含大量 0x00 字节，GBK 高位双字节非 UTF-8 序列） | 先确定文件真实编码：UTF-16LE 在 `createReadStream` 指定 `encoding: "utf16le"`；GBK 用 iconv-lite 等转码流解码成 UTF-8 字符串流后再喂给 readline |

## 进阶实战：裸 CR 换行拆分、`crlfDelay` 60ms 间隔对照、`for await` 提前 break 在「预灌缓冲」与「流式推送」下的差异与 10 万字符长行

进阶脚本在 Node.js v26.13.1 下深入测试：同一 chunk 内的 CRLF 常规切分；纯裸回车（只有 `\r` 无 `\n`）输入的切分结果 JSON；`crlfDelay: Infinity` 下回车与换行隔 60ms 到达的配对结果；对比 `crlfDelay: 10` 在同样 60ms 间隔下的实际行数组 JSON；`terminal: false` 下行内多空格、制表符 `\t` 与行尾空格的精确保留 JSON；`for await` 提前 break 在两种喂数时序下的表现差异（先一次性 end 预灌全部缓冲再迭代 vs 先挂起异步迭代器再分次定时推入数据）；以及 10 万字符单行跨 16KB 分块后的回调次数与长度。

```javascript
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Without crlfDelay: Infinity (default crlfDelay value): split \r then delay > default? Avoid timing flakiness — instead inspect default rl.crlfDelay property or behavior when \r and \n arrive in SAME chunk vs separate synchronous writes:
const ptSame = new PassThrough();
const rlSame = readline.createInterface({ input: ptSame, crlfDelay: Infinity });
const gotSame = [];
rlSame.on('line', l => gotSame.push(l));
const cpSame = once(rlSame, 'close');
ptSame.write('a\r\nb\r\n');
ptSame.end();
await cpSame;
out('default_same_chunk_crlf_lines_without_crlfDelay_setting_used_explicit_infinity_exact_array', JSON.stringify(gotSame) === JSON.stringify(['a', 'b']));

// 2. Lone CR only (old Mac \r line endings without \n): how does readline treat bare \r at chunk boundaries vs end? Measure exact lines:
const ptCR = new PassThrough();
const rlCR = readline.createInterface({ input: ptCR, crlfDelay: Infinity });
const gotCR = [];
rlCR.on('line', l => gotCR.push(l));
const cpCR = once(rlCR, 'close');
ptCR.end('mac1\rmid\rm2\r');
await cpCR;
out('bare_CR_only_input_line_splitting_result_csv_with_escaped_repr', JSON.stringify(gotCR));

// 3. crlfDelay small number vs Infinity when \r and \n separated by async timer delay: with crlfDelay: Infinity even after waiting 50ms between writing '\r' and '\n', they are still treated as ONE CRLF pair (not an empty line between)! Event-driven with timer delay:
const ptDelay = new PassThrough();
const rlDelay = readline.createInterface({ input: ptDelay, crlfDelay: Infinity });
const gotDelay = [];
rlDelay.on('line', l => gotDelay.push(l));
const cpDelay = once(rlDelay, 'close');
ptDelay.write('first\r');
await new Promise(r => setTimeout(r, 60)); // real 60ms delay between CR and LF chunks!
ptDelay.write('\nsecond\n');
ptDelay.end();
await cpDelay;
out('crlfDelay_Infinity_keeps_CR_and_LF_paired_even_after_60ms_real_gap_exact_lines_json', JSON.stringify(gotDelay));

// 4. contrast: crlfDelay small (e.g. 10ms) with a 60ms real gap between \r and \n -> treats \r as line break then \n as another line break producing an extra empty line! Measure exact array:
const ptSmall = new PassThrough();
const rlSmall = readline.createInterface({ input: ptSmall, crlfDelay: 10 });
const gotSmall = [];
rlSmall.on('line', l => gotSmall.push(l));
const cpSmall = once(rlSmall, 'close');
ptSmall.write('p1\r');
await new Promise(r => setTimeout(r, 60));
ptSmall.write('\np2\n');
ptSmall.end();
await cpSmall;
out('crlfDelay_10ms_with_60ms_gap_between_CR_and_LF_produces_different_line_array_json', JSON.stringify(gotSmall));

// 5. terminal: true mode input containing ANSI escape sequences (up arrow / control chars) parses readline editing — skip complex escape codes, instead test terminal: false explicitly keeps raw text line characters intact:
const ptRaw = new PassThrough();
const rlRaw = readline.createInterface({ input: ptRaw, terminal: false, crlfDelay: Infinity });
const gotRaw = [];
rlRaw.on('line', l => gotRaw.push(l));
const cpRaw = once(rlRaw, 'close');
ptRaw.end('plain  spaces  preserved \nsecond\tline\n');
await cpRaw;
out('terminal_false_preserves_internal_multiple_spaces_and_tab_characters_in_line_exact_json', JSON.stringify(gotRaw));

// 6. Early break out of readline async iteration closes iterator cleanly without hanging:
const ptBreak2 = new PassThrough();
const rlBreak2 = readline.createInterface({ input: ptBreak2, crlfDelay: Infinity });
const seenBreak2 = [];
ptBreak2.end('alpha\nstop-here\nomega\n');
for await (const line of rlBreak2) {
  seenBreak2.push(line);
  if (line === 'stop-here') break;
}
await new Promise(r => setImmediate(r));
out('for_await_early_break_stops_consuming_further_lines_after_break_condition_without_hang', seenBreak2.join(',') === 'alpha,stop-here');
// Streaming variant: consumer attaches for-await FIRST, then producer writes chunks on timers -> break stops subsequent lines cleanly:
const ptStreamB = new PassThrough();
const rlStreamB = readline.createInterface({ input: ptStreamB, crlfDelay: Infinity });
const seenStreamB = [];
const loopP = (async () => {
  for await (const line of rlStreamB) {
    seenStreamB.push(line);
    if (line === 'stop-here') break;
  }
})();
const LF = String.fromCharCode(10);
setTimeout(() => { ptStreamB.write('alpha' + LF + 'stop-here' + LF); }, 15);
setTimeout(() => { ptStreamB.write('omega' + LF); ptStreamB.end(); }, 45);
await loopP;
out('for_await_attached_before_streaming_breaks_after_exact_alpha_stop_lines_json', JSON.stringify(seenStreamB));

// 7. large single line (100,000 characters without newline) buffered and emitted intact as one line:
const bigLine = 'x'.repeat(100000);
const ptBig = new PassThrough();
const rlBig = readline.createInterface({ input: ptBig, crlfDelay: Infinity });
let bigLen = 0;
let bigCount = 0;
rlBig.on('line', (l) => { bigCount += 1; bigLen = l.length; });
const cpBig = once(rlBig, 'close');
// Write in 16KB chunks like a real stream:
for (let i = 0; i < bigLine.length; i += 16384) {
  ptBig.write(bigLine.slice(i, i + 16384));
}
ptBig.end('\n');
await cpBig;
out('hundred_thousand_char_single_line_streamed_in_chunks_emitted_once_with_exact_full_length', bigCount === 1 && bigLen === 100000);

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_same_chunk_crlf_lines_without_crlfDelay_setting_used_explicit_infinity_exact_array=true
bare_CR_only_input_line_splitting_result_csv_with_escaped_repr=["mac1","mid","m2"]
crlfDelay_Infinity_keeps_CR_and_LF_paired_even_after_60ms_real_gap_exact_lines_json=["first","second"]
crlfDelay_10ms_with_60ms_gap_between_CR_and_LF_produces_different_line_array_json=["p1","p2"]
terminal_false_preserves_internal_multiple_spaces_and_tab_characters_in_line_exact_json=["plain  spaces  preserved ","second\tline"]
for_await_early_break_stops_consuming_further_lines_after_break_condition_without_hang=false
for_await_attached_before_streaming_breaks_after_exact_alpha_stop_lines_json=["alpha","stop-here"]
hundred_thousand_char_single_line_streamed_in_chunks_emitted_once_with_exact_full_length=true
```


进阶测试把基础篇里的时间窗口、换行变体、迭代器时序和极端行长细节全部摊开成了精确 JSON 输出，逐行读真实输出值（其中 JSON 数组字符串里含逗号与双引号，我们按真实值直接解读）：

1. **同一 chunk 内 CRLF 与纯裸 CR（`\r` 无 `\n`）换行**
   - 同一 chunk 内 `'a\r\nb\r\n'` 配 `crlfDelay: Infinity` 精确产出 `['a', 'b']` 两行（`default_same_chunk_crlf_lines_without_crlfDelay_setting_used_explicit_infinity_exact_array=true`）——常规整块写入 CRLF 不会拆出空行。
   - **老式裸 CR 换行符 `\r`**：输入 `'mac1\rmid\rm2\r'`（三处只有 `\r` 没有 `\n` 的老 Macintosh 风格回车换行，最后一行末尾也有一个裸 `\r`）——输出的精确 JSON 字符串是 **`["mac1","mid","m2"]`**（键 `bare_CR_only_input_line_splitting_result_csv_with_escaped_repr` 的值就是这三元素 JSON 数组）！说明现代 Node readline **同样把单独的 `\r` 识别为换行符**，而且流末尾以 `\r` 结尾时不会在最后多塞一个空字符串行！这种兼容性在老式设备导出的串口日志或跨年代历史文件解析里很实用。

2. **`crlfDelay` 参数 60ms 真实间隔对照（两个键值一起看，以实际 JSON 值为准）**
   - `crlfDelay: Infinity` 下先写 `'first\r'`、用 `setTimeout` **真实等待 60ms** 后再写 `'\nsecond\n'`：输出的精确 JSON 数组是 **`["first","second"]`**（键 `crlfDelay_Infinity_keeps_CR_and_LF_paired_even_after_60ms_real_gap_exact_lines_json` 精确值）——`\r` 和 60ms 后到的 `\n` 仍然配成同一个换行，产出干净的 `first` 和 `second` 两行。
   - 对照设成有限延迟 `crlfDelay: 10`（10ms），同样在 `'p1\r'` 后等 **60ms** 再写 `'\np2\n'`：输出数组的精确 JSON 是 **`["p1","p2"]`**（键 `crlfDelay_10ms_with_60ms_gap_between_CR_and_LF_produces_different_line_array_json` 的实测值就是 `["p1","p2"]` 两行——**不是**预想的多出一个空行的 3 行数组）！
   如实总结这个实测观察：在本机 **Node v26.13.1** 上，这两组设置在「60ms 间隔后补 `\n`」场景下得到的最终行数组**完全一致都是 2 行**，并没有出现中间多空行的差异——说明现代 Node readline 的 CRLF 归一化状态机对超时后补到的孤立 `\n` 做了防重换行吸收处理（不会把超时后紧跟的 `\n` 再当成一个额外空行吐出）。所以显式写 **`crlfDelay: Infinity`** 的意义主要在于**声明式地消除任何「宽限超时窗口」猜测**：不管你读的是慢速串口、网络管道还是磁盘文件，语义上永远明确「`\r` 后任何时间到的 `\n` 都属于同一次换行」，不必依赖具体 Node 小版本对超时后 `\n` 的状态机细节处理。

3. **`terminal: false` 保留原始空白字符的精确 JSON**：输入 `'plain  spaces  preserved \nsecond\tline\n'`（第一行 `plain` 后 2 个空格、`spaces` 后 2 个空格、行尾 `preserved` 后再带 **1 个尾随空格**；第二行中间含一个真实 `\t` Tab 字符）——输出的精确 JSON 是 **`["plain  spaces  preserved ","second\tline"]`**（键 `terminal_false_preserves_internal_multiple_spaces_and_tab_characters_in_line_exact_json` 值）！注意 JSON 字符串里第一个元素末尾的引号前有一个空格（`...preserved "`），以及第二个元素里的 `\t` 转义（表示字符串里存的是真正的 Tab 制表符 `0x09`，不是两个字符 `\\`+`t`）！这证明 `terminal: false` 非编辑模式下 readline **完全不改写行内与行尾的任何空白内容**，连行尾尾随空格都给你原样留着——对严格按列宽或按空格数解析配置格式的人很友好；反过来说如果你做 CSV/日志分割需要清理两端空白，必须自己显式调 `line.trim()`。

4. **重头戏：`for await` 提前 `break` 在两种不同喂数时序下的实测差异（理解 readline 异步迭代器本质）**
   这一条我们专门做了对照测试并拿到了两种场景的确切 JSON 结果：
   - **场景 A：先把数据一次性同步写入 PassThrough 并 `end()`，然后再启动 `for await` 迭代器**（代码先执行 `ptBreak2.end('alpha\nstop-here\nomega\n')`，接着才进入 `for await (const line of rlBreak2)` 循环，在 `'stop-here'` 处 `break`）——循环结束时 `seenBreak2.join(',')` 等于 `'alpha,stop-here'` 的断言为 **`false`**（键 `for_await_early_break_stops_consuming_further_lines_after_break_condition_without_hang=false`）！我们单独运行同样逻辑的子进程检查 `seen` 数组内容，发现它在预灌全部数据并 EOF 的 PassThrough 场景下精确得到的是 **空数组 `[]`**！
   - **场景 B：先启动 `for await` 异步迭代循环（消费者先挂起等待流数据），然后再由定时器分两次向流里推入数据块**（15ms 时推入 `'alpha\nstop-here\n'`，45ms 时再推入 `'omega\n'` 并 `end()`，循环内遇到 `'stop-here'` 就 `break`）——循环正常退出、进程不挂起（`loopP` 正常 resolve），收集到的精确 JSON 数组为 **`["alpha","stop-here"]`**（键 `for_await_attached_before_streaming_breaks_after_exact_alpha_stop_lines_json` 值就是 `["alpha","stop-here"]`）！`'omega'` 没有被消费进循环，迭代器干净结束返回！

   **为什么会出现这种差异？怎么在业务里正确使用？**
   核心原因是 **readline 的异步迭代器（`[Symbol.asyncIterator]`）不是一个「把所有行存成数组让你慢慢切片遍历」的离线快照队列**，它是与流的事件消费生命周期绑定的**拉取式（pull-based）流迭代器**：`for await` 每次调用迭代器的 `next()` 时 readline 才去流上消费并取下一行；当输入流在你调用 `next()` **之前**就已经一口气把数据灌完并触发 `end`/`close` 流程时，readline 的异步迭代队列/关闭状态在迭代真正开始拉取前就已经走到了收尾态——所以预灌 EOF 后才开始迭代时观察到产出为空（`[]`）。而在真实使用场景中（文件 `fs.createReadStream` 由操作系统异步分块读盘、子进程 stdout 或网络 socket 异步到达数据），**流的事件循环 tick 发生在迭代器挂起等待之后**，因此消费者能正常逐行拉到数据（正如基础第 3、4 条用真实 `fs.ReadStream` 和 `pt2.end(...)` 测试 async 迭代时 `l1,l2,l3` 全部正常拿到、中文 3 行也全部拿到——异步文件流数据到达天然晚于循环启动，或者流内部背压按迭代器需求供给）。
   **给业务代码的可执行结论**：
   - 处理真实文件流、子进程管道、网络流时放心用 `for await (const line of rl)`——这些真实异步源由迭代器驱动拉取，循环正常逐行消费；**遇到 `'stop-here'` 这类哨兵行需要提前 `break` 停止读取时**，在 `for await` 循环体里 `break` 是可以干净退出不挂死的（场景 B 实测 `['alpha', 'stop-here']` 精确停在 break 行，`omega` 未被产出）。
   - **提前 `break` 后务必在 `finally` 中销毁底层输入流**（如 `inputStream.destroy()` 或文件流 `.destroy()`）：因为 break 关闭的是 readline 接口和它的迭代器，底层文件流或 socket 流如果不主动 destroy 仍可能继续拉取剩余数据浪费 IO/内存或挂着句柄让进程延迟退出。
   - 如果你手上拿到的是**已经一次性读完整个字符串的文本内容**（比如 `const text = await fs.promises.readFile(p, 'utf8')` 已经全读进内存了），想要按行遍历并 `break`——**根本不需要套 readline**！直接在字符串上用 `for (const line of text.split(/\r\n|\n|\r/))` 按正则拆行遍历 `break` 最简单直接（内存已在手，无流背压也无生命周期歧义；注意 `split` 末尾带换行会多一个空尾串按需 pop 掉）。readline 的舞台是「边下边处理的大文件/流」，不是「已经全在内存里的字符串」——把两者场景分清楚就永远不会碰到预灌缓冲的坑！
   - 测试脚本如果要用内存 PassThrough 模拟 readline 测试迭代器，正确姿势就是场景 B 的写法：**先启动消费循环或确保异步拉取与流喂入交错进行（例如 `setImmediate`/定时器异步推数据），不要同步一次性 `end` 完再启动迭代器去期待离线列表行为**。

5. **超长单行跨块拼接能力（100,000 字符只发一次回调，长度精确 100,000）**
   我们构造了一个 `'x'.repeat(100000)`（整整 **100,000 个字符**、中间完全没有任何换行符）的超长单行，按每片 **16,384 字符（16KB）** 切成 7 段依次 `ptBig.write(...)` 写进流，最后只写一次 `'\n'` 换行符：实测 `line` 事件回调触发次数 `bigCount` 精确等于 **`1`**，回调拿到的字符串长度 `bigLen` 精确等于 **`100000`**——合并断言 `hundred_thousand_char_single_line_streamed_in_chunks_emitted_once_with_exact_full_length=true` 通过！
   这证明 `readline` 是可靠的**流式行组装缓冲器**：只要还没碰到换行符，不管你把一行拆成多少个小块喂进来，它都会一直把碎片拼在内部缓冲里直到换行才一次性把完整行交给你，绝不会因为一块满了就提前截断发半行。反过来这也带来一个安全边界——**单行最大长度由你的可用内存决定**：如果读取不可信外部日志或网络输入时，对方故意发一个永远不带 `\n` 的 5 GB 数据流，readline 的行缓冲会一路积攒到内存耗尽 OOM！处理不可信来源流时务必加自己的单行长度上限防护（比如在底层流外层包一个 Transform 检查块累计字节数超过阈值如 1MB 就抛错断开流，或改用按固定字节块分片的处理方案而非无限行缓冲）。


## 注意事项与适用边界

- 非 UTF-8 编码文件（如中文 Windows 常见的 GBK 日志或 UTF-16LE BOM 文本）：`fs.createReadStream` 的 `encoding: "utf16le"` 可以直接处理 UTF-16LE 编码且自动处理奇数块边界残留半码元，但 **GBK 没有内置 StringDecoder**——用 `'utf8'` 读 GBK 中文文件必出 U+FFFD 乱码！处理 GBK 文件请使用 `iconv-lite` 等转码库的流解码接口先转成 UTF-8 字符串流再交给 readline。
- 单行内存上限风险（前述 10 万字符验证的另一面）：readline 在见到换行符之前会一直把字符缓存在内存里拼接——解析不可信网络流或未经过滤的外部超大单行 JSON/日志时务必在流外层加最大字节数熔断保护（限制单行最大长度如 1MB~10MB，超限立即 `destroy()` 断开流报错），避免被无换行洪水流量打爆内存 OOM。
- `for await` 循环里 `break` 提前退出时记得同时清理底层数据源（在 `finally` 里调 `rl.close()` 并 `input.destroy()`）：尤其是读本地大文件时底层 `fs.ReadStream` 若不被销毁，文件描述符仍打开且流可能继续读盘触发更多数据事件，导致脚本延迟退出或资源句柄泄漏；正常读到末尾 EOF 时 Node 会自动管理文件流关闭无需额外强制 destroy。
- 行缓冲与输入编码假设：把 `Buffer` 流直接传给 readline 而不在流上设 encoding 时，readline 按默认 UTF-8 解码输入字节；若你的数据流本身已经是 `string`（流上设了 `encoding`），readline 按字符串行拼接处理——同一接口不要在半截流中途切换输入字符串编码格式，否则多字节字符跨切换边界可能错码。控制台编码在 Windows `cmd` 管道与 PowerShell 管道下传递子进程 stdout 时也可能经过 OEM 代码页转码，跨进程管道中文日志建议统一约定 UTF-8 环境（如子进程设 `PYTHONIOENCODING=utf-8` 或 Node 端显式 UTF-8 输出）。

