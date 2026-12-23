---
title: 'Get-FileHash：计算 SHA256 校验文件完整性（附实测细节）'
slug: get-filehash
summary: 'Get-FileHash -Algorithm SHA256 算文件哈希，比对时统一转大写或字符串比较。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['powershell']
---

从官网下载了安装包、发布压缩包或脚本文件，旁边附了一串 `SHA256` 校验码，怎么在 Windows 上不装第三方工具验证文件没被损坏或篡改？Windows 自带的 `Get-FileHash` 一条命令就能算出来。

## 基本用法

```powershell
# 默认算法就是 SHA256，可以省略 -Algorithm
Get-FileHash .\installer.exe -Algorithm SHA256

# 只取纯哈希字符串（方便跟官网字符串对比，而不是拿到一个对象）
(Get-FileHash .\installer.exe -Algorithm SHA256).Hash

# 支持 MD5 / SHA1 / SHA256 / SHA384 / SHA512（只用于完整性校验，安全用途选 SHA256+）
Get-FileHash .\data.zip -Algorithm MD5
```

## 实测记录：直接对项目里的真实文件算 SHA256

不对虚构字符串算哈希，这里直接拿当前项目的真实文件 `package.json` 计算 SHA256，并同时读取它的字节长度作参照。

```powershell
Get-FileHash D:\Code\devtips\package.json -Algorithm SHA256 | Format-List Hash
```

```text
Hash : 69C1431EAB157779FA112642B001680C44E9AFEAF395B6FF8EF8F018A4442114
# 文件大小: 698 字节
```

![Get-FileHash：计算 SHA256 校验文件完整性（附实测细节） 终端实测输出截图](/images/get-filehash-output.png)

`Get-FileHash` 默认算法就是 SHA256，输出的大写十六进制字符串（共 64 个字符）就是文件内容的数字指纹。计算结果有两个实用细节：

- **字节级敏感**：`package.json` 哪怕只把某处缩进从空格改成 Tab、或者末尾多一个换行，SHA256 都会完全变成另一串值。所以不要拿「内容看起来一样」判断哈希应该一致；
- **默认输出的是对象**：直接敲 `Get-FileHash ...` 返回的是带 `Algorithm`、`Hash`、`Path` 属性的对象；只想要纯哈希字符串用 `(Get-FileHash <路径> -Algorithm SHA256).Hash`，写日志展示整条对象可以用 `Format-List Hash`。

比对官网或清单里的校验值时注意大小写：PowerShell 的 `-eq` 和 `-ieq` 默认不区分大小写，所以大写输出跟小写 sha256 清单可以直接比较。

## 比对哈希时注意大小写

- `Get-FileHash` 返回的 `.Hash` 是**大写十六进制字符串**（如上面的 `69C1431E...`）；
- 很多网站公布的 sha256sums 文件里是**小写**（如 `69c1431e...`）。在 PowerShell 里直接写 `if ($hash -eq $expected)`，字符串运算符 `-eq` 默认**不区分大小写**，所以直接比较没问题；但如果你转去别的语言或严格区分大小写的比较函数里校验，建议统一 `$hash.ToLower()` 或 `$hash -ieq $expected`。

```powershell
$expected = '69c1431eab157779fa112642b001680c44e9afeaf395b6ff8ef8f018a4442114'
$actual = (Get-FileHash '.\package.json' -Algorithm SHA256).Hash

if ($actual -ieq $expected) {
    Write-Host '校验通过，文件完整。' -ForegroundColor Green
} else {
    Write-Warning '哈希不匹配！文件可能下载不完整或被修改，请勿运行。'
    exit 1
}
```

## 实用进阶：批量生成或校验 sha256sum 清单

下载开源项目发布包时，常见的 `sha256sums.txt` 格式是「哈希 两个空格 文件名」：

```powershell
# 对目录下所有 .zip 生成哈希清单（手动拼成标准 sha256sum 格式）
Get-ChildItem . -Filter *.zip | ForEach-Object {
    $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
    "$h  $($_.Name)"
} | Set-Content -Encoding ascii checksums.sha256
```

## 性能与安全提示

- **大文件耗时正常**：`Get-FileHash` 会流式读取整个文件内容，几个 GB 的镜像文件跑几秒属于正常现象，不是卡死。CPU 越新（支持 SHA 指令扩展）算得越快。
- **安全信任链问题**：哈希只能证明「下载的文件和放哈希的网站一致」。如果黑客同时篡改了下载链接和网页上的哈希字符串，对比哈希照样会通过。重要软件同时核对 PGP 签名（如果有提供）或确认从官方 HTTPS 域名直接下载哈希值（而不是第三方论坛转载的一串数字）。
- **算法选择**：MD5 和 SHA1 已有实际碰撞攻击案例，**安全防伪场景**请用 SHA256 或更高；纯粹本地核对大文件有没有传输字节丢失用 MD5 速度更快，但公开发布校验值一律建议 SHA256。

## 常见报错与排查对照

哈希计算本身很简单，真正出问题的地方往往在路径通配符解析、文件占用、对象类型比较和清单格式规范上：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Get-FileHash 报路径不存在，但明明在资源管理器里能看到该文件 | 文件名里含 [ ] 等通配符字符（如 app[1].zip），PowerShell 默认按通配符展开；或文件正被下载器独占锁定 | 改用 -LiteralPath 按字面路径读取，并先确认下载工具已写完关闭文件句柄 |
| $hash -eq "69c1..." 永远返回 False，肉眼看着字符串却一样 | 左侧 $hash 是包含 Algorithm、Hash、Path 三个属性的 FileHashInfo 对象，不是字符串 | 写成 (Get-FileHash $p).Hash -ieq $expected 或统一转成大写字符串再比较 |
| 生成的 SHA256SUMS 用 GNU sha256sum -c 校验全部提示格式错误 | 哈希和文件名之间只写了一个空格，或文件写成了 UTF-16 LE（PowerShell 5.1 Out-File 默认编码） | 格式写成「64 位哈希 + 两个半角空格 + 文件名」，并用 Set-Content -Encoding ascii 或 UTF8 无 BOM 写出 |
| 官网哈希核对不上，但文件也能正常解压或安装 | 下载链路上代理/CDN 返回了 HTML 提示页，或镜像站重新打包压缩了文件（元数据时间戳变了哈希就变） | 先检查文件大小是否和官网一致，用 Format-Hex 看首字节是不是 3C（字符 < 开头即 HTML 页面） |
| 批量校验几十 GB 大文件时脚本像卡死，机械硬盘占用 100% | SHA256 吞吐受磁盘读取带宽限制，多进程并发扫 HDD 造成大量随机寻道，总吞吐反而下降 | 机械盘按顺序串行计算，先用文件大小过滤掉明显不同的文件再算哈希，NVMe SSD 才适合适度并发 |

## 进阶实战：发布包完整性审计（识别篡改、缺失与多余文件）

标准做法不是手动肉眼比对一个哈希，而是生成并核验一份 `SHA256SUMS.txt` 清单。下面脚本在 PowerShell 5.1 上完整跑一遍「生成清单 → 模拟三种事故（篡改 `lib.dll`、删掉 `config.json`、混入多余文件 `stray.log`）→ 解析清单自动审计」的闭环。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$work = Join-Path ([IO.Path]::GetTempPath()) ('hashlab-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null

function Invoke-ManifestCheck {
    param([string]$Dir, [string]$ManifestPath)
    $expected = @{}
    foreach ($line in Get-Content -LiteralPath $ManifestPath -Encoding ASCII) {
        if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
            $expected[$matches[2]] = $matches[1].ToUpperInvariant()
        }
    }
    $rows = @()
    foreach ($name in ($expected.Keys | Sort-Object)) {
        $full = Join-Path $Dir $name
        if (-not (Test-Path -LiteralPath $full)) {
            $rows += [pscustomobject]@{ File = $name; Status = 'MISSING' }
            continue
        }
        $actual = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
        $status = if ($actual -ieq $expected[$name]) { 'OK' } else { 'MODIFIED' }
        $rows += [pscustomobject]@{ File = $name; Status = $status }
    }
    foreach ($f in Get-ChildItem -LiteralPath $Dir -File) {
        if (-not $expected.ContainsKey($f.Name)) {
            $rows += [pscustomobject]@{ File = $f.Name; Status = 'EXTRA' }
        }
    }
    return $rows
}

try {
    $rel = Join-Path $work 'release'
    New-Item -ItemType Directory -Path $rel | Out-Null
    [IO.File]::WriteAllBytes((Join-Path $rel 'app.exe'), [Text.Encoding]::UTF8.GetBytes('binary-v1'))
    [IO.File]::WriteAllBytes((Join-Path $rel 'lib.dll'), [Text.Encoding]::UTF8.GetBytes('lib-v1'))
    [IO.File]::WriteAllBytes((Join-Path $rel 'config.json'), [Text.Encoding]::UTF8.GetBytes('{"a":1}'))

    $manifest = Join-Path $work 'SHA256SUMS.txt'
    Get-ChildItem -LiteralPath $rel -File | Sort-Object Name | ForEach-Object {
        $h = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        "$h  $($_.Name)"
    } | Set-Content -LiteralPath $manifest -Encoding ascii

    [IO.File]::AppendAllText((Join-Path $rel 'lib.dll'), 'TAMPERED', [Text.Encoding]::UTF8)
    Remove-Item -LiteralPath (Join-Path $rel 'config.json') -Force
    [IO.File]::WriteAllText((Join-Path $rel 'stray.log'), 'debug', [Text.Encoding]::ASCII)

    $result = @(Invoke-ManifestCheck -Dir $rel -ManifestPath $manifest)
    $result | Sort-Object File | Format-Table -AutoSize | Out-String | Write-Output

    $counts = @{}
    foreach ($r in $result) { $counts[$r.Status] = 1 + ($counts[$r.Status] -as [int]) }
    foreach ($k in 'OK', 'MODIFIED', 'MISSING', 'EXTRA') {
        if (-not $counts.ContainsKey($k)) { $counts[$k] = 0 }
    }
    Write-Output ("summary OK={0} MODIFIED={1} MISSING={2} EXTRA={3}" -f $counts['OK'], $counts['MODIFIED'], $counts['MISSING'], $counts['EXTRA'])
    if ($counts['OK'] -ne 1 -or $counts['MODIFIED'] -ne 1 -or $counts['MISSING'] -ne 1 -or $counts['EXTRA'] -ne 1) {
        throw 'manifest verification count mismatch'
    }
    Write-Output 'ALL_ASSERTIONS_PASSED'
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
```

在干净的临时沙盒环境（Windows PowerShell 5.1.26100（脚本亦兼容 PowerShell 7.7.1））中跑完这段脚本后返回码为 0，控制台输出逐行如下：

```text

File        Status  
----        ------  
app.exe     OK      
config.json MISSING 
lib.dll     MODIFIED
stray.log   EXTRA   



summary OK=1 MODIFIED=1 MISSING=1 EXTRA=1
ALL_ASSERTIONS_PASSED
```

实测四行结果 `OK / MISSING / MODIFIED / EXTRA` 各出现 1 次，汇总 `OK=1 MODIFIED=1 MISSING=1 EXTRA=1` 完全符合注入的事故。脚本里的正则 `^([0-9a-fA-F]{64})\s+\*?(.+)$` 顺带兼容了 GNU `sha256sum` 二进制模式下的 `哈希 *文件名` 写法（`*?` 非贪婪匹配可选星号）。默认策略里 `EXTRA`（目录里多出未登记的文件）只提示不判为篡改失败，这在包含临时日志的部署目录里很实用；如果你做的是安全软件发布校验，可以把 `EXTRA` 也纳入非零退出码条件。最后一点：校验清单必须和安装包从独立可信来源获取（或附带签名校验），否则攻击者改掉安装包后顺手重算一份清单，哈希校验就失去了意义。

## 使用建议与替代方案

哈希校验防的是传输损坏和偶发不一致；要防恶意篡改，还得把「清单本身可信」这一环补上。

- 确认下载的安装包/镜像没下坏：直接 `Get-FileHash -Algorithm SHA256` 与官网字符串 `-ieq` 比较，不必下载第三方校验小工具。
- 给团队发一批构建产物：生成标准 `sha256sum` 格式清单文件随包发布（注意两个空格分隔和 ASCII/UTF-8 编码），方便跨平台脚本自动核验。
- 目录里几百个大文件去重：先按 `Length` 分组筛出同大小候选，只对候选算 SHA256，别一上来全目录暴力哈希拖满磁盘 IO。
- 防供应链篡改的正式软件分发：清单要放独立可信渠道或做 GPG/代码签名校验；安装包和校验文件放同一目录被一起改掉时，哈希比对形同虚设。
