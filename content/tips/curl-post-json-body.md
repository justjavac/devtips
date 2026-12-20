---
title: 'curl 发送 JSON POST 请求的正确姿势与常见坑'
slug: curl-post-json-body
summary: 'curl -X POST 加 Content-Type 头传 JSON 数据，附 Windows 引号避坑。'
category: dev-basics
tools: ['curl']
toolVersion: 'curl 8.23.0 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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

## 本机实测回显结果

在本机 curl `8.23.0` 下向本地回显服务器 `/echo` 发送上面的请求，服务器把收到的真实方法、请求头 `Content-Type` 以及解析后的 body 原样返回：

```json
{"method":"POST","contentType":"application/json","received":{"name":"devtips","count":3}}
```

可以看到服务器完整识别出了 POST 方法、`application/json` 类型，并正确解析出了数字 `count: 3`（JSON 类型没有走样）。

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
