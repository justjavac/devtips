---
title: ripgrep --json 输出解析实战：Python 处理 bytes 字段、字节偏移与退出码
slug: ripgrep-json-stream-line-parse-python
summary: rg --json 非 UTF-8 字段走 base64，偏移按字节算，退出码分 0、1、2 三态。
category: dev-basics
tools:
- ripgrep
toolVersion: ripgrep 15.1.0 (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- ripgrep
- json
- python
- cli
- search
---

用脚本处理 `rg` 的输出时，最直觉的写法是把每行按冒号切开取字段：`path, lineno, col, text = line.split(':')`。本地测试 ASCII 代码时看着一切正常，一旦放进真实项目就会接连翻车：Windows 文件路径自带盘符冒号，代码行本身也有大量冒号、双引号和制表符，中文或 emoji 前面的「第几个字符」跟终端里对齐用的字节位置对不上，再来一个非 UTF-8 编码的旧文件直接让 `decode('utf-8')` 抛异常。

ripgrep 自带的 `--json` 就是为解决这类解析脆弱性设计的：它输出 JSON Lines（每行是一个独立完整的 JSON 对象），把文件路径、原始行内容、行号、字节偏移、每个子匹配的位置都用结构化字段给出来，stderr 与 stdout 职责分明。但协议里同样有几个必须实测过才知道的细节：`text` 和 `bytes` 两种编码分支什么时候出现、`start` 和 `end` 是字节偏移还是字符偏移、没有匹配和搜索出错时 stdout 里还会不会有 JSON 消息。下面全部基于本机 Windows 的 `ripgrep 15.1.0` 真实输出，最后给出一个完整可运行的 Python 解析脚本和它的原样运行结果，并实测退出码 `0`、`1`、`2` 三种状态在各种模式下的组合表现。

## 为什么普通文本切割靠不住，--json 又稳在哪里

先看非 JSON 模式的字段是怎么混在一起的。`rg --column alpha src/hello.txt` 不加 `--json` 时输出的是冒号分隔文本。本文构造的测试文件 `src/hello.txt` 第 6 行故意包含了双引号、制表符和一段 Windows 路径文本 `C:\tools\alpha.exe`，下面贴出本机 `rg --column alpha src/hello.txt` 的真实输出（每行行首依次是行号、字节列号）：
```text
2:13:中文前缀alpha与beta并存
3:19:前缀中文字符alpha结束
4:1:alpha 和 alpha 两次出现
5:10:EMOJI🚀alpha收尾
6:49:引号"双引号"与制表符	和路径C:\tools\alpha.exe
```

第 6 行输出是 `6:49:引号"双引号"与制表符<TAB>和路径C:\tools\alpha.exe`（`<TAB>` 处实际是一个制表符）。如果下游用 `line.split(':')` 去切，Windows 真实路径里的盘符冒号会让 `path` 只剩 `C`，行号字段变成 `\tools\...` 之类的垃圾。用 `split(':', 3)` 限制切三刀虽然能救回文本，但前提是行号、列号一定存在（加 `-C` 上下文参数后上下文分隔行 `:` 或 `-` 连接符又不一样），而且二进制文件提示、颜色 ANSI 转义码都会让格式继续变形。

`--json` 模式从根上绕开了这些问题：它把路径、整行文本、行号、匹配片段各自放在独立的 JSON 字段里，转义交给标准 JSON 序列化器（引号变成 `\"`、反斜杠变成 `\\`、制表符变成 `\t`、换行变成 `\n`），消费端只用标准库 `json.loads` 就能得到精确的 Python 字符串或字节串，不需要写任何脆弱的正则或冒号切割逻辑。同时 stdout 只承载 JSON 行，错误信息一律写到 stderr。

还有一个对 Windows 用户特别友好的事实：`rg --json` 输出流本身**永远是合法的 UTF-8**。哪怕你搜索的源文件是 GBK 编码的中文（含大量非 UTF-8 字节），或者文件名在类 Unix 系统上包含非法 UTF-8 字节，`rg` 也不会把裸字节直接塞进 JSON 字符串里毁掉整个输出流，而是把这些字段转成 base64 字符串放进 `bytes` 键中。因此下面脚本对 `rg` 的每一行 stdout 都敢直接用严格 `utf-8` 解码再 `json.loads`，不需要在顶层对整行 JSON 做容错解码。

## 四种消息类型、text 与 bytes 双分支与偏移含义

### 测试文件与原始 JSON 行

先用一段固定脚本在临时目录里建好三个文件（本机实测用的就是这段逻辑，所有文本文件显式写 LF 换行避免 CRLF 引入额外字节数干扰偏移核对）：`src/hello.txt` 是 UTF-8 编码含中文、emoji `🚀`、同一行两个 `alpha`、双引号制表符与 Windows 路径文本；`data/legacy_gbk.txt` 用 GBK 编码写出，第 1 行含非 UTF-8 的中文字节，第 2 行是纯 ASCII；另外再加一个 `gbk_match.txt` 专门测试匹配片段本身也是 `bytes` 的情况。
```python
import os


def build_json_demo_files(root):
    os.makedirs(os.path.join(root, "src"), exist_ok=True)
    os.makedirs(os.path.join(root, "data"), exist_ok=True)
    lines = [
        "plain line without keyword",
        "中文前缀alpha与beta并存",
        "前缀中文字符alpha结束",
        "alpha 和 alpha 两次出现",
        "EMOJI🚀alpha收尾",
        '引号"双引号"与制表符\t和路径C:\\tools\\alpha.exe',
    ]
    hello_path = os.path.join(root, "src", "hello.txt")
    with open(hello_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")

    gbk_text = "GBK编码中文行:alpha匹配\nascii_only alpha here\n"
    with open(os.path.join(root, "data", "legacy_gbk.txt"), "wb") as f:
        f.write(gbk_text.encode("gbk"))

    with open(os.path.join(root, "gbk_match.txt"), "wb") as f:
        f.write(b"prefix: " + "编码".encode("gbk") + b" suffix alpha\n")
```

在包含这两个目录文件的临时工作目录里执行 `rg --json -j 1 alpha src/hello.txt data/legacy_gbk.txt`（`-j 1` 只用单线程跑，让原始示例中文件与行的输出顺序固定便于阅读；返回码实测为 `0`）。这次运行一共输出了 `12` 行 JSON 消息，按 `type` 统计为 `begin` 2 条、`match` 7 条、`end` 2 条、`summary` 1 条。下面从这次真实运行里挑出代表性的 8 行原样贴出（包含 `src/hello.txt` 的 `begin` 和 `end`、`hello.txt` 第 2/3/4 行的 3 条 `match`、`legacy_gbk.txt` 第 1/2 行的 2 条 `match`，以及全局唯一的 `summary`；省略了 `hello.txt` 第 5、6 行的 `match` 和第二个文件的 `begin`/`end`，`end` 与 `summary` 内 `elapsed` 耗时字段为本次实测值，每次运行都会变化）：
```text
{"type":"begin","data":{"path":{"text":"src/hello.txt"}}}
{"type":"match","data":{"path":{"text":"src/hello.txt"},"lines":{"text":"中文前缀alpha与beta并存\n"},"line_number":2,"absolute_offset":27,"submatches":[{"match":{"text":"alpha"},"start":12,"end":17}]}}
{"type":"match","data":{"path":{"text":"src/hello.txt"},"lines":{"text":"前缀中文字符alpha结束\n"},"line_number":3,"absolute_offset":58,"submatches":[{"match":{"text":"alpha"},"start":18,"end":23}]}}
{"type":"match","data":{"path":{"text":"src/hello.txt"},"lines":{"text":"alpha 和 alpha 两次出现\n"},"line_number":4,"absolute_offset":88,"submatches":[{"match":{"text":"alpha"},"start":0,"end":5},{"match":{"text":"alpha"},"start":10,"end":15}]}}
{"type":"match","data":{"path":{"text":"data/legacy_gbk.txt"},"lines":{"bytes":"R0JLseDC69bQzsTQ0DphbHBoYcalxeQK"},"line_number":1,"absolute_offset":0,"submatches":[{"match":{"text":"alpha"},"start":14,"end":19}]}}
{"type":"match","data":{"path":{"text":"data/legacy_gbk.txt"},"lines":{"text":"ascii_only alpha here\n"},"line_number":2,"absolute_offset":24,"submatches":[{"match":{"text":"alpha"},"start":11,"end":16}]}}
{"type":"end","data":{"path":{"text":"src/hello.txt"},"binary_offset":null,"stats":{"elapsed":{"secs":0,"nanos":1112300,"human":"0.001112s"},"searches":1,"searches_with_match":1,"bytes_searched":196,"bytes_printed":1168,"matched_lines":5,"matches":6}}}
{"data":{"elapsed_total":{"human":"0.005304s","nanos":5304100,"secs":0},"stats":{"bytes_printed":1653,"bytes_searched":242,"elapsed":{"human":"0.001126s","nanos":1126400,"secs":0},"matched_lines":7,"matches":8,"searches":2,"searches_with_match":2}},"type":"summary"}
```

先提醒一个看这段真实文本就会发现的细节：大多数行以 `{"type":"begin"` 或 `{"type":"match"` 开头，但最后一条 `summary` 却是以 `{"data":{"elapsed_total"...` 开头、`"type":"summary"` 排在 JSON 末尾！所以写脚本时**绝对不要用 `line.startswith('{"type":')` 去判断消息类型**，一定要先 `json.loads` 解析成字典，再读 `msg["type"]`。

逐条拆解这四种消息类型的含义：

1. `begin`：开始处理一个文件时发出，`data.path` 是这个文件的路径对象（这里是 `{"text":"src/hello.txt"}`）。一次运行搜了几个文件（且有文件被实际打开搜索）通常就有几个 `begin`（注意无匹配时整次运行甚至不会发任何 `begin`，下文有实测）。
2. `match`：**一条匹配行**消息，注意单位是「行」而不是「单次匹配」！它只在该行至少有一处命中时出现，同一行的多处命中全部装进 `data.submatches` 数组里。看上面 `hello.txt` 第 4 行 `alpha 和 alpha 两次出现`：这一行只产生了**一条** `match` 消息，但 `submatches` 里有两个对象，`start` 分别为 `0` 和 `10`。如果你只是数 `type == 'match'` 的消息条数，会漏掉同一行里的第二个匹配位置；必须遍历 `submatches` 数组才能拿到全部命中点。统计字段也印证了这一点：源文件 `src/hello.txt` 命中了 5 行、共 6 次 `alpha` 匹配，所以它的 `end.data.stats` 里 `matched_lines` 是 `5` 而 `matches` 是 `6`；两个文件合起来 `matched_lines` 是 `7`、`matches` 是 `8`，而 `match` 消息行数是 `7`。
3. `end`：单个文件处理完毕时发出，`data.path` 标识哪个文件结束（说明它是按文件配对闭合的，消费者不应假设下一个事件一定紧跟它的 `begin` 后面——这里我们没依赖顺序假设，后面讲原因），`binary_offset` 对普通文本为 `null`，`stats` 是这个文件的统计，包括 `searches`（执行搜索次数）、`searches_with_match`（有命中的次数）、`bytes_searched`（该文件搜索的字节数，这里是 `196`，正好等于 `src/hello.txt` 六个含 LF 换行符的 UTF-8 行的总字节数 `27 + 31 + 30 + 29 + 21 + 58 = 196`）、`bytes_printed`、以及 `matched_lines` 和 `matches`。
4. `summary`：整个搜索结束时的全局汇总消息，一次运行最多一条，即使没有任何匹配也照样会发。`data.stats` 里全局 `bytes_searched` 实测为 `242`（`196 + 46` 字节，`data/legacy_gbk.txt` 两行字节数分别是 `24` 和 `22` 共 `46` 字节），`searches` 是 `2`（两个文件各搜索一次），`searches_with_match` 是 `2`。`elapsed_total` 和 `elapsed` 里的 `secs`/`nanos`/`human` 只是性能计时信息，写解析逻辑时不要把它们当成必须不变的字段。

### text 与 bytes 字段的判断粒度是「每个字段各自判断」

`data.path`、`data.lines` 和 `submatches[].match` 这三种承载文本的字段，在协议里都有两种形态：

- `{"text": "..."}`：当这段内容本身是合法 UTF-8 时出现。Python `json.loads` 之后 `obj["text"]` 是 `str`；如果你要做字节切片或比对字节偏移，用 `obj["text"].encode("utf-8")` 就能无损还原成原始 UTF-8 字节。
- `{"bytes": "..."}`：当这段原始字节序列不是合法 UTF-8 时出现，值是用标准 Base64 编码的字节串。用 `base64.b64decode(obj["bytes"])` 还原为 Python `bytes`。

关键纪律是：**每次遇到其中任何一个字段，都独立检查它是含 `"text"` 键还是 `"bytes"` 键，绝不能假设「同一个文件里所有行都是同一种字段」，也不能假设「行是 bytes 时里面的 match 也一定是 bytes」**。这次实测的两条消息把这两个反例一次性演示全了：

- 看 `data/legacy_gbk.txt` 第 1 行：`"lines":{"bytes":"R0JLseDC69bQzsTQ0DphbHBoYcalxeQK"}` 用的是 `bytes`（因为前面有 GBK 编码的中文），但同一行里的 `"match":{"text":"alpha"}` 却是 `text`——因为 `alpha` 这几个 ASCII 字母本身是合法 UTF-8！用 Python `base64.b64decode` 解码那段 `lines.bytes` 会得到 `24` 个字节，其中 `alpha` 的 `start` 是 `14`、`end` 是 `19`：GBK 编码下英文字母 `GBK` 占 3 字节、5 个汉字 `编码中文行` 各占 2 字节共 10 字节、半角冒号 `:` 占 1 字节，`3 + 10 + 1 = 14`，所以 `alpha` 从第 14 字节开始。
- 紧接着同一个文件的第 2 行 `ascii_only alpha here` 因为整行都是纯 ASCII，又变回了 `"lines":{"text":"ascii_only alpha here\n"}`。同文件内第 1 行 `bytes`、第 2 行 `text` 并存，谁按文件维度写 `if is_bytes_file:` 谁就解析错第 2 行或第 1 行。

连 `submatches[].match` 自己也可能变成 `bytes`——只要被匹配的那段内容本身包含非 UTF-8 字节。ripgrep 默认正则引擎开启了 Unicode 匹配语义，如果你显式用 `(?-u)` 关闭 Unicode 模式匹配原始字节（例如 `(?-u)\xB1\xE0` 匹配 GBK 编码下「编」字的两个字节 `0xB1` 和 `0xE0`），在本机实测执行 `rg --json -e '(?-u)\xB1\xE0' gbk_match.txt` 返回码为 `0`，输出里的 `match` 消息真实长这样（单行 JSON 原样贴出）：
```text
{"type":"match","data":{"path":{"text":"gbk_match.txt"},"lines":{"bytes":"cHJlZml4OiCx4MLrIHN1ZmZpeCBhbHBoYQo="},"line_number":1,"absolute_offset":0,"submatches":[{"match":{"bytes":"seA="},"start":8,"end":10}]}}
```

可以看到 `"match":{"bytes":"seA="}`——`seA=` 正是两个字节 `0xB1 0xE0` 的标准 Base64 编码，而它的 `start` 为 `8`、`end` 为 `10`（前面 `prefix: ` 正好 8 个 ASCII 字节）。如果脚本只写 `sm['match']['text']` 访问 `match` 字段，碰到这种行就会直接 `KeyError: 'text'` 崩溃。统一写一个 `field_bytes(obj)` 辅助函数同时服务 `path`、`lines` 和 `match` 三种字段，是最省事也最不容易漏的做法。

### start / end 是字节偏移，列号换算分清字节列与字符列

`submatches` 里每个元素的 `start` 和 `end` 是相对于当前 `lines` 开头的 **0 起始字节偏移**，区间为左闭右开 `[start, end)`。注意两点：

- 它不是相对于全文件开头的偏移（相对于全文件的绝对字节位置要用 `data.absolute_offset + sm['start']` 计算）。`absolute_offset` 是这一行开头在整个文件里的字节偏移：比如第 3 行 `absolute_offset=58`，因为第 1 行 `plain line without keyword\n` 是 `27` 字节、第 2 行 `中文前缀alpha与beta并存\n` 是 `31` 字节，`27 + 31 = 58`。我实测把每个子匹配的 `absolute_offset + start` 拿去直接切源文件原始字节，结果与 `match` 字段解出来的字节 100% 相等。
- 因为是字节偏移，所以判断切片是否对齐最可靠的办法是：`line_bytes[start:end] == field_bytes(sm['match'])`（`line_bytes` 就是 `field_bytes(data['lines'])`）。下面的脚本对每一个 `submatch` 都做了这个断言，在本机全部 8 处 `alpha` 命中上全部通过。

列号（column）又是另一套计数。ripgrep 自己的 `rg --column` 输出的是 **1 起始的字节列号**，换算公式就是 `start + 1`。对比上面 `rg --column` 的真实输出和我们的 `start` 数据就能验证：

| 文件与行号 | 行前内容特点 | start 字节偏移 | start + 1 字节列号 | rg --column 输出列号 | 按 Unicode 字符数算的 1 起始字符列号 |
| --- | --- | --- | --- | --- | --- |
| `src/hello.txt` 第 2 行 | `中文前缀` 4 个汉字占 12 字节 | 12 | 13 | 13 | 5 |
| `src/hello.txt` 第 3 行 | `前缀中文字符` 6 个汉字占 18 字节 | 18 | 19 | 19 | 7 |
| `src/hello.txt` 第 4 行第 1 处 | 行首直接就是 `alpha` | 0 | 1 | 1 | 1 |
| `src/hello.txt` 第 4 行第 2 处 | `alpha` 5 字节加空格 1 字节加 `和` 3 字节加空格 1 字节 | 10 | 11 | 与第 1 处同条消息（`--column` 逐行只打首个命中列） | 6 |
| `src/hello.txt` 第 5 行 | `EMOJI` 5 字节加 emoji `🚀` 4 字节 | 9 | 10 | 10 | 7 |
| `src/hello.txt` 第 6 行 | 含中文、引号、制表符和路径文本共 48 字节前缀 | 48 | 49 | 49 | 按字符数小于 49 |

两个易错点在这张表里特别明显：第一，第 5 行 `EMOJI🚀alpha收尾` 里的 emoji `🚀` 在 UTF-8 里占 **4 个字节**，但在 Python `str` 里只是 **1 个 Unicode 码点**（`len('EMOJI🚀')` 是 `6` 而 UTF-8 字节长度是 `9`），所以按字符算是第 `7` 列（`6 + 1`），按字节算是第 `10` 列（`9 + 1`），差值正好 `3` 个字节。第二，第 4 行有两个 `alpha`，`submatches` 的 `start` 分别是 `0` 和 `10`（对应字节列 `1` 和 `11`），而普通 `rg --column` 输出默认一行只列一次（输出的是首个命中的列号 `1`）；用 `--json` 解析反而能把一行里的第 2、第 3 个命中都完整抓出来。

本文下面给的脚本主输出采用**与 `rg --column` 一致的 1 起始字节列号**（输出格式 `文件:行号:字节列号:匹配文本`），理由是非 UTF-8 行（如 GBK 编码行）里「一个汉字算几个显示宽度单位」本身就依赖编码解释，字节列永远精确定义无歧义，跟 `rg --column` 也能直接对上。如果你的下游明确要按 Unicode 码点计的字符列，且该行是合法 UTF-8，只需把脚本里 `byte_col = start + 1` 换成 `len(line_bytes[:start].decode('utf-8')) + 1` 即可（遇到非 UTF-8 行需要自行决定按哪种编码解码或退回字节列）。

## 完整 Python 解析脚本与原样运行结果

下面这个脚本完整覆盖了前面提到的全部协议要点。你可以把代码块原样保存为当前工作目录下的 `./extract_rg.py` 文件，然后通过 `python -X utf8 ./extract_rg.py 模式 [文件或目录...]` 调用（不传文件路径时默认传 `["."]` 搜当前目录，这样也避开了不带路径参数时 `rg` 转去搜标准输入的 stdin 启发式问题）。
```python
#!/usr/bin/env python3
import base64
import json
import subprocess
import sys


def field_bytes(obj):
    if "text" in obj:
        return obj["text"].encode("utf-8")
    return base64.b64decode(obj["bytes"])


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", newline="\n")
    pattern = sys.argv[1]
    paths = sys.argv[2:] or ["."]
    cmd = ["rg", "--json", "--", pattern] + paths
    proc = subprocess.run(cmd, capture_output=True)

    if proc.returncode >= 2:
        sys.stderr.write(proc.stderr.decode("utf-8", errors="backslashreplace"))
        return proc.returncode

    rows = 0
    stats = {}
    begin_files = 0
    for raw_line in proc.stdout.splitlines():
        if not raw_line.strip():
            continue
        msg = json.loads(raw_line.decode("utf-8"))
        mtype = msg.get("type")
        if mtype == "begin":
            begin_files += 1
        elif mtype == "match":
            data = msg["data"]
            path = field_bytes(data["path"]).decode("utf-8", errors="backslashreplace")
            line_bytes = field_bytes(data["lines"])
            line_no = data["line_number"]
            try:
                line_bytes.decode("utf-8")
                is_utf8 = True
            except UnicodeDecodeError:
                is_utf8 = False
            for sm in data["submatches"]:
                start, end = sm["start"], sm["end"]
                m_bytes = field_bytes(sm["match"])
                if line_bytes[start:end] != m_bytes:
                    raise ValueError("submatch offsets do not match line bytes")
                byte_col = start + 1
                match_text = m_bytes.decode("utf-8", errors="backslashreplace")
                print(f"{path}:{line_no}:{byte_col}:{match_text}")
                rows += 1
            if not is_utf8:
                print(f"# non-UTF-8 line_bytes={len(line_bytes)} bytes, using byte columns", file=sys.stderr)
        elif mtype == "summary":
            stats = msg["data"].get("stats", {})

    print(
        f"[summary] begin_files={begin_files} printed_submatches={rows} "
        f"stats_matched_lines={stats.get('matched_lines')} stats_matches={stats.get('matches')} "
        f"bytes_searched={stats.get('bytes_searched')}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
```

### 代码里几处设计选择的理由

- 为什么用 `subprocess.run` 而不是随手写 `Popen` 只循环读 `stdout`？在 Windows 上如果只用 `Popen(stdout=PIPE)` 而不及时消费 stderr，一旦目标目录里有报错文件导致 stderr 输出超过管道缓冲区（通常几十 KB），子进程会卡在写 stderr 上、父进程又卡在等 stdout 结束，形成经典管道死锁。`subprocess.run(capture_output=True)` 内部用高效的并发通信一次性收完两路字节流，对于结构化提取脚本来说简单可靠（如果是超大 GB 级结果流，再改成线程读 stderr 或 `communicate` 流式消费也不迟）。
- 为什么不用 `begin`/`end` 维护一个「当前文件名」变量？因为 `match` 消息的 `data` 里本身就自带了 `path`。直接读当前 `msg["data"]["path"]` 写起来更短，而且无论多线程并行输出、缓冲策略如何变化、文件之间事件如何交错，每条匹配都能拿到确定无疑的文件归属，不需要维护跨消息的易碎状态机。脚本里遇到不认识的类型（例如传了 `-C` 上下文参数时可能出现的 `context` 类型消息）只会跳过 `match` 之外的非统计处理，不会崩溃。
- 为什么 `text` 字段要先 `.encode("utf-8")` 再参与字节比较？因为 `start`/`end` 是字节坐标，UTF-8 编码后的字节长度和原始字节完全一致，统一转成 `bytes` 处理，`line_bytes[start:end]` 与 `match` 字节做相等断言在 `text` 和 `bytes` 两个分支下走的是同一套逻辑，行为统一。
- 为什么解码给人看的文本时用 `errors="backslashreplace"` 而不是常见的 `errors="replace"`？`replace` 遇到不可解码字节会悄悄塞入 Unicode 替换字符 U+FFFD（黑菱形问号框），在中文终端里只显示一个不起眼的问号框，后续用户或程序甚至不知道原文被替换过；`backslashreplace` 会把不可解码字节变成清晰可见的 ASCII 转义文本，例如前面 GBK 的 `0xB1 0xE0` 两个字节会显示为字面的 `\xb1\xe0`，既不抛异常也不会出现替换乱码符。
- 退出码处理策略（重要）：脚本先检查 `proc.returncode >= 2`——遇到路径不存在、权限错误或正则语法错误时，立即把 `rg` 的 stderr 原样写到 `sys.stderr`，并返回非零退出码 `2`，**不往 stdout 打印半截匹配结果**（这样管道下游读到空 stdout 加上非零退出码，立刻知道任务失败，不会把半截结果当完整结果继续处理）。当 `rg` 返回 `1`（正常无匹配）或 `0` 时，脚本都正常走完 JSON 解析并打印一行 `[summary]`，返回 `0`，把「管道执行成功但没搜到」与「搜索本身出错」清晰分开。如果你希望自己的脚本原封不动透传 `rg` 的三态退出码（让外层 shell 通过 `1` 判断无匹配），只需把 `main` 最后一行 `return 0` 改成 `return proc.returncode` 即可（因为 `proc.returncode` 为 `0` 或 `1` 时 JSON 都已正常解析完，`summary` 也已打印）。
- 为什么在脚本开头加 `sys.stdout.reconfigure(encoding="utf-8", newline="\n")`？Windows 中文系统的 Python 默认标准输出编码常常是 `cp936`（GBK），一旦匹配文本里有 GBK 控制台编不出来的字符就会抛 `UnicodeEncodeError`；而且 Python 在 Windows 上 `print` 默认把 `\n` 转成 `\r\n` 写到管道里，下游按行严格比对时容易混进 `\r`。强制 `utf-8` 和 `newline="\n"` 后，无论谁调用这个脚本，stdout 都是干净的 UTF-8 加 LF。

### 真实运行输出

在按上面测试文件构建脚本生成的临时目录里，把解析脚本保存为 `./extract_rg.py` 后，执行以下命令（下文返回码和 stdout 均来自本机真实运行）：

执行命令：
```bash
python -X utf8 ./extract_rg.py alpha src/hello.txt data/legacy_gbk.txt
```

返回码 `0`。

stdout 原样输出：
```text
data/legacy_gbk.txt:1:15:alpha
data/legacy_gbk.txt:2:12:alpha
src/hello.txt:2:13:alpha
src/hello.txt:3:19:alpha
src/hello.txt:4:1:alpha
src/hello.txt:4:11:alpha
src/hello.txt:5:10:alpha
src/hello.txt:6:49:alpha
[summary] begin_files=2 printed_submatches=8 stats_matched_lines=7 stats_matches=8 bytes_searched=242
```

stderr 原样输出：
```text
# non-UTF-8 line_bytes=24 bytes, using byte columns
```

注意看输出的 8 行匹配记录：第 4 行 `src/hello.txt` 输出了两条——`src/hello.txt:4:1:alpha` 和 `src/hello.txt:4:11:alpha`，正好对应那一行里的两个 `submatch`（字节偏移 `0` 和 `10` 分别加 `1` 得到列 `1` 和 `11`）。文件开头 `data/legacy_gbk.txt:1:15:alpha` 的字节列 `15` 也印证了前面算的 GBK 偏移 `start=14` 加 `1`。汇总行里 `printed_submatches=8` 与 `stats_matches=8` 一致，`stats_matched_lines=7` 是命中行数。同时该次运行的 stderr 里有一行脚本自己打印的提示 `# non-UTF-8 line_bytes=24 bytes, using byte columns`（提示我们第 1 行 `legacy_gbk.txt` 的非 UTF-8 行字节长度是 24），正常程序只消费 stdout 时这行提示完全不影响解析；不想要这行 stderr 提示的话删掉脚本里 `if not is_utf8:` 下那一行 `print(..., file=sys.stderr)` 即可。

再验证 `match` 字段走 `bytes` 分支的情况，运行模式 `(?-u)\xB1\xE0` 匹配 `gbk_match.txt` 里的 GBK 字节（注意 Bash 里用单引号包住模式防止反斜杠和字符被改写）：

执行命令：
```bash
python -X utf8 ./extract_rg.py '(?-u)\xB1\xE0' gbk_match.txt
```

返回码 `0`。

stdout 原样输出：
```text
gbk_match.txt:1:9:\xb1\xe0
[summary] begin_files=1 printed_submatches=1 stats_matched_lines=1 stats_matches=1 bytes_searched=26
```

stderr 原样输出：
```text
# non-UTF-8 line_bytes=26 bytes, using byte columns
```

返回码 `0`，stdout 第二行匹配内容是 `gbk_match.txt:1:9:\xb1\xe0`——前缀 `prefix: ` 为 8 字节所以字节列 `start(8) + 1 = 9`，非 UTF-8 的匹配字节被 `backslashreplace` 清晰显示成了 ASCII 转义 `\xb1\xe0`，脚本对 `line_bytes[8:10] == m_bytes` 的内部断言也顺利通过。`--json` 协议里三种文本字段的 `text`/`bytes` 分支到这里就全部在真实数据上跑通了。

## 三态退出码实测：0 有匹配、1 无匹配、2 真错误

`rg` 的退出码设计直接借鉴了传统 `grep` 并明确区分了三态：`0` 表示至少有一处匹配且未发生错误；`1` 表示**没有匹配到内容**（这是正常业务结果，不是程序崩溃或参数错误）；`2` 表示发生了**真实错误**（比如正则语法写错、搜索的文件路径不存在、权限拒绝、PCRE2 匹配超限等）。

很多 shell 用户习惯写 `rg pattern dir || echo "没找到"`，这在三态语义下是个严重逻辑漏洞：因为 `||` 只判断「退出码非零」，当 `dir` 根本不存在（退出码 `2`）或者正则写错（退出码 `2`）时，它照样打印「没找到」，把真实的错误悄无声息地吞掉了。反过来，看到 `summary` 或匹配输出也不能断定没出错——下面这张本机实测矩阵说明了一切：

| 场景说明 | 是否加 `--json` | 退出码 | stdout 字节数 | stderr 非空 | `--json` 消息类型序列或说明 |
| --- | --- | --- | --- | --- | --- |
| 正常有匹配（`alpha` 搜 `src/hello.txt`） | 否 | 0 | 169 | 否 | 普通文本 5 行命中内容 |
| 正常无匹配（不存在的词搜现有文件） | 否 | 1 | 0 | 否 | stdout 与 stderr 都为空 |
| 目标路径不存在（`does_not_exist.txt`） | 否 | 2 | 0 | 是 | 报错 `IO error ... os error 2` |
| 混合现有文件与不存在路径 | 否 | 2 | 239 | 是 | stdout 仍有现有文件 5 行匹配，但整体报错 |
| 正则语法非法（模式为未闭合的 `[`） | 否 | 2 | 0 | 是 | `regex parse error ... unclosed character class` |
| 正常有匹配 | 是 | 0 | 1686 | 否 | `begin`、5 条 `match`、`end`、`summary` |
| 正常无匹配 | 是 | 1 | 262 | 否 | 仅 1 条 `summary`，其中 `matches=0` |
| 目标路径不存在 | 是 | 2 | 256 | 是 | stdout 仍有 1 条 `summary`，stderr 报 IO error |
| 混合现有文件与不存在路径 | 是 | 2 | 1685 | 是 | stdout 仍有完整 `begin`、5 条 `match`、`end`、`summary` |

看表里最后两行和「混合现有文件与不存在路径」这几行，能纠正两个非常危险的想当然：

1. `--json` 模式下退出码为 `1`（无匹配）时，stdout **不是空的**——它会输出恰好一行 `summary` JSON（实测长度 `262` 字节），`data.stats` 里 `matched_lines=0`、`matches=0`、`searches=1`、`searches_with_match=0`、`bytes_searched=196`。如果你的脚本写了「stdout 非空就是有结果」，光凭这一点判断就会把 `summary` 当成匹配数据（不过用 `json.loads` 判断 `type == "match"` 自然不会出错）。同时无匹配时连 `begin` 和 `end` 都没有，因为没有任何文件发生过实际命中处理。
2. 退出码为 `2`（真实错误）时，stdout **照样可以有 JSON 消息甚至完整匹配内容**！看「目标路径不存在（加 `--json`）」：退出码是 `2`，stdout 却有 `256` 字节，内容里包含一条 `summary`（`matches=0`、`searches=0`），stderr 报 `IO error ... (os error 2)`。再看混合路径场景：把存在的 `src/hello.txt` 和不存在的 `does_not_exist.txt` 一起传给 `rg --json alpha src/hello.txt does_not_exist.txt`，`rg` 一边正常搜完了 `src/hello.txt` 并往 stdout 发了完整的 `begin`、5 条 `match`、`end`、`summary`（`summary` 里的 `stats.matches` 明明显示为 `6`），一边把 `does_not_exist.txt` 的错误写到 stderr，最后进程退出码报 **`2`**。也就是说，**如果你只看 stdout 里的 JSON 匹配行或 `summary` 统计数字而忽略进程退出码和 stderr，就会把一次「部分路径搜索失败」的任务误判为全部成功**。

再贴几条普通模式下的 stderr 原文（在临时目录里以相对路径运行，所以不含绝对临时路径）。无效正则 `rg '[' src/hello.txt` 退出码为 `2`，stderr 全文如下：
```text
rg: regex parse error:
    (?:[)
       ^
error: unclosed character class
```

只有路径不存在时 `rg alpha does_not_exist.txt` 的 stderr 是一行文件系统错误（Windows 中文系统消息）：
```text
rg: does_not_exist.txt: IO error for operation on does_not_exist.txt: 系统找不到指定的文件。 (os error 2)
```

而正常无匹配 `rg zzz_no_such_token src/hello.txt` 的 stdout 和 stderr **双双为空**，只有退出码是干净的 `1`。

对照上面 `extract_rg.py` 脚本在这几种输入下的实测表现：传入无匹配模式时 `rg` 退出码 `1`，脚本正常输出 `[summary] begin_files=0 printed_submatches=0 stats_matched_lines=0 stats_matches=0 bytes_searched=196` 并以退出码 `0` 结束；传入不存在的路径时脚本退出码为 `2`，stdout 为空字符串，stderr 输出那行 `IO error` 错误；即使同时传入有效的 `src/hello.txt` 和不存在的 `does_not_exist.txt`，脚本也返回 `2` 且 stdout 保持为空，不会把半截结果交给下游。

### 在 Bash 与 PowerShell 里正确区分三态

在 Bash 里检查原生命令退出码要用 `$?` 或 `set -e` 配合显式条件，绝不能只写 `if rg ...; then` 把非零一概当真（Bash 的 `if` 同样只把 `0` 当真、`1` 和 `2` 都当假）。下面这段 bash 函数就是按 `0`、`1`、其他三分支判断的，本机在 Git Bash 中原样执行通过：
```bash
check_one() {
  rg -q -e "$1" "$2" 2>/dev/null
  rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s => MATCH (%d)\n' "$2" "$rc"
  elif [ "$rc" -eq 1 ]; then
    printf '%s => NO MATCH (%d)\n' "$2" "$rc"
  else
    printf '%s => ERROR (%d)\n' "$2" "$rc"
  fi
}
check_one 'alpha' 'src/hello.txt'
check_one 'zzz_no_such_token' 'src/hello.txt'
check_one 'alpha' 'missing_no_file.txt'
```

真实运行 stdout 如下（准备文件为 `src/hello.txt`，其中 `zzz_no_such_token` 模式搜现有文件触发退出码 `1`，`missing_no_file.txt` 是不存在的路径触发退出码 `2`）：
```text
src/hello.txt => MATCH (0)
src/hello.txt => NO MATCH (1)
missing_no_file.txt => ERROR (2)
```

可以看到 `check_one` 的三次调用分别落进了 `MATCH (0)`、`NO MATCH (1)` 和 `ERROR (2)` 三条分支，无匹配与真实错误被干净地区分开。脚本里用 `-e "$1"` 把第一个参数显式作为搜索模式传入（避免模式以 `-` 开头被当成命令行选项），`2>/dev/null` 把 stderr 吞掉避免干扰 stdout 摘要输出；真实排错脚本里你也可以把 stderr 转发出来，方便用户看到具体是哪个路径出错。写生产脚本时建议把第三个错误分支的退出码原样向上传递，让 CI 任务在参数或路径出错时直接失败变红，而不是误报「测试无匹配通过」。

在 Windows PowerShell 里则是看自动变量 `$LASTEXITCODE`（它保存最后一个运行的原生可执行程序的退出码）。本机实测在包含一行 `hello alpha` 的 `a.txt` 当前目录下用 `powershell.exe -NoProfile -Command` 运行下面这段（`2>$null` 把 stderr 错误流丢弃以免混进标准输出观察，`Out-Null` 把 stdout 对象吞掉）：
```powershell
rg alpha a.txt | Out-Null; "match_rc=$LASTEXITCODE"
rg nomatch_xyz a.txt | Out-Null; "nomatch_rc=$LASTEXITCODE"
rg alpha missing_xyz.txt 2>$null | Out-Null; "missing_rc=$LASTEXITCODE"
```

真实标准输出为：
```text
match_rc=0
nomatch_rc=1
missing_rc=2
```

三个值依次是 `0`、`1`、`2`，与 Python `subprocess` 拿到的 `returncode` 完全一致。注意在 PowerShell 脚本里调用外部程序后应立即读取 `$LASTEXITCODE`，不要先运行别的原生命令把它覆盖掉；也不要和 PowerShell 自身的 `$?` 变量混淆——`$?` 只表示上一条命令是否逻辑成功（True/False），无法区分退出码 `1` 的无匹配和退出码 `2` 的异常。

## 边界条件与排错清单

- `submatches` 的 `start`/`end` 是相对 `lines` 的字节偏移，`absolute_offset` 是该行在文件中的起始字节偏移；`start + 1` 算出来的是与 `rg --column` 一致的 1 起始字节列号，不等于汉字或 emoji 场景下的「第几个字符」列号。混用两套列号前先想清楚下游按什么口径消费。
- `path`、`lines`、`match` 三种字段各自独立可能是 `{"text": ...}` 或 `{"bytes": ...}`：同一文件不同行可能不同分支，同一行里 `lines` 是 `bytes` 时 `match` 仍可能是 `text`。永远逐字段判断并调用 `base64.b64decode` 处理 `bytes`，stdout 整体可放心按 UTF-8 解码。
- 统计口径要分清：`match` 消息按「命中行」发送，一行多处命中放在 `submatches` 数组里；`stats.matched_lines` 是命中行数、`stats.matches` 是匹配次数（等于各消息子匹配数之和）。提取所有命中点请遍历 `submatches`，别只数 `match` 消息条数。
- 永远同时检查进程退出码和 stderr：退出码 `1` 是无匹配（`--json` 仍有一条 `matches=0` 的 `summary`），退出码 `2` 是真实错误（即便 stdout 里有 `summary` 甚至部分文件的 `match` 内容）。不要用 `|| echo "没找到"` 吞掉 `2`，也不要只凭 `summary` 存在就断定搜索成功。
