---
title: 'curl 发送 JSON POST 请求的正确姿势与常见坑'
slug: curl-post-json-body
summary: 'curl -X POST 加 Content-Type 头传 JSON 数据，附 Windows 引号避坑。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['curl', 'json', 'http']
---

用命令行调后端 API 时，十个人里有八个都写过这样「看起来对」的命令：

```bash
curl -X POST http://localhost:3000/api -d '{"name":"test"}'
```

结果后端报 `415 Unsupported Media Type`（不支持的内容类型）或者把 body 当成表单字段解析成空的。因为 **`curl -d`（`--data`）默认发送的 `Content-Type` 是 `application/x-www-form-urlencoded`**，并不是 JSON！服务器框架看到表单类型就不会去按 JSON 解析请求体。

## 正确的三要素

用 curl 发送 JSON 请求，标准三件套缺一不可：

```bash
curl -X POST \
  -H "Content-Type: application/json" \
  --data '{"name":"devtips","count":3}' \
  http://127.0.0.1:3000/echo
```

1. `-X POST`（`--request POST`）：指定 HTTP 方法为 `POST`（不带 `-d` 默认是 GET，带了 `-d` 默认也是 POST，显式写上更清晰）。
2. `-H "Content-Type: application/json"`：**必须手动加上**，覆盖 `-d` 默认的表单类型。
3. `--data`（可简写为 `-d`）：发送请求体字符串（原样发送，不会转码或格式化）。

## 实测记录：服务端回显收到的请求方法和 JSON 类型

用 `curl.exe`（在 PowerShell 里显式加 `.exe` 后缀，避开 PowerShell 内置的 `curl` 别名指向 `Invoke-WebRequest` 的坑）向本地回显服务发送一个带 JSON 的请求体，服务端把收到的 `method` 和解析后的 `body` 原样返回。

```bash
curl.exe -X POST -H "Content-Type: application/json" --data '{"name":"devtips","count":3}' http://127.0.0.1:1929/items
```

```text
{"method":"POST","body":{"name":"devtips","count":3}}
```

![curl 发送 JSON POST 请求的正确姿势与常见坑 终端实测输出截图](/images/curl-post-json-body-output.png)

服务端回显 `{"method":"POST","body":{"name":"devtips","count":3}}` 说明：

- 请求方法正确是 `POST`；
- `body` 被服务端按 JSON 解析成了对象，其中 `"count":3` 是**数字**而不是带引号的字符串——这正得益于显式指定了 `-H "Content-Type: application/json"`。如果只写 `-d '{"name":"devtips","count":3}'` 不加请求头，curl 默认会发 `application/x-www-form-urlencoded` 头，后端很容易把 body 当表单解析导致字段为空或报 415 错误。

跨终端发 JSON 的稳妥做法：

| 运行环境 | 推荐写法 | 原因 |
|---|---|---|
| Git Bash / macOS / Linux | `--data '{"a":1}'`（外层单引号，内层双引号） | 无需转义，原样传递 |
| PowerShell | 用 `curl.exe` 并把 JSON 写入文件，传 `--data-binary "@body.json"` | 绕开 PS 5.1 / PS 7 向原生 exe 传参时剥双引号的差异，且 `--data-binary` 不会删掉文件换行符 |
| Windows CMD | `curl.exe -d "{\"a\":1}"`（或同样写文件 `--data-binary "@body.json"`） | CMD 不支持单引号作字符串定界符 |

排查接口报错（400/422/500）时，配合加 `-i`（看响应头和错误消息）或 `-f`（HTTP 错误返回非零退出码），定位会比只看一句 `curl: (22)` 快得多。

## 不同终端下最不容易出错的 JSON 写法

JSON 本身就是靠双引号 `"` 包字符串的，把它塞进命令行里，各种终端的引号规则让人头大。按终端选对姿势：

### 1. Git Bash / Linux bash / macOS zsh（最省事）

外层用**单引号**，JSON 内部用双引号，原样敲不用任何转义：

```bash
curl -sS -X POST -H "Content-Type: application/json" \
  --data '{"title":"hello world","nested":{"ok":true}}' \
  http://localhost:8080/api
```

### 2. PowerShell（避免两个天坑）

PowerShell 有两个专属的坑：

- **PowerShell 5.1 里的 `curl` 别名指向 `Invoke-WebRequest`**：它不是真正的 curl！参数 `-H`、`-d`、`--data` 语法全都不通用！解决办法：**在 Windows 上永远明确敲 `curl.exe`**（Windows 10/11 系统目录里自带真正的 curl.exe），敲全 `curl.exe` 就绝不会走到 PowerShell 的 cmdlet 别名。
- **双引号转义**：在 PowerShell 里直接写 `curl.exe -d '{"a":1}'`（外层单引号、内层双引号）传给 curl.exe 时，PowerShell 5.1 和早期 7.x 在把参数传给原生 .exe 时会把双引号剥掉变成 `{a:1}`，服务器收到的就是非法 JSON！
  - **最稳妥、100% 不受引号问题折磨的方案：把 JSON 存成文件，用 `--data @文件名` 发送！**

```powershell
# 把 JSON 写入文件（推荐 UTF-8 无 BOM 编码），然后用 @ 引用文件发送
$body = @{ name = 'devtips'; count = 3; tags = @('a', 'b') } | ConvertTo-Json -Compress
$body | Out-File -Encoding utf8 body.json

curl.exe -sS -X POST -H "Content-Type: application/json" --data "@body.json" http://localhost:3000/echo
```

### 3. 用 `--data-binary` 代替 `--data` 处理特殊请求体

普通 `--data`（`-d`）在读取文件时**会剥掉换行符 `\n` 和回车符 `\r`**（curl 设计它是为了方便读表单文件），如果你想把多行 JSON 文件原封不动按字节发送（有些签名算法或严格服务器对字节流敏感），改用 **`--data-binary @body.json`** 一字不差地原样发送文件字节。

## 其他实用参数

- **带 Bearer Token 鉴权**：`-H "Authorization: Bearer 你的token"`（Token 是敏感信息，在共享电脑上用完记得清理 shell 历史，或写进环境变量 `-H "Authorization: Bearer $env:TOKEN"`）。
- **超时控制**：调试本地接口卡住时不要干等，加 `--max-time 10`（最多 10 秒没结果自动放弃）。
- **只想看返回的 HTTP 状态码**：加上 `-w "\nHTTP %{http_code}\n"`，在响应体末尾多打一行状态码，一眼看出到底是 `200 OK` 还是 `400 Bad Request` 或 `500 Internal Server Error`（curl 收到 HTTP 4xx/5xx 时**默认退出码依然是 0**！要让它在 HTTP >= 400 时返回非零退出码，需加 `-f` / `--fail` 或 `--fail-with-body`——后者既返回非零退出码又保留错误响应体，排查接口错误时非常好用）。

## 常见报错与排查对照

curl 发 JSON 在 Windows 上失败，十有八九是「shell 先吃掉了引号」「Content-Type 不对」或「`@` 被当成文件名去读」，下面按真实报错对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| curl: (26) Failed to open ...（老版本提示 Failed to open/read local data from file/application），退出码 26 | 你写的 --data "@..." 以 @ 开头，curl 把后面内容当成文件路径去读，而那个文件并不存在；或者 @文件路径 写错 | 文件路径写对并确认存在；如果业务数据本身以 @ 开头（如 @提及、邮箱前缀），改用 --data-raw 强制按字面字符串发送 |
| 服务端报 Content-Type must be application/json（HTTP 415），但你明明加了 -d | curl 的 -d/--data 默认自动附带 Content-Type: application/x-www-form-urlencoded，只写 -d 不加 -H 时后端按表单解析 JSON 失败 | 始终显式加 -H "Content-Type: application/json" 配合 --data-binary 发送 JSON |
| 在 CMD 或 PowerShell 里内联 -d '{"a":1}' 结果服务端收到的 JSON 少了双引号或解析报错 | CMD 不支持单引号包字符串（单引号被当普通字符传给 curl，curl 又处理掉部分引号）；PowerShell 对嵌套引号的剥离规则也与 bash 不同 | Windows CMD 用外层双引号并转义内部双引号（"{\"a\":1}"）最稳；跨平台最省心是写 UTF-8 文件用 --data-binary "@body.json" |
| 用 --data @file.json 发包含换行符的模板文本（如 shell 脚本、YAML、多行字符串）后服务端收到全拼在一行 | --data / -d 读取文件时会剥离所有换行符 \n 与回车符 \r（这是 libcurl 历史设计：模拟 HTML 表单提交） | 只要文件内容必须逐字节原样保留（包括换行和缩进），一律用 --data-binary @file 代替 --data @file |
| 发中文 JSON 后服务端收到乱码（UTF-8 字节被按 Latin1/GBK 解码） | 保存 body.json 时用了带 BOM 的编码或本地默认 ANSI/GBK 编码，而后端强制按 UTF-8 解析 | 用 UTF-8 无 BOM 编码写文件（Python json.dumps(..., ensure_ascii=False).encode("utf-8")），并在 Content-Type 加 charset=utf-8 |

## 进阶实战：逐字节对比 --data 与 --data-binary、--data-raw 与 --data-urlencode

「看着都是发 body 数据，参数只差一个词」最容易在联调时埋雷。下面脚本让本地接收端返回精确的 `byteLen`、`rawText` 与解析后的 `json`，实测四组对比：多行文件用 `--data` 还是 `--data-binary`、不存在的 `@` 文件报什么退出码、`--data-raw` 怎么保护字面 `@`、以及 `-G --data-urlencode` 到底怎么编码空格和特殊字符。

```python
import json
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        result = {
            "method": self.command,
            "contentType": self.headers.get("Content-Type"),
            "byteLen": len(body),
            "rawText": body.decode("utf-8", "replace"),
        }
        try:
            result["json"] = json.loads(body.decode("utf-8"))
        except Exception:
            result["json"] = None
        out = json.dumps(result, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def do_GET(self):
        self.do_POST()

    def log_message(self, fmt, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), H)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
base = f"http://127.0.0.1:{server.server_address[1]}"

try:
    def post(args):
        r = subprocess.run(["curl", "-sS", "--noproxy", "*", *args], capture_output=True, text=True, encoding="utf-8")
        data = json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None
        return r.returncode, data, r.stderr.strip()

    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        pretty = td / "pretty.json"
        pretty.write_bytes('{\n  "name": "中文测试",\n  "items": [1, 2]\n}\n'.encode("utf-8"))

        rc, d1, _ = post(["-H", "Content-Type: application/json", "--data-binary", f"@{pretty}", f"{base}/echo"])
        print(f"data_binary_file: exit={rc} byteLen={d1['byteLen']} has_newline={chr(10) in d1['rawText']} name={d1['json']['name']}")
        assert rc == 0 and "\n" in d1["rawText"] and d1["json"]["name"] == "中文测试"

        rc, d2, _ = post(["-H", "Content-Type: application/json", "--data", f"@{pretty}", f"{base}/echo"])
        print(f"data_strips_crlf: exit={rc} byteLen={d2['byteLen']} has_newline={chr(10) in d2['rawText']} json_ok={d2['json'] is not None}")
        assert rc == 0 and chr(10) not in d2["rawText"] and d2["byteLen"] < d1["byteLen"]

        txt = td / "lines.txt"
        txt.write_bytes(b"line1\nline2\nline3")
        _, d3, _ = post(["--data", f"@{txt}", f"{base}/echo"])
        _, d4, _ = post(["--data-binary", f"@{txt}", f"{base}/echo"])
        print(f"plain_text_newlines: data=[{d3['rawText']}] data_binary=[{d4['rawText'].replace(chr(10), '\\n')}]")
        assert d3["rawText"] == "line1line2line3" and d4["rawText"] == "line1\nline2\nline3"

    rc_miss, d_miss, err_miss = post(["--data", "@definitely_missing_file_12345.txt", f"{base}/echo"])
    print(f"at_missing_file: exit={rc_miss} server_got_request={d_miss is not None} err=[{err_miss.splitlines()[0] if err_miss else ''}]")
    assert rc_miss == 26 and d_miss is None

    rc_raw, d_raw, _ = post(["--data-raw", "@literal-value-not-a-file", f"{base}/echo"])
    print(f"data_raw_literal_at: exit={rc_raw} rawText=[{d_raw['rawText']}]")
    assert rc_raw == 0 and d_raw["rawText"] == "@literal-value-not-a-file"

    rc_url, d_url, _ = post([
        "-G", "--data-urlencode", "q=a b&c=d", "--data-urlencode", "lang=中文", f"{base}/search"
    ])
    print(f"get_urlencode: exit={rc_url} method={d_url['method']} contentType={d_url['contentType']} byteLen={d_url['byteLen']}")
    v = subprocess.run(["curl", "-sS", "--noproxy", "*", "-v", "-G", "--data-urlencode", "q=a b&c=d", f"{base}/search"], capture_output=True, text=True, encoding="utf-8")
    req_line = [l for l in v.stderr.splitlines() if l.startswith("> GET")]
    print("verbose_request_line=", req_line[0] if req_line else "not-found")
    assert rc_url == 0 and d_url["method"] == "GET" and any("q=a+b%26c%3Dd" in l for l in req_line)

    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
```

在干净的临时沙盒环境（curl 8.23.0 (Windows) + Python 3.13 本地回环接收端（精确到字节长度与原始文本比对））中跑完这段脚本后返回码为 0，控制台输出逐行如下：

```text
data_binary_file: exit=0 byteLen=48 has_newline=True name=中文测试
data_strips_crlf: exit=0 byteLen=44 has_newline=False json_ok=True
plain_text_newlines: data=[line1line2line3] data_binary=[line1\nline2\nline3]
at_missing_file: exit=26 server_got_request=False err=[curl: Failed to open definitely_missing_file_12345.txt]
data_raw_literal_at: exit=0 rawText=[@literal-value-not-a-file]
get_urlencode: exit=0 method=GET contentType=None byteLen=0
verbose_request_line= > GET /search?q=a+b%26c%3Dd HTTP/1.1
ALL_ASSERTIONS_PASSED
```

每组数字都很说明问题：同一个带缩进换行的中文 JSON 文件（原始 48 字节），`--data-binary` 原样发出 48 字节且服务端完整解析出中文名 `"中文测试"`；换用 `--data` 后变成了 44 字节（恰好少了 4 个换行符），虽然这个 JSON 少了换行语法上仍合法，但如果换行在字符串值里或它是 NDJSON/YAML 就直接出事了——普通文本文件实测 `--data` 把 `line1\nline2\nline3` 拼成了 `line1line2line3`。第二，`--data "@不存在的文件"` 确实没发出任何请求（`server_got_request=False`）就以退出码 26 失败，而 `--data-raw "@literal-value-not-a-file"` 把 `@` 当普通字符完整送达。第三，`-G --data-urlencode` 的请求行实测是 `> GET /search?q=a+b%26c%3Dd HTTP/1.1`——注意 curl 把空格编码成了 `+`（表单编码惯例），而不是前端 `encodeURIComponent` 常用的 `%20`，同时 `&` 和 `=` 分别变成了 `%26` 和 `%3D`；如果后端严格按 `%20` 解码（少见但要留意），就要清楚这个差异。

## 实战中的取舍与相邻方案

发 JSON 请求最稳的原则是「让数据尽量来自文件或标准输入，少让 shell 插手字符串转义」。

- 跨 Windows CMD、PowerShell、Git Bash 写脚本：把 JSON 用 UTF-8 无 BOM 写进临时文件再 `--data-binary @file`，彻底避开三套引号规则差异。
- JSON 字符串值里包含换行、NDJSON 或 YAML 等格式：`--data-binary` 是底线，普通 `--data` 会把文件换行剥掉直接改变语义。
- 只是几行简单英文 ASCII 数据在 Linux/Mac 终端调试：单引号 `--data '{"k":"v"}'` 加 `-H 'Content-Type: application/json'` 最直观。
- 参数里含大量中文表单字段需要 URL 编码：用 `--data-urlencode` 处理字段值，但记住空格会编成 `+`，对接只认 `%20` 的接口需先确认编码要求。
