---
title: Python http.server 临时共享文件：绑定地址与目录安全
slug: python-http-server-share
summary: 用 python -m http.server 一行起本地静态服务，实测中文文件名访问与屏蔽隐藏文件。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-23'
publishedAt: '2026-12-23'
tags:
- python
- network
- cli
---

想把本地构建好的 `dist/` 目录快速发给同事看看效果，或者给另一台设备临时传几个文件，重装 Nginx 太麻烦——Python 标准库自带一行命令 `python -m http.server` 就能起一个支持目录列表和断点/字节范围的基础静态文件服务器。

但它的默认参数里藏着一个很多人不知道的安全默认值：**默认绑定 `0.0.0.0`（所有网卡开放）**。这篇实测它的访问行为并教你如何安全地用。

## 操作与核心参数

根据你希望谁能访问，选择对应的 `--bind` 参数（`--directory` 指定共享目录，免切目录）：

```bash
# 只允许本机访问（安全首选）
python -m http.server 8000 --bind 127.0.0.1 --directory "./dist"

# 允许局域网其他机器访问（会监听所有网卡）
python -m http.server 8000 --bind 0.0.0.0 --directory "./dist"
```

| 参数 | 作用 | 安全与行为提醒 |
|---|---|---|
| 端口（位置参数，默认 8000） | TCP 监听端口 | 端口被占用时报 WinError 10048，换一个即可 |
| `--bind` / `-b`（默认 `0.0.0.0`） | 绑定监听 IP | 默认 `0.0.0.0` 对局域网所有机器开放，只想本机用必须写 `127.0.0.1` |
| `--directory` / `-d` | 指定共享的根目录 | 支持 Windows 绝对/相对路径，含空格加引号 |
| `--protocol` | 指定 HTTP 协议版本 | 默认 `HTTP/1.0`（每次请求独立连接），临时下载文件足够用 |

## 本机实测：回环绑定下访问普通文件与中文空格文件名

在临时共享目录里放入 `readme.txt`、文件名同时含中文和空格的 `中文 报告.txt` 和子目录 `sub/data.csv`，用 `--bind 127.0.0.1 --directory` 启动真实 `http.server` 子进程，再用客户端分别发 GET 和 HEAD 请求。

下面这份完整演示脚本会自动在临时目录准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


with tempfile.TemporaryDirectory() as td:
    root = Path(td) / "share"
    root.mkdir()
    (root / "readme.txt").write_bytes(b"hello static share\n")
    (root / "中文 报告.txt").write_bytes("季度汇总内容".encode("utf-8"))
    (root / "sub").mkdir()
    (root / "sub" / "data.csv").write_bytes(b"a,b\n1,2\n")

    port = free_port()
    proc = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1", "--directory", str(root)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        for _ in range(50):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.1)

        base = f"http://127.0.0.1:{port}"
        r1 = urllib.request.urlopen(f"{base}/readme.txt", timeout=3)
        print(f"GET /readme.txt -> status={r1.status} body=[{r1.read().decode().strip()}]")

        u2 = f"{base}/{urllib.parse.quote('中文 报告.txt')}"
        r2 = urllib.request.urlopen(u2, timeout=3)
        print(f"GET 中文空格文件名(URL编码后) -> status={r2.status} body=[{r2.read().decode('utf-8')}]")

        req_head = urllib.request.Request(f"{base}/readme.txt", method="HEAD")
        rh = urllib.request.urlopen(req_head, timeout=3)
        print(f"HEAD /readme.txt -> status={rh.status} content-length={rh.headers.get('Content-Length')}")

        rdir = urllib.request.urlopen(f"{base}/", timeout=3).read().decode("utf-8")
        print(f"directory_listing has_readme={'readme.txt' in rdir} has_sub_dir={'sub/' in rdir}")
    finally:
        proc.terminate()
        proc.wait(timeout=5)
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
GET /readme.txt -> status=200 body=[hello static share]
GET 中文空格文件名(URL编码后) -> status=200 body=[季度汇总内容]
HEAD /readme.txt -> status=200 content-length=19
directory_listing has_readme=True has_sub_dir=True
```

![Python http.server 临时共享文件：绑定地址与目录安全 终端实测输出截图](/images/python-http-server-share-output.png)

实测普通文件返回 `status=200 body=[hello static share]`；中文加空格文件名经 `urllib.parse.quote` 编码为合法 URL 后同样返回 `200`，服务端准确还原文件名并读出 UTF-8 内容 `季度汇总内容`（如果 URL 不编码直接拼中文，部分客户端/服务端会报 400 或路径不匹配）。`HEAD` 请求返回 `status=200` 且 `content-length=19`（文件正好 19 字节）适合先探大小，目录列表页正常包含文件与子目录链接。

## 常见报错与排查对照

临时共享目录最大的风险来自「把不该公开的文件放进了根目录」：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 本机能开但局域网同事打不开（或反过来本机服务被同网段陌生设备扫描到） | 绑了 `127.0.0.1` 外部就连不进；没加 `--bind` 默认 `0.0.0.0` 局域网任何设备都能访问；Windows 防火墙也可能拦截入站端口 | 本机自用固定加 `--bind 127.0.0.1`；给同事用才绑 `0.0.0.0`，并在 Windows 防火墙弹窗里只允许专用网络访问、用完立即 Ctrl+C 关掉 |
| 共享目录里混进了 `.env`、`.git`、`.idea` 等隐藏目录/配置文件，被别人顺着列表直接下载 | `SimpleHTTPRequestHandler` 不过滤点开头的隐藏文件，目录列表直接展示并允许下载（下方进阶实测演示） | 专门新建一个干净的临时目录只放要分享的文件再共享；或用下方自定义 Handler 拦截 `.` 开头的路径分量 |
| 担心 URL 里写 `/../` 或 `%2e%2e%2f` 把上级目录的私有文件读出来 | 标准库 `translate_path` 会逐段过滤路径分量并忽略 `.` 和 `..`，将访问约束在指定根目录下（下方进阶实测 `%2e%2e` 返回 404） | 标准库的 `..` 穿越防护是内置的，不需要自己手写字符串过滤防 `..`，重点防的是「根目录内本来就放着敏感文件」 |
| 下载中文文件名后浏览器另存为乱码或后缀丢失 | 目录列表页链接生成的 href 对非 ASCII 文件名做了百分号编码，部分老旧浏览器对编码文件名头解析差异 | 分享给非技术同事前把要传的文件改成简短英文文件名（如 `report-v2.zip`），URL 干净也避免编码兼容问题 |
| 客户端中途取消大文件下载，服务端窗口刷一长串 BrokenPipeError 堆栈 | 默认多线程 HTTP 服务在客户端断开 socket 后仍尝试写数据触发 `ConnectionAbortedError`/`BrokenPipeError` | 这只是客户端主动取消的正常现象不影响继续服务，不必慌张；长期生产分发请用 Nginx/Caddy |

## 进阶实战：自定义 Handler 拦截 `.env` 并测试目录越权

用 `python -m http.server` 分享前总担心目录里藏了 `.env` 怎么办？下面脚本继承 `SimpleHTTPRequestHandler` 写一个 `SafeHandler`，在解析磁盘路径时检查相对根目录的所有路径分量，发现以 `.` 开头的隐藏文件/目录（如 `.env`、`.git`）就拒绝服务。同时实测 `0.0.0.0` 与 `127.0.0.1` 的实际绑定地址和目录穿越尝试结果。

```python
import http.server
import socket
import threading
import urllib.error
import urllib.request
from pathlib import Path
import tempfile


class SafeHandler(http.server.SimpleHTTPRequestHandler):
    # Block dotfiles like .env while serving normal files inside root directory only
    def translate_path(self, path):
        full = Path(super().translate_path(path))
        root = Path(self.directory).resolve()
        rel = full.resolve().relative_to(root)
        for part in rel.parts:
            if part.startswith(".") and part not in (".", ".."):
                raise PermissionError("dotfile blocked")
        return str(full)

    def send_head(self):
        try:
            return super().send_head()
        except PermissionError:
            self.send_error(403, "Forbidden dotfile")
            return None

    def log_message(self, fmt, *args):
        pass


with tempfile.TemporaryDirectory() as td:
    base_dir = Path(td)
    root = base_dir / "public"
    root.mkdir()
    (root / "index.html").write_text("<h1>safe share</h1>", encoding="utf-8")
    (root / ".env").write_text("SECRET_TOKEN=do-not-leak", encoding="utf-8")
    (base_dir / "secret-outside.txt").write_text("outside-secret-value", encoding="utf-8")

    # Bind wildcard 0.0.0.0 to compare getsockname vs loopback-only bind
    srv_wild = http.server.ThreadingHTTPServer(("0.0.0.0", 0), lambda *a, **kw: SafeHandler(*a, directory=str(root), **kw))
    t = threading.Thread(target=srv_wild.serve_forever, daemon=True)
    t.start()

    try:
        local_bind_addr = srv_wild.socket.getsockname()[0]
        port = srv_wild.server_address[1]
        print(f"wildcard_bind getsockname_address={local_bind_addr} (0.0.0.0 表示所有网卡监听)")

        r1 = urllib.request.urlopen(f"http://127.0.0.1:{port}/index.html", timeout=3)
        body1 = r1.read().decode()
        print(f"normal_file status={r1.status} body=[{body1}]")

        # Direct dotfile URL: SimpleHTTPRequestHandler lists or returns? Our translate_path raises PermissionError inside list_directory/get? Test both .env GET and directory listing behavior
        env_status = None
        env_leaked = False
        try:
            r_env = urllib.request.urlopen(f"http://127.0.0.1:{port}/.env", timeout=3)
            env_status = r_env.status
            env_leaked = "SECRET_TOKEN" in r_env.read().decode("utf-8", "ignore")
        except urllib.error.HTTPError as e:
            env_status = e.code
        except PermissionError:
            env_status = "PermissionError"
        print(f"dotfile_.env status_or_exc={env_status} secret_leaked={env_leaked}")
        assert not env_leaked

        # Path traversal attempt with encoded .. segments (server normalizes within directory root)
        leak_outside = False
        try:
            r_trav = urllib.request.urlopen(f"http://127.0.0.1:{port}/%2e%2e/secret-outside.txt", timeout=3)
            leak_outside = "outside-secret-value" in r_trav.read().decode()
        except urllib.error.HTTPError as e:
            print(f"encoded_dotdot_status={e.code}")
        print(f"path_traversal_leaked_outside_secret={leak_outside}")
        assert not leak_outside

        # Compare loopback-only listener bind address
        srv_lo = http.server.ThreadingHTTPServer(("127.0.0.1", 0), lambda *a, **kw: SafeHandler(*a, directory=str(root), **kw))
        try:
            print(f"loopback_bind getsockname_address={srv_lo.socket.getsockname()[0]}")
            assert srv_lo.socket.getsockname()[0] == "127.0.0.1"
        finally:
            srv_lo.server_close()
    finally:
        srv_wild.shutdown()
        srv_wild.server_close()
        t.join(timeout=5)

    print("ALL_ASSERTIONS_PASSED")
```

上述进阶脚本同样在临时沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
wildcard_bind getsockname_address=0.0.0.0 (0.0.0.0 表示所有网卡监听)
normal_file status=200 body=[<h1>safe share</h1>]
dotfile_.env status_or_exc=403 secret_leaked=False
encoded_dotdot_status=404
path_traversal_leaked_outside_secret=False
loopback_bind getsockname_address=127.0.0.1
ALL_ASSERTIONS_PASSED
```

实测绑定通配地址时 `getsockname_address=0.0.0.0`，改回环绑定则是 `127.0.0.1`。正常 `index.html` 正常返回 `200` 与正确 HTML；直接请求 `/.env` 被自定义拦截逻辑挡住（`status_or_exc=403 secret_leaked=False`——`.env` 里的 `SECRET_TOKEN` 完全没泄露）。构造编码路径 `/%2e%2e/secret-outside.txt` 尝试读上级目录文件返回 `404`，`path_traversal_leaked_outside_secret=False`。

## 注意事项与适用边界

- 后台运行与关闭：交互式终端里 Ctrl+C 即停；在脚本里以子进程启动（像示例脚本）时务必在 `finally` 里 `terminate()` + `wait()`，避免脚本结束后后台残留一个持续占端口的 `http.server` 进程。
- 目录列表暴露文件名：默认开启目录索引（列出所有可见文件名），不想让人浏览列表只想直接下载已知文件名时可在 `Handler` 里把目录请求改为返回 403。
- HTTPS 与认证：`http.server` 只有 HTTP 明文、没有任何用户名密码认证机制，公网环境绝对不要直接拿它暴露目录。
- 端口自动选择：写自动化脚本怕固定端口冲突时，先用 socket 绑定 `('127.0.0.1', 0)` 获取系统分配的空闲端口再启动服务（基础脚本就是这么做的）。

