---
title: getSystemErrorName 反查：负值与正 errno 冲突
slug: node-util-getsystemerrorname-errno-message
summary: 两函数只收 libuv 负整数错误码：真实 e.errno 可反查，os 正整数抛范围错。
category: nodejs-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-08-27'
publishedAt: '2026-08-27'
tags:
- nodejs
- errno
- libuv
- util
- system-error
---

用 Node.js 的 util.getSystemErrorName 与 getSystemErrorMessage 从 libuv 负 errno 反查错误码与英文原因短语，并拆清两套 errno 数字坐标系的冲突。

在 Node.js 里处理文件系统错误时，我们天天看到的是 e.code 等于字符串 ENOENT 或 EEXIST，很多脚本直接拿它写分支判断也就够用了。但当你接触 N-API 原生扩展返回值、底层 binding 接口、子进程异常退出结构或只想在日志里拿到一段干净的系统错误原因短语时，手里可能只剩下一个数字形式的 errno——这时候 node:util 模块自带的两个同步函数 util.getSystemErrorName(errNo) 和 util.getSystemErrorMessage(errNo) 就派上了用场：前者把数字错误码翻译成标准字符串名称（如 ENOENT），后者翻译成对应的英文原因短语（如 no such file or directory）。这两个函数在 Node.js v26.13.1 里都已内置稳定提供，直接作为函数导出在 util 上，同步返回字符串，不需要 Promise 也不产生 ExperimentalWarning。

然而这两个函数头顶悬着 Node.js 里最著名的一个数字坐标系陷阱：真实文件系统异常对象上的 e.errno 字段是负数（本机 Windows 实测 ENOENT 为 -4058、EEXIST 为 -4075），而 os.constants.errno 字典里同名的常量却是正整数（ENOENT 为 2、EEXIST 为 17）！原因是 Node 的系统调用绑定层通过 libuv 跨平台抽象层报告错误，libuv 把各操作系统的错误统一归一成以负号开头的 UV_* 错误码值，Node 把 libuv 的负值挂在异常的 errno 属性上、同时把字符串名挂在 code 属性上；而 os.constants.errno 暴露的是操作系统 C 运行时头文件里的正整数 errno 常量表。把这两套数字互相比较，写成 if (e.errno === os.constants.errno.ENOENT) 永远不会成立（-4058 与 2 不等）还不报错——静默漏判。更反直觉的是有人想「那我取个绝对值 Math.abs(e.errno) 去比」，在 Linux 上 libuv 的 -2 与 CRT 的 2 恰好绝对值相同好像能蒙混过关，但在 Windows 上实测绝对值是 4058 而正 errno 是 2，绝对值规则同样彻底失效。所以跨平台判断错误类型永远优先用 e.code 字符串，既不要比 errno 数字，更不要硬编码 -4058 去跨平台比较。

参数校验规则本身也有几处和直觉相反的地方，本篇全部用真实运行钉死了精确行为：把 os.constants.errno.ENOENT 的正整数 2、或者 0、或者巨大正整数 99999999 传给这两个函数，它们不是返回 'UNKNOWN' 或 'Unknown' 字符串，而是直接抛出错误码为 ERR_OUT_OF_RANGE 的异常；传字符串 'abc'（甚至数字字符串 '2'）则抛 ERR_INVALID_ARG_TYPE；传浮点数 1.5（无论正负）抛的也是 ERR_OUT_OF_RANGE 而不是 ERR_INVALID_ARG_TYPE。但如果你以为函数只是「收到数字就报错或查不到回退」，那看负数未知样本会大吃一惊：传负数 -2（Linux 上 ENOENT 的 libuv 值，在 Windows 上并不是 ENOENT）或 -99999999，两个函数都不抛错，而是双双返回形如 Unknown system error -2 的字符串！也就是说 -99999999 返回回退字符串而 99999999 抛范围错，说明范围检查卡的是正负符号方向（要求 libuv 负整数域），不是数值绝对值大小。搞清这套「类型不对报类型错、非负或非整数报范围错、未知负整数回退 Unknown 文本」的三段规则，你就能写出不漏异常也不会静默漏错的错误解析封装。

## 操作与核心参数

下面这段核心代码在 fs.mkdtempSync 临时目录里触发真实 ENOENT 与 EEXIST 并提取负 errno，对照 os.constants 正整数，验证名称与原因短语的精确字符串、非负整数与浮点数和字符串分别抛出的错误码、未知负整数的回退字符串，最后在 finally 中清理临时目录并断言目录已删除。输出 9 行固定 xxx=true。

```javascript
import util from 'node:util';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

function throwsCode(fn, code) {
  try { fn(); return false; } catch (e) { return Boolean(e) && e.code === code; }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-core-syserr-'));
let e1 = null;
let e2 = null;
const rows = [];
try {
  try { fs.readFileSync(path.join(tmp, 'no_such_zz.txt'), 'utf8'); } catch (e) { e1 = e; }
  const p = path.join(tmp, 'dup.txt');
  fs.writeFileSync(p, 'a');
  try { fs.writeFileSync(p, 'b', { flag: 'wx' }); } catch (e) { e2 = e; }
  rows.push(['real_neg_errno', e1.code === 'ENOENT' && e1.errno === -4058 && e2.code === 'EEXIST' && e2.errno === -4075 && e1.syscall === 'open' && e2.syscall === 'open']);
  rows.push(['os_const_positive', os.constants.errno.ENOENT === 2 && os.constants.errno.EEXIST === 17 && e1.errno !== os.constants.errno.ENOENT]);
  rows.push(['name_from_errno', util.getSystemErrorName(e1.errno) === 'ENOENT' && util.getSystemErrorName(e2.errno) === 'EEXIST' && util.getSystemErrorName(e1.errno) === e1.code]);
  rows.push(['message_phrases', util.getSystemErrorMessage(e1.errno) === 'no such file or directory' && util.getSystemErrorMessage(e2.errno) === 'file already exists']);
  rows.push(['pos_throws_range', throwsCode(() => util.getSystemErrorName(2), 'ERR_OUT_OF_RANGE') && throwsCode(() => util.getSystemErrorMessage(2), 'ERR_OUT_OF_RANGE')]);
  rows.push(['zero_and_big_throw_range', throwsCode(() => util.getSystemErrorName(0), 'ERR_OUT_OF_RANGE') && throwsCode(() => util.getSystemErrorName(99999999), 'ERR_OUT_OF_RANGE')]);
  rows.push(['float_vs_string_err', throwsCode(() => util.getSystemErrorName(1.5), 'ERR_OUT_OF_RANGE') && throwsCode(() => util.getSystemErrorName('abc'), 'ERR_INVALID_ARG_TYPE')]);
  rows.push(['unknown_neg_fallback', util.getSystemErrorName(-2) === 'Unknown system error -2' && util.getSystemErrorMessage(-2) === 'Unknown system error -2']);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
rows.push(['temp_dir_cleaned', !fs.existsSync(tmp)]);
for (const [k, v] of rows) console.log(`syserr_${k}=${v ? 'true' : 'false'}`);
```

| 返回内容或抛出错误码（实测） | 参数校验或查表结果 | 返回内容或抛出错误码（实测） |
|---|---|---|
| 真实 ENOENT 的 e.errno（-4058） | 属于 Windows libuv 已知负错误码，两个函数同步查表返回字符串 | getSystemErrorName 返回 ENOENT，getSystemErrorMessage 返回 no such file or directory |
| 真实 EEXIST 的 e.errno（-4075） | 属于 Windows libuv 已知负错误码，对应文件已存在场景 | getSystemErrorName 返回 EEXIST，getSystemErrorMessage 返回 file already exists |
| os.constants.errno 正整数（2 / 17） | 属于正 errno 坐标系而非负 libuv 值域，参数范围检查直接拒绝 | 两个函数均抛出错误码 ERR_OUT_OF_RANGE，不返回任何错误名字符串 |
| 整数边界值 0 与负零 -0 样本（实测） | 非负整数边界值（大于等于 0），不满足负 libuv 错误码要求 | 两个函数均抛出 ERR_OUT_OF_RANGE |
| 正整数 99999999 与负 -99999999 | 对比样本揭示范围检查看正负号而非数值大小：正数被拒，负整数允许进入查表 | 正数抛 ERR_OUT_OF_RANGE；负数两函数均返回字符串 Unknown system error -99999999 |
| 未知负整数样本 -1 与 -2 查表（实测） | 负整数格式合法但不在 Windows libuv 已知映射内（-2 不是 Windows 的 ENOENT） | 两函数均不抛错，返回相同字符串 Unknown system error -1 或 Unknown system error -2 |
| 浮点数（1.5 / -1.5 / NaN / Infinity） | typeof 为 number 但不是合法整数码（非整数或非有限数），进入范围/整数校验失败 | 两个函数均抛 ERR_OUT_OF_RANGE，而不是 ERR_INVALID_ARG_TYPE |
| 非 number 类型（"abc"、"2"、true、null） | 第一道参数检查 typeof 不为 number 即失败（null 在参数校验器中也按非数值类型拒绝） | 两个函数均抛 ERR_INVALID_ARG_TYPE |

## 聚合海量文件操作失败日志的原因分布

设想你在维护一个跑在 Node.js 上的批量文件同步服务：每天会对几十万个路径执行读写、创建、独占打开等操作，失败时被 catch 住的错误对象写进日志系统。运营和运维同学最常问的问题是「今天这批任务失败，到底主要是文件不存在、目标已存在，还是权限被拒？」如果你直接把日志按 e.message 字段 GROUP BY 统计分布，结果会得到几万甚至几十万条各不相同的桶——因为 Node 的 e.message 长这样：ENOENT: no such file or directory, open 'D:\\某随机目录\\具体文件.txt'，里面把系统调用名、具体文件路径甚至引号格式全揉在了一起，每条路径不一样消息字符串就不一样。反过来如果你按 e.code 统计当然可行（ENOENT、EEXIST 本身就只有十几个固定值），可有时上游传给你的并不是完整异常对象：比如某个原生插件回调只给了一个整数错误码 n，或者一条外部日志只记录了 errno 字段数值，这时候你需要一个能把数字翻成稳定名称和稳定原因短语的规范化层。

直接用 util.getSystemErrorName 和 util.getSystemErrorMessage 来搭这个规范化层时，先看它们各自给出的文本粒度：在 Windows Node v26.13.1 上把真实 ENOENT 异常的负 e.errno（-4058）传给 getSystemErrorMessage，返回的是精确小写短语 no such file or directory——全小写开头、结尾没有英文句号、不含 syscall 名 open、不含任何文件路径或盘符。把 EEXIST 的负 errno（-4075）传进去，得到精确短语 file already exists。这两段短语完全剥离了具体路径上下文，用来给失败原因分桶、写聚合报表或生成告警标题摘要非常合适：不管出错路径是 A 盘深层目录还是临时目录，同一类系统失败都收敛到同一个固定短语。同时提醒一点：它们返回的是 libuv 内置的固定英文原因短语，不是按操作系统语言或用户 locale 本地化的中文文案，如果面向终端用户做中文 UI 展示，应该拿 e.code（如 ENOENT）当键去映射你自己的多语言文案字典，不要把英文短语直接当成国际化字符串。

封装代码时最容易写崩的地方在入参防御。普通业务里 catch 到的并不全是系统级 fs 错误：你的代码自己抛出的 new Error('manual boom') 根本没有 errno 字段，有人手动构造的错误对象可能还带着正整数 CRT 风格的 errno，甚至还有 catch 到 null 或非对象值的情况。如果你不加判断就写 util.getSystemErrorName(e.errno)，遇到普通 Error（errno 是 undefined）立刻抛 ERR_INVALID_ARG_TYPE，遇到带正整数 errno 的对象又抛 ERR_OUT_OF_RANGE，原本只是想打个诊断日志结果把主流程搞崩了。本篇 adv 给出的 describeFsError 封装先用 e !== null 加 typeof e === 'object' 排除空值与非对象（注意 JS 里 typeof null 也是 'object'，必须显式排除 null），再要求 typeof e.errno === 'number'、Number.isInteger(e.errno) 且严格小于 0 才认定是 libuv 负错误码；非 libuv 错误码时 errnoName 与 reason 直接置 null 不去硬调，errno 数值本身仍如实保留；对合法的负整数再用带 try/catch 的 safeName 和 safeMsg 包一层兜底。规范化结果只保留 code、errno、errnoName、reason、syscall 五个不含随机路径的字段，做单元测试断言时直接用这五个字段比较 JSON，就能避开每次运行都不同的 e.message 路径部分。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import util from 'node:util';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

function throwsCode(fn, code) {
  try {
    fn();
    return false;
  } catch (e) {
    return Boolean(e) && e.code === code;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-syserr-'));
let eNoEnt = null;
let eExist = null;
const results = [];
function check(name, fn) {
  let ok = false;
  try { ok = fn() === true; } catch { ok = false; }
  results.push(`${name}=${ok ? 'true' : 'false'}`);
}

try {
  try {
    fs.readFileSync(path.join(tmp, 'missing_no_file_zz.txt'), 'utf8');
  } catch (e) {
    eNoEnt = e;
  }
  const existFile = path.join(tmp, 'exists.txt');
  fs.writeFileSync(existFile, 'first', 'utf8');
  try {
    fs.writeFileSync(existFile, 'second', { flag: 'wx' });
  } catch (e) {
    eExist = e;
  }

  check('exports_both_functions_sync', () => {
    const r = util.getSystemErrorName(eNoEnt.errno);
    return typeof util.getSystemErrorName === 'function' && typeof util.getSystemErrorMessage === 'function' && typeof r === 'string' && !(r instanceof Promise);
  });
  check('real_fs_error_fields_neg_errno', () => (
    eNoEnt !== null && eExist !== null
    && eNoEnt.code === 'ENOENT' && eNoEnt.errno === -4058 && eNoEnt.syscall === 'open'
    && eExist.code === 'EEXIST' && eExist.errno === -4075 && eExist.syscall === 'open'
    && Number.isInteger(eNoEnt.errno) && Number.isInteger(eExist.errno) && eNoEnt.errno < 0 && eExist.errno < 0
  ));
  check('os_errno_constants_positive_ints', () => (
    os.constants.errno.ENOENT === 2 && os.constants.errno.EEXIST === 17
    && Number.isInteger(os.constants.errno.ENOENT) && Number.isInteger(os.constants.errno.EEXIST)
    && eNoEnt.errno !== os.constants.errno.ENOENT && eExist.errno !== os.constants.errno.EEXIST
    && Math.abs(eNoEnt.errno) !== os.constants.errno.ENOENT
  ));
  check('getname_real_neg_errno_returns_codes', () => (
    util.getSystemErrorName(eNoEnt.errno) === 'ENOENT'
    && util.getSystemErrorName(eExist.errno) === 'EEXIST'
    && util.getSystemErrorName(eNoEnt.errno) === eNoEnt.code
    && util.getSystemErrorName(eExist.errno) === eExist.code
  ));
  check('getmsg_real_neg_errno_exact_phrases', () => {
    const m1 = util.getSystemErrorMessage(eNoEnt.errno);
    const m2 = util.getSystemErrorMessage(eExist.errno);
    return m1 === 'no such file or directory' && m2 === 'file already exists'
      && typeof m1 === 'string' && typeof m2 === 'string' && m1.length > 0 && m2.length > 0
      && !m1.endsWith('.') && !m2.endsWith('.');
  });
  check('getname_pos_os_errno_throws_range', () => (
    throwsCode(() => util.getSystemErrorName(os.constants.errno.ENOENT), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorName(os.constants.errno.EEXIST), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorName(2), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorName(17), 'ERR_OUT_OF_RANGE')
  ));
  check('getmsg_pos_os_errno_throws_range', () => (
    throwsCode(() => util.getSystemErrorMessage(os.constants.errno.ENOENT), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(os.constants.errno.EEXIST), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(2), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(17), 'ERR_OUT_OF_RANGE')
  ));
  check('unknown_positive_99999999_throws_range', () => (
    throwsCode(() => util.getSystemErrorName(99999999), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(99999999), 'ERR_OUT_OF_RANGE')
  ));
  check('type_string_abc_invalid_arg_type', () => (
    throwsCode(() => util.getSystemErrorName('abc'), 'ERR_INVALID_ARG_TYPE')
    && throwsCode(() => util.getSystemErrorMessage('abc'), 'ERR_INVALID_ARG_TYPE')
    && throwsCode(() => util.getSystemErrorName('2'), 'ERR_INVALID_ARG_TYPE')
    && throwsCode(() => util.getSystemErrorMessage('2'), 'ERR_INVALID_ARG_TYPE')
  ));
  check('float_1_5_throws_range_not_type', () => (
    throwsCode(() => util.getSystemErrorName(1.5), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(1.5), 'ERR_OUT_OF_RANGE')
    && !throwsCode(() => util.getSystemErrorName(1.5), 'ERR_INVALID_ARG_TYPE')
  ));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const allOk = results.length === 10 && results.every((line) => line.endsWith('=true'));
for (const line of results) console.log(line);
if (!allOk) process.exitCode = 1;
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
exports_both_functions_sync=true
real_fs_error_fields_neg_errno=true
os_errno_constants_positive_ints=true
getname_real_neg_errno_returns_codes=true
getmsg_real_neg_errno_exact_phrases=true
getname_pos_os_errno_throws_range=true
getmsg_pos_os_errno_throws_range=true
unknown_positive_99999999_throws_range=true
type_string_abc_invalid_arg_type=true
float_1_5_throws_range_not_type=true
```

![getSystemErrorName 反查：负值与正 errno 冲突 终端实测输出截图](/images/node-util-getsystemerrorname-errno-message-output.png)

basic 前 3 行 `exports_both_functions_sync=true`、`real_fs_error_fields_neg_errno=true`、`os_errno_constants_positive_ints=true` 把 API 形态与两套数字坐标系摆在了明面上。`exports_both_functions_sync=true` 验证 util.getSystemErrorName 和 util.getSystemErrorMessage 的 typeof 都是字符串 function，调用真实错误的 errno 得到的返回值 typeof 为 string 且不是 Promise 实例——它们就是纯同步工具函数，import util from 'node:util' 后直接调用即可。`real_fs_error_fields_neg_errno=true` 在 fs.mkdtempSync 创建的独立临时目录里真实触发两个系统错误：用 fs.readFileSync 读取不存在的固定名字文件拿到 ENOENT 异常，断言它的 e.code 精确为字符串 ENOENT、e.errno 精确为整数 -4058、e.syscall 精确为字符串 open；再先写一个普通文件再用独占写入标志 { flag: 'wx' } 往同一路径写入触发 EEXIST 异常，断言 e.code 精确为 EEXIST、e.errno 精确为整数 -4075、e.syscall 同样为 open，并且两个 errno 都满足 Number.isInteger 且严格小于 0。所有读写都在该临时目录内进行并在脚本 finally 中递归清理，不会碰仓库或外部文件。`os_errno_constants_positive_ints=true` 则对照读取 os.constants.errno.ENOENT 与 os.constants.errno.EEXIST：实测值精确是正整数 2 和 17，两者 Number.isInteger 均为 true。关键对照在断言的后半段：真实错误的 e.errno 与正 errno 常量互不相等（-4058 !== 2，-4075 !== 17），而且对 eNoEnt.errno 取 Math.abs 得到 4058 也不等于 2！这一条布尔断言直接证伪了「在 Windows 上把负 errno 取绝对值就能和 os.constants.errno 对上」的猜想——libuv 在 Windows 上给大量 POSIX 错误分配的是独立的 UV_* 编号，不是简单把 CRT 正 errno 取负。

第 4、5 两行 `getname_real_neg_errno_returns_codes=true` 与 `getmsg_real_neg_errno_exact_phrases=true` 展示正确使用方式下的精确返回内容。`getname_real_neg_errno_returns_codes=true` 把真实捕获到的 eNoEnt.errno（-4058）传给 getSystemErrorName，返回值精确等于字符串 ENOENT，与错误对象自带的 eNoEnt.code 字符串完全相等；把 eExist.errno（-4075）传进去，返回值精确等于 EEXIST，也与 eExist.code 完全一致。这说明 getSystemErrorName 干的活就是把 libuv 的负整数错误码映射回标准大写错误码字符串——如果错误对象本来就在你手上，你直接用 e.code 已经拿到了这个字符串，不需要绕一圈；它真正不可替代的价值是你手里只有一个 libuv 整数错误码数值（比如底层接口返回码）时，能把它还原成机器可读的 ENOENT 形式。`getmsg_real_neg_errno_exact_phrases=true` 则锁定 getSystemErrorMessage 的文本格式：对 eNoEnt.errno 返回值精确等于全小写字符串 no such file or directory（n 小写、中间三个空格分隔四个单词、结尾没有英文句点），对 eExist.errno 返回值精确等于全小写字符串 file already exists，两者 typeof 都是 string、长度大于 0 且都不以点号结尾。对比 e.code（大写机器码）与 getSystemErrorMessage(e.errno)（小写人类可读原因短语），你能一眼看出两个函数分工的粒度差异。

第 6、7、8 三行 `getname_pos_os_errno_throws_range=true`、`getmsg_pos_os_errno_throws_range=true`、`unknown_positive_99999999_throws_range=true` 全部围绕「传错坐标系或传非法数值不是返回 UNKNOWN 而是直接 throw」这一点展开。脚本用统一的 throwsCode 辅助函数包住调用（内部 try 调用 fn 若无异常返回 false，catch 到错误则比较 e.code 是否等于目标字符串），避免打印任何异常 message 文本保证 stdout 干净。`getname_pos_os_errno_throws_range=true` 把 os.constants.errno.ENOENT（2）、os.constants.errno.EEXIST（17）以及直接写的字面量 2 和 17 传给 getSystemErrorName，四次全部抛出错误码精确为 ERR_OUT_OF_RANGE 的异常。`getmsg_pos_os_errno_throws_range=true` 对同样的四个正整数 2、17 输入调 getSystemErrorMessage，四次也全部抛出 ERR_OUT_OF_RANGE——两个函数在拒绝正整数参数上完全同步。`unknown_positive_99999999_throws_range=true` 再传一个明显超出任何正常错误码范围的巨大正整数 99999999：两个函数同样都抛 ERR_OUT_OF_RANGE。很多开发者凭函数名猜测「传一个查不到的数应该返回个 UNKNOWN 之类的占位字符串吧」，这个直觉在正整数上是错的——范围校验器在查表之前就拦下了非负整数直接抛错。至于负数未知值为什么反而能返回 Unknown 文本，留到进阶输出里用正负对照给你看实测铁证。

最后两行 `type_string_abc_invalid_arg_type=true` 与 `float_1_5_throws_range_not_type=true` 区分了 ERR_INVALID_ARG_TYPE 与 ERR_OUT_OF_RANGE 的触发分工，这是写精确 catch 分支时最容易猜错的一组细节。`type_string_abc_invalid_arg_type=true` 把普通字符串 'abc' 和看起来像数字的字符串 '2' 分别传给两个函数，共 4 次调用全部抛出错误码为 ERR_INVALID_ARG_TYPE 的异常——只要入参的 typeof 不是 number（字符串哪怕是数字字符也不行），参数检查器就在第一步类型检查处报参数类型错误。`float_1_5_throws_range_not_type=true` 则把浮点数 1.5 传给两个函数：两者抛出的错误码都是 ERR_OUT_OF_RANGE，而且脚本专门加了一个否定断言确认它抛出的不是 ERR_INVALID_ARG_TYPE。为什么浮点数报范围错而不是类型错？因为 Node 内部这类数值参数校验器通常先用 typeof 判是不是 number（不是才报 ERR_INVALID_ARG_TYPE），通过之后再做整数性或数值范围约束检查（不是整数或不在允许范围就报 ERR_OUT_OF_RANGE）。把这一规律和你写 catch 恢复逻辑的直觉对上号：如果你写 catch (e) { if (e.code === 'ERR_INVALID_ARG_TYPE') ... } 想兜住「调用方传了非法 errno 参数」的所有情况，光接住 ERR_INVALID_ARG_TYPE 会漏掉 1.5、正整数 2 和 0 这些抛 ERR_OUT_OF_RANGE 的输入——稳妥做法是在调用 util 函数之前自己用 typeof n === 'number' 与 Number.isInteger(n) 与 n < 0 预检，或者用 try/catch 同时处理这两个错误码。

## 常见报错与排查对照

使用 getSystemErrorName、getSystemErrorMessage 或处理 fs 异常 errno 时，典型故障集中在「拿正 errno 查表抛错」「跨平台硬编码数值」和「把含路径的消息文本直接打印或做聚合键」三类。下表按报错或现象给出精确原因与处理方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| getSystemErrorName(os.constants...) 抛 ERR_OUT_OF_RANGE | os.constants.errno 常量是正整数（2 或 17），函数要求 libuv 负整数错误码 | 不要传 os.constants.errno 值；有完整错误对象时直接读 e.code，或传真实异常的负 e.errno |
| if (e.errno === os.constants.errno.ENOENT) 永不成立 | e.errno 在 Windows 是 -4058，os.constants.errno.ENOENT 是正 2，两套坐标系不同 | 跨平台判断错误类型统一用 e.code === 字符码（如 ENOENT），不要比较数字 errno |
| Math.abs(e.errno) === os.constants.errno 也不成立 | Windows 下 libuv 错误码绝对值（4058）与 CRT errno（2）并非简单正负号关系 | 去掉取绝对值转换逻辑；Linux 上看似能蒙对的规律跨到 Windows 必失效 |
| getSystemErrorName(99999999) 不返回 UNKNOWN | 正整数超出允许负值域，参数范围校验在查表前直接抛异常而非返回回退文本 | 用 try/catch 包住调用或在调用前校验 Number.isInteger(n) 且 n < 0；正数直接判非法 |
| getSystemErrorName('2') 抛 ERR_INVALID_ARG_TYPE | 数字字符串 typeof 是 string 不是 number，首道类型检查拒绝一切非 number 入参 | 若来源是文本先经严格数字转换并确认整数格式，再按负 libuv 整数传入 |
| 传浮点数或 NaN 抛出 ERR_OUT_OF_RANGE | 1.5、-1.5、NaN、Infinity 都是 number 类型但不满足整数/有效值约束 | 期望捕获范围错误时同时接住 ERR_OUT_OF_RANGE 与 ERR_INVALID_ARG_TYPE 两类 |
| 把 e.message 当聚合键导致桶数爆炸 | e.message 包含具体系统调用名与每次不同的完整文件路径字符串 | 日志聚合改用低基数的 e.code 作指标标签，或用 getSystemErrorMessage(e.errno) 作纯原因分桶 |
| 把 getSystemErrorName(-2) 当跨平台 ENOENT | -2 是 Linux 上 libuv 的 ENOENT 值，Windows libuv 的 ENOENT 是 -4058 | 任何平台都不要硬编码 libuv 数字值；跨平台代码只依赖 e.code 或当前运行真实 e.errno |

## 未知负整数回退文本与错误规范化封装实测

进阶脚本深入参数校验器的正负边界：对比 -99999999 与 99999999、测 0 与浮点及非数值类型矩阵，并验证 getSystemErrorMessage 返回的纯原因短语确实不含路径和系统调用名，最后实测一个生产可用的 describeFsError 封装在六类输入下的精确字段。

```javascript
import util from 'node:util';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

function throwsCode(fn, code) {
  try {
    fn();
    return false;
  } catch (e) {
    return Boolean(e) && e.code === code;
  }
}

function safeName(n) {
  try { return util.getSystemErrorName(n); } catch { return null; }
}

function safeMsg(n) {
  try { return util.getSystemErrorMessage(n); } catch { return null; }
}

function describeFsError(e) {
  const hasLibuvErrno = e !== null && typeof e === 'object' && typeof e.errno === 'number' && Number.isInteger(e.errno) && e.errno < 0;
  return {
    code: e && typeof e.code === 'string' ? e.code : 'UNKNOWN_CODE',
    errno: e && typeof e.errno === 'number' ? e.errno : null,
    errnoName: hasLibuvErrno ? safeName(e.errno) : null,
    reason: hasLibuvErrno ? safeMsg(e.errno) : null,
    syscall: e && typeof e.syscall === 'string' ? e.syscall : null,
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-syserr-adv-'));
let eNoEnt = null;
let eExist = null;
const results = [];
function check(name, fn) {
  let ok = false;
  try { ok = fn() === true; } catch { ok = false; }
  results.push(`${name}=${ok ? 'true' : 'false'}`);
}

try {
  try {
    fs.readFileSync(path.join(tmp, 'missing_no_file_zz.txt'), 'utf8');
  } catch (e) {
    eNoEnt = e;
  }
  const existFile = path.join(tmp, 'exists.txt');
  fs.writeFileSync(existFile, 'first', 'utf8');
  try {
    fs.writeFileSync(existFile, 'second', { flag: 'wx' });
  } catch (e) {
    eExist = e;
  }

  check('neg_unknown_minus2_returns_unknown_text', () => (
    util.getSystemErrorName(-2) === 'Unknown system error -2'
    && util.getSystemErrorMessage(-2) === 'Unknown system error -2'
  ));
  check('neg_unknown_large_neg_same_fallback_rule', () => (
    util.getSystemErrorName(-99999999) === 'Unknown system error -99999999'
    && util.getSystemErrorMessage(-99999999) === 'Unknown system error -99999999'
    && util.getSystemErrorName(-1) === 'Unknown system error -1'
    && util.getSystemErrorMessage(-1) === 'Unknown system error -1'
  ));
  check('zero_integer_throws_range_on_both', () => (
    throwsCode(() => util.getSystemErrorName(0), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(0), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorName(-0), 'ERR_OUT_OF_RANGE')
  ));
  check('nan_and_infinity_numbers_throw_range', () => (
    typeof NaN === 'number' && Number.isNaN(NaN) && !Number.isFinite(Infinity)
    && throwsCode(() => util.getSystemErrorName(NaN), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(NaN), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorName(Infinity), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(Infinity), 'ERR_OUT_OF_RANGE')
  ));
  check('bool_null_undefined_throw_type_err', () => (
    throwsCode(() => util.getSystemErrorName(true), 'ERR_INVALID_ARG_TYPE')
    && throwsCode(() => util.getSystemErrorMessage(true), 'ERR_INVALID_ARG_TYPE')
    && throwsCode(() => util.getSystemErrorName(null), 'ERR_INVALID_ARG_TYPE')
    && throwsCode(() => util.getSystemErrorMessage(null), 'ERR_INVALID_ARG_TYPE')
    && throwsCode(() => util.getSystemErrorName(undefined), 'ERR_INVALID_ARG_TYPE')
  ));
  check('neg_float_minus1_5_range_err', () => (
    throwsCode(() => util.getSystemErrorName(-1.5), 'ERR_OUT_OF_RANGE')
    && throwsCode(() => util.getSystemErrorMessage(-1.5), 'ERR_OUT_OF_RANGE')
  ));
  check('getmsg_pure_reason_no_path_no_syscall', () => {
    const m1 = util.getSystemErrorMessage(eNoEnt.errno);
    return typeof eNoEnt.path === 'string'
      && eNoEnt.message.includes('missing_no_file_zz.txt')
      && eNoEnt.message.includes(eNoEnt.syscall)
      && !m1.includes('open') && !m1.includes('missing_no_file_zz.txt') && !m1.includes(tmp)
      && m1 === m1.toLowerCase();
  });
  check('describe_fs_error_real_errors_shape', () => {
    const s1 = JSON.stringify(describeFsError(eNoEnt));
    const s2 = JSON.stringify(describeFsError(eExist));
    return s1 === '{"code":"ENOENT","errno":-4058,"errnoName":"ENOENT","reason":"no such file or directory","syscall":"open"}'
      && s2 === '{"code":"EEXIST","errno":-4075,"errnoName":"EEXIST","reason":"file already exists","syscall":"open"}';
  });
  check('describe_fs_error_non_fs_fallback', () => {
    const d3 = describeFsError(new Error('manual boom'));
    const d4 = describeFsError({ code: 'CRT_ERR', errno: 2, syscall: 'open' });
    const d6 = describeFsError(null);
    return d3.code === 'UNKNOWN_CODE' && d3.errno === null && d3.errnoName === null && d3.reason === null && d3.syscall === null
      && d4.code === 'CRT_ERR' && d4.errno === 2 && d4.errnoName === null && d4.reason === null && d4.syscall === 'open'
      && d6.code === 'UNKNOWN_CODE' && d6.errno === null && d6.errnoName === null;
  });
  check('describe_fs_error_unknown_neg_fallback', () => {
    const d5 = describeFsError({ code: 'NEG_UNK', errno: -2, syscall: 'x' });
    return d5.code === 'NEG_UNK' && d5.errno === -2 && d5.errnoName === 'Unknown system error -2' && d5.reason === 'Unknown system error -2' && d5.syscall === 'x';
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const allOk = results.length === 10 && results.every((line) => line.endsWith('=true'));
for (const line of results) console.log(line);
if (!allOk) process.exitCode = 1;
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
neg_unknown_minus2_returns_unknown_text=true
neg_unknown_large_neg_same_fallback_rule=true
zero_integer_throws_range_on_both=true
nan_and_infinity_numbers_throw_range=true
bool_null_undefined_throw_type_err=true
neg_float_minus1_5_range_err=true
getmsg_pure_reason_no_path_no_syscall=true
describe_fs_error_real_errors_shape=true
describe_fs_error_non_fs_fallback=true
describe_fs_error_unknown_neg_fallback=true
```

进阶前 3 行 `neg_unknown_minus2_returns_unknown_text=true`、`neg_unknown_large_neg_same_fallback_rule=true`、`zero_integer_throws_range_on_both=true` 用一组正负对照把「到底按什么规则报错」讲得清清楚楚。`neg_unknown_minus2_returns_unknown_text=true` 对负数 -2 调用两个函数：getSystemErrorName(-2) 返回的不是 ENOENT 也不是异常，而是精确字符串 Unknown system error -2；getSystemErrorMessage(-2) 返回的也是完全相同的字符串 Unknown system error -2！这是最重要的跨平台陷阱实证：在 Linux 上 -2 确实是 ENOENT 的 libuv 错误码，但在 Windows 上 libuv 的 ENOENT 是 -4058，-2 在 Windows libuv 映射表里查不到对应名称，于是函数回退拼出 "Unknown system error " 加上数字字符串——而且 name 函数和 message 函数在查不到名称时的回退输出文本是一模一样的。`neg_unknown_large_neg_same_fallback_rule=true` 把范围拉大到 -99999999，两个函数同样不抛错、返回 Unknown system error -99999999，-1 也返回 Unknown system error -1（两函数各自回退文本相等）。现在拿这组结果与 basic 里的正整数 99999999 对比：同样是绝对值 99999999，正数抛 ERR_OUT_OF_RANGE、负数正常返回 Unknown 字符串——铁证如山地说明参数范围检查的核心条件是「必须为负整数（小于 0 的整数）」，而不是「绝对值不能超过某个数」；至于查表未命中负整数的回退文案就是 Unknown system error 加原数值。`zero_integer_throws_range_on_both=true` 补齐了边界点 0 和 -0：对两个函数调用全部抛出 ERR_OUT_OF_RANGE（0 不满足小于 0 的条件）。把这几条串起来就是清晰的三分模型：负整数进 libuv 映射表查（查到返回标准名/短语，查不到返回 Unknown system error 加数字），非负整数（含 0）与非整数数值抛 ERR_OUT_OF_RANGE。

第 4、5、6 三行 `nan_and_infinity_numbers_throw_range=true`、`bool_null_undefined_throw_type_err=true`、`neg_float_minus1_5_range_err=true` 把特殊数值与非 number 类型矩阵补测齐全。`nan_and_infinity_numbers_throw_range=true` 先确认 typeof NaN 是 number、Number.isNaN(NaN) 为真且 !Number.isFinite(Infinity) 为真（说明它们确实属于 number 类型而非其他 JS 类型），随后对 NaN 和 Infinity 分别调用两个函数共 4 次，全部抛出 ERR_OUT_OF_RANGE——因为 NaN 不满足 Number.isInteger、Infinity 同样不是有限整数，过不了整数与范围校验。`bool_null_undefined_throw_type_err=true` 用布尔值 true、null、undefined 传入两个函数测试，5 次调用（getSystemErrorName 测了 true、null、undefined，getSystemErrorMessage 测了 true、null）抛出的错误码全部精确为 ERR_INVALID_ARG_TYPE。这里顺带提醒一个 JavaScript 语言特性：typeof null 的值是字符串 'object'，而在 Node 的参数类型校验器里 null 照样不被当作 number，直接报 ERR_INVALID_ARG_TYPE——如果你自己写预检函数判断「是不是数值类型」，直接用 typeof v === 'number' 就能天然把 null、undefined、布尔和字符串全部筛掉，比手写各种排除判断更不容易漏。`neg_float_minus1_5_range_err=true` 测负浮点数 -1.5：两个函数同样抛出 ERR_OUT_OF_RANGE——负数符号本身不能把非整数救回合法范围，「必须是整数」与「必须为负」是两个同时都要满足的独立约束，缺任何一个（非整数如 1.5/-1.5/NaN，或不够负如 0/2）都归 ERR_OUT_OF_RANGE。至此错误码分工完整闭环：不是 number（字符串、布尔、null、undefined）报 ERR_INVALID_ARG_TYPE；是 number 但不是合法负整数报 ERR_OUT_OF_RANGE；是合法负整数则一律返回字符串绝不因查不到而抛错。

第 7 行 `getmsg_pure_reason_no_path_no_syscall=true` 验证了前面场景里强调的「纯原因短语」属性到底纯到什么程度。脚本对真实捕获到的 eNoEnt 对象同时检查其自带字段与 getSystemErrorMessage(eNoEnt.errno) 的输出：先确认 eNoEnt.path 是字符串且原生的完整错误消息 eNoEnt.message 里确实包含文件名 missing_no_file_zz.txt、也确实包含系统调用名 eNoEnt.syscall（即 open）——证明原生 e.message 是带具体上下文的长文本；然后检查返回的原因短语 m1 里既不包含子串 open、也不包含文件名 missing_no_file_zz.txt、更不包含随机临时目录路径字符串 tmp，最后还断言了 m1 === m1.toLowerCase()（整段字符串全小写）。这组不含任何路径字符串本身的布尔断言既在脚本里安全验证了结构特征（stdout 完全不打印随机路径，保证多轮输出逐字节一致），又从反方向证明 getSystemErrorMessage 给你的就是剥离了「在哪次系统调用、操作哪个文件」之后最纯粹的原因描述。如果你要把它写进日志聚类或指标标签，它的值域比完整 message 稳定得多。不过做 Prometheus 或监控系统指标标签时还有个实用建议：标签值优先选低基数的 e.code（如 ENOENT、EEXIST 固定几个枚举值）或确定映射过的固定原因码，而不是未过滤的 errnoName/reason——因为前面已经证明遇到未知负整数它会产出 "Unknown system error <具体数字>" 这种包含可变数字的字符串，万一上游原生模块传进五花八门的负数，标签里带上具体数字照样会推高时间序列基数。

最后三行 `describe_fs_error_real_errors_shape=true`、`describe_fs_error_non_fs_fallback=true`、`describe_fs_error_unknown_neg_fallback=true` 把一个可以直接搬进项目里的 describeFsError 封装函数在 6 种输入下的输出字段做了精确核对。封装代码逻辑很简洁：先算布尔标志 hasLibuvErrno，条件为 e !== null、typeof e === 'object'、typeof e.errno === 'number'、Number.isInteger(e.errno) 以及 e.errno < 0 五项同时成立（层层短路保证遇到 null 时读 e.errno 不会抛 TypeError）；返回对象固定按顺序包含 5 个字段：code（若 e.code 是字符串则取之，否则回退固定字符串 UNKNOWN_CODE）、errno（若 e.errno 是 number 则如实保留数值，否则 null）、errnoName（仅 hasLibuvErrno 时调用带 try/catch 回退 null 的 safeName，否则 null）、reason（同理调用 safeMsg 或置 null）、syscall（若 e.syscall 是字符串则取之，否则 null）。`describe_fs_error_real_errors_shape=true` 对真实捕获的 ENOENT 与 EEXIST 两个错误调用该函数并做 JSON.stringify，结果字符串精确等于两个固定 JSON（键顺序也固定）：第一个为 code 是 ENOENT、errno 是 -4058、errnoName 是 ENOENT、reason 是 no such file or directory、syscall 是 open；第二个对应 code 是 EEXIST、errno 是 -4075、errnoName 是 EEXIST、reason 是 file already exists、syscall 是 open——五个字段全部不含随机临时路径，所以能对整串 JSON 做逐字节精确断言。`describe_fs_error_non_fs_fallback=true` 测三种非标准输入：普通 new Error('manual boom') 得到的 5 个字段为 code 回退 UNKNOWN_CODE、其余 errno/errnoName/reason/syscall 全为 null；手工构造带正整数 errno 为 2 的对象（模拟 CRT 坐标系数字）时，hasLibuvErrno 因 errno < 0 不成立而为假，结果 code 保留 CRT_ERR、errno 如实保留数字 2、syscall 保留 open，而 errnoName 与 reason 安全地置为 null，完全没有去调用 util 函数触发异常；传入 null 时同样安全回退 code 为 UNKNOWN_CODE、errno 与 errnoName 为 null 不崩。`describe_fs_error_unknown_neg_fallback=true` 则传入 errno 为 -2 的手工对象验证未知负整数的呈现：它通过了 errno < 0 预检进入 safeName 与 safeMsg，由于 -2 在 Windows 上未收录，两个内部调用返回的不是 null 回退，而是函数自身的字符串 Unknown system error -2——实测结果对象的 errnoName 与 reason 都精确等于 Unknown system error -2，code 与 syscall 保留原值。看到这一行你就明白：封装层里 safeName/safeMsg 的 try/catch 兜底主要防的是「意外传进非整数或正数导致底层抛错」的意外情况（虽然外层预检已挡住），而「合法负整数但映射表里没有」的正常返回路径拿到的是 Unknown 回退串；如果你希望业务层遇到这种 Unknown 串时统一显示成 null 或走自定义兜底，还可以在封装里加一句 if (name.startsWith('Unknown system error')) 转成 null 的二次收敛——两种策略都清楚来源后按你的日志规范挑一种即可。

## 注意事项与适用边界

- 跨平台代码判断错误类型永远用 e.code 字符串（如 ENOENT），不要硬编码 -4058 或 -2 等具体 errno 数字——libuv 在 Windows 上给常见 POSIX 错误分配了独立数值，与 Linux 数值不同。
- typeof null 在 JavaScript 中也是 object，封装读 e.errno 前须先判 e !== null；未知负整数会返回含具体数字的 Unknown system error 文本，做指标标签要防高基数。
- 两个函数返回的名称与原因短语来自 libuv 固定英文表，不是本地化中文文案；getSystemErrorMessage 刻意不含 syscall 名与文件路径，需要完整上下文时结合 e.syscall、e.path 单独取用。
- 不要在打印测试输出或做逐字节相等断言时输出原生 e.message：它内嵌每次随机生成的临时目录路径。脚本中所有文件触发测试必须在 fs.mkdtempSync 目录内完成并在 finally 中 fs.rmSync 清理。

