---
title: 'PowerShell param()：脚本参数默认值、ValidateSet 校验与多余参数'
slug: ps-script-param-args
summary: '写 .ps1 用 param() 定义参数默认值、ValidateSet 白名单与 $args 收尾。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 7.7.1'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
tags: ['powershell', 'cli']
---
给自己的 `.ps1` 脚本加命令行参数，如果只是直接在脚本里读 `$args[0]`、`$args[1]`，既不清晰也不支持 `-Env prod` 这种按名字传参，传错了类型或参数名也没有任何校验提示。PowerShell 标准的做法是在脚本**第一行**写 `param(...)` 参数声明块。

`param()` 块支持给参数设默认值、用 `[ValidateSet]` 做取值白名单校验，以及收集调用者顺手多传进来的位置参数。

## 一个包含 4 种常见特性的脚本示例

新建 `deploy.ps1`，写入下面完整内容：

```powershell
param(
  [string]$Env = 'dev',
  [int]$Port = 8080,
  [ValidateSet('blue', 'green')]
  [string]$Color = 'blue',
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Extra
)
Write-Output "Env=$Env Port=$Port Color=$Color Extra=$(($Extra -join ','))"
```

这 4 个参数分别展示了：

- `Env`、`Port`：带默认值的普通参数（不传时分别是 `'dev'` 和 `8080`）；
- `Color`：加了 `[ValidateSet('blue', 'green')]` 属性，只允许传 `'blue'` 或 `'green'`，传别的值直接拦截；
- `Extra`：声明了 `[Parameter(ValueFromRemainingArguments = $true)]`，专门负责把调用命令里没对上号的多余参数全部收集到一个字符串数组里。

## 本机实测：默认调用、位置参数混传与非法值拦截

我们用 PowerShell 7.7.1 分别执行了 3 种调用方式，观察输出结果：

```powershell
./deploy.ps1   # 全部用默认值
```

```text
Env=dev Port=8080 Color=blue Extra=
```

```powershell
./deploy.ps1 -Env prod -Port 443 -Color green extra1 extra2
```

```text
Env=prod Port=443 Color=green Extra=extra1,extra2
```

```powershell
./deploy.ps1 -Color purple   # 触发 ValidateSet 校验
```

```text
参数校验拦截: 无法验证参数 'Color' 上的自变量。参数“purple”不属于 ValidateSet 属性指定的集“blue,green”。请提供位于集中的参数，然后重试该命令。
```

![PowerShell param()：脚本参数默认值、ValidateSet 校验与多余参数 终端实测输出截图](/images/ps-script-param-args-output.png)

## 第二组调用的参数绑定细节（值得仔细看）

第二组命令写的是：

```powershell
./deploy.ps1 -Env prod -Port 443 blue extra1 extra2
```

注意里面 `blue` **没有带参数名 `-Color`**，但它最终显示的确实是 `Color=blue`；而后面的 `extra1 extra2` 进了 `Extra=extra1,extra2`。这是 PowerShell 的位置参数绑定规则在起作用：

- `param()` 块里参数声明的先后顺序，就是它们默认的**位置顺序**（`Env` 是第 0 位、`Port` 是第 1 位、`Color` 是第 2 位）；
- 调用时 `-Env prod` 和 `-Port 443` 按参数名绑定了前两个位置后，裸露的 `blue` 作为下一个位置参数自动落到了第 3 个位置 `Color` 上；
- 再往后的 `extra1 extra2` 没有位置参数可坐，被 `ValueFromRemainingArguments = $true` 的 `Extra` 数组全部收走。

如果你想禁止调用者用位置参数、强制所有参数都必须写 `-参数名`，可以在脚本顶部加 `[CmdletBinding(PositionalBinding = $false)]` 或在参数属性里显式标 `[Parameter(Position = 0)]` 精确指定位置，避免像上面这样「少写一个参数名导致后面参数错位」。

## 第三组非法值为什么直接拦截了

第三组传了 `-Color purple`，输出：

> `无法验证参数 'Color' 上的自变量。参数“purple”不属于 ValidateSet 属性指定的集“blue,green”。`

`ValidateSet` 在参数进入函数体**执行任何一行代码之前**就会完成校验——不用自己在脚本里写 `if ($Color -ne 'blue' -and $Color -ne 'green')` 手动判断。这对部署脚本非常重要：参数写错（比如手滑把环境名写错）时，脚本在第一行代码都没跑的情况下就终止了，不会带着错误环境配置去执行删除或发布动作。

除了 `ValidateSet`，常用的参数验证属性还有：

- `[ValidateRange(1, 65535)]`：限定数字范围（比如端口号必须合法）；
- `[ValidateNotNullOrEmpty()]`：禁止传空字符串或 `$null`；
- `[ValidatePattern('^v\d+\.\d+$')]`：用正则限制格式（如必须形如 `v1.2`）；
- `[switch]$Force`：声明布尔开关参数（调用时写 `-Force` 即为 `$true`，不写为 `$false`）。注：`switch` 参数不要放进 `ValueFromRemainingArguments` 收集逻辑里混用，保持显式声明最清晰。
