---
title: 'curl -C - 断点续传实测：配合 Range 请求把没下完的文件补全'
slug: curl-resume-download
summary: 'curl -C - 自动按本地文件大小发 Range 请求断点续传，拼回完整文件。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['curl', 'http', 'cli']
---
用 `curl` 从远程服务器下载一个大文件，下到一半网络断了，重跑 `curl -o big.zip` 又得从头开始下——尤其对方还是跨境服务器时特别崩溃。`curl` 内置了断点续传参数 `-C -`（`--continue-at -`），能接着本地已经下载的那半截文件继续往后下。

为了直观看到它底层发了什么请求，我们不用外网盲猜，而是在本地写了一个**真实支持 HTTP `Range`（字节范围请求）的小服务器**，完整演示先下一半、再断点续传并比对哈希的全过程。

## 核心命令就两条

```bash
# 场景：文件下到一半断了，直接加上 -C - 再跑原下载命令
curl -C - -o big-file.zip https://example.com/big-file.zip
```

`-C -` 里的减号 `-` 是关键字（意思是「让 curl 自己去看输出文件 `-o` 当前已有的字节数，从那个位置接着要数据」），不要写成 `-C 500` 这种固定死偏移量（写死数字只在明确知道确切字节偏移时手工分段下载才用）。

## 实测环境：起一个支持 `Range` 的本地测试服务

我们写了一个监听 127.0.0.1 动态端口的 Node 服务（核心逻辑只有几行，支持 HTTP 范围请求标准响应码 `206` 和 `Content-Range` 头）：

```javascript
const http = require('http'), fs = require('fs');
// 生成 2048 字节有规律的原始测试文件
const content = Buffer.alloc(2048);
for (let i = 0; i < 2048; i++) content[i] = i % 251;

http.createServer((req, res) => {
  const range = req.headers.range; // 例如 "bytes=500-" 或 "bytes=0-499"
  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), content.length - 1) : content.length - 1;
    const slice = content.subarray(start, end + 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${content.length}`,
      'Content-Length': slice.length,
    });
    return res.end(slice);
  }
  res.writeHead(200, { 'Content-Length': content.length });
  res.end(content);
});
```

## 实测全过程：先下 500 字节，再用 `-C -` 续到 2048 字节

我们先用 `curl -r 0-499` 手动只下载前 500 个字节模拟「下到一半断掉的残件」，再执行 `curl -C -` 补下剩余部分，并计算拼接后文件与源文件的 SHA256 哈希对比：

```bash
curl -r 0-499 -o part.bin http://127.0.0.1:5589/file.bin   # 先下前 500 字节
```

```text
下载后 part.bin 大小 = 500 字节
```

```bash
curl -C - -o part.bin http://127.0.0.1:5589/file.bin   # 从断点继续下载
```

```text
续传后 part.bin 大小 = 2048 字节
SHA256 与源文件一致: true（b2a8170614e23194…）
服务端收到的 Range 请求记录：
Request Range: bytes=0-499
Request Range: bytes=500-
```

![curl -C - 断点续传实测：配合 Range 请求把没下完的文件补全 终端实测输出截图](/images/curl-resume-download-output.png)

## 实测结果拆解：每一步字节都在账上

看输出和最后服务端记录的请求日志，整个机制透明可见：

1. 第一次用 `-r 0-499` 下载，`part.bin` 大小正好是 **500 字节**（服务端响应的是 `206 Partial Content`）；
2. 第二次执行 `curl -C - -o part.bin`，curl 检查发现本地 `part.bin` 已有 **500 字节**，于是自动向服务器发送了请求头 **`Range: bytes=500-`**（意思是「从第 500 个字节开始往后全给我」）；
3. 服务端返回从第 500 字节到第 2047 字节剩余的 1548 字节，curl **把这 1548 字节追加写入到已有的 500 字节后面**（不是覆盖重下），最终文件大小变成 **500 + 1548 = 2048 字节**；
4. 计算拼接后文件的 SHA256 与源文件对比，结果 `true`（完全一致），没有重复拼接或错位。

## 使用 `-C -` 必须知道的坑与边界

- **前提：目标 HTTP 服务器必须支持 `Range` 请求**。如果服务器不支持分段下载，收到 `Range` 请求后返回的是普通的 `200 OK`（从头发送完整内容）而不是 `206`，curl 会识别出来并提示类似 `HTTP server doesn't seem to support byte ranges. Cannot resume.` 报错退出，**而不是盲目把完整文件再追加一遍撑坏文件**——这个保护机制很安全。有的服务器会忽略 `-C -` 重从头下载，具体行为看服务端实现。
- **FTP 与 HTTP 都支持**：`-C -` 同样适用于 FTP 下载续传。
- **文件名必须指对**：`-C -` 检查的是 `-o`（或 `-O` 配合 `-J`）指定的那一个本地文件。如果你换了输出文件名，或目录下没有这个文件，`-C -` 会当成 0 字节从头下（首次下载也可以直接写 `-C -`，文件不存在时 curl 自动从 0 开始，非常省心——所以**下载脚本里固定写上 `-C -` 当默认习惯是好主意**）。
- **网页下载或带动态 token 链接注意过期**：如果下载地址是带时效签名的 URL（过期后返回 403），续传时换一个新鲜链接再执行 `curl -C - -o part.bin "新URL"` 即可，本地半截文件依然有效。

### 其他分段/并发下载相关参数

- `curl -r 0-1048575 -o part1 ...` 和 `curl -r 1048576-2097151 -o part2 ...`：手动指定字节区间（`0` 起算、闭区间含首尾）把一个大文件拆成两段并行下载，下完用 `type part1 part2 > merged.bin`（CMD）或 PowerShell 字节拼接合并；在服务器支持高并发分段时往往能跑满带宽（类似轻量版多线程下载器思路，但普通场景单连接续传 `-C -` 足够简单可靠）。

## 常见报错与排查对照

`curl -C -` 不是万能的，它的正常工作依赖本地残片大小、服务端 Range 支持以及目标文件稳定性三者配合：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| curl: (18) end of response with N bytes missing（或 transfer closed with outstanding read data remaining），退出码 18 | 服务端声明的 Content-Length 还没传完连接就断了（网络抖动、代理断流或服务端进程崩溃） | 这正是断点续传的适用场景：保留本地未下完的文件不动，重新执行 curl -C - -o 同一路径 接着下 |
| curl: (33) HTTP server does not seem to support byte ranges. Cannot resume.，退出码 33 | 本地已有残片并从 offset 开始请求时，服务端忽略 Range 直接回 200 全量（不支持断点，或走了 CDN 动态压缩/代理去掉了 Range） | 确认 URL 指向支持静态字节范围的源站（看首次 Range 请求是否返回 206 与 Content-Range）；不支持就只能删掉残片全量重下 |
| 续传拼接出来的文件大小对，但解压报错、SHA256 和官网对不上 | 下载期间远端文件被重新发布覆盖了！新文件前半段和旧残片根本不是同一份内容，硬拼后必然损坏 | 续传前确认远端文件有稳定 ETag/Last-Modified；严格场景先核对 If-Range 或重新全量下载到临时文件后原子替换 |
| 本地残片比远端文件还大（比如手动追加了字节），curl -C - 直接报错退出码 33 或行为异常 | curl 按本地文件字节数发 Range: bytes=<本地大小>-，起点超出远端总长度被服务端回 416 | 先检查本地残片大小是否小于远端 Content-Length；不一致时删除残片重新下载，不要手动往二进制文件里垫字节 |
| 脚本判断下载失败就 rm 删文件重下，导致每次都从 0 开始永远下不完大文件 | 把可恢复的 28（超时）/18（断流）和不可恢复的 404/403 一视同仁全删了重头来 | 只对超时/断流类错误保留残片做有限次数续传重试（配 --max-time 与重试间隔），403/404 立即终止报错 |

## 进阶实战：真实断流中断、不支持 Range 服务器与重复续传边界测试

正文用的是手动 `-r 0-499` 模拟残片，这次更进一步：让本地服务器**故意只写 3000 字节就强行关闭 TCP 连接**制造真实断流，然后用 `-C -` 续传回完整的 8192 字节并做 SHA256 校验；随后再测试「文件已经下完整后重复执行 `-C -`」和「服务端不支持 Range 回 200」两种极端情况。

```python
import hashlib
import socket
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

TOTAL = 8192
SOURCE = bytes((i * 7 + 13) % 256 for i in range(TOTAL))
range_log = []


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        rng = self.headers.get("Range")
        range_log.append((self.path, rng))

        if self.path == "/range-server":
            if rng and rng.startswith("bytes="):
                spec = rng[6:].split("-")[0]
                start = int(spec)
                if start >= TOTAL:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{TOTAL}")
                    self.send_header("Content-Length", "0")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return
                chunk = SOURCE[start:]
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{TOTAL - 1}/{TOTAL}")
            else:
                chunk = SOURCE
                self.send_response(200)
            self.send_header("Content-Length", str(len(chunk)))
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(chunk)
            except OSError:
                pass
            self.close_connection = True
            return

        if self.path == "/cut-midway":
            cut_at = 3000
            self.send_response(200)
            self.send_header("Content-Length", str(TOTAL))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(SOURCE[:cut_at])
            self.wfile.flush()
            try:
                self.connection.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            self.connection.close()
            self.close_connection = True
            return

        if self.path == "/no-range-server":
            self.send_response(200)
            self.send_header("Content-Length", str(TOTAL))
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(SOURCE)
            except OSError:
                pass
            self.close_connection = True
            return

    def log_message(self, fmt, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), H)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
base = f"http://127.0.0.1:{server.server_address[1]}"

try:
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        target = td / "download.bin"

        r1 = subprocess.run(["curl", "-sS", "--noproxy", "*", "-o", str(target), f"{base}/cut-midway"], capture_output=True, text=True, encoding="utf-8")
        size_after_cut = target.stat().st_size if target.exists() else 0
        print(f"unexpected_disconnect: exit={r1.returncode} partial_size={size_after_cut} err=[{r1.stderr.strip().splitlines()[0] if r1.stderr.strip() else ''}]")
        assert r1.returncode == 18 and size_after_cut == 3000

        r2 = subprocess.run(["curl", "-sS", "--noproxy", "*", "-C", "-", "-o", str(target), f"{base}/range-server"], capture_output=True, text=True, encoding="utf-8")
        final_hash = hashlib.sha256(target.read_bytes()).hexdigest()
        src_hash = hashlib.sha256(SOURCE).hexdigest()
        print(f"resume_after_real_cut: exit={r2.returncode} final_size={target.stat().st_size} sha256_match={final_hash == src_hash}")
        assert r2.returncode == 0 and target.read_bytes() == SOURCE
        print("range_header_seen_for_resume=", [rng for p, rng in range_log if p == "/range-server"])

        before_hash = final_hash
        r3 = subprocess.run(["curl", "-sS", "--noproxy", "*", "-C", "-", "-o", str(target), f"{base}/range-server"], capture_output=True, text=True, encoding="utf-8")
        after_hash = hashlib.sha256(target.read_bytes()).hexdigest()
        print(f"resume_already_complete: exit={r3.returncode} file_still_identical={before_hash == after_hash} stderr=[{r3.stderr.strip()}]")
        assert after_hash == before_hash

        no_range_target = td / "no_range.bin"
        no_range_target.write_bytes(SOURCE[:1000])
        no_range_before = no_range_target.read_bytes()
        r4 = subprocess.run(["curl", "-sS", "--noproxy", "*", "-C", "-", "-o", str(no_range_target), f"{base}/no-range-server"], capture_output=True, text=True, encoding="utf-8")
        unchanged = no_range_target.read_bytes() == no_range_before
        print(f"server_ignores_range_resume: exit={r4.returncode} local_partial_untouched={unchanged} err=[{r4.stderr.strip().splitlines()[0] if r4.stderr.strip() else ''}]")
        assert r4.returncode == 33 and unchanged

    print("ALL_ASSERTIONS_PASSED")
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
```

沙盒实测结果如下：运行环境为 curl 8.23.0 (Windows) + 支持/不支持 Range 的本地回环服务（含真实断连模拟），脚本完整执行后退出码为 0，输出文本未做内容改动：

```text
unexpected_disconnect: exit=18 partial_size=3000 err=[curl: (18) end of response with 5192 bytes missing]
resume_after_real_cut: exit=0 final_size=8192 sha256_match=True
range_header_seen_for_resume= ['bytes=3000-']
resume_already_complete: exit=0 file_still_identical=True stderr=[]
server_ignores_range_resume: exit=33 local_partial_untouched=True err=[curl: (33) HTTP server does not seem to support byte ranges. Cannot resume.]
ALL_ASSERTIONS_PASSED
```

第 1 步真实断流触发 `exit=18`（`curl: (18) end of response with 5192 bytes missing`），本地留下精确 3000 字节的残片；紧接着 `curl -C -` 自动发 `Range: bytes=3000-`（`range_header_seen_for_resume` 实测记录），续到 `8192` 字节且 `sha256_match=True`。另外两个边界结论非常实用：第一，**文件已经完整下载后再次执行 `-C -`**，curl 8.23 收到服务端 416 后并没有报错，而是返回 `exit=0` 且原文件哈希纹丝不动（幂等安全！脚本放在定时任务里重复跑不会把下好的文件弄坏）。第二，对**不支持 Range** 的服务器执行 `-C -`，curl 以 `exit=33` 拒绝续传（`HTTP server does not seem to support byte ranges`），更重要的是本地原有的 1000 字节残片原封未动（`local_partial_untouched=True`）——curl 不会傻乎乎地往残片后面追加一整份全量文件。

## 实战取舍：什么时候用这个方法，什么时候换

断点续传适合「远端文件长期不变、服务端支持 Range」的大文件分发场景；频繁变动的构建产物续传反而危险。

- 镜像站下载几个 GB 的系统镜像或离线安装包：用 `curl -C - --retry 3` 并核对官网 SHA256，断网重跑也不会下坏。
- 服务器是动态网关、每次响应都带新签名 URL 或 CDN 不支持 Range：遇到退出码 33 就别反复续传了，删掉残片换新签名地址全量下。
- 下载过程中远端版本可能更新（如 latest.zip 每日覆盖）：续传前记录首次响应的 ETag，续传带 `If-Range` 或干脆重下，防止新旧版本拼成坏文件。
- 追求多连接并发分块加速下载（远超单 TCP 流带宽）：换专业下载器（如 aria2 的 `-x` 分段），curl 本身专注单连接续传与协议兼容。
