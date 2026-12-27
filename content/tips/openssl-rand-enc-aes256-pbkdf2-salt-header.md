---
title: OpenSSL rand 与 AES-256-CBC 实测：Base64 折行、Salted__ 头、PBKDF2 与错口令边界
slug: openssl-rand-enc-aes256-pbkdf2-salt-header
summary: rand 的 base64 超 64 字符折行；enc 应加 pbkdf2，解密失败仍可能写出大量残字节
category: network-security
tools:
- openssl
toolVersion: OpenSSL 3.2.1 (Git for Windows, Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- openssl
- security
- crypto
- aes
- pbkdf2
- encryption
---

用 OpenSSL 做两件事的频率极高：生成随机密钥/令牌（`openssl rand`），以及用口令给文件做对称加解密（`openssl enc -aes-256-cbc`）。这两组命令看起来简单，实测却埋着一串跨平台坑：Base64 超过 64 字符会折行、很多人以为的单行参数 `-A` 在 `rand` 里根本不存在、Base64 解码在某些组合下 rc=0 却解出 0 字节；加解密不加 `-pbkdf2` 时 stderr 报警告却返回 0，而输错口令返回 1 时磁盘上仍会留下上万字节的乱码文件。

本文全部命令在 Windows 本机实跑，OpenSSL 版本为 `OpenSSL 3.2.1 30 Jan 2024`（Git for Windows 自带），完整二进制路径为 `C:/Program Files/Git/usr/bin/openssl.exe`。Git Bash 中直接敲 `openssl` 调用的也是 3.2.1；Python `subprocess` 示例用完整路径常量 `OSSL` 传参数列表；PowerShell 里用 `&` 调用完整路径并以 `$LASTEXITCODE` 判断退出码。

所有密钥、盐和密文都在临时目录里生成和清理，示例口令仅用于一次性测试文件。`text` 展示块中的文本行尾统一整理为 LF，涉及换行字节本身（LF 还是 CRLF、有无末尾换行）的地方，都会用 Python 的 `repr` 或字节长度单独标出原始观测值。

## openssl rand 的字节含义、hex 长度与 num 参数位置坑

`openssl rand` 最后一个位置参数 `num` 表示的是**生成多少个原始随机字节（熵字节数）**，而不是你想要的输出字符串长度。生成后的字符串长度由编码方式决定：
- 加 `-hex`：每个字节转成两个十六进制字符（实测为小写字符集 `0-9a-f`），所以 `N` 字节对应 **2N 个 hex 字符**，再加末尾换行符。`-hex 16` 是 16 字节（128 位熵）对应 32 个 hex 字符；`-hex 32` 是 32 字节（256 位熵）对应 64 个 hex 字符。
- 加 `-base64`：每 3 个字节编码成 4 个 Base64 字符，字符数（不含换行）为 `4 × ceil(N/3)`（不能整除 3 时末尾带 1 或 2 个 `=` 填充），并且默认每 64 字符折一次行（下一节细讲）。

还有一个 OpenSSL 3 参数解析顺序坑：**`num` 位置参数必须放在所有选项的后面**。比如写 `openssl rand -hex 16 -out hex.txt` 把 `-out` 放到了 `16` 后面，会直接报错退出且不生成文件；正确顺序是 `openssl rand -out hex.txt -hex 16`（所有带值/开关选项在前，单独的数字 `16` 在最后）。

下面用 Python 直接捕获原始字节（不经过 MSYS shell 文本管道），验证各参数下的真实字节数、末尾字节与选项顺序报错：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, timeout=20)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        for args in [("rand", "-hex", "16"), ("rand", "-hex", "32")]:
            r = run(*args)
            body = r.stdout[:-1]
            charset_ok = all(chr(c) in "0123456789abcdef" for c in body)
            print("cmd=", " ".join(args), "rc=", r.returncode, "stdout_total_bytes=", len(r.stdout),
                  "last_byte=", r.stdout[-1:], "ends_lf_not_crlf=", r.stdout.endswith(b"\n") and not r.stdout.endswith(b"\r\n"),
                  "body_len=", len(body), "lower_hex_charset_ok=", charset_ok)

        # Correct -out order vs wrong order
        ok_raw = run("rand", "-out", "raw32.bin", "32")
        print("rand_-out_raw32.bin_32 rc=", ok_raw.returncode, "file_bytes_len=", Path("raw32.bin").stat().st_size)

        ok_hex_out = run("rand", "-out", "hex16.txt", "-hex", "16")
        fb = Path("hex16.txt").read_bytes()
        print("rand_-out_hex16.txt_-hex_16 rc=", ok_hex_out.returncode, "file_total_bytes=", len(fb), "file_ends_with=", repr(fb[-2:]))

        bad_ord = run("rand", "-hex", "16", "-out", "never_created.txt")
        print("wrong_order_num_before_out rc=", bad_ord.returncode, "file_exists=", Path("never_created.txt").exists(),
              "stderr_lines=", bad_ord.stderr.decode().strip().splitlines())
    finally:
        os.chdir(old)
```

本机真实输出（随机 hex 内容每次不同，长度、字符集与返回码完全固定）：

```text
cmd= rand -hex 16 rc= 0 stdout_total_bytes= 33 last_byte= b'\n' ends_lf_not_crlf= True body_len= 32 lower_hex_charset_ok= True
cmd= rand -hex 32 rc= 0 stdout_total_bytes= 65 last_byte= b'\n' ends_lf_not_crlf= True body_len= 64 lower_hex_charset_ok= True
rand_-out_raw32.bin_32 rc= 0 file_bytes_len= 32
rand_-out_hex16.txt_-hex_16 rc= 0 file_total_bytes= 33 file_ends_with= b'f\n'
wrong_order_num_before_out rc= 1 file_exists= False stderr_lines= ['rand: Extra option: "16"', 'rand: Use -help for summary.']
```

注意看 `wrong_order_num_before_out` 的报错 `rand: Extra option: "16"`：它把 `16` 当成了多余参数，说明 OpenSSL 的参数解析在遇到第一个位置参数后就不会再把后面的 `-out` 当作正常选项依次处理了。记住“**选项在前，数字 `num` 在最后**”就不会再遇到这个报错。

另外关于换行：上面直接由原生 Python `subprocess` 捕获时，`rand` 文本输出末尾是单个 `\n`（LF，`ends_lf_not_crlf=True`）。但在 **Git Bash 管道**里捕获 OpenSSL 文本输出时行尾会变成 `\r\n`（CRLF），下一节用 `od` 做十六进制查看能看到 `0d 0a`；而在 bash 里用命令替换 `v=$(openssl rand -hex 16)` 赋值时，bash 会自动剥掉末尾换行，`${#v}` 实测正好是 `32`（下一节 bash 块也会验证）。如果需要原始二进制随机字节（比如直接当 AES 密钥文件），用 `openssl rand -out raw.bin 32` 最干净——实测文件正好 32 字节，无编码也无换行。

## rand -base64 的 64 字符折行规律与 -A 参数纠偏

日常用 `openssl rand -base64 32` 生成令牌，看起来永远是一行 44 个字符（末尾 `=` 加换行）。于是很多人以为 `rand -base64` 输出天生单行，一旦换成生成 64 字节或 128 字节随机数就傻眼了——**默认输出会按每行 64 个 Base64 字符折行**。

临界点正好在 64 个 Base64 字符：因为 3 字节编成 4 字符，64 字符对应 **48 字节**原始随机数据。所以只要 `num ≤ 48`，Base64 结果不超过 64 字符，永远只有一行；一旦 `num` 超过 48（例如 49），就会出现第二行。

下表是同一台机器上 `openssl rand -base64 N` 的真实行长度统计（字符数不含换行，stdout 总字节数包含所有行尾 `\n`，每行末尾各一个 `\n`）：

| `num`（字节数） | 各非空行字符数 | stdout 总字节数（含换行） | 说明 |
| --- | --- | --- | --- |
| `32` | `[44]` | 45 | 44 字符，末尾 1 个 `=`，单行不折行 |
| `48` | `[64]` | 65 | 64 字符无填充，刚好满 64 字符临界行，仍是单行 |
| `49` | `[64, 4]` | 70 | 原始 68 字符折成 64 加 4 两行，总字节为 68 加两个换行 |
| `64` | `[64, 24]` | 90 | 原始 88 字符折成 64 加 24 两行，总字节 90 |
| `128` | `[64, 64, 44]` | 175 | 原始 172 字符折成三行，总字节 172 加三个换行 |

这些多行输出把换行去掉拼起来，解码后仍然是完整的 N 字节（本机用 Python `base64.b64decode` 验证 N=32/48/49/64/128 解码字节数全部准确）。但问题在于**“直接当单行字符串使用”的场景会被换行毁掉**：写进 `.env` 的单行变量只读到第一行或断行，写进 JSON 字符串必须转义换行，放进 HTTP 请求头或某些单行 token 配置里更不允许换行。所以凡是需要单行 Base64 的地方，必须主动控制不换行。

### -A 的真实归属：rand 不支持 -A，base64 子命令和 enc 才支持

网上很多示例写 `openssl rand -base64 64 -A`，说 `-A` 代表“单行不折行（all on one line）”。这个参数确实存在于 OpenSSL 里，但**它不在 `openssl rand` 子命令上**——在 OpenSSL 3.2.1 的 `openssl rand -help` 中输出选项只有 `-out`、`-base64`、`-hex`，根本没有 `-A`。

`-A` 真正属于 **`openssl base64` 编码器子命令**（以及 `openssl enc` 配合 `-a` 使用时）。在 `openssl base64` 上，`-A` 表示 `encode or decode in one line`：编码时不折行且**连最后的换行符也不输出**，解码时按单行模式解码。

下面这段 Python 实测 `rand` 加 `-A` 的两种写法、以及用 `openssl base64 -A` 得到单行无换行输出的精确字节表现：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, timeout=20)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        a1 = run("rand", "-base64", "-A", "64")
        a2 = run("rand", "-base64", "64", "-A")
        print("rand_base64_-A_64 rc=", a1.returncode, "stdout_len=", len(a1.stdout), "stderr_lines=", a1.stderr.decode().strip().splitlines())
        print("rand_base64_64_-A rc=", a2.returncode, "stdout_len=", len(a2.stdout), "stderr_lines=", a2.stderr.decode().strip().splitlines())

        # Encode known deterministic bytes(range(64)) so base64 string itself is fixed and reproducible
        raw64 = bytes(range(64))
        b_def = subprocess.run([OSSL, "base64"], input=raw64, capture_output=True, timeout=20)
        b_A = subprocess.run([OSSL, "base64", "-A"], input=raw64, capture_output=True, timeout=20)
        print("base64_default_lines=", [len(l) for l in b_def.stdout.splitlines()], "total_bytes=", len(b_def.stdout))
        print("base64_A_total_bytes=", len(b_A.stdout), "ends_with_newline=", b_A.stdout.endswith(b"\n"), "line_lengths=", [len(l) for l in b_A.stdout.splitlines()])
        print("base64_A_content_for_bytes_0_to_63=", b_A.stdout.decode("ascii"))
    finally:
        os.chdir(old)
```

本机真实输出（`bytes(range(64))` 是固定测试输入，所以最后一行 Base64 字符串在任何机器上都相同）：

```text
rand_base64_-A_64 rc= 1 stdout_len= 0 stderr_lines= ['rand: Unknown option: -A', 'rand: Use -help for summary.']
rand_base64_64_-A rc= 1 stdout_len= 0 stderr_lines= ['rand: Extra option: "64"', 'rand: Use -help for summary.']
base64_default_lines= [64, 24] total_bytes= 90
base64_A_total_bytes= 88 ends_with_newline= False line_lengths= [88]
base64_A_content_for_bytes_0_to_63= AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==
```

结论非常明确：
- `openssl rand -base64 -A 64` 返回 **rc=1**，stderr 报 `rand: Unknown option: -A`；`openssl rand -base64 64 -A` 也返回 **rc=1**（报 `Extra option: "64"`），两者 stdout 都是 0 字节，不会给你任何随机数。在依赖这两个命令生成密钥的脚本里，如果不检查返回码，后面拿到的会是空字符串！
- `openssl base64 -A` 编码 64 字节得到正好 **88 字节**输出（`88 = 4 × ceil(64/3)`），末尾是 `==` 字符本身，**没有末尾换行符**（`ends_with_newline=False`）。

因此对 64 字节随机数生成单行无换行 Base64，最干净的写法是：

`openssl rand 64 | openssl base64 -A`

前半段 `openssl rand 64` 不加 `-hex` 也不加 `-base64` 时输出**原始二进制随机字节**（64 字节原样字节流，不编码不换行），后半段 `openssl base64 -A` 把这 64 字节编码成单行 88 字符且不追加换行。在交互式终端里直接敲这条命令，因为末尾没有换行，下一行命令提示符会紧贴着 `==` 显示；想另起一行看清结果可以加 `; echo`，而在脚本管道里消费时它正好给你 88 字节干净字符串。生成 Base64 字符串也可先 `rand -out` 落原始文件再 `openssl base64 -A -in file`，或直接用 `-hex N`（hex 本身从不折行，长度固定 2N）。

接下来是 Git Bash 管道换行和 Base64 解码的一个连环大坑，全部实测给你看：
1. **Git Bash 管道里的 OpenSSL 文本行尾是 CRLF（`0d 0a`）。** 用 `openssl rand -hex 4 | od -An -tx1` 看十六进制，末尾确实是 `0d 0a`。因此对 `rand -base64 64` 的输出用 `tr -d '\n'` 只删 LF 时，两行的换行处各残留一个 `\r`（一个夹在 88 字符中间、一个在末尾），`wc -c` 数出来是 **90** 个字符而不是 88；写 **`tr -d '\r\n'`** 同时删掉 CR 和 LF 后才是干净的 **88**。
2. **解码器 `-A` 与换行的错配会出现“rc=0 却输出 0 字节”！** 本机实测两种反直觉组合：- 把默认折行的多行 Base64 交给 `openssl base64 -d -A`：返回码是 **0**，但输出是 **0 字节**（静默空结果）。
- 把 `openssl base64 -A` 产出的单行无换行字符串交给**不加 `-A` 的默认 `openssl base64 -d`**：默认解码器按行等换行符，单行末尾没有换行时同样在 EOF 不吐出数据，返回码也是 **0**，输出也是 **0 字节**！在 bash 管道里因为每个阶段都返回 0，连 `PIPESTATUS` 数组都是 `0 0 0 0`，最后一道 `wc -c` 打印 `0`，非常隐蔽。

下面用一段本机 Git Bash 真实运行的代码把 `od`、两种 `tr`、默认 `-d`、`-d -A`、补换行以及各段 `PIPESTATUS` 一次跑清楚：

```bash

set +e
echo "--- hex 4 od bytes (note 0d 0a at end in Git Bash pipe) ---"
openssl rand -hex 4 | od -An -tx1

echo "--- tr and wc -c checks ---"
openssl rand -base64 64 | tr -d '\n' | wc -c
openssl rand -base64 64 | tr -d '\r\n' | wc -c

echo "--- decode mismatch cases ---"
openssl rand -base64 64 | openssl base64 -d -A | wc -c
echo "PIPESTATUS_multiline_to_dA=${PIPESTATUS[*]}"
openssl rand 64 | openssl base64 -A | openssl base64 -d | wc -c
echo "PIPESTATUS_A_to_plain_d=${PIPESTATUS[*]}"

echo "--- matching decode cases ---"
openssl rand -base64 64 | openssl base64 -d | wc -c
openssl rand 64 | openssl base64 -A | openssl base64 -d -A | wc -c
openssl rand 64 | openssl base64 -A | { cat; echo; } | openssl base64 -d | wc -c

v=$(openssl rand -hex 16)
echo "command_substitution_hex_len=${#v}"
```

本机 Git Bash 真实输出（脚本 stderr 为空；数字序列结构固定，第一行 hex 随机值本身每次不同）：

```text
--- hex 4 od bytes (note 0d 0a at end in Git Bash pipe) ---
 64 62 39 30 37 65 34 30 0d 0a
--- tr and wc -c checks ---
90
88
--- decode mismatch cases ---
0
PIPESTATUS_multiline_to_dA=0 0 0
0
PIPESTATUS_A_to_plain_d=0 0 0 0
--- matching decode cases ---
64
64
64
command_substitution_hex_len=32
```

最后两行对照结果说明，只要两端模式配套就能拿到准确的 64 字节：要么编码解码都用 `-A`（单行无换行配 `-d -A`），要么编码端 `-A` 后补上换行符（`{ cat; echo; }`）再接普通 `-d`；最稳妥的默认多行编码配默认 `-d` 也正常工作。

给脚本写进一条铁律：**用 OpenSSL 做 Base64 解码时，绝不能只看退出码 rc=0——解码出来的字节长度必须一并检查**（比如预期解码出 32 字节 AES-256 密钥，解完就断言 `len(key_bytes) == 32`，不是 32 立即报错退出），否则上游一个换行差异就可能让你的服务拿一把 0 字节密钥继续跑或者报出离得更远的奇怪错误。

## AES-256-CBC 默认口令加密：弃用警告、Salted__ 头与密文长度

用 `openssl enc -aes-256-cbc` 加密时如果不指定 `-pbkdf2` 或 `-iter`，OpenSSL 3 会走旧式的 `EVP_BytesToKey` 口令派生路径。我们准备一份固定内容的 12345 字节明文（下面 Python 按固定公式写出，字节数与 SHA-256 都是确定可复现的），跑默认加密、默认解密并解析文件头：

```python
import subprocess, tempfile, os, hashlib
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
PASS = "CorrectHorse2026"
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, timeout=30)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        plain = (b"DevTips-enc-plaintext-line-0123456789ABCDEF\n" * 400)[:12345]
        Path("plain.bin").write_bytes(plain)
        print("plain_len=", len(plain), "plain_sha256=", hashlib.sha256(plain).hexdigest())

        e = run("enc", "-aes-256-cbc", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "legacy.enc")
        c = Path("legacy.enc").read_bytes()
        print("legacy_enc_rc=", e.returncode, "enc_stdout_len=", len(e.stdout), "enc_stderr_lines=", e.stderr.decode().splitlines(), "enc_stderr_repr=", repr(e.stderr))
        print("enc_file_total_len=", len(c), "expected_padded_body=", ((len(plain)//16)+1)*16)
        print("head8_ascii=", repr(c[:8]), "head8_hex=", c[:8].hex(), "salt8_hex_this_run=", c[8:16].hex(), "head16_hex_len=", len(c[:16].hex()))

        d = run("enc", "-d", "-aes-256-cbc", "-pass", "pass:" + PASS, "-in", "legacy.enc", "-out", "dec.bin")
        print("legacy_dec_default_rc=", d.returncode, "dec_stderr_same_warning=", d.stderr == e.stderr, "plain_matches=", Path("dec.bin").read_bytes() == plain)

        # Exact multiple of 16 bytes gets an extra full padding block
        Path("p16.bin").write_bytes(b"0123456789abcdef")
        run("enc", "-aes-256-cbc", "-pass", "pass:" + PASS, "-in", "p16.bin", "-out", "c16.enc")
        print("plain_16B_enc_file_total_len=", Path("c16.enc").stat().st_size, "(16 header + 32 body)")
    finally:
        os.chdir(old)
```

本机真实输出：

```text
plain_len= 12345 plain_sha256= a93d28cfdfaf47532281223531e7132f3c46c6adeeb4f957593fafa572fc2c06
legacy_enc_rc= 0 enc_stdout_len= 0 enc_stderr_lines= ['*** WARNING : deprecated key derivation used.', 'Using -iter or -pbkdf2 would be better.'] enc_stderr_repr= b'*** WARNING : deprecated key derivation used.\nUsing -iter or -pbkdf2 would be better.\n'
enc_file_total_len= 12368 expected_padded_body= 12352
head8_ascii= b'Salted__' head8_hex= 53616c7465645f5f salt8_hex_this_run= 8450e22dc3ea1988 head16_hex_len= 32
legacy_dec_default_rc= 0 dec_stderr_same_warning= True plain_matches= True
plain_16B_enc_file_total_len= 48 (16 header + 32 body)
```

把这段输出里确定不变的规律和每次变化的值分开：

1. **旧 KDF 警告：rc 仍为 0，且解密也会打印同样的警告。** 加密 stderr 两行是 `*** WARNING : deprecated key derivation used.` 和 `Using -iter or -pbkdf2 would be better.`（提示使用 `-iter` 或 `-pbkdf2` 派生密钥），但**返回码是 0，文件正常生成**。更值得注意的是，默认不加 `-pbkdf2` 去解密这个旧格式文件时，虽然成功还原了全部 12345 字节明文（`plain_matches=True`），stderr 里**依然打印完全相同的两行警告**。所以脚本里既不能因为 stderr 非空就判失败，也不能因为 rc=0 就忽略 KDF 已过时的事实——前者会在正常 legacy 解密时误报警，后者会让过时的 KDF 悄悄沿用多年。
2. **`Salted__` 文件头固定 16 字节。** 文件前 8 字节就是 ASCII 字符串 `Salted__`（`Salted` 六个字母后接**两个下划线**），十六进制严格等于 **`53616c7465645f5f`**（`53 61 6c 74 65 64 5f 5f`）。第 9 到第 16 字节（偏移 8 到 15）是本次随机生成的 **8 字节盐**（上面 `salt8_hex_this_run` 这 16 个十六进制字符每次加密都不同）。文件头里**没有**迭代次数、KDF 名称或密钥长度字段，只有魔数和这 8 字节盐。
3. **密文长度公式与 PKCS#7 填充。** AES 分组块大小固定为 **16 字节**（128 位，与密钥位数无关；AES-256 的 256 指的是密钥长度不是分组长度）。PKCS#7 填充把明文补齐到 16 字节的整数倍，规则是**永远补 1 到 16 字节**：明文 12345 字节补齐后是 `12352` 字节，加 16 字节盐头等于 **`12368`** 字节总文件。如果明文恰好是 16 的整数倍（上面 16 字节明文实验），也会额外再补一整块 16 字节填充，所以 16 字节明文加密后文件总长是 **48** 字节（16 头 + 32 主体），而不是 32 字节。收到一个密文文件，用「总长减 16 后必须是 16 的正整数倍」就能做第一道快速完整性粗检。

## PBKDF2、-iter 与默认 KDF 参数的实证（含 Python 重算密钥与 IV）

`-pbkdf2` 开关把口令派生从旧的 `EVP_BytesToKey` 切换到 PBKDF2（Password-Based Key Derivation Function 2）。这一节不只告诉你默认参数是多少，而是直接用 `openssl enc -p` 打印派生参数，再用 Python 按算法公式独立重算 key 和 IV，证明默认摘要和迭代次数。

先说明 `-p` 参数的行为（不要和打印 `iv` 的直觉混淆）：`-p` 会在派生出 salt、key、IV 后把它们打印到 **stdout**，同时密文照常写到 `-out` 指定的文件里（所以 `-p` 务必配合 `-out` 使用，否则 stdout 上会先打印三行文本再混上二进制密文）。输出的三行格式实测为 `salt=<大写hex>`、`key=<大写hex>`、`iv =<大写hex>`——注意 `iv` 后面是**先空格再 `=`**，解析时要兼容这一点。

**安全红线：`-p` 打印的是真实的对称加密密钥 key 和初始化向量 IV！** 下面代码在临时目录里用完即弃的测试口令上演示，打印的 key/IV 对临时随机盐派生；在生产环境绝对不要对真实数据开 `-p` 或把 `-p` 输出重定向进日志文件。

```python
import subprocess, tempfile, os, hashlib
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
PASS = "CorrectHorse2026"
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, timeout=30)

def parse_p(out_text):
    d = {}
    for ln in out_text.strip().splitlines():
        k, v = ln.split("=", 1)
        d[k.strip()] = bytes.fromhex(v.strip())
    return d

def evp_bytes_to_key(password, salt, klen, ilen, digest, count):
    out = b""
    prev = b""
    while len(out) < klen + ilen:
        blk = prev + password + salt
        for _ in range(count):
            blk = hashlib.new(digest, blk).digest()
        prev = blk
        out += blk
    return out[:klen], out[klen:klen+ilen]

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        plain = (b"DevTips-enc-plaintext-line-0123456789ABCDEF\n" * 400)[:12345]
        Path("plain.bin").write_bytes(plain)

        # PBKDF2 with explicit iter 10000 and -p
        rp = run("enc", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-p", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "pb.enc")
        pp = parse_p(rp.stdout.decode())
        hdr = Path("pb.enc").read_bytes()[:16]
        print("pb_p_rc_and_stderr_len=", rp.returncode, len(rp.stderr), "p_stdout_line_count=", len(rp.stdout.decode().splitlines()))
        print("pb_key_bytes_iv_bytes_salt_bytes=", len(pp["key"]), len(pp["iv"]), len(pp["salt"]))
        print("pb_salt_equals_header_bytes_8_to_15=", hdr[:8] == b"Salted__" and hdr[8:16] == pp["salt"])

        pb_match = None
        for dg in ["sha256", "sha512", "sha1", "md5"]:
            dk = hashlib.pbkdf2_hmac(dg, PASS.encode(), pp["salt"], 10000, dklen=len(pp["key"]) + len(pp["iv"]))
            if dk == pp["key"] + pp["iv"]:
                pb_match = dg
        print("pbkdf2_matching_digest_by_python_recompute=", pb_match)

        # Legacy EVP_BytesToKey with -p
        rl = run("enc", "-aes-256-cbc", "-p", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "leg.enc")
        pl = parse_p(rl.stdout.decode())
        leg_match = None
        for dg in ["sha256", "md5", "sha1"]:
            for cnt in [1, 5, 10000]:
                k, iv = evp_bytes_to_key(PASS.encode(), pl["salt"], len(pl["key"]), len(pl["iv"]), dg, cnt)
                if k == pl["key"] and iv == pl["iv"]:
                    leg_match = (dg, cnt)
        print("legacy_evp_bytes_to_key_matching_digest_and_count=", leg_match)

        # Iter default proof and -iter implies PBKDF2
        run("enc", "-aes-256-cbc", "-pbkdf2", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "def_it.enc")
        d10k = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-pass", "pass:" + PASS, "-in", "def_it.enc", "-out", "d10k.bin")
        d10k1 = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "10001", "-pass", "pass:" + PASS, "-in", "def_it.enc", "-out", "d10k1.bin")
        it_only = run("enc", "-aes-256-cbc", "-iter", "200000", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "it_only.enc")
        it_only_dec = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-pass", "pass:" + PASS, "-in", "it_only.enc", "-out", "it_only.dec")
        print("pbkdf2_only_dec_with_iter10000_rc_and_match=", d10k.returncode, Path("d10k.bin").read_bytes() == plain)
        print("pbkdf2_only_dec_with_iter10001_rc_and_err_first=", d10k1.returncode, d10k1.stderr.decode().splitlines()[0])
        print("iter_only_without_pbkdf2_enc_stderr_len=", len(it_only.stderr), "dec_with_pbkdf2_iter200000_rc_and_match=", it_only_dec.returncode, Path("it_only.dec").read_bytes() == plain)

        # Explicit -pbkdf2 -iter 200000 removes warning; header format unchanged
        p200 = run("enc", "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "p200.enc")
        c200 = Path("p200.enc").read_bytes()
        print("explicit_pbkdf2_iter200000_enc_rc_stderr_len_head8hex_len=", p200.returncode, len(p200.stderr), c200[:8].hex(), len(c200))
    finally:
        os.chdir(old)
```

本机真实输出（全部是布尔值、长度和确定性算法名称，跨运行稳定）：

```text
pb_p_rc_and_stderr_len= 0 0 p_stdout_line_count= 3
pb_key_bytes_iv_bytes_salt_bytes= 32 16 8
pb_salt_equals_header_bytes_8_to_15= True
pbkdf2_matching_digest_by_python_recompute= sha256
legacy_evp_bytes_to_key_matching_digest_and_count= ('sha256', 1)
pbkdf2_only_dec_with_iter10000_rc_and_match= 0 True
pbkdf2_only_dec_with_iter10001_rc_and_err_first= 1 bad decrypt
iter_only_without_pbkdf2_enc_stderr_len= 0 dec_with_pbkdf2_iter200000_rc_and_match= 0 True
explicit_pbkdf2_iter200000_enc_rc_stderr_len_head8hex_len= 0 0 53616c7465645f5f 12368
```

这组实测证据把 KDF 默认参数彻底坐实了：

- **默认消息摘要都是 SHA-256（不是老资料里的 MD5）**：用 Python 独立重算后，PBKDF2 匹配到的摘要算法是 `sha256`，旧式 `EVP_BytesToKey` 匹配到的组合也是 `('sha256', 1)`——即默认摘要 SHA-256、迭代次数仅 **1 次**！EVP_BytesToKey 的公式是反复把「上一轮的哈希值 `D_{i-1}` + 口令字节 + 盐」做哈希串联起来，凑够 32 字节 key 加 16 字节 IV（共 48 字节），count=1 意味着每个哈希块只算一次 SHA-256。迭代 1 次几乎不增加离线暴力破解口令的成本，这正是 OpenSSL 3 把它标为 deprecated 的根本原因。（很多人印象中“EVP_BytesToKey 默认 MD5”是 OpenSSL 1.0.x 时代的老印象，在 1.1.1 及以后包括 3.2.1 默认摘要已是 SHA-256。）
- **PBKDF2 默认迭代次数精确等于 10000**：只传 `-pbkdf2` 不加 `-iter` 加密后，用 `-pbkdf2 -iter 10000` 能完整解密且明文逐字节一致；改成 `-iter 10001` 立刻 `bad decrypt`（rc=1）。同时注意上面打印的 key 为 32 字节（64 hex 字符）、IV 为 16 字节（32 hex 字符）、PBKDF2 使用的 8 字节盐与文件头 `Salted__` 后面那 8 字节完全一致（`True`）。
- **消除警告只需 `-pbkdf2`，不要求必须带 `-iter`**：只加 `-pbkdf2`（默认 10000 轮）时 stderr 就是 0 字节（无警告）；显式加 `-pbkdf2 -iter 200000` 同样 stderr 为空且文件头仍是 `53616c7465645f5f`、总长度仍是 12368 字节。从 10000 轮提升到 200000 轮只改变了**派生密钥的过程**，密文文件外层格式（16 字节盐头 + PKCS#7 密文块）没有任何变化，所以文件本身看不出你用了多少轮迭代。
- **`-iter` 参数本身就隐含启用 PBKDF2**：只传 `-iter 200000` 不传 `-pbkdf2` 加密，stderr 也是 0 字节（无旧 KDF 警告），且可以用 `-pbkdf2 -iter 200000` 成功解密。尽管如此，为了代码自解释和可读性，建议团队规范统一显式写 `-pbkdf2 -iter <次数>`。

再补一个与盐长有关的边界细节（实测 `-saltlen`）：OpenSSL 文件头给盐留的位置**固定只有 8 字节**（所以 `-p` 默认 `salt=` 只有 16 个 hex 字符）。如果你手动加 `-saltlen 16` 把 PBKDF2 的盐长改成 16 字节，`-p` 打印出的 `salt=` 会变成 32 个 hex 字符（16 字节盐），可写入文件头的只能装下**前 8 字节盐**；结果是用默认参数（不带 `-saltlen`）去解密这份文件会 rc=1 报 `bad decrypt`，只有解密时也显式传 `-saltlen 16` 才能解回原文（本机实测 `dec_default_rc=1`、`dec_with_saltlen16_rc=0` 且明文一致）。**结论：盐长保持默认 8 字节，不要改 `-saltlen`，避免跨工具兼容和文件头存不下完整盐的问题。**

## KDF 参数不匹配矩阵与错口令的部分输出风险（重点实测）

前面已经证明：密文文件头里只有 8 字节盐，没有迭代次数，也没有“这是 PBKDF2 还是旧 KDF”的标志。因此解密时用的 KDF 类型和迭代次数只要和加密端不一致，就会派生出错误的 key 和 IV，把密文解成一堆随机字节，直到最后一块去填充时失败报 `bad decrypt`。

下面把连贯会话中测过的四组典型“加密—解密参数组合”列成对照表（文件均为 12345 字节明文加密出的 12368 字节密文，`-out` 指向新文件）：

| 加密时参数 | 解密时参数 | 解密返回码 | stderr 内容特征 | `-out` 解密文件最终大小 |
| --- | --- | --- | --- | --- |
| 默认（无 `-pbkdf2`） | 加 `-pbkdf2` | **1** | `bad decrypt` 加错误栈 1 行 | **12336 字节**（乱码） |
| `-pbkdf2`（默认 10000 轮） | 不加 `-pbkdf2` | **1** | 先两行旧 KDF 弃用警告，再 `bad decrypt` 与栈行 | **12336 字节**（乱码） |
| `-pbkdf2 -iter 200000` | `-pbkdf2`（未写 `-iter`，默认 10000） | **1** | `bad decrypt` 加错误栈 1 行 | **12336 字节**（乱码） |
| `-pbkdf2 -iter 200000` | `-pbkdf2 -iter 200000` | **0** | 空（无警告也无错误） | 12345 字节（原文） |

再看最关键的一组实验：**口令完全正确但 KDF 参数错**和**KDF 参数一致但口令错**，在 OpenSSL `enc` 的表现完全一样（都报 `bad decrypt`）。而输错口令时，不光返回码非 0，输出的字节流里还会提前写出大量垃圾字节！

本机在 `-pbkdf2 -iter 10000`、口令 `CorrectHorse2026` 加密的 12345 字节明文文件上，用错误口令 `WrongHorse9999` 分别测试「不写 `-out`（直接读 stdout 字节）」「写 `-out` 到文件」以及「10 字节超短明文」三种情况：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
PASS = "CorrectHorse2026"
WPASS = "WrongHorse9999"
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, timeout=30)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        plain = (b"DevTips-enc-plaintext-line-0123456789ABCDEF\n" * 400)[:12345]
        Path("plain.bin").write_bytes(plain)
        run("enc", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "pw.enc")

        # Case A: wrong password, no -out (stdout captured raw bytes)
        ra = subprocess.run([OSSL, "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-pass", "pass:" + WPASS, "-in", "pw.enc"], capture_output=True, timeout=30)
        print("A_stdout_mode_rc=", ra.returncode)
        print("A_plain_len=", len(plain), "A_stdout_bytes_written=", len(ra.stdout), "is_multiple_of_16=", len(ra.stdout) % 16 == 0)
        print("A_written_bytes_equal_plain_prefix=", ra.stdout == plain[:len(ra.stdout)], "unwritten_tail_bytes=", len(plain) - len(ra.stdout))
        print("A_stderr_line_count=", len(ra.stderr.decode().splitlines()), "A_stderr_first_line=", ra.stderr.decode().splitlines()[0])

        # Case B: wrong password with -out file
        rb = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-pass", "pass:" + WPASS, "-in", "pw.enc", "-out", "dec_wrong.bin")
        out_p = Path("dec_wrong.bin")
        print("B_out_file_mode_rc=", rb.returncode, "file_exists=", out_p.exists(), "file_size=", out_p.stat().st_size,
              "file_content_is_plain=", out_p.read_bytes() == plain)
        print("B_stderr_all_lines=", rb.stderr.decode().strip().splitlines())

        # Case C: tiny 10-byte plaintext (1 block after padding)
        Path("tiny.bin").write_bytes(b"0123456789")
        run("enc", "-aes-256-cbc", "-pbkdf2", "-pass", "pass:" + PASS, "-in", "tiny.bin", "-out", "tiny.enc")
        rc_t = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-pass", "pass:" + WPASS, "-in", "tiny.enc", "-out", "tiny_wrong.out")
        print("C_tiny_10B_cipher_file_len=", Path("tiny.enc").stat().st_size, "rc=", rc_t.returncode,
              "out_file_exists=", Path("tiny_wrong.out").exists(), "out_file_size=", Path("tiny_wrong.out").stat().st_size)

        # Case D: ciphertext corrupted (last byte XOR 1) with CORRECT password
        cb = bytearray(Path("pw.enc").read_bytes())
        cb[-1] ^= 0x01
        Path("corrupt.enc").write_bytes(bytes(cb))
        rd = subprocess.run([OSSL, "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-pass", "pass:" + PASS, "-in", "corrupt.enc"], capture_output=True, timeout=30)
        print("D_corrupt_cipher_with_right_pass_rc=", rd.returncode, "stdout_garbage_bytes=", len(rd.stdout), "err_first=", rd.stderr.decode().splitlines()[0])
    finally:
        os.chdir(old)
```

本机真实输出（A 中 stdout 乱码十六进制内容每次随机，但 12336 字节长度、rc=1、B 文件残留大小与 C 的 0 字节规律完全确定）：

```text
A_stdout_mode_rc= 1
A_plain_len= 12345 A_stdout_bytes_written= 12336 is_multiple_of_16= True
A_written_bytes_equal_plain_prefix= False unwritten_tail_bytes= 9
A_stderr_line_count= 2 A_stderr_first_line= bad decrypt
B_out_file_mode_rc= 1 file_exists= True file_size= 12336 file_content_is_plain= False
B_stderr_all_lines= ['bad decrypt', '100000000A000000:error:1C800064:Provider routines:ossl_cipher_unpadblock:bad decrypt:providers/implementations/ciphers/ciphercommon_block.c:107:']
C_tiny_10B_cipher_file_len= 32 rc= 1 out_file_exists= True out_file_size= 0
D_corrupt_cipher_with_right_pass_rc= 1 stdout_garbage_bytes= 12336 err_first= bad decrypt
```

把 A、B、C、D 四个结果连起来读，就能明白为什么“解密报错还留下文件/输出字节”是个高危陷阱：

- **为什么恰好写出 12336 字节？** AES-CBC 是分块密码，密文主体共 `12352 / 16 = 772` 个块。OpenSSL 流式处理时**边解密边写出**：前 771 个块解出来就直接写出到 stdout 或输出文件（`771 × 16 = 12336` 字节），只有解到最后一块做 PKCS#7 去填充校验时发现填充字节不对，才报 `bad decrypt` 并以 rc=1 终止，最后一块还没写出。明文原长 12345 字节，所以未写出尾部 9 字节（`12345 - 12336 = 9`），写出的 12336 字节里没有任何一块与原文相同（`A_written_bytes_equal_plain_prefix=False`）。
- **`bad decrypt` 在 stderr，stdout 里装的是解密数据本身。** 这点和 `openssl dgst` 完全相反：`enc` 报错的文字 `bad decrypt` 和错误栈行 `...:Provider routines:ossl_cipher_unpadblock:bad decrypt:...` 都在 **stderr**，而 **stdout 里放的是 12336 字节的二进制乱码**！如果你不加 `-out` 而是把解密输出 `>` 重定向到文件或接管道，错口令时这个文件里会被灌进 12336 字节乱码。
- **`-out` 文件存在和文件非空都不能作为成功判据。** B 组里 `-out` 文件存在且大小 12336 字节，rc 却是 1；而 C 组里 10 字节超短明文只有一个密文块（它本身就是末块），padding 失败时连这一块也不写出，于是 rc=1、`-out` 文件**也存在但大小为 0**。
- **D 组说明 `bad decrypt` 不等于“口令记错”。** 用正确口令但把密文最后一个字节异或改动 1 位，同样 rc=1 报 `bad decrypt` 并输出 12336 字节。所以 `bad decrypt` 可能代表：口令错、KDF 参数（`-pbkdf2`/`-iter`/`-md`/`-saltlen`）不匹配，或者**密文文件被截断、传输损坏、被人为篡改**。
- **CBC 无 MAC 认证的更深边界。** AES-CBC 本身不带消息认证码，`enc` 只能靠末块填充格式猜测口令对不对。理论上如果错口令恰好把末块解成以 `0x01` 结尾（概率约 1/256）或其它符合 PKCS#7 规则的填充字节序列，填充检查就会“误通过”，导致 rc=0 却输出一整个乱码文件！这就是为什么安全领域强调：**认证（防篡改）不能靠填充校验或“解密不报错”来保证。**

除了文件残留，还有一层 shell 管道掩盖风险：当你写 `openssl enc -d ... | gzip > out.gz` 时，bash **默认只取管道最后一个命令（`gzip`）的退出码**作为整条管道退出码。OpenSSL 解密失败吐了 18000 字节乱码到管道里，`gzip` 会把这些乱码当成正常数据压缩并返回 `0`——结果整条命令看起来“成功”了！下面这段本机 Git Bash 实测同时演示默认管道、`set -o pipefail` 与 `${PIPESTATUS[0]}` 的差别（以及 `-nosalt` 缺标志时的 `bad magic number`）：

```bash

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
cd "$TMPD"
python -c 'from pathlib import Path; Path("p.bin").write_bytes(b"abc123"*3000)'
openssl enc -aes-256-cbc -pbkdf2 -pass pass:RightPass -in p.bin -out c.enc

openssl enc -d -aes-256-cbc -pbkdf2 -pass pass:WrongPass -in c.enc 2>err1.txt | gzip > out_bad.gz
echo "default_pipeline_rc=$?"

set -o pipefail
openssl enc -d -aes-256-cbc -pbkdf2 -pass pass:WrongPass -in c.enc 2>err2.txt | gzip > out_bad2.gz
echo "pipefail_pipeline_rc=$?"
set +o pipefail

openssl enc -d -aes-256-cbc -pbkdf2 -pass pass:WrongPass -in c.enc 2>/dev/null | wc -c
echo "PIPESTATUS_openssl_then_wc=${PIPESTATUS[*]}"

openssl enc -aes-256-cbc -pbkdf2 -nosalt -pass pass:RightPass -in p.bin -out ns.enc
openssl enc -d -aes-256-cbc -pbkdf2 -pass pass:RightPass -in ns.enc -out ns_out.bin 2>ns_err.txt
echo "pbkdf2_nosalt_without_flag_rc=$? stderr=$(cat ns_err.txt) out_bytes=$(wc -c < ns_out.bin)"
```

本机 Git Bash 真实输出（`out_bad.gz` 被正常压缩出来但管道默认 rc 为 0；开启 `pipefail` 后管道返回 1）：

```text
default_pipeline_rc=0
pipefail_pipeline_rc=1
18000
PIPESTATUS_openssl_then_wc=1 0
pbkdf2_nosalt_without_flag_rc=1 stderr=bad magic number out_bytes=0
```

（注：`wc -c` 输出的 `18000` 即前 `1125` 个 16 字节块——原文 18000 字节本身正好 16 字节对齐，加密时额外补 16 字节得到 18016 字节共 1126 块密文，错口令时最后 1 块未写出；最后一组 `-nosalt` 文件不加 `-nosalt` 解密则报 `bad magic number`，下一节细讲。）

## 安全解密落地模板：先写临时文件、rc=0 才原子替换

综合上面的结论，安全的解密流程必须遵守四步：
1. 输出路径指向**同目录下的临时文件**（如 `目标文件.part`），不要直接写最终文件名，也不要不加 `-out` 把二进制丢给不检查 rc 的下游。
2. 同步等待 `openssl` 退出，**只在退出码 `rc == 0` 时**才执行重命名/替换到正式目标路径（同一文件系统内的 `mv` / `Path.replace` 是原子替换，不会把半截文件覆盖到已有好文件上）。
3. 只要 `rc != 0`（哪怕 1 或 255），**立即删除 `.part` 临时文件**，保证失败不会留下看似可用的目标文件或残块文件。
4. 业务方永远只读取正式目标路径，不读取 `.part` 文件。

下面给出 bash 和 Python 两个版本，并都在临时目录里对「错口令」和「正确口令」各跑一次验证。首先是 bash 版：

```bash

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
cd "$TMPD"
python -c 'from pathlib import Path; Path("plain.bin").write_bytes(b"secret payload data\n"*800)'
openssl enc -aes-256-cbc -pbkdf2 -iter 10000 -pass pass:CorrectPass123 -in plain.bin -out pw.enc

safe_decrypt() {
  local src="$1" dst="$2" pass="$3"
  local tmp="${dst}.part"
  rm -f "$tmp"
  if openssl enc -d -aes-256-cbc -pbkdf2 -iter 10000 -pass "pass:${pass}" -in "$src" -out "$tmp" 2>"${tmp}.err"; then
    rm -f "${tmp}.err"
    mv -f "$tmp" "$dst"
    return 0
  else
    local rc=$?
    rm -f "$tmp" "${tmp}.err"
    return "$rc"
  fi
}

rm -f ok.bin bad.bin
safe_decrypt pw.enc bad.bin WrongPass999
echo "bad_case_rc=$? bad_exists=$([ -e bad.bin ] && echo yes || echo no) part_exists=$([ -e bad.bin.part ] && echo yes || echo no)"
safe_decrypt pw.enc ok.bin CorrectPass123
echo "ok_case_rc=$? ok_matches_original=$(cmp -s plain.bin ok.bin && echo yes || echo no)"
```

本机真实运行输出（脚本自身 stderr 为空；错口令返回 1 且不留下任何目标文件与 `.part` 临时文件）：

```text
bad_case_rc=1 bad_exists=no part_exists=no
ok_case_rc=0 ok_matches_original=yes
```

对应的 Python 版本（用 `subprocess.run` 捕获 stderr 用于内部日志，`Path.replace` 在同目录完成原子替换）：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def safe_decrypt(cipher_path, out_path, password):
    out_p = Path(out_path)
    tmp_p = out_p.with_name(out_p.name + ".part")
    tmp_p.unlink(missing_ok=True)
    r = subprocess.run(
        [OSSL, "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "10000",
         "-pass", "pass:" + password, "-in", str(cipher_path), "-out", str(tmp_p)],
        capture_output=True, text=True, timeout=60,
    )
    if r.returncode != 0:
        tmp_p.unlink(missing_ok=True)
        # r.stderr holds "bad decrypt ..." etc.; log internally if needed, never treat tmp as valid
        return {"ok": False, "rc": r.returncode, "err_first": r.stderr.splitlines()[0] if r.stderr else ""}
    tmp_p.replace(out_p)
    return {"ok": True, "rc": 0, "size": out_p.stat().st_size}

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        plain = b"secret payload data\n" * 800
        Path("plain.bin").write_bytes(plain)
        subprocess.run([OSSL, "enc", "-aes-256-cbc", "-pbkdf2", "-iter", "10000", "-pass", "pass:CorrectPass123", "-in", "plain.bin", "-out", "pw.enc"], capture_output=True, timeout=30)

        print("py_bad_result=", safe_decrypt("pw.enc", "py_bad.bin", "WrongPass999"))
        print("py_bad_files_left=", sorted(p.name for p in Path(".").glob("py_bad*")))
        print("py_ok_result=", safe_decrypt("pw.enc", "py_ok.bin", "CorrectPass123"))
        print("py_ok_bytes_match=", Path("py_ok.bin").read_bytes() == plain)
    finally:
        os.chdir(old)
```

```text
py_bad_result= {'ok': False, 'rc': 1, 'err_first': 'bad decrypt'}
py_bad_files_left= []
py_ok_result= {'ok': True, 'rc': 0, 'size': 16000}
py_ok_bytes_match= True
```

## -pass 口令来源、-nosalt 的 bad magic number 与 -a/-A 边界

最后把口令怎么传给 `enc`、`-nosalt` 为什么报另一种错误、以及 `enc -a` 下的 `-A` 收个尾。

### -pass 的几种非交互口令来源

- `-pass pass:口令`：直接写在参数里，最简单但口令暴露在命令行参数和 shell 历史中，仅限测试。
- `-pass env:变量名`：从环境变量读取。本机实测加解密 rc 均为 0、stderr 为空、明文一致；下面 PowerShell 片段也会实跑验证。
- `-pass file:文件路径`：从文件第一行读取口令（文件里以换行结尾的口令行即可）。
- `-pass stdin`：从标准输入读一行口令，适合管道或脚本通过 stdin 注入（不给口令则 `enc` 交互提示输入）。

PowerShell 使用环境变量口令的实测代码：

```powershell

$ossl = "C:\Program Files\Git\usr\bin\openssl.exe"
$tmp = Join-Path $env:TEMP ("ps_enc_" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    Set-Location $tmp
    $env:ENC_DEMO_PASS = "CorrectHorse2026"
    [System.IO.File]::WriteAllBytes((Join-Path $tmp "p.bin"), [System.Text.Encoding]::UTF8.GetBytes("PowerShell env pass test`n"))
    & $ossl enc -aes-256-cbc -pbkdf2 -pass env:ENC_DEMO_PASS -in p.bin -out p.enc
    $rcEnc = $LASTEXITCODE
    & $ossl enc -d -aes-256-cbc -pbkdf2 -pass env:ENC_DEMO_PASS -in p.enc -out p.dec
    $rcDec = $LASTEXITCODE
    "PS_ENV_pass_enc_rc=$rcEnc dec_rc=$rcDec"
} finally {
    Set-Location $env:TEMP
    Remove-Item -Recurse -Force $tmp
}
```

```text
PS_ENV_pass_enc_rc=0 dec_rc=0
```

Python 侧对 `-pass file:`、`-pass stdin` 以及 `-nosalt`、`-a -A`、AES-GCM 边界一次测完：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
PASS = "CorrectHorse2026"
def run(*args, input_bytes=None):
    return subprocess.run([OSSL, *map(str, args)], input=input_bytes, capture_output=True, timeout=30)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        plain = b"CorrectHorse2026 misc test payload\n" * 50
        Path("plain.bin").write_bytes(plain)

        # file and stdin pass sources
        Path("pf.txt").write_text(PASS + "\n", encoding="utf-8", newline="\n")
        e_pf = run("enc", "-aes-256-cbc", "-pbkdf2", "-pass", "file:pf.txt", "-in", "plain.bin", "-out", "pf.enc")
        d_pf = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-pass", "file:pf.txt", "-in", "pf.enc", "-out", "pf.dec")
        e_si = run("enc", "-aes-256-cbc", "-pbkdf2", "-pass", "stdin", "-in", "plain.bin", "-out", "si.enc", input_bytes=(PASS + "\n").encode())
        d_si = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-pass", "stdin", "-in", "si.enc", "-out", "si.dec", input_bytes=(PASS + "\n").encode())
        print("pass_file_rcs_match=", (e_pf.returncode, d_pf.returncode), Path("pf.dec").read_bytes() == plain)
        print("pass_stdin_rcs_stderr_match=", (e_si.returncode, d_si.returncode), len(e_si.stderr), Path("si.dec").read_bytes() == plain)

        # -nosalt behavior (legacy KDF on both sides to isolate header difference)
        ns_e = run("enc", "-aes-256-cbc", "-nosalt", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "ns.enc")
        ns_b = Path("ns.enc").read_bytes()
        ns_d_ok = run("enc", "-d", "-aes-256-cbc", "-nosalt", "-pass", "pass:" + PASS, "-in", "ns.enc", "-out", "ns.dec")
        ns_d_noflag = run("enc", "-d", "-aes-256-cbc", "-pass", "pass:" + PASS, "-in", "ns.enc", "-out", "ns_noflag.dec")
        ns_d_pb_noflag = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-pass", "pass:" + PASS, "-in", "ns.enc", "-out", "ns_pb.dec")
        print("nosalt_file_len_vs_plain_and_head8hex=", len(ns_b), len(plain), ns_b[:8].hex())
        print("nosalt_dec_with_flag_rc_and_match=", ns_d_ok.returncode, Path("ns.dec").read_bytes() == plain)
        print("nosalt_dec_without_flag_rc_err_lines_outsize=", ns_d_noflag.returncode, ns_d_noflag.stderr.decode().strip().splitlines(), Path("ns_noflag.dec").stat().st_size)
        print("nosalt_dec_with_pbkdf2_but_no_nosalt_rc_err=", ns_d_pb_noflag.returncode, ns_d_pb_noflag.stderr.decode().strip().splitlines()[:1])

        # enc -a -A single-line base64 where -A IS supported
        ea = run("enc", "-aes-256-cbc", "-pbkdf2", "-a", "-A", "-pass", "pass:" + PASS, "-in", "plain.bin")
        enc_total_with_hdr = ((len(plain)//16)+1)*16 + 16
        print("enc_-a_-A_rc_stderr_len_stdout_len_newline_count=", ea.returncode, len(ea.stderr), len(ea.stdout), ea.stdout.count(b"\n"), "expected_chars=", ((enc_total_with_hdr + 2)//3)*4)
        Path("ea.txt").write_bytes(ea.stdout)
        da_plain = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-a", "-pass", "pass:" + PASS, "-in", "ea.txt")
        da_A = run("enc", "-d", "-aes-256-cbc", "-pbkdf2", "-a", "-A", "-pass", "pass:" + PASS, "-in", "ea.txt")
        print("dec_d_a_without_A_rc_outlen_stderr_first=", da_plain.returncode, len(da_plain.stdout), da_plain.stderr.decode().splitlines()[:1])
        print("dec_d_a_with_A_rc_matches=", da_A.returncode, da_A.stdout == plain)

        # AES-GCM on openssl enc unsupported
        g = run("enc", "-aes-256-gcm", "-pass", "pass:" + PASS, "-in", "plain.bin", "-out", "g.enc")
        print("enc_aes256gcm_rc_stderr_lines=", g.returncode, g.stderr.decode().strip().splitlines())
    finally:
        os.chdir(old)
```

本机真实输出：

```text
pass_file_rcs_match= (0, 0) True
pass_stdin_rcs_stderr_match= (0, 0) 0 True
nosalt_file_len_vs_plain_and_head8hex= 1760 1750 99cba8b698e8d189
nosalt_dec_with_flag_rc_and_match= 0 True
nosalt_dec_without_flag_rc_err_lines_outsize= 1 ['bad magic number'] 0
nosalt_dec_with_pbkdf2_but_no_nosalt_rc_err= 1 ['bad magic number']
enc_-a_-A_rc_stderr_len_stdout_len_newline_count= 0 0 2368 0 expected_chars= 2368
dec_d_a_without_A_rc_outlen_stderr_first= 1 0 ['error reading input file']
dec_d_a_with_A_rc_matches= 0 True
enc_aes256gcm_rc_stderr_lines= 1 ['enc: AEAD ciphers not supported', 'enc: Use -help for summary.']
```

逐项说明：
- **`-pass file:` 和 `-pass stdin` 实测均正常往返。** `file:` 读取文件首行作为口令；`stdin` 从标准输入管道读取口令加换行，stderr 也没有多余提示文字（非 tty 管道下安静读取）。不过提醒 `-pass stdin` 一次只消费标准输入的一行作为口令，如果同一管道后面还想继续喂数据要注意流已被读取的位置；环境变量方式（`-pass env:`）配合 PowerShell 设置 `$env:变量名` 实测两轮 rc 都是 0。无论 `env:` 还是 `file:`，都比明文写在 `pass:` 命令行参数里更不容易被进程列表直接看到。
- **`-nosalt` 的 `bad magic number` 与 `bad decrypt` 是两种不同错误。** 加 `-nosalt` 加密的文件没有 16 字节盐头，前 8 字节直接就是密文（长度比带盐版少 16 字节，等于补齐后的明文块长）。这种文件用带 `-nosalt` 的解密可以正常解开；但如果不加 `-nosalt` 去解（无论是否加 `-pbkdf2`），解密器在派生密钥**之前**先读文件前 8 字节期望看到魔数 `Salted__`，结果读到的是密文，于是直接报 **`bad magic number`** 并返回 rc=1，输出 **0 字节**。
  所以排障时可以这样区分：**看到 `bad magic number` 优先怀疑文件根本不是 OpenSSL `enc` 带盐文件（例如把未加密的明文喂给了 `enc -d`、文件头部被截掉/损坏、或者源文件是 `-nosalt` 格式漏传了 `-nosalt`）；看到 `bad decrypt` 则文件魔数 `Salted__` 已经通过了，是派生密钥后的数据块/padding 阶段出了问题（口令错、KDF 参数错或密文中途损坏）。**
  尽管 `-nosalt` 机制清楚，实际使用中仍强烈建议**永远保留默认盐**：无盐时相同口令派生固定密钥与 IV，相同明文前缀产生相同首块密文，还容易受预计算彩虹表攻击。
- **`-A` 在 `enc -a` 下确实是合法参数。** 实测 `enc -a -A` 输出的单行 Base64 没有任何换行符（连最后一个 `\n` 都没有），字符数严格符合 `4×ceil(含头密文总长/3)`。但解码端如果漏写 `-A`（只写 `-d -a`），面对超长单行无换行 Base64 会报 `error reading input file`（rc=1、0 字节输出）；**加解密两端同时带 `-a -A`（解密为 `-d -a -A`）则完整还原明文**。这和前面 `openssl base64` 两端 `-A` 配套是同一个规律。
- **`openssl enc` 不支持 AES-GCM 等 AEAD 认证加密。** 实测 `enc -aes-256-gcm` 直接返回 **rc=1**，stderr 两行 `enc: AEAD ciphers not supported` 和 `enc: Use -help for summary.`。这不是参数写错，而是 `enc` 工具的设计边界：它只提供传统无认证密码模式（CBC、CTR 等），不提供 AEAD 的认证标签机制。

## 注意事项与安全边界

- **`-pbkdf2` 只解决口令派生强度，不解决密文防篡改。** 旧 `EVP_BytesToKey` 默认只迭代 1 次 SHA-256 容易遭离线口令爆破，加 `-pbkdf2`（建议再显式提高 `-iter`，如 `-iter 200000` 或按硬件预算更高）能显著增加暴力猜口令成本；但文件头仍只有 `Salted__` 加 8 字节盐，**不记录迭代次数和 KDF 参数**，且 AES-CBC 本身无 MAC。所以要把「KDF 类型 + 迭代次数 + 算法」作为元数据与团队规范保存，加解密两端保持一致。需要强防篡改的业务数据，请改用应用层成熟 AEAD 加密库（如正确使用随机 nonce 的 AES-GCM / ChaCha20-Poly1305）或带签名/认证的 `openssl cms` 流程，不要依赖 `enc` 的 `bad decrypt` 防篡改。
- **解密成功只认 rc=0，输出先落临时文件。** `bad decrypt` 时 stdout 或 `-out` 文件可能已写出成千上万字节乱码（也可能因明文太短留下 0 字节文件），`bad magic number` 时文件存在但为 0 字节——文件存在、非空、大小接近都不能当成功依据。务必解到同目录 `.part` 临时文件，确认 `rc==0` 后原子 `mv` / `replace` 到目标路径，失败立即删除临时文件。bash 管道中接 `gzip`、`wc` 等下游时必须加 `set -o pipefail` 或检查 `${PIPESTATUS[0]}`，防止下游返回 0 把解密失败洗成成功。
- **口令、盐与 `-p` 密钥泄露边界。** 永远保留默认随机盐，不要用 `-nosalt` 或固定 `-S` 盐；不要随便改 `-saltlen`（文件头只有 8 字节位置）。`-pass pass:` 会把口令放进进程参数与 shell 历史；`-p` 会把派生的真实对称 `key` 和 `iv` 明文打印到 stdout，仅限临时调试且必须配 `-out`，生产禁用。脚本非交互传口令优先 `-pass env:`、`-pass file:`（收紧文件权限）或 `-pass stdin`，并给 `subprocess.run` 设置 `capture_output=True` 与超时。
- **`openssl rand` 与 Base64 的行尾陷阱。** `rand` 没有 `-A` 选项（传了 rc=1 拿不到随机数）；单行 Base64 用 `openssl rand N | openssl base64 -A`，Git Bash 中用 `tr` 去换行要写 `tr -d '\r\n'` 而不是只删 `\n`。所有 OpenSSL Base64 解码（无论加不加 `-A`）在换行格式不匹配时都可能 **rc=0 却输出 0 字节**，所以脚本里解码后必须核对还原出的字节数是否等于预期（如 32 字节密钥就检查长度是否为 32）。用 `openssl rand -out file N` 写原始随机文件时记住所有选项写在数字 `N` 前面。
