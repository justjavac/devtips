---
title: 'Get-FileHash：计算 SHA256 校验文件完整性（附实测细节）'
slug: get-filehash
summary: 'Get-FileHash -Algorithm SHA256 算文件哈希，比对时统一转大写或字符串比较。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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

## 本机实测结果

在临时文件中写入字符串 `devtips-checksum`（共 16 个 ASCII 字节，不含换行）后计算 SHA256，本机实际输出：

```powershell
(Get-FileHash $tmpf -Algorithm SHA256).Hash
(Get-Item $tmpf).Length
```

```text
A4D1298BCC45CB7CD6C89C35391CE7A0F2BA03B68A9ED5285858CBF8C8448F96
file size bytes: 16
```

把这段 16 字节内容对应的 SHA256 放在这里做个直观参照：哪怕文件里**只多一个换行符**（比如用记事本保存时自动加了 `\r\n`），算出来的哈希就会完全变成另一串完全不同的值。

## 比对哈希时注意大小写

- `Get-FileHash` 返回的 `.Hash` 是**大写十六进制字符串**（如上面的 `A4D1298B...`）；
- 很多网站公布的 sha256sums 文件里是**小写**（如 `a4d1298b...`）。在 PowerShell 里直接写 `if ($hash -eq $expected)`，字符串运算符 `-eq` 默认**不区分大小写**，所以直接比较没问题；但如果你转去别的语言或严格区分大小写的比较函数里校验，建议统一 `$hash.ToLower()` 或 `$hash -ieq $expected`。

```powershell
$expected = 'a4d1298bcc45cb7cd6c89c35391ce7a0f2ba03b68a9ed5285858cbf8c8448f96'
$actual = (Get-FileHash '.\data.zip' -Algorithm SHA256).Hash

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
