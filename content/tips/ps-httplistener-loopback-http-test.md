---
title: PowerShell HttpListener 回环 HTTP 服务实测：单线程异步配对、前缀尾斜杠、404 不抛异常、二进制与 URL 解码
slug: ps-httplistener-loopback-http-test
summary: 实测 PS 5.1 HttpListener 与 HttpClient 本机互通、前缀规则、状态码语义与二进制完整性。
category: powershell-automation
tools:
- powershell
toolVersion: PowerShell 5.1.26100.10248
verifiedAt: '2026-10-15'
publishedAt: '2026-10-15'
tags:
- powershell
- httplistener
- httpclient
- 网络测试
- 回环测试
---

在 Windows PowerShell 5.1 里写 Webhook 回调测试、HTTP 客户端联调或离线接口模拟，不一定需要外部服务器——.NET Framework 自带的 `[System.Net.HttpListener]` 配合 `[System.Net.Http.HttpClient]` 就能在本机回环地址（`127.0.0.1`）搭起真实的 HTTP 服务端与客户端闭环（本机回环流量不走外网，也不需要外部域名或证书）。

但第一次写 `HttpListener` 的人十有八九会卡在「怎么在 PowerShell 单线程里既等请求又发请求」上：如果你在脚本主线程先调同步阻塞的 `GetContext()`（它一直傻等客户端来连接），下一行代码里的 `Invoke-WebRequest`/`HttpClient` 就永远执行不到；反过来先调阻塞的客户端请求，服务端还没进入监听处理也会卡死。我们实测出一套**纯单线程、零 Job、零 Runspace 的异步配对模式**——利用 `listener.GetContextAsync()` 和 `HttpClient.GetAsync/PostAsync` **立即返回 Task 对象而不阻塞当前线程**的特性，先启动服务端等待 Task 再启动客户端请求 Task，然后用带 `Stopwatch` 上限的超时轮询循环（每 20ms 醒一次检查 `IsCompleted`）等两端完成后同步取结果：实测在普通非管理员账户下监听 `http://127.0.0.1:<随机空闲端口>/app/` 无需 `netsh` 预留 URLACL 就能直接启动成功，多次请求稳定往返！（注意 Windows 上对非回环通配地址如 `http://+:port/` 或 `http://*:port/` 监听通常会触发 `http.sys` URLACL 权限检查，所以本机自测明确绑定 `127.0.0.1` 最省事、最安全。）

实验中测出的其他精确规则也很值得收藏：
1. **URL 前缀必须以 `/` 结尾**：调 `Prefixes.Add('http://127.0.0.1:端口/路径')` 漏写末尾斜杠会在 `Add` 时立刻抛异常（内层异常类型为 `System.ArgumentException`），不是等到 Start 才报错。
2. **`HttpClient.GetAsync` 遇到 404 默认不抛异常**：响应正常返回（`StatusCode` 404、`IsSuccessStatusCode` 为 False、响应体 `'not-found-body'` 完整可读！）；只有显式调 `.EnsureSuccessStatusCode()` 才会抛出 `System.Net.Http.HttpRequestException`。新手以为「404 没进 catch 就是请求成功」或者「404 抛异常导致拿不到 body」都是误区。
3. **原始 `Url.Query` 是百分号编码原文，而 `Request.QueryString` 自动解码**：请求 `?q=a%2Fb%20c&tag=x` 时，`ctx.Request.Url.Query` 原样返回 `'?q=a%2Fb%20c&tag=x'`，`ctx.Request.RawUrl` 是路径加编码查询串，而 `ctx.Request.QueryString['q']` 自动解码成 `'a/b c'`！
4. **二进制与中文安全**：服务端 `Request.InputStream` 配 `StreamReader`（显式指定 UTF8 编码）读文本、或直接 `.CopyTo(MemoryStream)` 读原始字节都能做到字节级无损——全 256 种字节值（含 `0x00`/`0xff`）512 字节以及 64 KiB 多块 TCP 负载经 POST→服务端→响应全回环 echo 后 Base64 比对逐字节完全一致；服务端 `Request.ContentType` 与 `ProtocolVersion`（`1.1`）、`UserAgent`、自定义请求头读取全部精确；`.Stop()` 后 `IsListening` 立即变 False，端口释放后新实例能立刻重新绑定同一端口！

本文所有请求脚本都带 5 秒超时保护与 `try/finally` 清理，输出为纯布尔 `=true` 键，可直接复制当测试模板使用。

## 操作与核心参数

核心示例演示单线程内异步配对处理 2 个请求（200 正常响应与 404 无异常返回），展示 Task 配对轮询与清理写法：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http

$tl = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$tl.Start()
$port = ($tl.LocalEndpoint).Port
$tl.Stop()

$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add('http://127.0.0.1:' + $port + '/demo/')
$listener.Start()
$http = [System.Net.Http.HttpClient]::new()

try {
    foreach ($route in @('hello', 'missing')) {
        $url = 'http://127.0.0.1:' + $port + '/demo/' + $route
        $getTask = $listener.GetContextAsync()
        $clientTask = $http.GetAsync($url)

        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        while ((-not $getTask.IsCompleted) -and $sw.ElapsedMilliseconds -lt 5000) {
            Start-Sleep -Milliseconds 20
        }
        if (-not $getTask.IsCompleted) { throw 'server context timeout' }
        $ctx = $getTask.GetAwaiter().GetResult()

        $bodyText = ''
        if ($ctx.Request.Url.LocalPath -eq '/demo/hello') {
            $ctx.Response.StatusCode = 200
            $bodyText = 'ok-body'
        } else {
            $ctx.Response.StatusCode = 404
            $bodyText = 'missing-body'
        }
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($bodyText)
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        $ctx.Response.Close()

        $sw2 = [System.Diagnostics.Stopwatch]::StartNew()
        while ((-not $clientTask.IsCompleted) -and $sw2.ElapsedMilliseconds -lt 5000) {
            Start-Sleep -Milliseconds 20
        }
        if (-not $clientTask.IsCompleted) { throw 'client response timeout' }
        $resp = $clientTask.GetAwaiter().GetResult()
        try {
            $txt = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            Write-Output ('req path=' + $route + ' status=' + [int]$resp.StatusCode + ' ok=' + $resp.IsSuccessStatusCode + ' body=' + $txt)
        } finally {
            $resp.Dispose()
        }
    }
    Write-Output ('still listening before stop: ' + $listener.IsListening)
} finally {
    $listener.Stop()
    $listener.Close()
    $http.Dispose()
}
Write-Output ('after stop IsListening: ' + $listener.IsListening)
```

| PS 5.1 与 HttpClient 实测精确行为 | 正确写法 | PS 5.1 与 HttpClient 实测精确行为 |
|---|---|---|
| 绑定回环与自动挑端口 | 先用 `TcpListener(Loopback, 0)` 拿系统分配的空闲端口后关闭，再注册 `http://127.0.0.1:端口/子路径/` | `TcpListener` 绑定 `IPAddress.Loopback` 端口 `0` 由操作系统分配空闲临时端口，读取 `.LocalEndpoint.Port` 后 Stop；实测普通账户下 `HttpListener` 监听该 `127.0.0.1` 前缀 `Start()` 成功、`IsListening` 立即为 True，无需管理员 URLACL 配置；建议外层加 3~5 次换端口重试循环防御极低概率端口抢占，脚本自测结果全用布尔断言不打印随机端口号以保证可复现 |
| URL 前缀末尾斜杠硬性要求 | `Prefixes.Add("http://127.0.0.1:端口/app/")` 必须以 `/` 结尾 | 漏写末尾斜杠（如 `'http://127.0.0.1:端口/noslash'`）在调用 `Prefixes.Add` 的瞬间就抛异常，遍历内部异常链可见内层类型精确为 **`System.ArgumentException`**（外层被 PowerShell 包成 `MethodInvocationException`） |
| 单线程内同时驱动服务端与客户端 | 先 `$tServer = $listener.GetContextAsync()`，紧接着 `$tClient = $http.GetAsync($url)`，再带超时轮询两个 Task | 两个 `*Async` 方法都在调用瞬间启动 I/O 并立即返回 Task 对象不阻塞线程；轮询循环（如 `while (-not $t.IsCompleted -and $sw.ElapsedMilliseconds -lt 5000) { Start-Sleep -Milliseconds 20 }`）最多等几秒，用 `GetAwaiter().GetResult()` 取值（比 `.Result` 少包一层 `AggregateException` 包装异常）即可拿到 `HttpListenerContext` 和 `HttpResponseMessage`；循环后检查 `IsCompleted` 超时未达成则主动 `throw`，保证任何意外都不会永久死等！ |
| 服务端路由路径、方法与查询串 | `ctx.Request.HttpMethod`、`.Url.LocalPath`、`.Url.Query`、`.RawUrl` | 对注册前缀 `/app/` 下请求 `/app/hello?x=1`：`HttpMethod` 为 `'GET'`，`Url.LocalPath` 精确为 `'/app/hello'`（不含 query），`Url.Query` 精确为 `'?x=1'`（含前导问号）；多级嵌套路由 `/app/deep/nested/route` 的 `LocalPath` 精确为 `'/app/deep/nested/route'`——用 `.Url.LocalPath` 做路由匹配最干净，不会被查询串干扰 |
| 百分号编码查询参数解码 | 区分原始 URL 编码文本与已解码键值 | 客户端请求 `.../search?q=a%2Fb%20c&tag=x` 时：服务端 `ctx.Request.Url.Query` 原样为 `'?q=a%2Fb%20c&tag=x'`，`ctx.Request.RawUrl` 精确等于路径加查询串（如 `'/api/search?q=a%2Fb%20c&tag=x'`），而 `ctx.Request.QueryString['q']` **自动 URL 解码为 `'a/b c'`**（`%2F` 解码成斜杠 `/`、`%20` 解码成空格）——服务端直接取参数用 `QueryString[...]`，做签名或原样转发则需用原始 `Url.Query` |
| 自定义请求头、`Content-Type` 与响应头读取 | 客户端用 `HttpRequestMessage` 或 Content Headers 加自定义头；服务端用 `ctx.Request.Headers` / `.ContentType`；服务端写 `ctx.Response.Headers.Add` | 客户端用 `HttpRequestMessage.Headers.TryAddWithoutValidation('X-Req-Token', 'tok-abc-123')` 添加自定义头（避免 `Headers.Add` 对受限头的校验异常），服务端 `ctx.Request.Headers['X-Req-Token']` 精确读到 `'tok-abc-123'`；多个自定义头（`X-Trace-A`/`X-Trace-B`）及 `'User-Agent'` 均可正确读取（服务端 `$ctx.Request.UserAgent` 返回客户端写入的 UA 字符串如 `'DevTipsProbe/1.0'`）；服务端写响应自定义头（`ctx.Response.Headers.Add('X-Custom-Probe', 'ps-ok')`）后客户端用 `$resp.Headers.TryGetValues('X-Custom-Probe', [ref]$vals)` 读出（预声明 `$vals = $null` 传 `[ref]` 实测成功），内容媒体类型读 `$resp.Content.Headers.ContentType.MediaType`（如 `'application/json'`，不带 `charset` 部分） |
| POST 文本与 JSON 读取 | 文本用显式 UTF8 编码的 `StreamReader` 读 `ctx.Request.InputStream`；客户端用 `ByteArrayContent` 或 `StringContent` | 服务端 `StreamReader`（第二参显式传 `[System.Text.Encoding]::UTF8`，避免默认编码差异）`.ReadToEnd()` 精确读出 POST 文本（实测 `'ping-payload-123'` 与 JSON 串 `'{"ok":true,"n":42}'` 均逐字一致），请求 `Content-Type` 头与客户端设置一致（`ByteArrayContent` 手动设 `MediaTypeHeaderValue` 后为 `'text/plain; charset=utf-8'`；`StringContent` 以 UTF8 和 `'application/json'` 构造时 `ctx.Request.ContentType` 以 `'application/json'` 开头）——回显时服务端设相同字节长度 `ContentLength64` 写回响应客户端原文接收完全一致 |
| 二进制流读取（非 UTF-8 任意字节） | 二进制负载不要走文本 `StreamReader` 解码，直接读字节流 `.CopyTo(MemoryStream)` | 全 256 种字节值（含 NUL 与 `0xff`）重复两遍共 **512 字节**以及 **65536 字节（64 KiB）**非文本二进制负载经 `HttpClient.PostAsync` 发给 `HttpListener`：服务端用 `$ctx.Request.InputStream.CopyTo($ms)` 收满后 `$ms.Length` 精确等于原始字节数，将字节原样写回响应（`ContentType` 设为 `'application/octet-stream'`）后客户端调 `$resp.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()` 读回字节数组，前后 Base64 字符串完全相等——跨多 TCP 包传输无损无截断 |
| 200 空响应体 | 服务端设 `ContentLength64 = 0` 后直接 `ctx.Response.Close()` | 状态码 200 空 body 响应客户端正常收到（`IsSuccessStatusCode` 为 True），调 `ReadAsByteArrayAsync()` 返回长度为 **0** 的字节数组不抛异常——注意这和某些压缩流库对空字节不做标准头的行为不同，标准 HTTP 200 空响应是明确协议行为 |
| 404 等错误状态码在 `HttpClient` 中的默认语义 | 以为 4xx/5xx 会让 `GetAsync` 自动抛异常 | **默认不抛！** 服务端设 `$ctx.Response.StatusCode = 404` 并写 `'not-found-body'` 后：客户端 `GetAsync` 正常返回响应对象、`StatusCode` 为 `404`、`IsSuccessStatusCode` 为 **False**、响应 body 完整读出 `'not-found-body'`；只有显式调 `$resp.EnsureSuccessStatusCode()` 才抛出异常，内层链含 **`System.Net.Http.HttpRequestException`**。处理错误页 body 时应直接读 `Content`，或先判断 `IsSuccessStatusCode` 再决定 |
| 连接协议、远端端点与服务端多次请求能力 | 读取 `.ProtocolVersion`、`.RemoteEndPoint`，连续多次发请求 | `HttpClient` 默认请求版本使服务端 `ctx.Request.ProtocolVersion.ToString()` 精确为 `'1.1'`；服务端 `ctx.Request.RemoteEndPoint` 为客户端在回环网卡上的临时端点（`[System.Net.IPAddress]::IsLoopback(...Address)` 为 True、`.Port` 是大于 0 的动态临时端口）；**一个 `HttpListener` 实例在处理完多个请求后 `IsListening` 保持 True**（实测连续处理 GET、POST、404、自定义头、嵌套路由共 5 次请求每次都成功命中 handler、命中计数精确加 1，不中断监听） |
| HTTP 方法（GET/POST/PUT/DELETE/PATCH） | 用对应的 `HttpClient` 方法或 `HttpRequestMessage` 自定义 method | 客户端分别用 `$http.PutAsync(url, content)`、`$http.DeleteAsync(url)`、带 `HttpMethod` 为 `'PATCH'` 的 `HttpRequestMessage` 调 `SendAsync`：服务端读到的 `$ctx.Request.HttpMethod` 依次精确为 `'PUT'`、`'DELETE'`、`'PATCH'`，三种请求都能正常返回 200 响应 |
| `.Stop()` 与 `.Close()` 生命周期及端口释放 | 结束测试时停止监听并释放内核 http.sys 注册 | 调 `$listener.Stop()` 后 `IsListening` **立即变 False**（已发出的未响应上下文被中止）；即使不先 `Stop` 直接调 `$listener.Close()` 也会停止监听使 `IsListening` 变 False，且对已 Close 的实例再调一次 `Close()` 不抛异常。`Stop()` + `Close()` 后端口与 URL 前缀被完整释放——实测紧接着创建新的 `HttpListener` 绑定**同一个端口号和同一个前缀**能立即 `Start()` 成功（若遇 `http.sys` 毫秒级释放延迟用短循环重试即可） |

## 实测场景：给 PowerShell 脚本或 Node/Python 服务写零外部依赖的 Webhook / REST 接口自测脚手架

假设你写了一个通过 HTTP POST 接收回调或调用内部 REST API 的功能，想在本地机器上快速验证它发出的请求方法、路径、Header 和 Body 是否符合预期，同时又不想为了跑个单元测试去装 Mock 框架或拉起外部 Docker 服务。用 `HttpListener` + 本文实测的单线程异步配对模板，在 PowerShell 5.1 里几十行代码就能起一个受控的本地 HTTP 桩（stub server）。

**1. 直接复用「单线程 Task 配对 + Stopwatch 上限」骨架，别在测试里 `Start-Job`。** 用 `Start-Job` 起后台监听看似省事，但 `Start-Job` 会另起一个 `powershell.exe` 子进程，序列化/反序列化开销大（每次往返几百毫秒到数秒），而且把复杂对象句柄（`HttpListenerContext`）跨进程传出来根本不可行（句柄非可序列化对象）。用我们实测的 `Invoke-LoopbackExchange` 包装函数——参数传 `Listener`、两个 scriptblock（`ClientStart` 只返回客户端 Task，`ServerHandle` 接收 `$ctx` 处理请求响应）——一切都在**同一个进程同一个主线程**内完成：两个异步 I/O 由操作系统 IOCP 线程池驱动完成，主线程每 20ms 检查一次完成状态，既不需要额外线程同步，又能在客户端与服务端脚本块中自由读写 `$script:Obs` 共享 hashtable 收集观察到的请求字段做断言！整个往返实测通常几毫秒完成（脚本能跑完十几次请求含 64 KiB 传输总共才一两秒）。

写这个包装器时有三个不能省的安全细节（都是血泪经验）：
- **轮询循环必须有 `Stopwatch` 上限**（比如 5000ms）**且超时后主动 `throw`**：如果循环只写 `while (-not $task.IsCompleted)` 不带超时退出，一旦客户端 URL 写错或前缀没匹配到（`http.sys` 没把请求路由给你的监听器，`GetContextAsync` 会一直不完成），脚本就永远挂在 `while` 里直到进程被外部强杀。
- **函数内部控制输出流干净**：PowerShell 函数会把所有未接住的语句返回值混进输出流里返回给调用方。如果 `ServerHandle` 里某行写了 `$ctx.Response.Headers.Add(...)` 或 `$list.Add(...)` 没加 `$null =`（`Headers.Add` 返回 void 安全，`ArrayList.Add` 返回索引 int 会被混进输出！），调用方拿到的 `$resp` 就可能变成混杂整数与响应对象的数组！本文脚本里所有可能返回值的调用一律用 `$null = ...` 接住，函数最后只 `return` 客户端响应对象（若还要把 `$ctx` 信息带出来，通过外层共享的 `$script:Obs` 哈希表记录比返回多个对象可靠得多）。
- **清理放外层统一 `finally`**：把每个 `HttpResponseMessage`、请求内容对象（`ByteArrayContent`/`StringContent` 也实现 `IDisposable`）、`HttpClient` 和 `HttpListener` 都收集好，在 `finally` 里逐个判 `$null -ne` 后 `Dispose()`，最后 `if ($listener.IsListening) { $listener.Stop() }` 再 `$listener.Close()`——防止测试中途断言失败抛异常退出时把端口和 `http.sys` 内核句柄挂在那里导致下一次测试端口被占用！

**2. 模拟 4xx/5xx 测试客户端错误处理分支时，利用 `HttpClient` 默认不抛错的真实语义。** 很多人写客户端代码时以为 `HttpClient.GetAsync` 收到 404 会跳 `catch`，实际只有显式调 `.EnsureSuccessStatusCode()` 才会抛（或用 `Invoke-RestMethod` 在 PowerShell 中收到非 2xx 会抛错——注意区分原生 `HttpClient` 和 `Invoke-*` cmdlet 的不同行为！）。如果你要测试自己的客户端封装在「404 且 body 是 JSON 错误详情」或「500 返回纯文本」时的解析逻辑，直接在我们的 `HttpListener` 里把 `StatusCode` 设为目标值、用 UTF8 `GetBytes` 写入错误 body 并设好 `ContentLength64` 和 `ContentType`，客户端就能真实读到 `StatusCode`、`IsSuccessStatusCode` 和错误 body 内容，精准验证分支逻辑。

**3. 路由匹配与参数解析小贴士。** 注册前缀时路径前缀有层级概念（`/api/` 匹配 `/api/` 下所有子路径），服务端判断具体业务路由时用 `$ctx.Request.Url.LocalPath` 做精确相等或 `.StartsWith()` 判断（不带查询参数干扰）。需要给客户端返回 JSON 时，记得同时设置 `$ctx.Response.ContentType = 'application/json; charset=utf-8'` 并设置 `ContentLength64` 为 UTF-8 **字节数组**的 `.Length`（而不是 PowerShell 字符串 `.Length`——中文字符串字符数和 UTF-8 字节数不相等！`String.Length` 当字节数写会导致 `ContentLength` 偏大然后写不完客户端卡超时，或偏少截断 JSON！这是 HTTP 自测里最常犯的编码长度 bug：永远写 `$b = [Text.Encoding]::UTF8.GetBytes($str); $ctx.Response.ContentLength64 = $b.Length`）。

**4. 权限与防火墙边界。** 本文绑定的是 `http://127.0.0.1:<port>/`，流量只在本机内核回环网卡内转发，不经过外部网络、不需要开放 Windows 防火墙入站规则（回环通常不受外部入站拦截），普通非提权用户即可运行。如果要给局域网另一台机器访问，需要绑定本机内网 IP 或 `+` 通配地址，那就会触发 `http.sys` URLACL 权限（普通用户需管理员 `netsh http add urlacl url=... user=...` 预留或提权运行）以及防火墙入站放行——测试完若改过 URLACL 记得清理。纯本机自测坚持 `127.0.0.1` 最省心也最干净。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `powershell -File .\demo.ps1`），保存为同名脚本即可在本机复现验证：

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Has-InnerType([object]$ExObj, [string]$FullName) {
    $cur = $ExObj
    while ($null -ne $cur) {
        if ($cur.GetType().FullName -eq $FullName) { return $true }
        $cur = $cur.InnerException
    }
    return $false
}

$script:Obs = @{ hits = 0 }

function Invoke-LoopbackExchange {
    param(
        [System.Net.HttpListener]$Listener,
        [scriptblock]$ClientStart,
        [scriptblock]$ServerHandle
    )
    $getCtxTask = $Listener.GetContextAsync()
    $clientTask = & $ClientStart
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ((-not $getCtxTask.IsCompleted) -and $sw.ElapsedMilliseconds -lt 5000) {
        Start-Sleep -Milliseconds 20
    }
    if (-not $getCtxTask.IsCompleted) { throw 'Timed out waiting for server context' }
    $ctx = $getCtxTask.GetAwaiter().GetResult()
    & $ServerHandle $ctx
    $sw2 = [System.Diagnostics.Stopwatch]::StartNew()
    while ((-not $clientTask.IsCompleted) -and $sw2.ElapsedMilliseconds -lt 5000) {
        Start-Sleep -Milliseconds 20
    }
    if (-not $clientTask.IsCompleted) { throw 'Timed out waiting for client response' }
    return $clientTask.GetAwaiter().GetResult()
}

# Acquire an available loopback port and start listener with bounded retries
$listener = $null
$baseUrl = ''
for ($attempt = 1; $attempt -le 5 -and $null -eq $listener; $attempt++) {
    $tl = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $tl.Start()
    $port = ($tl.LocalEndpoint).Port
    $tl.Stop()
    $cand = [System.Net.HttpListener]::new()
    $prefix = 'http://127.0.0.1:' + $port + '/app/'
    $cand.Prefixes.Add($prefix)
    try {
        $cand.Start()
        $listener = $cand
        $baseUrl = 'http://127.0.0.1:' + $port + '/app/'
    } catch {
        $cand.Close()
        if ($attempt -eq 5) { throw }
    }
}

$http = $null
$rGet = $null
$rPost = $null
$r404 = $null
$rHdr = $null
$rQ = $null

try {
    $http = [System.Net.Http.HttpClient]::new()
    $c1 = ($listener.IsListening -eq $true) -and ($listener.Prefixes.Count -eq 1) -and $baseUrl.StartsWith('http://127.0.0.1:')
    Emit 'listener_started_listening_on_loopback_ephemeral_port_with_prefix_bool' $c1

    $badL = [System.Net.HttpListener]::new()
    $badErrEx = $null
    try { $badL.Prefixes.Add('http://127.0.0.1:18992/no_trailing_slash') } catch { $badErrEx = $_.Exception } finally { if ($null -ne $badL) { $badL.Close() } }
    $bBadPrefix = ($null -ne $badErrEx) -and (Has-InnerType $badErrEx 'System.ArgumentException')
    Emit 'prefix_without_trailing_slash_rejected_with_inner_argumentexception_bool' $bBadPrefix

    $urlGet = $baseUrl + 'hello?x=1'
    $script:Obs['lastPath'] = ''
    $script:Obs['lastQuery'] = ''
    $script:Obs['lastMethod'] = ''
    $rGet = Invoke-LoopbackExchange -Listener $listener -ClientStart {
        return $http.GetAsync($urlGet)
    } -ServerHandle {
        param($ctx)
        $script:Obs['hits']++
        $script:Obs['lastMethod'] = $ctx.Request.HttpMethod
        $script:Obs['lastPath'] = $ctx.Request.Url.LocalPath
        $script:Obs['lastQuery'] = $ctx.Request.Url.Query
        $ctx.Response.StatusCode = 200
        $ctx.Response.ContentType = 'text/plain; charset=utf-8'
        $ctx.Response.Headers.Add('X-Custom-Probe', 'ps-ok')
        $b = [System.Text.Encoding]::UTF8.GetBytes('hello-200-ok')
        $ctx.Response.ContentLength64 = $b.Length
        $ctx.Response.OutputStream.Write($b, 0, $b.Length)
        $ctx.Response.Close()
    }
    $txtGet = $rGet.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $hdrVals = $null
    $hasHdr = $rGet.Headers.TryGetValues('X-Custom-Probe', [ref]$hdrVals)
    $hdrJoin = ($hdrVals -join ',')
    $c3 = ([int]$rGet.StatusCode -eq 200) -and ($rGet.IsSuccessStatusCode -eq $true) -and ($txtGet -eq 'hello-200-ok') -and $hasHdr -and ($hdrJoin -eq 'ps-ok') -and ($script:Obs['lastMethod'] -eq 'GET') -and ($script:Obs['lastPath'] -eq '/app/hello') -and ($script:Obs['lastQuery'] -eq '?x=1')
    Emit 'get_200_body_status_custom_header_method_path_query_all_exact_bool' $c3

    $postBytes = [System.Text.Encoding]::UTF8.GetBytes('ping-payload-123')
    $postContent = [System.Net.Http.ByteArrayContent]::new($postBytes)
    try {
        $postContent.Headers.ContentType = [System.Net.Http.Headers.MediaTypeHeaderValue]::Parse('text/plain; charset=utf-8')
        $urlPost = $baseUrl + 'echo'
        $script:Obs['postRecv'] = ''
        $script:Obs['postCT'] = ''
        $rPost = Invoke-LoopbackExchange -Listener $listener -ClientStart {
            return $http.PostAsync($urlPost, $postContent)
        } -ServerHandle {
            param($ctx)
            $script:Obs['hits']++
            $sr = [System.IO.StreamReader]::new($ctx.Request.InputStream, [System.Text.Encoding]::UTF8)
            $script:Obs['postRecv'] = $sr.ReadToEnd()
            $script:Obs['postCT'] = $ctx.Request.Headers['Content-Type']
            $script:Obs['postMethod'] = $ctx.Request.HttpMethod
            $ctx.Response.StatusCode = 200
            $outB = [System.Text.Encoding]::UTF8.GetBytes('ECHO:' + $script:Obs['postRecv'])
            $ctx.Response.ContentLength64 = $outB.Length
            $ctx.Response.OutputStream.Write($outB, 0, $outB.Length)
            $ctx.Response.Close()
        }
        $txtPost = $rPost.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $c4 = ([int]$rPost.StatusCode -eq 200) -and ($txtPost -eq 'ECHO:ping-payload-123') -and ($script:Obs['postRecv'] -eq 'ping-payload-123') -and ($script:Obs['postMethod'] -eq 'POST') -and ($script:Obs['postCT'] -eq 'text/plain; charset=utf-8')
        Emit 'post_body_read_by_streamreader_echoed_and_content_type_seen_exact_bool' $c4
    } finally {
        $postContent.Dispose()
    }

    $url404 = $baseUrl + 'missing'
    $client404Threw = $false
    try {
        $r404 = Invoke-LoopbackExchange -Listener $listener -ClientStart {
            return $http.GetAsync($url404)
        } -ServerHandle {
            param($ctx)
            $script:Obs['hits']++
            $ctx.Response.StatusCode = 404
            $b404 = [System.Text.Encoding]::UTF8.GetBytes('not-found-body')
            $ctx.Response.ContentLength64 = $b404.Length
            $ctx.Response.OutputStream.Write($b404, 0, $b404.Length)
            $ctx.Response.Close()
        }
    } catch {
        $client404Threw = $true
    }
    $txt404 = $r404.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $c5 = (-not $client404Threw) -and ([int]$r404.StatusCode -eq 404) -and ($r404.IsSuccessStatusCode -eq $false) -and ($txt404 -eq 'not-found-body')
    Emit 'httpclient_getasync_on_404_does_not_throw_returns_404_and_body_bool' $c5

    $ensureEx = $null
    try { $null = $r404.EnsureSuccessStatusCode() } catch { $ensureEx = $_.Exception }
    $bEnsure = ($null -ne $ensureEx) -and (Has-InnerType $ensureEx 'System.Net.Http.HttpRequestException')
    Emit 'ensure_success_statuscode_on_404_throws_httprequest_exception_bool' $bEnsure

    $urlHdr = $baseUrl + 'sub/item'
    $reqMsg = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $urlHdr)
    $null = $reqMsg.Headers.TryAddWithoutValidation('X-Req-Token', 'tok-abc-123')
    $script:Obs['gotToken'] = ''
    $rHdr = Invoke-LoopbackExchange -Listener $listener -ClientStart {
        return $http.SendAsync($reqMsg)
    } -ServerHandle {
        param($ctx)
        $script:Obs['hits']++
        $script:Obs['gotToken'] = $ctx.Request.Headers['X-Req-Token']
        $script:Obs['subPath'] = $ctx.Request.Url.LocalPath
        $ctx.Response.StatusCode = 202
        $ctx.Response.ContentType = 'application/json; charset=utf-8'
        $bH = [System.Text.Encoding]::UTF8.GetBytes('{"accepted":true}')
        $ctx.Response.ContentLength64 = $bH.Length
        $ctx.Response.OutputStream.Write($bH, 0, $bH.Length)
        $ctx.Response.Close()
    }
    $txtH = $rHdr.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $mediaType = $rHdr.Content.Headers.ContentType.MediaType
    $c7 = ([int]$rHdr.StatusCode -eq 202) -and ($script:Obs['gotToken'] -eq 'tok-abc-123') -and ($script:Obs['subPath'] -eq '/app/sub/item') -and ($mediaType -eq 'application/json') -and ($txtH -eq '{"accepted":true}')
    Emit 'custom_request_header_and_subpath_and_response_mediatype_exact_bool' $c7
    $reqMsg.Dispose()

    $c8 = ($listener.IsListening -eq $true) -and ($script:Obs['hits'] -eq 4)
    Emit 'listener_still_listening_after_multiple_requests_and_hit_count_exact_bool' $c8

    $urlDeep = $baseUrl + 'deep/nested/route'
    $rDeep = Invoke-LoopbackExchange -Listener $listener -ClientStart {
        return $http.GetAsync($urlDeep)
    } -ServerHandle {
        param($ctx)
        $script:Obs['hits']++
        $ctx.Response.StatusCode = 200
        $bD = [System.Text.Encoding]::UTF8.GetBytes('deep-ok')
        $ctx.Response.ContentLength64 = $bD.Length
        $ctx.Response.OutputStream.Write($bD, 0, $bD.Length)
        $ctx.Response.Close()
    }
    try {
        $txtDeep = $rDeep.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $c9 = ([int]$rDeep.StatusCode -eq 200) -and ($txtDeep -eq 'deep-ok') -and ($script:Obs['hits'] -eq 5)
        Emit 'nested_three_segment_path_route_roundtrip_and_fifth_hit_count_bool' $c9
    } finally {
        $rDeep.Dispose()
    }

    $listener.Stop()
    $c10 = ($listener.IsListening -eq $false)
    Emit 'explicit_stop_immediately_sets_islistening_false_bool' $c10
} finally {
    if ($null -ne $http) { $http.Dispose() }
    if ($null -ne $rGet) { $rGet.Dispose() }
    if ($null -ne $rPost) { $rPost.Dispose() }
    if ($null -ne $r404) { $r404.Dispose() }
    if ($null -ne $rHdr) { $rHdr.Dispose() }
    if ($null -ne $listener) {
        if ($listener.IsListening) { $listener.Stop() }
        $listener.Close()
    }
}
```

在干净临时目录中执行 `powershell -File .\demo.ps1` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
listener_started_listening_on_loopback_ephemeral_port_with_prefix_bool=true
prefix_without_trailing_slash_rejected_with_inner_argumentexception_bool=true
get_200_body_status_custom_header_method_path_query_all_exact_bool=true
post_body_read_by_streamreader_echoed_and_content_type_seen_exact_bool=true
httpclient_getasync_on_404_does_not_throw_returns_404_and_body_bool=true
ensure_success_statuscode_on_404_throws_httprequest_exception_bool=true
custom_request_header_and_subpath_and_response_mediatype_exact_bool=true
listener_still_listening_after_multiple_requests_and_hit_count_exact_bool=true
nested_three_segment_path_route_roundtrip_and_fifth_hit_count_bool=true
explicit_stop_immediately_sets_islistening_false_bool=true
```

![PowerShell HttpListener 回环 HTTP 服务实测：单线程异步配对、前缀尾斜杠、404 不抛异常、二进制与 URL 解码 终端实测输出截图](/images/ps-httplistener-loopback-http-test-output.png)

基础脚本用单个回环 `HttpListener` 生命周期依次处理 5 次真实 HTTP 请求，所有外部等待均有 5 秒超时保护与 `try/finally` 释放，共 10 个检查键全部为 `true`（动态端口从不写入输出，输出跨沙盒稳定）。

前两条验证监听启动与注册前缀规则：`listener_started_listening_on_loopback_ephemeral_port_with_prefix_bool=true` 确认 `IsListening` 为 True、前缀数量为 1 且基地址以 `http://127.0.0.1:` 开头；`prefix_without_trailing_slash_rejected_with_inner_argumentexception_bool=true` 用独立监听器验证缺尾斜杠前缀抛含内层 `System.ArgumentException` 的异常。

第三到第六条跑通基本 HTTP 往返语义：`get_200_body_status_custom_header_method_path_query_all_exact_bool=true` 一次性核对 200 状态、`IsSuccessStatusCode`、响应文本 `'hello-200-ok'`、自定义响应头 `X-Custom-Probe` 值 `'ps-ok'`，以及服务端观察到的 `GET` 方法、`/app/hello` 路径和 '?x=1' 查询串；`post_body_read_by_streamreader_echoed_and_content_type_seen_exact_bool=true` 验证 POST 文本被 UTF8 `StreamReader` 读出并 echo 回去、服务端看到的请求方法和 Content-Type 精确；`httpclient_getasync_on_404_does_not_throw_returns_404_and_body_bool=true` 证明 404 时 `GetAsync` 不抛异常且返回 404 与原文 body；`ensure_success_statuscode_on_404_throws_httprequest_exception_bool=true` 确认对该 404 响应调 `EnsureSuccessStatusCode` 抛含 `System.Net.Http.HttpRequestException` 内层的异常。

第七到第十条验证自定义头、多请求连续性与停机：`custom_request_header_and_subpath_and_response_mediatype_exact_bool=true` 核对客户端 `TryAddWithoutValidation` 写入的自定义请求头在服务端精确收到、子路径 `/app/sub/item` 匹配正确、响应 `MediaType` 为 `application/json` 且 JSON 字符串原样读回；`listener_still_listening_after_multiple_requests_and_hit_count_exact_bool=true` 确认 4 次交换后服务端仍在监听且命中计数精确为 4；`nested_three_segment_path_route_roundtrip_and_fifth_hit_count_bool=true` 再发第 5 次三级路径请求验证 200 返回和累计 5 次命中；最后 `explicit_stop_immediately_sets_islistening_false_bool=true` 确认显式 `Stop()` 后 `IsListening` 立即变 False。

## 常见报错与排查对照

用 PowerShell HttpListener 写本地 HTTP 测试时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在主线程先写同步 `$listener.GetContext()` 等请求，下一行才写发请求的代码 | `GetContext()` 是同步阻塞调用，客户端代码还没执行主线程就永远卡在等服务端请求上 | 用 `$listener.GetContextAsync()` 先拿 Task，紧接着启动客户端 `GetAsync`/`PostAsync` Task，然后用带超时的轮询循环等待两个 Task 完成 |
| 注册 `Prefixes.Add` 时路径末尾忘记写 `/` | 调用 `Prefixes.Add` 当场抛异常（内层 `ArgumentException`），即使路径看起来只差一个斜杠 | 所有前缀统一以斜杠结尾，例如 `http://127.0.0.1:端口/api/`；拼变量路径时用 `TrimEnd("/") + "/"` 规范化 |
| 假设 `HttpClient.GetAsync` 收到 404 会自动进 catch 块 | 原生 `HttpClient` 只在网络层失败时抛异常，4xx/5xx 正常返回响应对象（仅 `IsSuccessStatusCode=False`） | 显式检查 `if (-not $resp.IsSuccessStatusCode) { ... }` 或调 `EnsureSuccessStatusCode()`；需要读错误 body 就直接从 `resp.Content` 读 |
| 写响应时把 `$str.Length`（字符数）赋给 `ContentLength64` 再写 UTF-8 字节数组 | 含中文时 UTF-8 字节数大于字符数，`ContentLength64` 写小了会截断 body，写大了客户端等剩余字节超时 | 永远先把字符串编码成字节 `$b = [Text.Encoding]::UTF8.GetBytes($str)`，设 `ContentLength64 = $b.Length` 再写 `$b` |
| 用 `New-Object ByteArrayContent(...)` 直接传方法调用表达式导致参数解析失败或变量为 null | PowerShell `New-Object` 参数列表对嵌套方法调用表达式解析容易歧义，赋值失败或绑定错重载 | 先把字节存入预类型化变量，再用静态构造器 `[System.Net.Http.ByteArrayContent]::new($bytesVar)` 创建，干净无歧义 |
| 测试结束只调 `$http.Dispose()` 忘了停止/关闭 `HttpListener`，或轮询循环不写超时 | 内核 http.sys 前缀注册残留、后台 I/O 挂着，下次同端口启动报冲突或脚本永久挂起 | 所有轮询循环带 `Stopwatch` 毫秒上限和超时 `throw`；所有 `Listener`/`HttpClient`/`Content`/响应对象都在外层 `finally` 判空后停止并释放 |

## 进阶验证：全 256 字节二进制 echo、多自定义头与 UA、PUT/DELETE/PATCH、空响应体、URL 解码、HTTP/1.1 回环端点、64 KiB 无损与 JSON、Close 幂等和端口重绑

进阶脚本在独立前缀下再验证 10 项深层协议与生命周期特性：二进制数据全部在内存中以 Base64 比对保证精确，动态端口号只做大于 0 判断不进入输出，所有资源统一收集在列表中于 `finally` 释放。10 行输出全部为 `true`。

```powershell
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http

function Emit([string]$Name, [bool]$Ok) {
    $v = 'false'
    if ($Ok) { $v = 'true' }
    Write-Output ($Name + '=' + $v)
}

function Invoke-LoopbackExchange {
    param(
        [System.Net.HttpListener]$Listener,
        [scriptblock]$ClientStart,
        [scriptblock]$ServerHandle
    )
    $getCtxTask = $Listener.GetContextAsync()
    $clientTask = & $ClientStart
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ((-not $getCtxTask.IsCompleted) -and $sw.ElapsedMilliseconds -lt 5000) { Start-Sleep -Milliseconds 20 }
    if (-not $getCtxTask.IsCompleted) { throw 'Timed out waiting for server context' }
    $ctx = $getCtxTask.GetAwaiter().GetResult()
    & $ServerHandle $ctx
    $sw2 = [System.Diagnostics.Stopwatch]::StartNew()
    while ((-not $clientTask.IsCompleted) -and $sw2.ElapsedMilliseconds -lt 5000) { Start-Sleep -Milliseconds 20 }
    if (-not $clientTask.IsCompleted) { throw 'Timed out waiting for client response' }
    return $clientTask.GetAwaiter().GetResult()
}

function New-LoopbackListener([string]$SubPath) {
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        $tl = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
        $tl.Start()
        $port = ($tl.LocalEndpoint).Port
        $tl.Stop()
        $l = [System.Net.HttpListener]::new()
        $l.Prefixes.Add('http://127.0.0.1:' + $port + '/' + $SubPath + '/')
        try {
            $l.Start()
            return ,@($l, ('http://127.0.0.1:' + $port + '/' + $SubPath + '/'), $port)
        } catch {
            $l.Close()
            if ($attempt -eq 5) { throw }
        }
    }
}

$bundle = New-LoopbackListener 'api'
$listener = [System.Net.HttpListener]$bundle[0]
$baseUrl = [string]$bundle[1]
$serverPort = [int]$bundle[2]
$http = $null
$script:AllResp = New-Object System.Collections.ArrayList
$script:AllDisp = New-Object System.Collections.ArrayList
$script:Obs = @{}

try {
    $http = [System.Net.Http.HttpClient]::new()

    # 1. All 256 byte values binary echo
    $bin = New-Object byte[] 512
    for ($i = 0; $i -lt 512; $i++) { $bin[$i] = [byte]($i % 256) }
    $binB64 = [Convert]::ToBase64String($bin)
    $bc1 = [System.Net.Http.ByteArrayContent]::new($bin)
    $null = $script:AllDisp.Add($bc1)
    $script:Obs['srvBinLen'] = 0
    $rBin = Invoke-LoopbackExchange -Listener $listener -ClientStart {
        return $http.PostAsync($baseUrl + 'bin', $bc1)
    } -ServerHandle {
        param($ctx)
        $ms = [System.IO.MemoryStream]::new()
        $ctx.Request.InputStream.CopyTo($ms)
        $outB = $ms.ToArray()
        $script:Obs['srvBinLen'] = $outB.Length
        $ctx.Response.StatusCode = 200
        $ctx.Response.ContentType = 'application/octet-stream'
        $ctx.Response.ContentLength64 = $outB.Length
        $ctx.Response.OutputStream.Write($outB, 0, $outB.Length)
        $ctx.Response.Close()
        $ms.Dispose()
    }
    $null = $script:AllResp.Add($rBin)
    $backBin = $rBin.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
    $c1 = ([int]$rBin.StatusCode -eq 200) -and ($script:Obs['srvBinLen'] -eq 512) -and ($backBin.Length -eq 512) -and ([Convert]::ToBase64String($backBin) -eq $binB64)
    Emit 'all_256_byte_values_512_bytes_post_echo_losslessly_bool' $c1

    # 2. Multiple custom headers + User-Agent + echoed response headers
    $hm = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $baseUrl + 'hdr')
    $null = $hm.Headers.TryAddWithoutValidation('X-Trace-A', 'alpha-1')
    $null = $hm.Headers.TryAddWithoutValidation('X-Trace-B', 'beta-2')
    $null = $hm.Headers.TryAddWithoutValidation('User-Agent', 'DevTipsProbe/1.0')
    $script:Obs['ua'] = ''
    $rH = Invoke-LoopbackExchange -Listener $listener -ClientStart {
        return $http.SendAsync($hm)
    } -ServerHandle {
        param($ctx)
        $a = $ctx.Request.Headers['X-Trace-A']
        $b = $ctx.Request.Headers['X-Trace-B']
        $script:Obs['ua'] = $ctx.Request.UserAgent
        $ctx.Response.StatusCode = 200
        $ctx.Response.Headers.Add('X-Resp-A', $a)
        $ctx.Response.Headers.Add('X-Resp-B', $b)
        $bb = [System.Text.Encoding]::UTF8.GetBytes('headers-ok')
        $ctx.Response.ContentLength64 = $bb.Length
        $ctx.Response.OutputStream.Write($bb, 0, $bb.Length)
        $ctx.Response.Close()
    }
    $null = $script:AllResp.Add($rH)
    $hm.Dispose()
    $ra = $null; $rb = $null
    $okHa = $rH.Headers.TryGetValues('X-Resp-A', [ref]$ra)
    $okHb = $rH.Headers.TryGetValues('X-Resp-B', [ref]$rb)
    $c2 = $okHa -and $okHb -and (($ra -join ',') -eq 'alpha-1') -and (($rb -join ',') -eq 'beta-2') -and ($script:Obs['ua'] -eq 'DevTipsProbe/1.0')
    Emit 'multiple_custom_request_headers_useragent_and_response_headers_echo_exact_bool' $c2

    # 3. PUT, DELETE, PATCH methods
    $methodsList = New-Object System.Collections.ArrayList
    $statuses = @()
    $pc = [System.Net.Http.StringContent]::new('put-body')
    $null = $script:AllDisp.Add($pc)
    $uPut = $baseUrl + 'm/put'
    $rp1 = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.PutAsync($uPut, $pc) } -ServerHandle {
        param($ctx); $null = $methodsList.Add($ctx.Request.HttpMethod)
        $ctx.Response.StatusCode = 200; $ctx.Response.ContentLength64 = 2
        $b2 = [System.Text.Encoding]::UTF8.GetBytes('ok'); $ctx.Response.OutputStream.Write($b2, 0, 2); $ctx.Response.Close()
    }
    $rp2 = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.DeleteAsync($baseUrl + 'm/del') } -ServerHandle {
        param($ctx); $null = $methodsList.Add($ctx.Request.HttpMethod)
        $ctx.Response.StatusCode = 200; $ctx.Response.ContentLength64 = 2
        $b2 = [System.Text.Encoding]::UTF8.GetBytes('ok'); $ctx.Response.OutputStream.Write($b2, 0, 2); $ctx.Response.Close()
    }
    $patchMsg = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new('PATCH'), $baseUrl + 'm/patch')
    $rp3 = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.SendAsync($patchMsg) } -ServerHandle {
        param($ctx); $null = $methodsList.Add($ctx.Request.HttpMethod)
        $ctx.Response.StatusCode = 200; $ctx.Response.ContentLength64 = 2
        $b2 = [System.Text.Encoding]::UTF8.GetBytes('ok'); $ctx.Response.OutputStream.Write($b2, 0, 2); $ctx.Response.Close()
    }
    $patchMsg.Dispose()
    foreach ($rx in @($rp1, $rp2, $rp3)) { $null = $script:AllResp.Add($rx); $statuses += [int]$rx.StatusCode }
    $c3 = (($methodsList -join ',') -eq 'PUT,DELETE,PATCH') -and (($statuses -join ',') -eq '200,200,200')
    Emit 'put_delete_patch_methods_visible_on_server_all_return_200_bool' $c3

    # 4. Empty 200 response body
    $uEmpty = $baseUrl + 'empty200'
    $rE = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.GetAsync($uEmpty) } -ServerHandle {
        param($ctx)
        $ctx.Response.StatusCode = 200
        $ctx.Response.ContentLength64 = 0
        $ctx.Response.Close()
    }
    $null = $script:AllResp.Add($rE)
    $emptyArr = $rE.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
    $c4 = ([int]$rE.StatusCode -eq 200) -and ($emptyArr.Length -eq 0) -and ($rE.IsSuccessStatusCode -eq $true)
    Emit 'http_200_zero_length_response_body_decodes_cleanly_to_empty_bytes_bool' $c4

    # 5. Percent-encoded query RawUrl vs QueryString decoded
    $uQ = $baseUrl + 'search?q=a%2Fb%20c&tag=x'
    $script:Obs['qRaw'] = ''; $script:Obs['qQuery'] = ''; $script:Obs['qDecoded'] = ''
    $rQ = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.GetAsync($uQ) } -ServerHandle {
        param($ctx)
        $script:Obs['qRaw'] = $ctx.Request.RawUrl
        $script:Obs['qQuery'] = $ctx.Request.Url.Query
        $script:Obs['qDecoded'] = $ctx.Request.QueryString['q']
        $ctx.Response.StatusCode = 200
        $bq = [System.Text.Encoding]::UTF8.GetBytes($ctx.Request.QueryString['q'])
        $ctx.Response.ContentLength64 = $bq.Length
        $ctx.Response.OutputStream.Write($bq, 0, $bq.Length)
        $ctx.Response.Close()
    }
    $null = $script:AllResp.Add($rQ)
    $txtQ = $rQ.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $c5 = ($script:Obs['qQuery'] -eq '?q=a%2Fb%20c&tag=x') -and ($script:Obs['qRaw'] -eq ('/api/search' + $script:Obs['qQuery'])) -and ($script:Obs['qDecoded'] -eq 'a/b c') -and ($txtQ -eq 'a/b c')
    Emit 'percent_encoded_query_rawurl_and_decoded_querystring_exact_bool' $c5

    # 6. ProtocolVersion and loopback RemoteEndPoint
    $script:Obs['proto'] = ''; $script:Obs['isLoop'] = $false; $script:Obs['remPort'] = 0
    $uNet = $baseUrl + 'netinfo'
    $rNet = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.GetAsync($uNet) } -ServerHandle {
        param($ctx)
        $script:Obs['proto'] = $ctx.Request.ProtocolVersion.ToString()
        $script:Obs['isLoop'] = [System.Net.IPAddress]::IsLoopback($ctx.Request.RemoteEndPoint.Address)
        $script:Obs['remPort'] = $ctx.Request.RemoteEndPoint.Port
        $bNet = [System.Text.Encoding]::UTF8.GetBytes('net')
        $ctx.Response.StatusCode = 200
        $ctx.Response.ContentLength64 = $bNet.Length
        $ctx.Response.OutputStream.Write($bNet, 0, $bNet.Length)
        $ctx.Response.Close()
    }
    $null = $script:AllResp.Add($rNet)
    $c6 = ($script:Obs['proto'] -eq '1.1') -and ($script:Obs['isLoop'] -eq $true) -and ([int]$script:Obs['remPort'] -gt 0) -and ([int]$rNet.StatusCode -eq 200)
    Emit 'server_sees_http11_protocol_loopback_remote_endpoint_and_ephemeral_port_bool' $c6

    # 7. 64 KiB binary echo without truncation
    $big = [byte[]]::new(65536)
    for ($i = 0; $i -lt 65536; $i++) { $big[$i] = [byte](($i * 31 + 7) % 256) }
    $bigB64 = [Convert]::ToBase64String($big)
    $bcBig = [System.Net.Http.ByteArrayContent]::new($big)
    $null = $script:AllDisp.Add($bcBig)
    $script:Obs['srvBigLen'] = 0
    $uBig = $baseUrl + 'bigecho'
    $rBig = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.PostAsync($uBig, $bcBig) } -ServerHandle {
        param($ctx)
        $msB = [System.IO.MemoryStream]::new()
        $ctx.Request.InputStream.CopyTo($msB)
        $outBig = $msB.ToArray()
        $script:Obs['srvBigLen'] = $outBig.Length
        $ctx.Response.StatusCode = 200
        $ctx.Response.ContentLength64 = $outBig.Length
        $ctx.Response.OutputStream.Write($outBig, 0, $outBig.Length)
        $ctx.Response.Close()
        $msB.Dispose()
    }
    $null = $script:AllResp.Add($rBig)
    $backBig = $rBig.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
    $c7 = ($script:Obs['srvBigLen'] -eq 65536) -and ($backBig.Length -eq 65536) -and ([Convert]::ToBase64String($backBig) -eq $bigB64)
    Emit '64kib_binary_body_multipacket_post_and_full_echo_lossless_bool' $c7

    # 8. JSON StringContent and response MediaType
    $jsonText = '{"ok":true,"n":42}'
    $sc = [System.Net.Http.StringContent]::new($jsonText, [System.Text.Encoding]::UTF8, 'application/json')
    $null = $script:AllDisp.Add($sc)
    $script:Obs['srvJson'] = ''; $script:Obs['srvJsonCT'] = ''
    $uJ = $baseUrl + 'json'
    $rJ = Invoke-LoopbackExchange -Listener $listener -ClientStart { return $http.PostAsync($uJ, $sc) } -ServerHandle {
        param($ctx)
        $srj = [System.IO.StreamReader]::new($ctx.Request.InputStream, [System.Text.Encoding]::UTF8)
        $script:Obs['srvJson'] = $srj.ReadToEnd()
        $script:Obs['srvJsonCT'] = $ctx.Request.ContentType
        $ctx.Response.StatusCode = 200
        $ctx.Response.ContentType = 'application/json; charset=utf-8'
        $bj = [System.Text.Encoding]::UTF8.GetBytes('{"echo":true,"n":42}')
        $ctx.Response.ContentLength64 = $bj.Length
        $ctx.Response.OutputStream.Write($bj, 0, $bj.Length)
        $ctx.Response.Close()
    }
    $null = $script:AllResp.Add($rJ)
    $txtJ = $rJ.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $c8 = ($script:Obs['srvJson'] -eq $jsonText) -and ($script:Obs['srvJsonCT'].StartsWith('application/json')) -and ($rJ.Content.Headers.ContentType.MediaType -eq 'application/json') -and ($txtJ -eq '{"echo":true,"n":42}')
    Emit 'json_stringcontent_media_type_and_body_roundtrip_exact_bool' $c8

    # 9. Close directly without explicit Stop also stops listener and safe repeat Close
    $bCloseInfo = New-LoopbackListener 'closecheck'
    $lc = [System.Net.HttpListener]$bCloseInfo[0]
    $wasListeningBeforeClose = $lc.IsListening
    $lc.Close()
    $secondCloseThrew = $false
    try { $lc.Close() } catch { $secondCloseThrew = $true }
    $c9 = $wasListeningBeforeClose -and ($lc.IsListening -eq $false) -and (-not $secondCloseThrew)
    Emit 'direct_close_without_prior_stop_stops_listener_and_repeat_close_safe_bool' $c9

    # 10. Port released after Stop+Close so new listener can rebind same port
    $bReA = New-LoopbackListener 'rebind'
    $la = [System.Net.HttpListener]$bReA[0]
    $portRe = [int]$bReA[2]
    $la.Stop()
    $la.Close()
    $reboundOk = $false
    $lb = $null
    for ($t = 1; $t -le 20 -and -not $reboundOk; $t++) {
        $candB = [System.Net.HttpListener]::new()
        $candB.Prefixes.Add('http://127.0.0.1:' + $portRe + '/rebind/')
        try {
            $candB.Start()
            $lb = $candB
            $reboundOk = $true
        } catch {
            $candB.Close()
            Start-Sleep -Milliseconds 50
        }
    }
    $bListeningAfterRebind = ($null -ne $lb) -and ($lb.IsListening -eq $true)
    if ($null -ne $lb) { $lb.Stop(); $lb.Close() }
    $c10 = $bListeningAfterRebind
    Emit 'after_stop_and_close_same_port_can_be_rebound_by_new_httplistener_bool' $c10
} finally {
    foreach ($d in $script:AllDisp) { if ($null -ne $d) { try { $d.Dispose() } catch {} } }
    foreach ($r in $script:AllResp) { if ($null -ne $r) { try { $r.Dispose() } catch {} } }
    if ($null -ne $http) { try { $http.Dispose() } catch {} }
    if ($null -ne $listener) {
        try { if ($listener.IsListening) { $listener.Stop() }; $listener.Close() } catch {}
    }
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
all_256_byte_values_512_bytes_post_echo_losslessly_bool=true
multiple_custom_request_headers_useragent_and_response_headers_echo_exact_bool=true
put_delete_patch_methods_visible_on_server_all_return_200_bool=true
http_200_zero_length_response_body_decodes_cleanly_to_empty_bytes_bool=true
percent_encoded_query_rawurl_and_decoded_querystring_exact_bool=true
server_sees_http11_protocol_loopback_remote_endpoint_and_ephemeral_port_bool=true
64kib_binary_body_multipacket_post_and_full_echo_lossless_bool=true
json_stringcontent_media_type_and_body_roundtrip_exact_bool=true
direct_close_without_prior_stop_stops_listener_and_repeat_close_safe_bool=true
after_stop_and_close_same_port_can_be_rebound_by_new_httplistener_bool=true
```

前三条覆盖二进制保真、复杂请求头与多 HTTP 方法：`all_256_byte_values_512_bytes_post_echo_losslessly_bool=true` 把 0..255 两轮共 512 字节通过 `InputStream.CopyTo` 收齐并原样写回响应，客户端读回字节数组长度 512 且 Base64 完全相同；`multiple_custom_request_headers_useragent_and_response_headers_echo_exact_bool=true` 同时传入两个自定义头加自定义 `User-Agent`（服务端 `$ctx.Request.UserAgent` 读到精确字符串），服务端把自定义头反射到响应头由客户端 `TryGetValues` 原样读回；`put_delete_patch_methods_visible_on_server_all_return_200_bool=true` 依次发送 PUT、DELETE 和用 `HttpMethod('PATCH')` 构造的 PATCH，服务端观测方法拼接精确为 `'PUT,DELETE,PATCH'` 且三个响应状态码都是 200。

第四、五、六条验证空响应、URL 编码解码和协议元信息：`http_200_zero_length_response_body_decodes_cleanly_to_empty_bytes_bool=true` 验证 200 空 body（`ContentLength64` 为 0 直接 Close）客户端读回 0 长度字节数组；`percent_encoded_query_rawurl_and_decoded_querystring_exact_bool=true` 对含 `%2F` 和 `%20` 的查询串同时核对 `Url.Query`（原始编码）、`RawUrl`（精确等于 `'/api/search'` 加查询串）、`QueryString['q']`（解码为 `'a/b c'`）以及服务端回显该解码参数的响应体——三层表示各归其位；`server_sees_http11_protocol_loopback_remote_endpoint_and_ephemeral_port_bool=true` 确认 `ProtocolVersion` 为 `'1.1'`、远端地址 `IsLoopback` 为 True 且客户端临时端口大于 0（服务端返回的短文本一并正常读到 200 状态）。

第七、八条覆盖较大负载与标准 JSON 内容：`64kib_binary_body_multipacket_post_and_full_echo_lossless_bool=true` 用 65536 字节确定性伪随机模式（`(i*31+7)%256`）经回环 TCP 多包 POST 并由服务端完整 echo 回来，验证服务端收到的字节长度精确为 65536 且回包 Base64 与原文 100% 一致；`json_stringcontent_media_type_and_body_roundtrip_exact_bool=true` 用 `StringContent(json, UTF8, 'application/json')` 发送 JSON，确认服务端读到的字符串与 Content-Type 前缀、响应的 `MediaType`（`'application/json'`）及响应 JSON 文本全部精确匹配。

最后两条把监听器关闭与端口释放做彻底：`direct_close_without_prior_stop_stops_listener_and_repeat_close_safe_bool=true` 验证新启动监听器不显式 `Stop` 直接 `Close()` 也能把 `IsListening` 变 False，再调一次 `Close()` 也不抛错；`after_stop_and_close_same_port_can_be_rebound_by_new_httplistener_bool=true` 记录监听器 A 的动态端口号，`Stop()`+`Close()` 释放后立即创建监听器 B 绑定**完全相同端口与前缀**（配 20 次、每次 50ms 的短重试吸收内核释放延迟），成功 `Start()` 且 `IsListening` 为 True 后正常关闭 B。

## 注意事项与适用边界

- 本文回环测试绑定 `http://127.0.0.1:`，在 Windows PowerShell 5.1 实测非管理员可直接启动；若改为 `localhost`、本机局域网 IP 或 `+`/`*` 通配主机名，可能触发 `http.sys` URLACL 权限检查（非管理员需 `netsh http add urlacl` 预留）。仅在受信开发机做本机测试，不要把未鉴权监听暴露到公网。
- 本文 `HttpListener` 与 `HttpClient` 响应 Body 读取使用了 `.GetAwaiter().GetResult()` 同步等待已完成（或 5 秒内即将完成）的 Task：在循环外已经通过轮询确认 `IsCompleted` 为 True 后调用它是安全的；若在未完成的 Task 上直接同步 `.Result`/`.GetAwaiter().GetResult()` 则可能长时间阻塞主线程。
- 测试高并发场景时不要在单线程轮询骨架里一次给同一个监听器启动多个未配对 `GetContextAsync` 却不逐个消费，容易把请求顺序与响应对象对应错；并发压测场景建议用真正的异步编排（`WhenAll` 或独立后台 runspace），本模板专为确定性功能与契约自测设计。
- HTTPS（`https://`）的 `HttpListener` 需要给 http.sys 绑定服务器证书指纹与端口（`netsh http add sslcert`），配置复杂度远高于 HTTP 回环；纯本地功能测试用 `http://127.0.0.1` 即可，客户端 TLS 协议版本另用专门 HTTPS 测试环境验证。
