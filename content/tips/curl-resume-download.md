---
title: 'curl -C - 断点续传实测：配合 Range 请求把没下完的文件补全'
slug: curl-resume-download
summary: 'curl -C - 自动按本地文件大小发 Range 请求断点续传，拼回完整文件。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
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
