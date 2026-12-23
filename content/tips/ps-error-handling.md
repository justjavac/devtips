---
title: 'PowerShell try/catch 抓不到错误？加上 -ErrorAction Stop'
slug: ps-error-handling
summary: 'PowerShell 非终止错误默认不进 catch！加 -ErrorAction Stop 让它变成可捕获错误。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 / PowerShell 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['powershell', 'troubleshooting']
---

在 PowerShell 里写了 `try { Get-Content '不存在的文件' } catch { Write-Host "出错了" }`，运行后终端红字报错刷了一屏，但 `catch` 块里的 `Write-Host` **根本没执行**，脚本还接着往下跑、最后退出码甚至是 0！这不是 PowerShell 的 bug，而是它「**终止错误（Terminating Error）**」和「**非终止错误（Non-Terminating Error）**」的双轨机制。

## 两类错误的区别

- **非终止错误**：某个 cmdlets 处理某一个对象时失败了（比如文件不存在、单个注册表项读不到），但 cmdlets 本身还想继续处理管道里的下一个对象。默认它会往 `$Error` 变量里塞一条记录、往标准错误流写红字，然后**继续执行下一行语句，不触发 `try/catch`**。
- **终止错误**：语法解析失败、运行时致命异常（如除零、空引用调用方法），会直接中断当前语句块并进入 `catch`。

对于文件读写、网络请求这类操作，你希望「只要有一个步骤失败，整个操作立即中止并走 catch」，就必须把非终止错误升级为终止错误。

## 实测对比：加不加 `Stop` 时 `catch` 的行为差异

把「加 `-ErrorAction Stop`」和「不加 `Stop`（用 `SilentlyContinue` 展示静默场景）」放进同样的 `try/catch` 结构里运行，用布尔变量记录 `catch` 是否执行过。下面是在 PowerShell 7.7.1 上的真实运行结果。

```powershell
try { Get-Item C:\missing-xyz.txt -ErrorAction Stop } catch { "caught" }
```

```text
caught
# catch 块确实被执行
```

```powershell
$b=$false; try { Get-Item C:\missing-xyz.txt -ErrorAction SilentlyContinue } catch { $b=$true }; $b
```

```text
without Stop (SilentlyContinue) -> catch executed: False   # False：未加 Stop 时 catch 根本没进
```

![PowerShell try/catch 抓不到错误？加上 -ErrorAction Stop 终端实测输出截图](/images/ps-error-handling-output.png)

对照这两种结果，可以整理出一张错误处理速查表：

| 写法 | 终端是否打印红字 | 是否进入 `catch` | 脚本是否继续往下跑 |
|---|---|---|---|
| 默认（`ErrorAction Continue`） | 打印红字 | **不进入** | 继续执行下一行 |
| `-ErrorAction SilentlyContinue` | 静默（不打印） | **不进入** | 继续执行下一行 |
| `-ErrorAction Stop` | 进入 `catch` 由你决定 | **进入** | 取决于 `catch` 里是否 `throw` |

注意 `-ErrorAction SilentlyContinue` 的常见误解：很多人以为它能让 `try/catch` 接管错误，其实它只是把错误提示藏起来，同样不会触发 `catch`，错误只是悄悄写进了 `$Error` 列表。

落地建议：部署/安装脚本在开头加 `$ErrorActionPreference = 'Stop'`，关键 cmdlets 再用 `-ErrorAction Stop` 明确标注；调用外部 `.exe`（如 `git`、`npm`）时另加 `if ($LASTEXITCODE -ne 0) { throw "命令失败" }`，两套机制一起用才不会带病继续。

## 三种控制方式怎么选

| 方式 | 写法 | 作用范围 | 适用场景 |
|---|---|---|---|
| 单个命令指定 | `Get-Item $p -ErrorAction Stop` | 仅这一条 cmdlets 调用 | **最推荐**：精确控制关键步骤，不影响其他无关语句 |
| 整段脚本全局设置 | `$ErrorActionPreference = 'Stop'` | 当前脚本作用域内所有 cmdlets | 部署/构建脚本希望「任何一步出错立即停」时使用 |
| try/catch 只抓异常但调用方不管 | `try { ... } catch { throw }` | 捕获处理完再抛出 | 包装层函数需要补充上下文信息后继续往上抛 |

### `$ErrorActionPreference` 的几个常见值

- `Continue`（默认）：打印错误并继续执行下一条命令；
- `Stop`：遇到非终止错误也立即抛出并进入外层 `try/catch`；
- `SilentlyContinue`：**不打印红字，直接继续执行**（同样不进 `catch`！很多人以为用了 `-ErrorAction SilentlyContinue` 就能让 `try/catch` 接管，其实它是让错误彻底静默消失，连错误记录都照样进 `$Error` 列表）；
- `Inquire`：遇到错误弹出提示问用户怎么处理（自动化脚本里禁用，否则半夜跑批挂住等人按键）。

## 让外部原生命令（exe）的错误也能被捕获

注意：`try/catch` 和 `-ErrorAction Stop` **只对 PowerShell 的 cmdlets 有效**。如果你调的是 `git`、`npm`、`python` 这类外部 `.exe` 程序，它们返回非 0 退出码不会触发 PowerShell 的异常！

- **PowerShell 7.4+**：支持自动把非零退出码转成异常：
  ```powershell
  $PSNativeCommandUseErrorActionPreference = $true
  try {
      git checkout nonexistent-branch-xyz
  } catch {
      Write-Error "git 命令执行失败"
  }
  ```
- **所有版本通用、最可靠的写法**：手动检查自动变量 `$LASTEXITCODE`：
  ```powershell
  git checkout nonexistent-branch-xyz 2>$null
  if ($LASTEXITCODE -ne 0) {
      throw "git 执行失败，退出码：$LASTEXITCODE"
  }
  ```

把「PowerShell cmdlets 用 `-ErrorAction Stop`」和「外部 exe 命令检查 `$LASTEXITCODE -ne 0`」这两条规则在脚本里同时落实好，你的自动化脚本才算真正做到了「出错必停、失败可知」，不会带着半成品结果继续跑下去。

## 常见报错与排查对照

PowerShell 里 cmdlet 和原生 exe 是两套错误机制，下面 5 类情况是自动化脚本「静默失败继续跑」的重灾区：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| git、scp 或编译器已经报错退出，脚本却继续往下执行且 $? 显示 True | 原生程序退出码非零不会自动变成 PowerShell 错误，$? 只表示上一条 PowerShell 语句是否成功执行 | 每次调用外部命令后立即检查 $LASTEXITCODE，非 0 就 throw；PS 7.4+ 也可设 $PSNativeCommandUseErrorActionPreference = $true |
| 开启 $PSNativeCommandUseErrorActionPreference 后，工具正常打一行进度/警告到 stderr 也进 catch | 该开关会把原生命令写到 stderr 的文本包装成错误记录并按错误策略处理 | 对习惯往 stderr 写进度条的 CLI 保持默认 $false，改用退出码判断成败；stderr 用 2>临时文件 单独留存 |
| PS 5.1 中 try { git ... 2>&1 } catch 报 NativeCommandError，且 catch 抓到的内容缺行 | 2>&1 把 stderr 每行包装成 ErrorRecord，遇到 ErrorActionPreference=Stop 时第一行 stderr 就提前终止执行 | 需要捕获完整原生 stderr 时不要用 2>&1 混入输出流，改为 2> $errFile 重定向到临时文件，执行完用 Get-Content -Raw 读取 |
| 自己写的重试函数里用 Write-Output 打印每次尝试日志，调用方拿到返回值后属性全乱了 | PowerShell 函数里任何未接收的输出都会并入返回值管道，调用方赋值时日志字符串和业务对象混在一起 | 进度日志用 Write-Host 或 [Console]::WriteLine 直接写控制台，函数内部只 return 最终业务对象 |
| 函数内部 catch 里处理了错误，但调用方完全不知道失败过 | catch 块里只做了日志记录没有重新抛出，错误被吞掉且脚本继续以退出码 0 结束 | 局部恢复不了就执行 throw（原样重抛保留堆栈）或 throw "上下文信息: $($_.Exception.Message)"，让顶层统一决定退出码 |

## 进阶实战：带指数退避与干净返回对象的原生命令重试器

网络请求、远端 API 或文件锁经常「前两次超时、第三次成功」。下面脚本生成一个真实的外部 Node 命令模拟这种抖动（第 1、2 次写 stderr 并以退出码 7 退出，第 3 次输出 JSON 并以 0 退出），再用一个生产可用的重试函数包装它。注意函数内部日志走的是 `Write-Host`，不会污染返回给调用方的结构化对象。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$work = Join-Path ([IO.Path]::GetTempPath()) ('errlab-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null

function Invoke-NativeWithRetry {
    param(
        [string]$FilePath,
        [string[]]$ArgumentList,
        [int]$MaxAttempts = 4,
        [int]$BaseDelayMs = 40
    )
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        $errFile = Join-Path ([IO.Path]::GetTempPath()) ('err-' + [guid]::NewGuid().ToString('N') + '.log')
        try {
            $stdout = & $FilePath @ArgumentList 2>$errFile
            $code = $LASTEXITCODE
            $stderrText = ''
            if (Test-Path -LiteralPath $errFile) {
                $stderrText = (Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue)
                if ($null -eq $stderrText) { $stderrText = '' }
            }
            if ($code -eq 0) {
                return [pscustomobject]@{ Success = $true; Attempt = $attempt; StdOut = ($stdout -join "`n"); StdErr = $stderrText.Trim() }
            }
            Write-Host ("attempt={0} exit={1} stderr={2}" -f $attempt, $code, $stderrText.Trim())
        } finally {
            Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
        }
        if ($attempt -lt $MaxAttempts) {
            Start-Sleep -Milliseconds ($BaseDelayMs * [math]::Pow(2, $attempt - 1))
        }
    }
    return [pscustomobject]@{ Success = $false; Attempt = $MaxAttempts; StdOut = ''; StdErr = 'max attempts reached' }
}

try {
    $flakyJs = Join-Path $work 'flaky.mjs'
    @'
import fs from 'node:fs';
const counter = process.argv[2];
let n = 0;
if (fs.existsSync(counter)) n = Number(fs.readFileSync(counter, 'utf8'));
n += 1;
fs.writeFileSync(counter, String(n));
if (n < 3) {
  process.stderr.write(`temporary timeout on attempt ${n}\n`);
  process.exit(7);
}
process.stdout.write(JSON.stringify({ ok: true, attempt: n }) + '\n');
'@ | Set-Content -LiteralPath $flakyJs -Encoding utf8

    $counterFile = Join-Path $work 'count.txt'
    $r = Invoke-NativeWithRetry -FilePath 'node' -ArgumentList @($flakyJs, $counterFile) -MaxAttempts 4 -BaseDelayMs 30
    if ($r -is [array]) { throw 'function return value polluted by progress output' }
    if (-not $r.Success -or $r.Attempt -ne 3) { throw 'retry wrapper did not succeed on attempt 3' }
    Write-Output ("retry_final success={0} attempt={1} stdout={2}" -f $r.Success, $r.Attempt, $r.StdOut.Trim())

    try {
        Get-Content -LiteralPath (Join-Path $work 'no-such-file.txt') -ErrorAction Stop | Out-Null
    } catch {
        Write-Output ("catch_terminating type={0} fqid={1}" -f $_.Exception.GetType().Name, $_.FullyQualifiedErrorId)
    }

    & cmd /c "exit 5" 2>$null
    Write-Output ("native_exit_code={0}" -f $LASTEXITCODE)
    if ($LASTEXITCODE -ne 5) { throw 'LASTEXITCODE check failed' }
    Write-Output 'ALL_ASSERTIONS_PASSED'
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
```

在干净的临时沙盒环境（PowerShell 7.7.1（调用本机 node v26.13.1 作为外部原生命令））中跑完这段脚本后返回码为 0，控制台输出逐行如下：

```text
attempt=1 exit=7 stderr=temporary timeout on attempt 1
attempt=2 exit=7 stderr=temporary timeout on attempt 2
retry_final success=True attempt=3 stdout={"ok":true,"attempt":3}
catch_terminating type=ItemNotFoundException fqid=PathNotFound,Microsoft.PowerShell.Commands.GetContentCommand
native_exit_code=5
ALL_ASSERTIONS_PASSED
```

真实输出依次打印了 `attempt=1 exit=7` 和 `attempt=2 exit=7` 两次失败尝试，第 3 次拿到 `{"ok":true,"attempt":3}` 并成功返回单个 `PSCustomObject`（脚本专门断言了 `$r -is [array]` 为假，确认返回值没被日志行撑成数组）。后面两行对照了 PowerShell 原生错误的捕获结果：`Get-Content -ErrorAction Stop` 抛出的是 `ItemNotFoundException`（`FullyQualifiedErrorId` 为 `PathNotFound,Microsoft.PowerShell.Commands.GetContentCommand`），而原生命令 `cmd /c "exit 5"` 结束后体现的失败信号是 `$LASTEXITCODE=5`。写跨平台脚本时把这两套信号分开处理，比盲目把所有 stderr 都当异常稳定得多。

## 什么时候选它，什么时候换别的

PowerShell 脚本可靠性的一条分水岭是：把「需要失败即停」的命令显式升级成终止错误，并把外部程序退出码纳入判断。

- 文件/注册表等 cmdlet 操作必须成功才继续往下跑：加 `-ErrorAction Stop` 并配 `try/catch`，避免默认非终止错误导致后续步骤在错误前提下继续执行。
- 调用 git、npm、编译器等外部 exe：以 `$LASTEXITCODE -ne 0` 为主要失败判据；stderr 里有输出不代表失败，PS 5.1 里 `2>&1` 叠加 `$ErrorActionPreference='Stop'` 反而容易触发假异常。
- 给多人共用的模块或自动化脚本：在函数顶部设 `$ErrorActionPreference = 'Stop'` 收敛局部行为，捕获后无法恢复的异常用 `throw` 重抛让顶层以非零退出码结束。
- 调用的外部接口偶发超时抖动需要重试：写带退避的重试包装时把进度日志用 `Write-Host` 输出，只用 `return` 返回业务结果对象，防止日志字符串污染返回值管道。
