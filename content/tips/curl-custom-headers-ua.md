---
title: 'curl 自定义请求头与 User-Agent：-H 和 -A 服务端回显验证'
slug: curl-custom-headers-ua
summary: 'curl -A 改 User-Agent、-H 加自定义头，用本地回显服务验证服务端实际收到值。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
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
