---
title: curl -F 表单上传：multipart 字段、文件名覆盖与 @ 陷阱
slug: curl-form-file-upload
summary: curl -F 发送 multipart 上传，字段值以 @ 开头时改用 --form-string。
category: dev-basics
tools:
- curl
toolVersion: curl 8.23.0 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- curl
- http
- cli
---

联调文件上传接口时，后端同事甩来一句「用 form-data 传，字段名是 file，再带个 title 参数」——这时候千万别用 `--data-binary` 或 `-d` 去硬拼字符串，curl 自带的 `-F`（`--form`）就是专门构造 `multipart/form-data` 的。

但 `-F` 有几个细微规则经常把人绕进去：值前面的 `@` 代表什么、为什么手动加 `Content-Type` 反而出错、怎么改上传文件名。这篇起本地回显服务端逐项实测给你看。

## 操作与核心参数

最简用法就是多个 `-F` 叠加：纯文本写 `字段=值`，文件写 `字段=@文件路径`：

```bash
# 普通字段 + 文件上传
curl -F "title=季度报表" -F "file=@./report.txt" https://api.example.com/upload

# 指定上传给服务端的文件名与 MIME 类型
curl -F "file=@./data.bin;filename=custom.bin;type=application/octet-stream" https://api.example.com/upload
```

| 参数 / 写法 | 作用 | 实测细节 |
|---|---|---|
| `-F "name=value"` | 添加普通文本字段 | `filename` 为空，默认不发送 `Content-Type`（下方实测确认） |
| `-F "name=@文件"` | 上传本地文件 | 自动带 `filename=文件名` 和默认 MIME 类型（`.txt` 为 `text/plain`） |
| `;type=...` | 覆盖该 part 的 MIME 类型 | 如 `type=application/octet-stream` |
| `;filename=...` | 覆盖服务端看到的文件名 | 本地仍读原路径文件，但提交给接口的名字换成新名字 |
| `--form-string "name=value"` | 把值强制当字面文本发送 | 值本身以 `@` 开头时不读文件（本机实测对比强烈） |

## 本机实测：看服务端拆出的三种 part 各自长什么样

本地起一个解析 multipart 的接收服务，打印每个 part 的字段名、文件名、Content-Type 和字节数。然后用 curl 一次传 1 个中文字段和 2 个不同类型的文件（文本 `.txt` 和二进制 `.bin`）。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def parse_multipart(body, content_type):
    boundary = content_type.split("boundary=", 1)[1].strip().strip('"')
    sep = b"--" + boundary.encode()
    parts = []
    for chunk in body.split(sep)[1:-1]:
        chunk = chunk.strip(b"\r\n")
        if not chunk:
            continue
        raw_headers, _, data = chunk.partition(b"\r\n\r\n")
        hdrs = raw_headers.decode("utf-8", "replace")
        name = ""
        filename = None
        for line in hdrs.split("\r\n"):
            if line.lower().startswith("content-disposition:"):
                for item in line.split(";")[1:]:
                    item = item.strip()
                    if item.startswith("name="):
                        name = item[5:].strip('"')
                    elif item.startswith("filename="):
                        filename = item[9:].strip('"')
        ctype = "(未发送 Content-Type)"
        for line in hdrs.split("\r\n"):
            if line.lower().startswith("content-type:"):
                ctype = line.split(":", 1)[1].strip()
        parts.append({"name": name, "filename": filename, "contentType": ctype, "bytes": len(data)})
    return parts


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        ctype = self.headers.get("Content-Type", "")
        parts = parse_multipart(body, ctype) if "multipart/form-data" in ctype else []
        resp = json.dumps({"isMultipart": ctype.startswith("multipart/form-data; boundary="), "parts": parts}, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

    def log_message(self, *a):
        pass


srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
port = srv.server_address[1]
env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}

try:
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        (td / "report.txt").write_bytes("hello form upload\n".encode("utf-8"))
        (td / "data.bin").write_bytes(bytes(range(16)))

        r = subprocess.run(
            ["curl", "-sS", "--noproxy", "*",
             "-F", "title=季度报表",
             "-F", f"file=@{td / 'report.txt'}",
             "-F", f"blob=@{td / 'data.bin'};type=application/octet-stream",
             f"http://127.0.0.1:{port}/upload"],
            capture_output=True, text=True, encoding="utf-8", env=env,
        )
        assert r.returncode == 0, r.stderr
        parsed = json.loads(r.stdout)
        print(f"server_isMultipart={parsed['isMultipart']} partCount={len(parsed['parts'])}")
        for p in parsed["parts"]:
            print(f"part name={p['name']} filename={p['filename']} contentType={p['contentType']} bytes={p['bytes']}")
        assert len(parsed["parts"]) == 3 and parsed["parts"][2]["bytes"] == 16
    print("BASIC_ASSERTIONS_PASSED")
finally:
    srv.shutdown()
    srv.server_close()
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
server_isMultipart=True partCount=3
part name=title filename=None contentType=(未发送 Content-Type) bytes=12
part name=file filename=report.txt contentType=text/plain bytes=17
part name=blob filename=data.bin contentType=application/octet-stream bytes=16
BASIC_ASSERTIONS_PASSED
```

![curl -F 表单上传：multipart 字段、文件名覆盖与 @ 陷阱 终端实测输出截图](/images/curl-form-file-upload-output.png)

服务端确认 `server_isMultipart=True partCount=3`，说明 curl 自动在请求头里生成了 `multipart/form-data; boundary=...`（脚本未手动指定 Content-Type）。输出对比非常直观：普通文本字段 `title` 没有 `filename`、`contentType=(未发送 Content-Type)`、字节数 12（「季度报表」4 个汉字 × UTF-8 3 字节 = 12 字节，完全吻合！）；文件 `file` 自动带上 `report.txt` 和 `text/plain`（17 字节含换行）；二进制 `blob` 按指定用了 `application/octet-stream` 且正好 16 字节。

## 常见报错与排查对照

表单上传接口联调失败，90% 出在这几种写法上：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| curl: (26) Failed to open/read local data from file/application，退出码 26，请求根本没发出去 | `-F` 的值以 `@` 开头，curl 就把它当本地文件路径去读；如果这只是普通字符串（如用户账号 `@admin`），文件不存在就会直接失败 | 字段值以 `@` 开头且不想读文件时改用 `--form-string "field=@value"`（下方实测退出码 0 原样发送字面文本） |
| 服务端报 `Multipart body boundary not found` 或收不到任何字段 | 手动加了 `-H "Content-Type: multipart/form-data"`，覆盖了 curl 自动生成的 `boundary=...` 参数，服务端拿不到分隔符 | 永远删掉手动写的 `Content-Type: multipart/form-data` 头，让 `-F` 自己生成完整 Content-Type；要加鉴权头（Authorization）不受影响 |
| 后端框架只收到一个文件，前端明明传了两个同名文件 | 后端代码用 `request.form['file']` 或单值获取方式只拿了第一个/最后一个 part，忽略了同名字段可以有多个 part | curl 里写多个同名 `-F`（如多次 `-F "files=@..."`）本身没问题（下方实测两个都到服务端了），后端需用 `getlist('files')` 等列表方式读取 |
| 中文文件名上传后服务端存成了下划线或乱码文件名 | curl `-F` 在 Content-Disposition 里直接写 UTF-8 字节文件名（部分旧后端框架默认按 Latin1/GBK 解码 filename） | 兼容性优先时用 `;filename=english-name.png` 给服务端一个 ASCII 安全文件名，业务中文标题放普通文本字段里另传 |
| 上传返回 413 Request Entity Too Large 或 curl 报超时退出码 28 | 413 来自服务端/反向代理（如 Nginx 默认 `client_max_body_size` 限制 1MB）限制请求体大小；28 是客户端 `--max-time` 设得太短 | 联系后端调大 Nginx/应用上传大小限制，客户端上传大文件时设置合理或去掉过小的 `--max-time` |

## 进阶实战：覆盖文件名与 MIME、`--form-string` 与同名多文件

下面脚本用同一个本地接收端实测三组进阶用法：① `;filename=...;type=...` 把中文原名文件伪装成指定英文名和 MIME 上传；② `-F` 遇到 `@` 开头的值读文件失败 vs `--form-string` 原样发送；③ 同一个字段名 `files` 连续上传两个不同大小的文件。

```python
import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def parse_multipart(body, content_type):
    boundary = content_type.split("boundary=", 1)[1].strip().strip('"')
    sep = b"--" + boundary.encode()
    parts = []
    for chunk in body.split(sep)[1:-1]:
        chunk = chunk.rstrip(b"\r\n")
        if not chunk:
            continue
        raw_headers, _, data = chunk.partition(b"\r\n\r\n")
        hdrs = raw_headers.decode("utf-8", "replace")
        name = ""
        filename = None
        for line in hdrs.split("\r\n"):
            if line.lower().startswith("content-disposition:"):
                for item in line.split(";")[1:]:
                    item = item.strip()
                    if item.startswith("name="):
                        name = item[5:].strip('"')
                    elif item.startswith("filename="):
                        filename = item[9:].strip('"')
        ctype = None
        for line in hdrs.split("\r\n"):
            if line.lower().startswith("content-type:"):
                ctype = line.split(":", 1)[1].strip()
        parts.append({"name": name, "filename": filename, "contentType": ctype, "text": data.decode("utf-8", "replace"), "byteLen": len(data)})
    return parts


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        parts = parse_multipart(body, self.headers.get("Content-Type", ""))
        resp = json.dumps({"parts": parts}, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

    def log_message(self, *a):
        pass


srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
port = srv.server_address[1]
url = f"http://127.0.0.1:{port}/upload"
env = {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}


def curl_form(args):
    r = subprocess.run(["curl", "-sS", "--noproxy", "*", *args, url], capture_output=True, text=True, encoding="utf-8", env=env)
    data = json.loads(r.stdout) if r.returncode == 0 and r.stdout.strip() else None
    return r.returncode, data, r.stderr.strip()


try:
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        fpath = td / "中文原始.txt"
        fpath.write_text("file-content", encoding="utf-8")

        # 1. filename override + explicit type override
        rc1, d1, _ = curl_form(["-F", f"upload=@{fpath};filename=custom-report.csv;type=text/csv", "-F", "plainField=plainValue"])
        p_upload = [p for p in d1["parts"] if p["name"] == "upload"][0]
        p_field = [p for p in d1["parts"] if p["name"] == "plainField"][0]
        print("override_part:", json.dumps(p_upload, ensure_ascii=False))
        print("plain_field_part:", json.dumps(p_field, ensure_ascii=False))
        assert rc1 == 0 and p_upload["filename"] == "custom-report.csv" and p_upload["contentType"] == "text/csv"
        assert p_field["filename"] is None and p_field["text"] == "plainValue"

        # 2. -F with @ literal value tries to read file and fails exit 26; --form-string sends literal @ string
        rc_miss, d_miss, err_miss = curl_form(["-F", "token=@not-a-real-file-xyz.txt"])
        print(f"form_at_missing_file exit={rc_miss} request_sent={d_miss is not None} err_first=[{err_miss.splitlines()[0] if err_miss else ''}]")
        assert rc_miss == 26 and d_miss is None

        rc_str, d_str, _ = curl_form(["--form-string", "token=@literal-value-not-a-path"])
        p_tok = [p for p in d_str["parts"] if p["name"] == "token"][0]
        print(f"form_string_literal_at exit={rc_str} value_received=[{p_tok['text']}] filename={p_tok['filename']}")
        assert rc_str == 0 and p_tok["text"] == "@literal-value-not-a-path" and p_tok["filename"] is None

        # 3. Multiple files under the same field name
        (td / "a.txt").write_text("A", encoding="utf-8")
        (td / "b.txt").write_text("BB", encoding="utf-8")
        rc3, d3, _ = curl_form(["-F", f"files=@{td / 'a.txt'}", "-F", f"files=@{td / 'b.txt'}"])
        fitems = [p for p in d3["parts"] if p["name"] == "files"]
        print(f"same_field_multiple_files count={len(fitems)} filenames={[p['filename'] for p in fitems]}")
        assert rc3 == 0 and len(fitems) == 2 and [p["byteLen"] for p in fitems] == [1, 2]

    print("ALL_ASSERTIONS_PASSED")
finally:
    srv.shutdown()
    srv.server_close()
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
override_part: {"name": "upload", "filename": "custom-report.csv", "contentType": "text/csv", "text": "file-content", "byteLen": 12}
plain_field_part: {"name": "plainField", "filename": null, "contentType": null, "text": "plainValue", "byteLen": 10}
form_at_missing_file exit=26 request_sent=False err_first=[curl: (26) Failed to open/read local data from file/application]
form_string_literal_at exit=0 value_received=[@literal-value-not-a-path] filename=None
same_field_multiple_files count=2 filenames=['a.txt', 'b.txt']
ALL_ASSERTIONS_PASSED
```

第 1 组本地文件原本叫 `中文原始.txt`，服务端收到的 JSON 字段却是 `"filename": "custom-report.csv"`、`"contentType": "text/csv"`、`"byteLen": 12`——覆盖参数完全生效；同次普通字段 `plainField` 在 JSON 里是 `"filename": null`、`"contentType": null`。第 2 组 `-F` 带不存在 `@` 文件时以 `exit=26` 提前失败（服务端根本没收到请求），`--form-string` 则正常收到字面字符串 `@literal-value-not-a-path`。第 3 组同名 `files` 收到 `count=2` 个文件（`['a.txt', 'b.txt']`），字节数分别是 1 和 2。

## 注意事项与适用边界

- PowerShell 调用注意写 `curl.exe`：Windows PowerShell 5.1 里裸敲 `curl` 会调到 `Invoke-WebRequest`（不支持 `-F` 参数），加 `.exe` 明确调用 curl 二进制；`-F` 参数用双引号包住。
- Windows 路径反斜杠：在 Git Bash 里用 `-F "file=@D:/path/file.txt"` 正斜杠路径最省心；在 CMD/PowerShell 里 `curl.exe -F "file=@C:\path\file.txt"` 双引号内反斜杠没问题。
- 需要登录态的上传接口：把 Cookie 或 Token 通过 `-H` 或 `-b` 照常带上，`-F` 只负责 body 部分；抓包确认后端确实走 multipart 而不是 JSON base64 方案。
- 响应 JSON  prettify：上传接口返回 JSON 想直接看格式化结果，可在 curl 后接 `python -m json.tool`（或保存到文件查看），别让单行长 JSON 撑满屏幕。

