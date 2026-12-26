---
title: pickletools 实测：不执行代码反汇编 pickle 字节、genops 三元组与 memo 索引、optimize 裁剪无用 BINPUT
slug: python-pickletools-genops-dis-optimize
summary: 实测 pickletools genops/dis/optimize 结构、栈元数据与字节缩减效果。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-14'
publishedAt: '2026-10-14'
tags:
- python
- pickletools
- pickle
- 序列化
- 反汇编
---

标准库 `pickletools` 是 Python pickle 二进制协议的「静态分析工具箱」——提供 `dis`（反汇编成可读文本）、`genops`（逐个解析出操作码三元组迭代器）和 `optimize`（裁剪无用 memo 存储操作优化字节流）等工具，**只解析字节结构而不像 `pickle.loads` 那样执行反序列化对象的 `__reduce__` 回调代码**。

大家都知道「永远不要对不可信来源的数据调 `pickle.loads`」（反序列化时 pickle 虚拟机可以按指令调用任意可导入函数执行恶意代码），但少有人知道想检查一个 pickle 文件「到底是什么协议、里面有哪些操作码、对象引用怎么存」时，可以用 `pickletools` 安全地把指令流摊开看。我们在 Python 3.13.10 上用固定 `protocol=2`、`protocol=0`、`protocol=4` 的真实 `pickle.dumps` 输出做了逐项实测，把它的精确契约和细节挖了出来：

1. **`genops` 返回的是单遍迭代器，产出三元组 `(op_info, arg, pos)`**：用 `iter(g) is g` 验证它就是迭代器本身——第一次 `list(g)` 消费完得到全部项（示例 12 个操作码），**第二次再 `list(g)` 返回 `[]` 空列表**（不会重头再扫！需要重复分析请先自己转成列表或重新调用 `genops`）。三元组里第三项 `pos` 是该操作码在整个字节流中的**整数起始字节偏移**（从 `0` 开始严格递增），最后一项固定是 `STOP` 且 **`arg` 为 `None`**（位置恰好在 `len(p) - 1`，即最后一个字节处）。
2. **第一个元素 `op_info` 的 `.code` 是 1 个字符的 `str`，不是 `bytes`！** 实测 `type(op_info.code).__name__` 为 `str`、长度为 1（例如 `PROTO` 的 `code` 是 `'\x80'`），所以把 `.code` 当 bytes 直接和 `p2[pos]`（整数）比较会不相等——要比较字节值请用 `ord(op_info.code)`！`op_info` 上还带 `.name`、`.arg`（参数类型说明）、`.proto`（引入该指令的协议号，`PROTO` 自身为 2）、`.doc`（描述字符串）、以及列表类型的 `.stack_before` / `.stack_after`（栈效果说明）；模块级 `pickletools.opcodes` 是包含全部操作码信息对象的列表（超过 30 项），各指令的 `.code` 互不重复。
3. **`dis(p, out=...)` 返回 `None`，把反汇编文本写进传入的输出流**：它不像 `dis.dis` 那样直接返回字符串！用 `buf = io.StringIO()` 传 `out=buf` 后从 `buf.getvalue()` 取字符串——文本以换行结尾，末尾多出一行总结行，格式精确为 `'highest protocol among opcodes = 2'`（所以示例 12 个操作码对应输出行数是 **13** 行：12 行指令加 1 行最高协议号总结）。传 `annotate=1` 时仍保持 13 行，但在每条指令行后追加该操作码的栈作用说明文本（例如 `EMPTY_LIST` 行尾精确为 `'Push an empty list.'`）。对同一份字节流重复 `dis` 输出逐字相同。
4. **memo 表与重复对象的 opcode 证据肉眼可见**：对列表 `['alpha', 'beta', 'alpha', 123]` 用 `protocol=2` 序列化，总字节数精确为 **35** 字节、操作码序列精确为 `PROTO, EMPTY_LIST, BINPUT, MARK, BINUNICODE, BINPUT, BINUNICODE, BINPUT, BINGET, BININT1, APPENDS, STOP`——第三个 `'alpha'` 没有再走 `BINUNICODE`，而是用了 **`BINGET`** 直接按 memo 索引取回第一次存过的字符串！索引也精确对应：三个 `BINPUT` 的 memo 索引依次是 `0, 1, 2`（先存列表本身占 memo 0，第一个字符串占 1，第二个字符串占 2），随后 `BINGET` 取回的正是索引 **`1`**！参数类型也直观：`PROTO` 的 `arg` 是 `int`（2）、`BINUNICODE` 的 `arg` 是 `str`、`BININT1` 的 `arg` 是 `int`（123），无参数指令（如 `EMPTY_LIST`、`STOP`）`arg` 均为 `None`。
5. **`pickletools.optimize` 裁剪的是「存进 memo 后再也没被读取过的 BINPUT」**：它对字节长度只缩不增——固定字符串列表夹具从 **54 缩到 50** 字节，`[1, 2]` 从 **12 缩到 10** 字节；对三个互不重复且后续不再引用的字符串列表，优化后流里的 `BINPUT` 指令条数**严格少于**原流！裁剪后对**自己刚生成的测试数据**用 `pickle.loads` 往返验证结果对象完全相等（注意：生产环境永远不要对不可信 pickle 调 `pickle.loads`，静态校验用 `genops`/`dis` 即可），优化后的字节流也能继续被 `genops` 和 `dis` 正常解析并以 `STOP` 结束。
6. **坏数据/截断字节给出干净的解析异常**：给 `dis` 传人为截断的字节流 `bytes([0x80, 0x02, 0x95])` 会抛 `ValueError`（消息精确为 `'not enough data in stream to read uint8'`）；给 `genops` 传非法操作码字节序列 `bytes([0xFF, 0xFE, 0xFD, 0xFC])` 同样抛 `ValueError`——全程只做协议字节解析，不执行任何被序列化的函数。`protocol=0` 则是最直观的纯 ASCII 文本协议（以 `'(dp0\n'` 开头、`.` 结尾、含 `PUT`/`INT` 等文本指令名和换行分隔符），教学理解 pickle 原理首选。

本文所有断言均在本机沙盒跨进程重复运行逐字稳定，适合做排查 pickle 协议兼容、自定义二进制审计或学习序列化原理的参考。

## 操作与核心参数

核心示例演示用 `genops` 打印操作码名与偏移、`dis` 写入 `StringIO` 取文本、`optimize` 前后长度对比：

```python
import io
import pickle
import pickletools

obj = ['alpha', 'beta', 'alpha', 123]
raw = pickle.dumps(obj, protocol=2)
ops = list(pickletools.genops(raw))
print('bytes len:', len(raw), 'ops count:', len(ops))
print('opcode names:', [op.name for op, arg, pos in ops])
print('first op:', ops[0][0].name, 'arg:', ops[0][1], 'pos:', ops[0][2], 'code str len:', len(ops[0][0].code))

buf = io.StringIO()
ret = pickletools.dis(raw, out=buf)
lines = buf.getvalue().splitlines()
print('dis returned:', ret, 'text lines:', len(lines), 'summary:', lines[-1])

rep = ['repeat-me-item-0123456789', 'other', 'repeat-me-item-0123456789']
raw_rep = pickle.dumps(rep, protocol=2)
opt_rep = pickletools.optimize(raw_rep)
print('optimize size:', len(raw_rep), '->', len(opt_rep), 'roundtrip ok:', pickle.loads(opt_rep) == rep)

b0 = pickle.dumps({'k': 1}, protocol=0)
print('protocol0 ascii prefix:', repr(b0[:5]), 'ends with dot:', b0[-1:] == b'.')
```

| Python 3.13.10 实测精确结果 | 签名与用法 | Python 3.13.10 实测精确结果 |
|---|---|---|
| `pickletools.genops(pickle_bytes)` 返回类型与可耗尽性 | 传入 `bytes`/`bytearray` pickle 字节串；用迭代器消费 | 返回**单遍迭代器**（`iter(g) is g` 为 True）；首次 `list(g)` 得到全部操作码元组列表，耗尽后再次 `list(g)` 返回 `[]` 空列表——不是可重复迭代的 list 容器，需复用结果请先 `ops = list(genops(...))` |
| `genops` 三元组元素结构 | 每项是 `(op_info, arg, pos)` 三元组 | 每项均为 `tuple` 长度 3；第 0 项 `op_info` 带 `.name` 属性，第 2 项 `pos` 是整数（`type` 为 `int`）字节偏移，所有 `pos` **严格递增**且从 0 开始、末项位置 `< len(raw)`；协议 2 示例流最后一个字节偏移正好是 `34`（总长 `35` 字节） |
| `op_info`（OpCodeInfo）属性 | 只读元数据属性集合 | 同时具有 `name`、`code`、`arg`、`stack_before`、`stack_after`、`proto`、`doc` 七个属性；其中 **`code` 是长度 1 的 `str` 字符串**（如 `PROTO` 的 `'\x80'` 字符），与字节数组某偏移处的整数值比较用 `ord(op_info.code)`；`stack_before` 和 `stack_after` 均为 `list`；`proto` 为整数（`PROTO` 指令对应协议号 2）；`doc` 为说明字符串 |
| 模块级 `pickletools.opcodes` 注册表 | 全部内置 opcode 信息列表 | `pickletools.opcodes` 是 `list`（实测长度大于 30），包含 `'PROTO'`、`'STOP'`、`'BINGET'` 等指令名；所有条目的 `.code` 字符串两两不同（转 `set` 后长度不变），且每个 `.code` 都是长度 1 的字符串 |
| 示例协议 2 操作码序列与 memo 索引 | 列表 `['alpha', 'beta', 'alpha', 123]` 固定 protocol=2 | 序列化长度精确 **35** 字节，共 **12** 个操作码，名字序列精确为：`PROTO, EMPTY_LIST, BINPUT, MARK, BINUNICODE, BINPUT, BINUNICODE, BINPUT, BINGET, BININT1, APPENDS, STOP`；所有 `BINPUT` 指令参数（memo 槽位号）依次为 `[0, 1, 2]`，唯一一条 `BINGET` 参数为 **`[1]`**（精确取回 memo 槽 1 第一次存入的 `'alpha'` 字符串）——直观展示 pickle 通过 memo 表复用重复引用 |
| 指令 `arg` 的类型规则 | 有无参数取决于具体 opcode | 带参指令给出原生 Python 参数对象：`PROTO` 的 `arg` 为 `int`（`2`）、`BINUNICODE` 的 `arg` 为 `str`、`BININT1` 的 `arg` 为 `int`（示例中为 `123`）；无参指令（如 `EMPTY_LIST` 和 `STOP`）的 `arg` 精确为 `None` |
| `pickletools.dis(p, out=..., annotate=0)` | 把反汇编写到 `out` 文件流（如 `io.StringIO`） | 返回值精确为 **`None`**（不是字符串！）；写出的文本以换行结尾，行数 = 操作码行数 + **1** 行总结（示例 12 指令输出 13 行），首行以 `'    0: '` 开头且含 `'PROTO'`，最后一行精确为 `'highest protocol among opcodes = 2'`；对相同字节两次调用输出文本完全一致（纯确定性函数）；`protocol=4` 数据首指令是 `PROTO` 参数 `4` 位置 0，总结行末尾改为 `'highest protocol among opcodes = 4'` |
| `annotate=1` 反汇编注解 | `pickletools.dis(p, out=buf, annotate=1)` | 仍输出 13 行，但每个操作码行附带操作说明（例如第 2 行 `EMPTY_LIST` 末尾精确为 `'Push an empty list.'`，`BINPUT` 行里含 `'memo'` 字样说明栈顶存入 memo 且栈不弹出的行为）——学习栈机行为比自己查文档快得多 |
| `pickletools.optimize(pickle_bytes)` 原理与实测尺寸 | 删除无用 memo 存储操作，不改序列化对象语义 | 返回新字节串，长度只减不增：重复字符串测试列表从 **54 字节缩到 50** 字节，简单 `[1, 2]` 从 **12 字节缩到 10** 字节；对三个不复用的字符串列表，`BINPUT` 指令条数在优化后**严格减少**（原 `BINPUT` 多于优化后），而对优化后流调 `genops` 和 `dis` 都能正常解析且以 `STOP`（参数 None）结尾、末行协议总结不变；本文测试中对**脚本自己刚构造序列化的固定字面量数据**调 `pickle.loads` 做对照，优化前后反序列化对象完全相等 |
| `protocol=0` 纯文本协议格式 | 最早期人类可读 ASCII pickle 协议 | 字典示例 `protocol=0` 字节流前 5 个字节精确为 `b'(dp0\n'`，最后一个字节是 `b'.'`（`STOP` 文本点号指令）；`genops` 解析出的指令名包含 `'PUT'`、`'INT'`、`'STOP'`，所有操作码偏移都落在字节长度内——想看 pickle 栈机怎样一步步构造对象，从 protocol 0 反汇编最直观 |
| 畸形或截断字节的安全解析报错 | 不调用 `pickle.loads` 只用 `pickletools` 静态解析 | 截断字节流 `bytes([0x80, 0x02, 0x95])` 传给 `dis` 抛 `ValueError` 且消息精确为 `'not enough data in stream to read uint8'`；非法操作码字节序列 `bytes([0xFF, 0xFE, 0xFD, 0xFC])` 传给 `genops` 迭代解析抛 `ValueError`——均为协议解析层异常，不会执行任何 pickle 内嵌的可调用对象 |

## 实测场景：审计可疑的 `.pkl` 缓存文件协议版本与指令构成，并压缩自有缓存 pickle 体积

假设你在维护一个依赖 pickle 做本地磁盘缓存或 IPC 消息的系统：一方面你想排查「为什么某台机器上的 `.pkl` 缓存读不出来、是不是用了更高的 pickle 协议版本」（老 Python 读不了高版本 pickle！），或者安全团队收到了一批来源不完全可信的序列化文件要求做静态安全审计；另一方面有些缓存字节数比预期大，你想在不换协议版本的前提下小幅优化体积。`pickletools` 正好能同时解决这两类问题。

**1. 安全审计第一铁律：审查不可信 pickle 时只用 `pickletools`，绝不调 `pickle.loads`。** 很多人以为「我不执行文件、只看看 pickle 内容用 `pickle.loads` 反序列化成 dict 再打印总行吧」——不行！`pickle.loads` 的整个过程就是一台栈式虚拟机**边解析边执行指令**：遇到 `GLOBAL`/`STACK_GLOBAL`/`REDUCE`/`NEWOBJ` 等指令时会**真正 import 模块并调用函数或构造器**（这正是臭名昭著的 pickle `__reduce__` 任意代码执行漏洞根源，一条 `REDUCE` 指令就能执行 `os.system(...)`）。而 `pickletools.genops` / `dis` 做的是**纯语法层面的字节切分和参数解码**：它读出一个 `GLOBAL` 或 `REDUCE` 指令名只是把它当成字符串名字和参数输出，**根本不会去 import 模块或调用函数**！因此收到可疑 `.pkl` 文件时，正确做法是：
- 先用 `list(pickletools.genops(data))` 或 `pickletools.dis(data, out=io.StringIO())` 把操作码指令流列出来；
- 用代码扫描操作码名字列表里是否出现高风险指令（例如 `'GLOBAL'`、`'STACK_GLOBAL'`、`'REDUCE'`、`'INST'`、`'OBJ'`、`'NEWOBJ'` 等涉及加载全局对象或构造调用的指令）——审计时对这些指令的出现保持警惕并人工审查后面的字符串参数（模块名和函数名）；
- 检查文件头协议版本：用 `ops[0][0].name == 'PROTO'` 时读 `ops[0][1]` 整数协议号（protocol 0/1 可能没有 `PROTO` 头指令，此时从 `pickletools` 指令或 `dis` 最后一行总结 `'highest protocol among opcodes = N'` 看最高协议号！）。本文实测 `dis` 最后一行总结直接把**最高协议号**以纯文本形式给你——比如 Python 3.8+ 默认 protocol 5 或 4 的文件在老版本解释器（如 Python 3.7 只支持到 protocol 4）上跑 `pickle.loads` 会直接报 `unsupported pickle protocol` 错误，而静态看 `dis` 末行一眼就知道是 protocol 几，不用拿生产解释器冒险试加载。

**2. 处理大 pickle 流时 `genops` 是「单遍迭代器」，避免重复消费踩空。** 实测 `genops` 返回的对象是单次消费迭代器（`iter(g) is g` 为 True，消费完再 `list(g)` 得到空列表）。写分析脚本时标准姿势是第一步就 `ops = list(pickletools.genops(raw_bytes))` 物化成列表（对几百 KB～几 MB 的常规缓存文件，操作码列表只有几千个元组，内存开销很小），之后可以反复遍历 `ops` 做统计、查找、过滤；或者写生成器管道单次流式扫描一遍完成所有统计指标，不要 `for` 循环完一遍之后忘了重新生成迭代器又遍历第二遍拿到空集误判「文件里没这条指令」。

**3. 用 `genops` 的位置偏移 `pos` 精确定位字节。** 每条三元组的 `pos` 是该指令在原始字节串中的起始字节下标（`int`），下一条指令的 `pos` 减去当前 `pos` 就是当前这条指令（含参数编码）占用的**字节数**！例如你想统计某段参数特别大的字符串指令占了多少字节，或者核对某个偏移处的字节属于哪条指令，直接用 `ops[i+1][2] - ops[i][2]` 算长度、`raw[pos:pos+n]` 切出原始指令片段即可。注意 `op_info.code` 是 1 字符 `str`（如 `'\x80'`），如果你想验证字节流对应位置就是它，比较时用 `raw[pos] == ord(op_info.code)` 或 `chr(raw[pos]) == op_info.code`（本文脚本中 `ord(STOP.code)` 等于末尾字节整数值验证通过），别拿字符串直接等于整数。

**4. `pickletools.optimize` 什么时候有用、什么时候没区别。** `optimize` 的工作原理很专一：扫描一遍指令流找出**真正被后续 `BINGET` 引用到的 memo 索引**，把那些「执行了 `BINPUT` 把值存进 memo 槽，但后续从来没有任何 `BINGET` 从这个槽读过」的无用 `BINPUT` 指令删掉（相应调整 memo 索引号），所以它：
- 对**含有重复字符串/重复对象引用**且大部分中间 memo 项后续确实被引用的结构，压缩幅度可能有限甚至某些字节完全不变（长度持平也是合法结果，公式是「只减不增」）；
- 对**大量不同字符串都只出现一次**的对象图（例如字段名各不相同的大 dict），CPython 默认 `pickle.dumps` 会把每个新字符串都顺手 `BINPUT` 存一遍 memo，而后面从不重读——这种场景 `optimize` 会删掉一大批无用 `BINPUT` 指令，字节数明显减少（我们测 3 个不同字符串的小列表就已经看到 `BINPUT` 计数下降、长度缩短）；
- 如果业务想更大幅度压缩 pickle 缓存体积，更直接的办法通常是 `pickle.dumps(obj, protocol=pickle.HIGHEST_PROTOCOL)`（用支持的最高协议版本，如 protocol 4/5 帧压缩友好的二进制编码）再配合 `zlib`/`gzip`/`lzma` 外层压缩，而不是单靠 `pickletools.optimize` 省那几条 memo 指令——`optimize` 的定位是「轻量清理冗余 memo 指令且不改变解码对象语义」。

最后再次强调：本文示例脚本里出现的两处 `pickle.loads(...)` 仅作用于脚本内部刚刚用 `pickle.dumps` 从字面量列表生成的固定字节，用来实证 `optimize` 不改变解码结果——你写自己的审计/分析工具时，做不可信文件检查就只停在 `genops` 和 `dis` 层面即可，它们已经足够给出全部结构信息。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import pickle
import pickletools


def main():
    checks = {}
    obj = ['alpha', 'beta', 'alpha', 123]
    p2 = pickle.dumps(obj, protocol=2)
    ops = list(pickletools.genops(p2))

    checks['genops_yields_tuples_of_three_items_info_arg_and_byte_pos_bool'] = (
        type(ops) is list and len(ops) == 12 and all(type(t) is tuple and len(t) == 3 for t in ops)
        and type(ops[0][2]) is int and hasattr(ops[0][0], 'name')
    )

    checks['protocol2_fixture_length_and_exact_opcode_name_sequence_bool'] = (
        len(p2) == 35
        and [op[0].name for op in ops] == [
            'PROTO', 'EMPTY_LIST', 'BINPUT', 'MARK', 'BINUNICODE', 'BINPUT',
            'BINUNICODE', 'BINPUT', 'BINGET', 'BININT1', 'APPENDS', 'STOP',
        ]
    )

    checks['first_op_proto_arg_2_pos_0_and_stop_arg_none_at_last_byte_bool'] = (
        ops[0][0].name == 'PROTO' and ops[0][1] == 2 and ops[0][2] == 0
        and ops[-1][0].name == 'STOP' and ops[-1][1] is None and ops[-1][2] == 34
        and ord(ops[-1][0].code) == p2[-1]
    )

    checks['op_info_exposes_code_proto_doc_and_stack_effect_fields_bool'] = (
        all(hasattr(ops[0][0], k) for k in ('name', 'code', 'arg', 'stack_before', 'stack_after', 'proto', 'doc'))
        and isinstance(ops[0][0].code, str) and len(ops[0][0].code) == 1
        and ops[0][0].proto == 2 and isinstance(ops[0][0].doc, str)
    )

    buf = io.StringIO()
    ret_dis = pickletools.dis(p2, out=buf)
    d_rows = buf.getvalue().splitlines()
    checks['dis_returns_none_writes_out_stream_with_summary_line_and_newline_bool'] = (
        ret_dis is None and len(d_rows) == 13
        and d_rows[0].startswith('    0: ') and 'PROTO' in d_rows[0]
        and d_rows[-1] == 'highest protocol among opcodes = 2'
        and buf.getvalue().endswith('\n')
    )

    buf_ann = io.StringIO()
    pickletools.dis(p2, out=buf_ann, annotate=1)
    ann_lines = buf_ann.getvalue().splitlines()
    checks['dis_annotate_1_appends_stack_effect_doc_text_on_opcode_lines_bool'] = (
        len(ann_lines) == 13 and ann_lines[1].endswith('Push an empty list.')
        and 'BINPUT' in ann_lines[2] and 'memo' in ann_lines[2]
    )

    positions = [t[2] for t in ops]
    checks['genops_byte_positions_strictly_increasing_and_within_payload_bool'] = (
        positions[0] == 0 and positions[-1] < len(p2)
        and all(positions[i] < positions[i + 1] for i in range(len(positions) - 1))
    )

    rep_list = ['repeat-me-item-0123456789', 'other', 'repeat-me-item-0123456789']
    p_memo = pickle.dumps(rep_list, protocol=2)
    p_opt = pickletools.optimize(p_memo)
    small_p = pickle.dumps([1, 2], protocol=2)
    small_opt = pickletools.optimize(small_p)
    checks['optimize_strips_unused_memo_ops_shrinks_sizes_and_roundtrips_own_data_bool'] = (
        len(p_memo) == 54 and len(p_opt) == 50
        and len(small_p) == 12 and len(small_opt) == 10
        and pickle.loads(p_opt) == rep_list and pickle.loads(small_opt) == [1, 2]
    )

    p0 = pickle.dumps({'k': 1}, protocol=0)
    ops0 = list(pickletools.genops(p0))
    names0 = [t[0].name for t in ops0]
    checks['protocol0_ascii_pickle_uses_text_opcodes_and_newlines_bool'] = (
        p0[:5] == b'(dp0\n' and p0[-1:] == b'.'
        and 'PUT' in names0 and 'INT' in names0 and 'STOP' in names0
        and all(t[2] < len(p0) for t in ops0)
    )

    bad = bytes([0x80, 0x02, 0x95])
    err_info = None
    try:
        pickletools.dis(bad, out=io.StringIO())
    except Exception as exc:
        err_info = (type(exc).__name__, str(exc))
    checks['truncated_corrupt_pickle_bytes_dis_raises_exact_valueerror_without_exec_bool'] = (
        err_info == ('ValueError', 'not enough data in stream to read uint8')
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
genops_yields_tuples_of_three_items_info_arg_and_byte_pos_bool=true
protocol2_fixture_length_and_exact_opcode_name_sequence_bool=true
first_op_proto_arg_2_pos_0_and_stop_arg_none_at_last_byte_bool=true
op_info_exposes_code_proto_doc_and_stack_effect_fields_bool=true
dis_returns_none_writes_out_stream_with_summary_line_and_newline_bool=true
dis_annotate_1_appends_stack_effect_doc_text_on_opcode_lines_bool=true
genops_byte_positions_strictly_increasing_and_within_payload_bool=true
optimize_strips_unused_memo_ops_shrinks_sizes_and_roundtrips_own_data_bool=true
protocol0_ascii_pickle_uses_text_opcodes_and_newlines_bool=true
truncated_corrupt_pickle_bytes_dis_raises_exact_valueerror_without_exec_bool=true
```

![pickletools 实测：不执行代码反汇编 pickle 字节、genops 三元组与 memo 索引、optimize 裁剪无用 BINPUT 终端实测输出截图](/images/python-pickletools-genops-dis-optimize-output.png)

基础脚本共 10 个检查键，全部在 Python 3.13.10 实测为 `true`（协议 2 固定对象字节长度、操作码序列与 memo 索引完全确定，跨沙盒逐字一致）。

前四条刻画 `genops` 元组、`OpCodeInfo` 与字节对应：`genops_yields_tuples_of_three_items_info_arg_and_byte_pos_bool=true` 确认 `list(genops)` 为 12 个长度 3 的元组列表；`protocol2_fixture_length_and_exact_opcode_name_sequence_bool=true` 核对 35 字节长度与 12 个指令名的精确序列；`first_op_proto_arg_2_pos_0_and_stop_arg_none_at_last_byte_bool=true` 同时验证 `PROTO` 参数 2 位置 0、`STOP` 参数 `None` 位置 34 且 `ord(STOP.code)` 等于末字节整数（体现 `code` 为单字符 str）；`op_info_exposes_code_proto_doc_and_stack_effect_fields_bool=true` 确认七个属性齐全、`code` 为长度 1 的 `str`、`proto` 为 2、`doc` 为字符串。

第五到第七条验证 `dis` 文本格式与位置递增：`dis_returns_none_writes_out_stream_with_summary_line_and_newline_bool=true` 确认返回 `None`、输出 13 行、首行格式与末行 「'highest protocol among opcodes = 2'」 及尾换行；`dis_annotate_1_appends_stack_effect_doc_text_on_opcode_lines_bool=true` 验证 「annotate=1」 保持行数并带栈说明文字；`genops_byte_positions_strictly_increasing_and_within_payload_bool=true` 验证偏移严格递增且在字节流范围内。

后三条覆盖 `optimize`、协议 0 与坏字节异常：`optimize_strips_unused_memo_ops_shrinks_sizes_and_roundtrips_own_data_bool=true` 精确断言两组尺寸 `54→50` 与 `12→10` 以及自有常量字节往返相等；`protocol0_ascii_pickle_uses_text_opcodes_and_newlines_bool=true` 确认协议 0 的 ASCII 头尾与 `PUT`/`INT`/`STOP` 指令；`truncated_corrupt_pickle_bytes_dis_raises_exact_valueerror_without_exec_bool=true` 捕获截断流精确的 `ValueError` 消息。

## 常见报错与排查对照

使用 `pickletools` 时最常见的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `pickletools.dis(...)` 会返回反汇编字符串 | `dis` 返回 `None`，结果写进了传入的 `out` 流（不传 `out` 时默认写标准输出） | 用 `buf = io.StringIO()` 后调 `pickletools.dis(raw, out=buf)` 再从 `buf.getvalue()` 拿字符串 |
| 把 `op_info.code` 当 `bytes` 和 `raw_bytes[pos]`（int）比较 | `op_info.code` 是长度 1 的 **`str`**（如 `'.'`），而 bytes 下标是 `int`（如 `46`），`str == int` 恒为 False | 用 `ord(op_info.code) == raw_bytes[pos]`（或 `chr(raw_bytes[pos]) == op_info.code`）比较 |
| 同一个 `g = genops(raw)` 生成器遍历两遍做两轮统计，第二轮拿到 0 条误以为没有指令 | `genops` 返回单遍迭代器，第一次消费完就耗尽 | 先 `ops = list(pickletools.genops(raw))` 转成列表再多次使用，或单遍循环里同时累计全部指标 |
| 审计可疑 pickle 文件时顺手用 `pickle.loads` 打开看结构 | `loads` 会执行 `REDUCE`/`GLOBAL` 等指令触发任意代码执行，安全防线直接失守 | 审计只用 `genops`/`dis` 静态展开指令名和参数；检查 `GLOBAL`/`STACK_GLOBAL`/`REDUCE` 等危险指令与首行/末行协议号 |
| 用 `len(buf.getvalue().splitlines())` 数操作码个数忘减末尾协议总结行 | `dis` 输出比操作码条数**多 1 行**（最后一行是 `highest protocol among opcodes = ...` 总结） | 要数操作码个数用 `len(list(pickletools.genops(raw)))`，或者从 `dis` 行数减 1（但直接用 `genops` 计数最准确） |
| 以为 `optimize` 是通用无损压缩器能把任何 pickle 压缩一半 | 它只删除未被 `BINGET` 引用的冗余 `BINPUT` memo 指令，对紧凑数据可能几乎不变（长度只减不增） | 减少总体积优先用 `pickle.HIGHEST_PROTOCOL` 加外层 `zlib`/`lzma` 压缩；`optimize` 用于清理冗余 memo 指令 |

## 进阶验证：单遍迭代器耗尽实证、memo `BINPUT`/`BINGET` 索引精确配对、栈效果列表类型、`opcodes` 注册表唯一性、协议 4 头与总结、`optimize` 删 `BINPUT` 计数、各指令 `arg` 类型、畸形字节异常

进阶脚本从底层字节解析语义出发补充 10 项精确检查（所有 roundtrip 校验仅限脚本内自行生成的固定字面量 pickle），全部结果跨沙盒逐字稳定为 `true`。

```python
import io
import pickle
import pickletools


def main():
    checks = {}
    obj = ['alpha', 'beta', 'alpha', 123]
    p2 = pickle.dumps(obj, protocol=2)

    g = pickletools.genops(p2)
    is_self_iter = iter(g) is g
    first_consume = list(g)
    second_consume = list(g)
    checks['genops_returns_single_pass_iterator_exhausted_after_first_list_bool'] = (
        is_self_iter and len(first_consume) == 12 and second_consume == []
    )

    ops = first_consume
    binputs = [t[1] for t in ops if t[0].name == 'BINPUT']
    bingets = [t[1] for t in ops if t[0].name == 'BINGET']
    checks['memo_indices_binput_sequence_and_reused_string_binget_index_1_bool'] = (
        binputs == [0, 1, 2] and bingets == [1]
    )

    stack_effects_ok = all(
        isinstance(op.stack_before, list) and isinstance(op.stack_after, list)
        for op in (t[0] for t in ops[:4])
    )
    checks['opcode_info_stack_before_and_stack_after_are_lists_bool'] = stack_effects_ok

    all_ops_meta = pickletools.opcodes
    codes = [o.code for o in all_ops_meta]
    names = [o.name for o in all_ops_meta]
    checks['pickletools_opcodes_registry_unique_opcode_bytes_and_named_entries_bool'] = (
        type(all_ops_meta) is list and len(all_ops_meta) > 30
        and 'PROTO' in names and 'STOP' in names and 'BINGET' in names
        and len(set(codes)) == len(codes) and all(isinstance(c, str) and len(c) == 1 for c in codes)
    )

    p4 = pickle.dumps([1, 2, 3], protocol=4)
    ops4 = list(pickletools.genops(p4))
    buf4 = io.StringIO()
    pickletools.dis(p4, out=buf4)
    checks['protocol4_pickle_starts_with_proto_4_and_dis_summary_says_highest_4_bool'] = (
        ops4[0][0].name == 'PROTO' and ops4[0][1] == 4 and ops4[0][2] == 0
        and ops4[-1][0].name == 'STOP' and ops4[-1][2] == len(p4) - 1
        and buf4.getvalue().splitlines()[-1] == 'highest protocol among opcodes = 4'
    )

    dis_once = io.StringIO()
    dis_twice = io.StringIO()
    pickletools.dis(p2, out=dis_once)
    pickletools.dis(p2, out=dis_twice)
    checks['dis_output_text_for_same_bytes_is_deterministic_pure_function_bool'] = (
        dis_once.getvalue() == dis_twice.getvalue() and len(dis_once.getvalue()) > 0
    )

    unique_strs = ['u-item-one-xyz', 'u-item-two-abc', 'u-item-three-def']
    p_uniq = pickle.dumps(unique_strs, protocol=2)
    opt_uniq = pickletools.optimize(p_uniq)
    orig_binput_cnt = sum(1 for t in pickletools.genops(p_uniq) if t[0].name == 'BINPUT')
    opt_binput_cnt = sum(1 for t in pickletools.genops(opt_uniq) if t[0].name == 'BINPUT')
    checks['optimize_removes_unused_binput_memo_entries_reducing_binput_opcode_count_bool'] = (
        opt_binput_cnt < orig_binput_cnt and orig_binput_cnt >= 3
        and pickle.loads(opt_uniq) == unique_strs
    )

    arg_checks = []
    for name_want, expected_type in [('PROTO', int), ('BINUNICODE', str), ('BININT1', int), ('EMPTY_LIST', type(None))]:
        found = [t for t in ops if t[0].name == name_want]
        arg_checks.append(len(found) >= 1 and type(found[0][1]) is expected_type)
    checks['genops_arg_types_match_opcode_semantics_int_str_and_none_for_noarg_bool'] = all(arg_checks)

    opt_p2 = pickletools.optimize(p2)
    ops_opt = list(pickletools.genops(opt_p2))
    b_opt = io.StringIO()
    pickletools.dis(opt_p2, out=b_opt)
    checks['optimized_stream_genops_and_dis_both_parse_cleanly_and_end_with_stop_bool'] = (
        ops_opt[-1][0].name == 'STOP' and ops_opt[-1][1] is None
        and b_opt.getvalue().splitlines()[-1] == 'highest protocol among opcodes = 2'
        and len(opt_p2) <= len(p2)
    )

    garbage = bytes([0xFF, 0xFE, 0xFD, 0xFC])
    err_t = ''
    try:
        list(pickletools.genops(garbage))
    except Exception as exc:
        err_t = type(exc).__name__
    checks['invalid_opcode_byte_stream_raises_valueerror_cleanly_in_genops_bool'] = (
        err_t == 'ValueError'
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
genops_returns_single_pass_iterator_exhausted_after_first_list_bool=true
memo_indices_binput_sequence_and_reused_string_binget_index_1_bool=true
opcode_info_stack_before_and_stack_after_are_lists_bool=true
pickletools_opcodes_registry_unique_opcode_bytes_and_named_entries_bool=true
protocol4_pickle_starts_with_proto_4_and_dis_summary_says_highest_4_bool=true
dis_output_text_for_same_bytes_is_deterministic_pure_function_bool=true
optimize_removes_unused_binput_memo_entries_reducing_binput_opcode_count_bool=true
genops_arg_types_match_opcode_semantics_int_str_and_none_for_noarg_bool=true
optimized_stream_genops_and_dis_both_parse_cleanly_and_end_with_stop_bool=true
invalid_opcode_byte_stream_raises_valueerror_cleanly_in_genops_bool=true
```

前三条锁定迭代器单次性与 memo 机制细节：`genops_returns_single_pass_iterator_exhausted_after_first_list_bool=true` 验证 `iter(g) is g`、首次列表长度 12、第二次消费为空 `[]`；`memo_indices_binput_sequence_and_reused_string_binget_index_1_bool=true` 精确核对三个 `BINPUT` 参数列表为 `[0, 1, 2]` 而 `BINGET` 参数列表为 `[1]`——用整数索引证明重复字符串确实通过 memo 槽 1 复用；`opcode_info_stack_before_and_stack_after_are_lists_bool=true` 确认前几条指令的 `stack_before`/`stack_after` 均为列表。

第四、五、六条验证注册表、协议 4 与 `dis` 确定性：`pickletools_opcodes_registry_unique_opcode_bytes_and_named_entries_bool=true` 确认 `pickletools.opcodes` 为长度大于 30 的列表、含常见指令名且所有 `.code` 为互不相同的单字符 `str`；`protocol4_pickle_starts_with_proto_4_and_dis_summary_says_highest_4_bool=true` 核对 protocol 4 首指令 `PROTO` 参数 4 偏移 0、末指令 `STOP` 在末字节且 `dis` 总结行精确为 「'highest protocol among opcodes = 4'」；`dis_output_text_for_same_bytes_is_deterministic_pure_function_bool=true` 确认同字节两次 `dis` 文本逐字相同。

第七到第九条验证 `optimize` 的 opcode 级效果与参数类型：`optimize_removes_unused_binput_memo_entries_reducing_binput_opcode_count_bool=true` 对三个不同字符串列表验证优化后 `BINPUT` 条数严格少于原条数（原条数 ≥3）且自有数据往返对象不变；`genops_arg_types_match_opcode_semantics_int_str_and_none_for_noarg_bool=true` 逐一核对 `PROTO`（int）、`BINUNICODE`（str）、`BININT1`（int）和 `EMPTY_LIST`（`NoneType`）四种指令 `arg` 的精确 Python 类型；`optimized_stream_genops_and_dis_both_parse_cleanly_and_end_with_stop_bool=true` 验证 `optimize` 输出仍能被 `genops` 和 `dis` 完整解析、以参数 None 的 `STOP` 结束且长度不超原流。

最后一条 `invalid_opcode_byte_stream_raises_valueerror_cleanly_in_genops_bool=true` 用全非法高字节序列测试 `genops` 抛出干净 `ValueError`（类型名精确 `'ValueError'`），与 basic 中 `dis` 的截断 `ValueError` 形成互补。

## 注意事项与适用边界

- 不同 Python 小版本 `pickletools` 的 `dis` 排版列宽（空格对齐）或个别说明文本措辞可能微调，写自动化断言时尽量断言关键结构（如操作码名、参数、位置、末行协议号格式）而不是整行硬编码空格列宽。
- 即使 `pickletools.dis` 不执行 `__reduce__` 代码，它解析畸形/超大声明长度参数的恶意构造输入时也可能分配缓冲区或长时间运行（拒绝服务层面风险）——处理不可信超大文件时限制输入文件大小并注意 `dis` 文本输出体积。
- 本文示例中两处 `pickle.loads` 只针对脚本内自造固定字面量数据做往返证明；任何来自外部、网络或用户上传的文件一律只停在 `genops`/`dis` 静态分析层面，不要反序列化成 Python 对象。
- 协议 4/5 引入了 `FRAME` 分帧指令（把一批操作打包进一个帧中），所以协议 4 的字节流会出现 `FRAME` 指令和不同的参数编码宽度（如 `BINPUT` 与 `MEMOIZE` 的差异）——写跨协议通用静态审计器时按 `op.name` 分支判断而不是只认 `BINPUT` 一种 memo 写入指令。

