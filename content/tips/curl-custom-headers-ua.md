---
title: 'curl 自定义请求头与 User-Agent：-H 和 -A 服务端回显验证'
slug: curl-custom-headers-ua
summary: 'curl -A 改 User-Agent、-H 加自定义头，用本地回显服务验证服务端实际收到值。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['curl', 'http']
---
调接口联调时经常碰到服务端要求「必须带特定的 `User-Agent` 或 `X-Api-Key` 请求头才放行」，或者对方做了简单防盗链检查 `Referer` / `User-Agent`。用 curl 发请求时默认只带 `User-Agent: curl/8.x` 和一个 `Accept: */*`，被对方服务端拦下返回 403，还以为是接口地址写错了。

用 `-A` 改 User-Agent、`-H`（`--header`）添加自定义请求头就能精确控制发出去的每一个头字段。

## 两个核心参数的区别与联系

- **`-A "字符串"`（`--user-agent`）**：专门修改 `User-Agent` 头（语义更直观的快捷参数）。
- **`-H "头名: 值"`（`--header`）**：通用请求头参数，可以写多个 `-H` 一次加多个头；其实写 `-H "User-Agent: ..."` 和 `-A "..."` 效果完全等价。

## 本机实测：看服务端到底收到了什么

为了不靠猜，我们在本机起了一个 HTTP 服务，**把客户端发来的 `User-Agent` 和自定义头原样放进 JSON 里回显返回**。

分别发两次请求：第一次不加任何自定义参数（看 curl 默认带什么），第二次加上 `-A` 和两个自定义头 `-H`，看服务端返回的回显：

```bash
curl http://127.0.0.1:7027/check   # 不加任何自定义头
```

```text
{"userAgent":"curl/8.23.0","apiKey":null,"traceId":null}
```

```bash
curl -A "MyAppBot/2.1" -H "X-Api-Key: demo-key-123" -H "X-Trace-Id: trace-8899" http://127.0.0.1:7027/check
```

```text
{"userAgent":"MyAppBot/2.1","apiKey":"demo-key-123","traceId":"trace-8899"}
```

![curl 自定义请求头与 User-Agent：-H 和 -A 服务端回显验证 终端实测输出截图](/images/curl-custom-headers-ua-output.png)

## 两次回显对比表

| 请求方式 | 服务端收到的 `userAgent` | 服务端收到的 `apiKey` | 服务端收到的 `traceId` |
|---|---|---|---|
| 不加参数默认请求 | `"curl/8.23.0"` | `null`（没收到） | `null`（没收到） |
| 加 `-A` 与两个 `-H` | `"MyAppBot/2.1"` | `"demo-key-123"` | `"trace-8899"` |

可以看到 `-A` 成功把默认的 `curl/8.23.0` 替换成了我们指定的 `"MyAppBot/2.1"`，两个 `-H` 分别添加的自定义头 `X-Api-Key` 和 `X-Trace-Id` 也准确到达了服务端，而且 HTTP 头名称在传输中被规范成了小写属性键返回（HTTP 头本身大小写不敏感，后端框架通常自动做小写归一化处理）。

## 进阶常用技巧

### 1. 怎么「删掉」curl 默认自带的某个请求头？

curl 默认还会带一个 `Accept: */*` 请求头。有些老接口服务端对 `Accept` 头有严格要求，收到 `*/*` 反而报错，想把这个默认头**去掉不传**，写法是**只写头名加冒号、冒号后留空**：`-H "Accept:"`。注意这跟传空字符串 `-H "Accept;"` 或 `-H "Accept: "` 的区别：

- `-H "Header:"`（冒号后完全空）：告诉 curl **删除这个默认头，请求里完全不带它**；
- 用分号替代冒号（如 `-H "Header;"`）：curl 会**发送一个值为空字符串的头字段**，而不是删除该头。

很多对接第三方网关时「对方说收到的自定义头里多了一个空 header」的问题，就是这两种语法用混了导致的。

### 2. 从文件批量读取请求头 `-H @文件名` 或配置文件 `-K`

当要测的自定义头特别多（比如十几个鉴权/签名头）时，全部堆在一行命令里没法看。可以把它们一行一个写进配置文件（例如 `headers.cfg` 里每行写 `header = "X-Custom: value"`），然后用 `curl -K headers.cfg <url>` 加载；或者把请求头一行一个放进文本文件用 `curl -H @headers.txt`（把文件每行作为一个请求头发送）读取，适合脚本管理固定头列表。

### 3. 在 PowerShell 里传带冒号和空格的 `-H` 参数

Windows 用户注意：PowerShell 里写参数值时如果包含空格（比如 `"User-Agent: My App"`），**一定要用引号把整个 `"头名: 值"` 包起来**作为单个参数传，否则 PowerShell 会把它拆成两个独立 token（`User-Agent:` 和 `My` 变成下一个位置参数），导致 curl 报参数过多或格式错误。另外再次提醒在 PowerShell 里写 `curl.exe` 避免别名干扰。

### 4. 查看响应头里的 Cookie 并带给下一次请求

调接口登录态联调常一起用的组合是 `-c`（保存 Cookie 到文件）和 `-b`（读取 Cookie 文件发送）：

```bash
# 第一次请求把服务端返回的 Set-Cookie 存到 cookies.txt
curl.exe -c cookies.txt https://example.com/login
# 第二次请求自动带上 cookies.txt 里的 Cookie 并顺便看响应头 -i
curl.exe -b cookies.txt -i https://example.com/profile
```

这比每次手动复制一大串 `Set-Cookie` 字符串再贴到 `-H "Cookie: ..."` 里省事得多（当然自定义少量 Cookie 直接 `-H "Cookie: session=abc123"` 或 `-b "session=abc123"` 直接传字符串也可以）。

## 常见报错与排查对照

自定义请求头最常见的争议是「我明明加了，服务端怎么说没收到/收到了两个」——几乎都是同名头合并、PowerShell 引号转义或请求被重定向转发导致的：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 加了两个同名 -H "X-Tag: ..." 后服务端只显示其中一个（以为被覆盖了） | 不少 HTTP 框架的 headers.get("X-Tag") 只返回第一个或合并后的字符串，掩盖了实际发送了多个同名头的事实 | 确认重复头是否允许：调试时看服务端原始请求头列表（get_all / raw headers），或 curl -v 看 > 开头的发送行 |
| 从 headers.txt 用 -H @文件 读取时，注释行或空行被当成请求头发了出去 | 旧版本 curl 或特殊格式文件对注释/空行处理不一致（CRLF 行尾残留的 \r 也可能混进头值末尾！） | 确保 headers.txt 是 LF 换行 UTF-8 编码；实测 curl 8.23 会忽略 # 注释与空行，但仍建议先 cat 检查文件内容并清理 \r |
| 在 Windows PowerShell 5.1 里执行 curl 报 "无法绑定参数 Headers" 或参数被拆碎 | PowerShell 里的 curl 是 Invoke-WebRequest 的别名（不是 curl.exe），参数体系完全不同；且 PS 对双引号转义方式与 CMD 不同 | 显式写 curl.exe 调用真正的 curl；传 JSON/特殊头参数外层用双引号、内部双引号用 \" 或在 PS 7 用单引号，复杂请求改用 -H @file |
| 设置了请求头后经过 301/302 跳转，自定义头丢失了（或担心泄露到了别的域名） | curl -L 跨主机重定向时默认会丢弃 Authorization 等敏感头，普通自定义头一般保留；若 -H 写在 --next 之后则只对后一组 URL 生效 | 跨域跳转鉴权不要依赖自定义头盲传；分段测试每个请求时用 --next 明确分隔多组独立 curl 参数 |
| 改了 -A 浏览器 UA 后被网站直接拒绝（403）或返回验证页 | 服务端风控会同时校验 UA、TLS 指纹（JA3/JA4）、HTTP/2 指纹、Cookie 与 Referer，Schannel 的 TLS 指纹和浏览器完全不同 | 不要把改 UA 当成反爬绕过工具；自建接口调试优先联系后端把测试 UA 加白名单，或直接用后端提供的 mock/token |

## 进阶实战：验证请求头删除语法、重复头、@文件与 -K 配置文件

正文已经演示了基础 `-H` 与 `-A`，这里用本地回显服务把四个更容易踩坑的细节一次验清：`-H "Name:"`（冒号删除头）和 `-H "Name;"`（分号发送空值头）的区别、多个同名头如何同时存在、`-H @文件` 对注释与空行的处理，以及 `-K` 配置文件传 URL 和请求头。

```python
import json
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class EchoHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = {
            "path": self.path,
            "userAgent": self.headers.get("User-Agent"),
            "accept": self.headers.get("Accept"),
            "xTagAll": self.headers.get_all("X-Tag") or [],
            "xCustom": self.headers.get_all("X-Custom") or [],
            "acceptLang": self.headers.get("Accept-Language"),
        }
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), EchoHandler)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
port = server.server_address[1]
url = f"http://127.0.0.1:{port}/echo"

try:
    def run_curl(args):
        r = subprocess.run(["curl", "-sS", "--noproxy", "*", "-w", "\n__HTTP__%{http_code}", *args], capture_output=True, text=True, encoding="utf-8")
        out = r.stdout
        body_text, _, meta = out.rpartition("\n__HTTP__")
        data = json.loads(body_text) if r.returncode == 0 and meta.strip() == "200" else None
        return r.returncode, meta.strip(), data, r.stderr.strip()

    print(f"curl_bin_version={subprocess.run(['curl', '--version'], capture_output=True, text=True).stdout.splitlines()[0]}")

    rc, http, data, _ = run_curl([url])
    print("default:", json.dumps(data, ensure_ascii=False))
    assert rc == 0 and data["userAgent"].startswith("curl/") and data["accept"] == "*/*"

    rc, http, data, _ = run_curl([
        "-A", "DevTipsAgent/3.0", "-H", "Accept:", "-H", "X-Tag: one", "-H", "X-Tag: two", url
    ])
    print("dup_and_remove_colon:", json.dumps(data, ensure_ascii=False))
    assert rc == 0 and data["xTagAll"] == ["one", "two"] and data["accept"] is None

    rc_s, _, data_semi, _ = run_curl(["-H", "Accept;", url])
    rc_c, _, data_colon, _ = run_curl(["-H", "Accept:", url])
    print(f"semicolon_vs_colon: semi_accept={data_semi['accept']!r} colon_accept={data_colon['accept']!r}")
    assert rc_s == 0 and rc_c == 0 and data_semi["accept"] == "" and data_colon["accept"] is None

    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        hf = td / "headers.txt"
        hf.write_text("# comment line\n\nX-Custom: from-file-1\nUser-Agent: FileUA/1.0\n", encoding="utf-8")
        rc, http, data, _ = run_curl(["-H", f"@{hf}", url])
        print("header_file:", json.dumps(data, ensure_ascii=False))
        assert rc == 0 and data["xCustom"] == ["from-file-1"] and data["userAgent"] == "FileUA/1.0"

        cf = td / "curl.cfg"
        cf.write_text(f'url = "{url}"\nheader = "X-Custom: from-config"\nuser-agent = "ConfigUA/2.2"\n', encoding="utf-8")
        rc, http, data, _ = run_curl(["-K", str(cf)], )
        print("config_file:", json.dumps(data, ensure_ascii=False))
        assert rc == 0 and data["xCustom"] == ["from-config"] and data["userAgent"] == "ConfigUA/2.2"

    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
```

沙盒实测结果如下：运行环境为 curl 8.23.0 (Windows, Schannel) + 本地 127.0.0.1 回环回显服务器（随机端口），脚本完整执行后退出码为 0，输出文本未做内容改动：

```text
curl_bin_version=curl 8.23.0 (Windows) libcurl/8.23.0 Schannel zlib/1.3.2 WinIDN WinLDAP
default: {"path": "/echo", "userAgent": "curl/8.23.0", "accept": "*/*", "xTagAll": [], "xCustom": [], "acceptLang": null}
dup_and_remove_colon: {"path": "/echo", "userAgent": "DevTipsAgent/3.0", "accept": null, "xTagAll": ["one", "two"], "xCustom": [], "acceptLang": null}
semicolon_vs_colon: semi_accept='' colon_accept=None
header_file: {"path": "/echo", "userAgent": "FileUA/1.0", "accept": "*/*", "xTagAll": [], "xCustom": ["from-file-1"], "acceptLang": null}
config_file: {"path": "/echo", "userAgent": "ConfigUA/2.2", "accept": "*/*", "xTagAll": [], "xCustom": ["from-config"], "acceptLang": null}
ALL_ASSERTIONS_PASSED
```

实测结果对几个流传很广的说法给出了精确答案：第一，`-H "Accept;"`（分号）发送的是「值为空字符串的 Accept 头」，服务端拿到的是空串 `''`；而 `-H "Accept:"`（冒号）才是彻底不发这个头，服务端拿到 `None`（null）——很多人想删头却写成 `Header=` 等号赋值，curl 会把它当成非法头格式忽略或报错，记住**冒号删除、分号发空值**。第二，连续两个 `-H "X-Tag: one"`、`-H "X-Tag: two"` 确实同时发出了两个同名头，服务端 `get_all` 返回 `["one", "two"]`。第三，`-H @headers.txt` 成功忽略了 `# comment line` 注释行和空行，并且文件里的 `User-Agent: FileUA/1.0` 成功覆盖了默认 UA。第四，`-K curl.cfg` 把 `url` 也写进配置文件后，命令行不用再传 URL 就能正常发起请求，非常适合把一长串固定调试参数沉淀成项目内的 `scripts/debug.curlrc`（注意别把真实密钥提交进仓库，把配置文件加进 `.gitignore`）。

## 什么时候选它，什么时候换别的

调接口时请求头写得对不对，以服务端实际收到的回显为准，而不是以你命令行里「看着写了」为准。

- 调试自己写的后端接口：在本地回环起回显服务或用 `curl -v` 看 `> ` 行验证，比猜测代理/CDN 是否改写了头可靠。
- 需要模拟浏览器指纹绕过反爬风控：换 UA 基本没用，现代风控看 TLS 与 HTTP2 指纹，合规做法是申请官方 API 或测试白名单。
- 维护几十个固定请求头的联调场景：沉淀成 `.curlrc` 或配置文件用 `-K` 加载，比每次拼一长串 `-H` 更不易漏参数。
- 跨语言写自动化请求脚本：一次性脚本用 curl 方便，长期项目代码建议用 Python `requests`/`httpx` 或 Node `fetch` 做类型化封装与超时重试管理。
