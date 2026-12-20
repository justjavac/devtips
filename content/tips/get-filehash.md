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
