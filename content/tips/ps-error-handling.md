---
title: 'PowerShell try/catch 抓不到错误？加上 -ErrorAction Stop'
slug: ps-error-handling
summary: 'PowerShell 非终止错误默认不进 catch！加 -ErrorAction Stop 让它变成可捕获错误。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 / PowerShell 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
