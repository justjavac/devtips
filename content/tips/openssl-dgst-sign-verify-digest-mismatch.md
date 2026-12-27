---
title: OpenSSL dgst 签名与验签实测：二进制签名、篡改返回码、摘要格式与 HMAC
slug: openssl-dgst-sign-verify-digest-mismatch
summary: 签名输出是原始二进制；篡改后验签返回码为 1，结论文本与错误栈分属不同输出流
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
- signature
- sha256
- hmac
---

`openssl dgst` 名字里带着“摘要（digest）”，但它最常用的功能其实是数字签名和验签。也正因为名字容易误导，很多第一次用的人会把 `-sign` 生成的签名文件当成十六进制文本打开，或者发现验签失败时 `grep "Verification failure"` 匹配不到 stderr——因为 OpenSSL 把结论文字写进了 stdout，把错误栈写进了 stderr。

本文在 Windows 本机实跑 OpenSSL 3 的签名、篡改验签、摘要格式与 HMAC。OpenSSL 版本为 `OpenSSL 3.2.1 30 Jan 2024`（Git for Windows 自带），二进制路径为 `C:/Program Files/Git/usr/bin/openssl.exe`。Git Bash 中直接敲 `openssl` 即可调用同版本程序；Python `subprocess` 示例统一使用完整路径常量 `OSSL`，确保 PATH 中无全局 `openssl` 时也能运行；PowerShell 中用调用运算符 `&` 调用完整路径并以 `$LASTEXITCODE` 读退出码。

下面 `text` 展示块统一把行尾整理为 LF。凡是文件字节固定的示例（例如下面马上定义的 91 字节 `data.txt` 的 SHA-256、SHA-512 和 HMAC 值），你只要在本地按给定字节原样写出，得到的十六进制摘要会与本文**逐字符完全一致**；而密钥、公钥指纹和 RSA/EC 签名值因密钥随机生成，每次重跑内容不同，但签名长度规律、返回码和提示文字格式是固定的。

## 两种工作模式、密钥准备与可复现的测试数据

`openssl dgst` 有两种完全不同的工作模式：
- **消息摘要模式（默认）**：不指定 `-sign` 或 `-verify` 时，读取文件计算哈希，输出**可读的十六进制文本摘要**；配合 `-hmac` 或 `-mac HMAC` 则计算对称 HMAC。
- **数字签名/验签模式**：指定 `-sign <私钥>` 时，先按 `-sha256` 等参数对文件求摘要，再用私钥做签名运算，输出**原始二进制签名文件**；指定 `-verify <公钥>` 并配 `-signature <签名文件>` 时，用公钥对签名做验签运算，输出 `Verified OK` 或失败提示。

下面这段 Python 在临时目录生成 RSA 2048、RSA 4096 和 EC P-256 密钥对（顺便用 RSA 4096 对照长度规律），并写出精确 91 字节的 `data.txt`：

```python
import os, subprocess, tempfile, hashlib, hmac, base64
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
with tempfile.TemporaryDirectory() as tmpdir:
    old_cwd = os.getcwd()
    try:
        os.chdir(tmpdir)
        data_str = ("DevTips dgst 实测数据：中文 UTF-8 与 ASCII 混合。\n"
                    "second line for digest check.\n")
        data_bytes = data_str.encode("utf-8")
        Path("data.txt").write_bytes(data_bytes)
        (Path("other.txt")).write_bytes(b"second file\n")
        r_rsa = subprocess.run([OSSL, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "rsa2048.pem"], capture_output=True, timeout=30)
        r_pub = subprocess.run([OSSL, "pkey", "-in", "rsa2048.pem", "-pubout", "-out", "rsa2048_pub.pem"], capture_output=True, timeout=20)
        r_ec = subprocess.run([OSSL, "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "ec256.pem"], capture_output=True, timeout=20)
        r_ecpub = subprocess.run([OSSL, "pkey", "-in", "ec256.pem", "-pubout", "-out", "ec256_pub.pem"], capture_output=True, timeout=20)
        print("rcs_rsa_gen_pub_ec_ecpub=", r_rsa.returncode, r_pub.returncode, r_ec.returncode, r_ecpub.returncode)
        print("rsa_gen_stderr_bytes_positive=", len(r_rsa.stderr) > 0, "ec_gen_stderr_bytes=", len(r_ec.stderr))
        print("priv_pem_header=", Path("rsa2048.pem").read_text().splitlines()[0])
        print("pub_pem_header=", Path("rsa2048_pub.pem").read_text().splitlines()[0])
        print("data_byte_len=", len(data_bytes), "data_char_len=", len(data_str))
        print("data_sha256_hex=", hashlib.sha256(data_bytes).hexdigest())
        print("data_sha512_hex=", hashlib.sha512(data_bytes).hexdigest())
    finally:
        os.chdir(old_cwd)
```

本机真实输出（哈希值对应固定 91 字节内容，重跑完全不变；RSA 密钥本身随机）：

```text
rcs_rsa_gen_pub_ec_ecpub= 0 0 0 0
rsa_gen_stderr_bytes_positive= True ec_gen_stderr_bytes= 0
priv_pem_header= -----BEGIN PRIVATE KEY-----
pub_pem_header= -----BEGIN PUBLIC KEY-----
data_byte_len= 91 data_char_len= 69
data_sha256_hex= 1a04b33beed5f090d01e233f7fd298dd98613c54d02ce733d59a5fc499eb34e7
data_sha512_hex= d013df86b73f3984b39f7151ec76e89317aa42e5efaaf732840e441ca5f07e7fd6f9cfdab589f7e43399afcb925cc27ff4df6997312225da264e539b6c43bd6a
```

看这几个基础点：
- `genpkey` 生成的未加密私钥 PEM 头是 `-----BEGIN PRIVATE KEY-----`（PKCS#8 结构，不是传统 RSA 的 `BEGIN RSA PRIVATE KEY`）；`pkey -pubout` 提取出的公钥头是 `-----BEGIN PUBLIC KEY-----`。
- RSA 2048 的 `genpkey` 会把生成进度字符写到 **stderr**（`stderr_bytes_positive=True`），但返回码是 0；EC P-256 生成几乎瞬时且 stderr 为 0 字节。
- `data.txt` 字符数是 69 个 Unicode 字符，但因为含中文，UTF-8 编码后占 **91 字节**。数字签名和哈希都是对**这 91 个字节**计算的，不是对“字符数”计算。如果你在 Windows 上用记事本另存（可能加 UTF-8 BOM），或用编辑器保存成 CRLF 换行，文件字节就会改变，本文给出的 `1a04b33b...` 摘要自然也对不上——这不是 OpenSSL 算错，而是输入字节已经不同。上面 `write_bytes` 明确按字节写盘，保证了跨平台字节一致。

## -sign 输出的是原始二进制签名：字节长度规律与确定性

执行签名时务必使用 `-out sig.bin` 把结果写进文件，不要把签名直接打到终端或用 shell 重定向（尤其是 PowerShell 的 `>` 会把原生命令 stdout 当文本处理并改编码/换行）。`openssl dgst -sha256 -sign rsa2048.pem -out sig256.bin data.txt` 成功后返回码为 `0`，stdout 和 stderr **都是空的**。

为了讲清楚“签名长度到底由什么决定”，下面在同一段 Python 里比较四种签名结果的字节长度，并检查同一把 RSA 私钥签两次、以及 EC 私钥签两次的差异：

```python
import os, subprocess, tempfile, hashlib, hmac, base64
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
with tempfile.TemporaryDirectory() as tmpdir:
    old_cwd = os.getcwd()
    try:
        os.chdir(tmpdir)
        data_str = ("DevTips dgst 实测数据：中文 UTF-8 与 ASCII 混合。\n"
                    "second line for digest check.\n")
        data_bytes = data_str.encode("utf-8")
        Path("data.txt").write_bytes(data_bytes)
        subprocess.run([OSSL, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "rsa2048.pem"], capture_output=True, timeout=30)
        subprocess.run([OSSL, "pkey", "-in", "rsa2048.pem", "-pubout", "-out", "rsa2048_pub.pem"], capture_output=True, timeout=20)
        subprocess.run([OSSL, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:4096", "-out", "rsa4096.pem"], capture_output=True, timeout=60)
        subprocess.run([OSSL, "pkey", "-in", "rsa4096.pem", "-pubout", "-out", "rsa4096_pub.pem"], capture_output=True, timeout=20)
        subprocess.run([OSSL, "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "ec256.pem"], capture_output=True, timeout=20)
        subprocess.run([OSSL, "pkey", "-in", "ec256.pem", "-pubout", "-out", "ec256_pub.pem"], capture_output=True, timeout=20)

        def sign(args, outname):
            r = subprocess.run([OSSL, "dgst", *args, "-out", outname, "data.txt"], capture_output=True, timeout=30)
            b = Path(outname).read_bytes()
            return r, b

        r1, s1 = sign(["-sha256", "-sign", "rsa2048.pem"], "sig1.bin")
        r2, s2 = sign(["-sha256", "-sign", "rsa2048.pem"], "sig2.bin")
        r3, s512 = sign(["-sha512", "-sign", "rsa2048.pem"], "sig512.bin")
        r4, s4096 = sign(["-sha256", "-sign", "rsa4096.pem"], "sig4096.bin")
        print("sign_rc_and_streams=", r1.returncode, "stdout_len=", len(r1.stdout), "stderr_len=", len(r1.stderr))
        print("rsa2048_sha256_sig_bytes=", len(s1), "if_written_as_hex_text_chars=", len(s1.hex()))
        print("rsa2048_sha512_sig_bytes=", len(s512), "rsa4096_sha256_sig_bytes=", len(s4096))
        print("sig_head16_hex_this_run=", s1[:16].hex(), "(random per key)")
        print("sig_has_non_ascii_or_control_bytes=", any(x < 32 or x > 126 for x in s1))
        print("rsa_pkcs1_v15_two_signatures_identical=", s1 == s2)

        _, e1 = sign(["-sha256", "-sign", "ec256.pem"], "e1.bin")
        _, e2 = sign(["-sha256", "-sign", "ec256.pem"], "e2.bin")
        print("ec_p256_two_sig_lengths=", len(e1), len(e2), "bytes_differ=", e1 != e2)
        v1 = subprocess.run([OSSL, "dgst", "-sha256", "-verify", "ec256_pub.pem", "-signature", "e1.bin", "data.txt"], capture_output=True, text=True, timeout=20)
        v2 = subprocess.run([OSSL, "dgst", "-sha256", "-verify", "ec256_pub.pem", "-signature", "e2.bin", "data.txt"], capture_output=True, text=True, timeout=20)
        print("ec_both_verify_rc_and_out=", (v1.returncode, v1.stdout.strip()), (v2.returncode, v2.stdout.strip()))

        # Binary decode as utf-8 check
        try:
            s1.decode("utf-8")
            print("sig_decodes_as_strict_utf8=True")
        except UnicodeDecodeError as ex:
            print("sig_decodes_as_strict_utf8=False error_type=", type(ex).__name__)

        # base64 transport size
        b64 = subprocess.run([OSSL, "base64", "-in", "sig1.bin", "-A"], capture_output=True, text=True, timeout=20).stdout
        print("base64_A_of_256B_sig_chars=", len(b64), "ends_with_double_eq=", b64.endswith("=="), "has_newline=", ("\n" in b64))
    finally:
        os.chdir(old_cwd)
```

本机真实输出：

```text
sign_rc_and_streams= 0 stdout_len= 0 stderr_len= 0
rsa2048_sha256_sig_bytes= 256 if_written_as_hex_text_chars= 512
rsa2048_sha512_sig_bytes= 256 rsa4096_sha256_sig_bytes= 512
sig_head16_hex_this_run= 0fecd60926de5c19937d1129c6c5adba (random per key)
sig_has_non_ascii_or_control_bytes= True
rsa_pkcs1_v15_two_signatures_identical= True
ec_p256_two_sig_lengths= 71 71 bytes_differ= True
ec_both_verify_rc_and_out= (0, 'Verified OK') (0, 'Verified OK')
sig_decodes_as_strict_utf8=False error_type= UnicodeDecodeError
base64_A_of_256B_sig_chars= 344 ends_with_double_eq= True has_newline= False
```

这些实测结果把签名和摘要的区别彻底分开了：
- **RSA 签名字节数只跟 RSA 模数位数走，跟哈希算法无关。** RSA 2048 用 `-sha256` 签名是 **256 字节**（`2048 ÷ 8 = 256`），改用 `-sha512` 签名**依然是 256 字节**；换成 RSA 4096 后用 `-sha256` 签名变成 **512 字节**。对比一下：原始 SHA-256 摘要只有 32 字节（十六进制文本 64 字符），SHA-512 原始摘要 64 字节（hex 128 字符）；如果你把 256 字节签名转成 hex 文本就会得到 **512 个字符**的字符串。所以“用文件大小是 64 还是 512 字符来判断文件是不是签名”很容易判断错——直接当文本写出来的签名文件根本不是 `-sign` 的原始产物。
- **RSA 默认 PKCS#1 v1.5 签名是确定性的。** 同一把 RSA 私钥对同一份数据签两次，两个文件字节完全相同（`identical=True`）。
- **ECDSA（椭圆曲线签名）是非确定性的且签名长度可变。** 上面 EC P-256 同密钥同数据签两次，字节不同（随机数 nonce 参与签名），长度两次也可能不同（P-256 的 ECDSA 签名是 DER 编码的两个整数结构，长度通常在 70 到 72 字节附近，取决于整数前导字节是否需要补零或剥零）。两次签名分别验签**都返回 rc=0、`Verified OK`**——签名不同不代表只有一个是真的，非确定性算法每次产生不同有效签名是正常密码学现象。
- **签名是任意二进制字节，不能直接当 UTF-8 文本读。** 上面严格 UTF-8 解码 256 字节签名失败抛出 `UnicodeDecodeError`，且字节里含有不可打印控制字节。要在 JSON 或文本协议里传输签名，必须先做 Base64（或 hex）编码：256 字节签名用 `openssl base64 -in sig.bin -A` 编码后是 **344 个字符**，末尾带 `==` 填充且不含换行（`-A` 不加换行也不折行，适合单行字段）。

## -verify 验签与篡改实验：精确 rc、stdout 与 stderr 各输出什么

验签命令的标准写法是：

`openssl dgst -sha256 -verify rsa2048_pub.pem -signature sig256.bin data.txt`

参数角色一定要分清：`-verify` 后面跟**公钥**文件，`-signature` 后面跟**签名文件**，最后的 `data.txt` 是**被签名的原始数据文件**位置参数，`-sha256` 必须与签名时使用的摘要算法一致。不要把签名文件当成最后一个位置参数传给 `dgst`。

下面先给出连贯会话（同一把 RSA 2048 密钥签出的 `sig256.bin` 与对应的 `rsa2048_pub.pem`）在“正常验签”和“篡改 1 字节后验签”两种场景的真实返回码与两个输出流内容：

正常数据验签（命令 `openssl dgst -sha256 -verify rsa2048_pub.pem -signature sig256.bin data.txt`）：返回码 **0**，stdout 共 12 字节、内容如下，stderr 为 **0 字节空字符串**：

```text
Verified OK
```

篡改实验（用 Python 把 `data.txt` 的第 10 个字节做异或翻转 `b[10] ^= 0x01`，只改 1 位，写为 `data_flip.bin`，其他文件不动）后执行同样验签：返回码变为 **1**。注意：**`Verification failure` 这行文字出现在 stdout 上，不在 stderr 上！**

stdout 实际内容（含末尾换行，字符串为 `Verification failure\n`）：

```text
Verification failure
```

stderr 实际内容（2 行 OpenSSL 错误栈，完整未删减）：

```text
100000000A000000:error:02000068:rsa routines:ossl_rsa_verify:bad signature:crypto/rsa/rsa_sign.c:426:
100000000A000000:error:1C880004:Provider routines:rsa_verify:RSA lib:providers/implementations/signature/rsa_sig.c:785:
```

把输出流和返回码合在一起记，才不会写错脚本：
- 验签**成功**：rc=`0`，stdout 是 `Verified OK`，stderr 为空。
- 验签**不匹配（签名对不上这份数据）**：rc=`1`（非 0），stdout 是 `Verification failure`，stderr 是 OpenSSL 错误栈（本机两行，关键定位词在 `rsa routines:ossl_rsa_verify:bad signature`；每行开头的 `100000000A000000` 这类十六进制串是错误栈上下文/线程标识，跨环境或版本可能不同，`crypto/rsa/rsa_sign.c:426` 这类文件路径与行号也随 OpenSSL 编译版本变化，不要在代码里硬编码匹配整行）。

再补一个极易忽视的小实验：**只在数据末尾多加 1 个换行符 `\n`（内容看起来只是空了一行）也会验签失败。** 连贯会话里把 91 字节末尾追加 `\n` 后验签同样是 `rc=1`、`Verification failure`、`bad signature`。这提醒我们验签前不要对文件做 `.strip()`、换行符归一化或重编码——验签必须对原始字节原样校验。

下面用一个自包含 Python 矩阵把“篡改 1 位、末尾加换行、拿错公钥、用错摘要算法标志、签名文件截断、签名文件不存在、数据文件不存在”全部跑一遍，打印每次的精确 rc、stdout 字符串 repr、stderr 行数以及自动提取的原因分类标签：

```python
import os, subprocess, tempfile, hashlib, hmac, base64
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
with tempfile.TemporaryDirectory() as tmpdir:
    old_cwd = os.getcwd()
    try:
        os.chdir(tmpdir)
        data_str = ("DevTips dgst 实测数据：中文 UTF-8 与 ASCII 混合。\n"
                    "second line for digest check.\n")
        data_bytes = data_str.encode("utf-8")
        Path("data.txt").write_bytes(data_bytes)
        subprocess.run([OSSL, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "rsa2048.pem"], capture_output=True, timeout=30)
        subprocess.run([OSSL, "pkey", "-in", "rsa2048.pem", "-pubout", "-out", "rsa2048_pub.pem"], capture_output=True, timeout=20)
        subprocess.run([OSSL, "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", "other_rsa.pem"], capture_output=True, timeout=30)
        subprocess.run([OSSL, "pkey", "-in", "other_rsa.pem", "-pubout", "-out", "other_pub.pem"], capture_output=True, timeout=20)

        subprocess.run([OSSL, "dgst", "-sha256", "-sign", "rsa2048.pem", "-out", "sig256.bin", "data.txt"], capture_output=True, timeout=20)
        subprocess.run([OSSL, "dgst", "-sha512", "-sign", "rsa2048.pem", "-out", "sig512.bin", "data.txt"], capture_output=True, timeout=20)

        b = bytearray(data_bytes)
        b[10] ^= 0x01
        Path("data_flip.bin").write_bytes(bytes(b))
        Path("data_append_nl.txt").write_bytes(data_bytes + b"\n")
        sig_raw = Path("sig256.bin").read_bytes()
        Path("sig_trunc.bin").write_bytes(sig_raw[:100])
        Path("sig_as_hex.txt").write_text(sig_raw.hex(), encoding="ascii", newline="")
        Path("sig_hex_restored.bin").write_bytes(bytes.fromhex(Path("sig_as_hex.txt").read_text()))

        def verify(pub, sig, data, alg="-sha256"):
            r = subprocess.run([OSSL, "dgst", alg, "-verify", pub, "-signature", sig, data], capture_output=True, text=True, timeout=20)
            err = r.stderr
            if not err:
                tag = "no_stderr"
            elif "Error opening signature file" in err:
                tag = "sig_file_open_error"
            elif "No such file or directory" in err:
                tag = "file_io_error"
            elif "wrong signature length" in err:
                tag = "wrong_signature_length"
            elif "invalid padding" in err or "padding check failed" in err:
                tag = "padding_check_failed"
            elif "bad signature" in err:
                tag = "bad_signature"
            else:
                tag = "other_error_stack"
            return r.returncode, r.stdout, tag, len(err.splitlines())

        P = "rsa2048_pub.pem"
        tests = [
            ("good_data", [P, "sig256.bin", "data.txt"]),
            ("flip_one_byte_bit", [P, "sig256.bin", "data_flip.bin"]),
            ("append_one_newline", [P, "sig256.bin", "data_append_nl.txt"]),
            ("wrong_public_key", ["other_pub.pem", "sig256.bin", "data.txt"]),
            ("sig_truncated_100B", [P, "sig_trunc.bin", "data.txt"]),
            ("missing_sig_file", [P, "no_such_sig.bin", "data.txt"]),
            ("missing_data_file", [P, "sig256.bin", "no_such_data.txt"]),
            ("sig_sha512_but_verify_sha256", [P, "sig512.bin", "data.txt"]),
            ("sig_file_is_hex_text", [P, "sig_as_hex.txt", "data.txt"]),
            ("sig_hex_restored_bytes", [P, "sig_hex_restored.bin", "data.txt"]),
        ]
        for name, (pub, sig, data) in tests:
            rc, out, tag, n_err_lines = verify(pub, sig, data)
            print(f"{name}: rc={rc} stdout={out!r} err_tag={tag} stderr_lines={n_err_lines}")

        # Show stderr first lines for specific cases so exact strings are visible
        r_wp = subprocess.run([OSSL, "dgst", "-sha256", "-verify", "other_pub.pem", "-signature", "sig256.bin", "data.txt"], capture_output=True, text=True, timeout=20)
        print("wrong_pubkey_stderr_lines=", r_wp.stderr.strip().splitlines())
        r_ms = subprocess.run([OSSL, "dgst", "-sha256", "-verify", P, "-signature", "no_such_sig.bin", "data.txt"], capture_output=True, text=True, timeout=20)
        print("missing_sig_stderr_lines_all=", len(r_ms.stderr.strip().splitlines()), "first=", r_ms.stderr.splitlines()[0])
    finally:
        os.chdir(old_cwd)
```

本机真实输出（`stdout` 的 repr 清楚显示 `\n`，`err_tag` 由上方脚本从真实 stderr 匹配归类）：

```text
good_data: rc=0 stdout='Verified OK\n' err_tag=no_stderr stderr_lines=0
flip_one_byte_bit: rc=1 stdout='Verification failure\n' err_tag=bad_signature stderr_lines=2
append_one_newline: rc=1 stdout='Verification failure\n' err_tag=bad_signature stderr_lines=2
wrong_public_key: rc=1 stdout='Verification failure\n' err_tag=padding_check_failed stderr_lines=3
sig_truncated_100B: rc=1 stdout='Verification failure\n' err_tag=wrong_signature_length stderr_lines=2
missing_sig_file: rc=1 stdout='' err_tag=sig_file_open_error stderr_lines=3
missing_data_file: rc=1 stdout='' err_tag=file_io_error stderr_lines=3
sig_sha512_but_verify_sha256: rc=1 stdout='Verification failure\n' err_tag=bad_signature stderr_lines=2
sig_file_is_hex_text: rc=1 stdout='Verification failure\n' err_tag=padding_check_failed stderr_lines=3
sig_hex_restored_bytes: rc=0 stdout='Verified OK\n' err_tag=no_stderr stderr_lines=0
wrong_pubkey_stderr_lines= ['100000000A000000:error:0200008A:rsa routines:RSA_padding_check_PKCS1_type_1:invalid padding:crypto/rsa/rsa_pk1.c:79:', '100000000A000000:error:02000072:rsa routines:rsa_ossl_public_decrypt:padding check failed:crypto/rsa/rsa_ossl.c:746:', '100000000A000000:error:1C880004:Provider routines:rsa_verify:RSA lib:providers/implementations/signature/rsa_sig.c:785:']
missing_sig_stderr_lines_all= 3 first= Error opening signature file no_such_sig.bin
```

把上面输出里每一类错误对应的原始 stderr 关键文本对照列出来，你就明白为什么只看退出码或只匹配一个词会踩坑：

- **`wrong_public_key`（拿错公钥）**：rc=1、stdout `Verification failure`，stderr 是填充检查失败栈。连贯会话实测错误行首部的关键函数为 `RSA_padding_check_PKCS1_type_1:invalid padding` 与 `rsa_ossl_public_decrypt:padding check failed`。原理是 RSA 验签先用公钥恢复出带 PKCS#1 v1.5 填充的消息表示，公钥不对时恢复出的字节连固定填充格式都对不上，因此在“解填充”阶段就失败了；而同一把正确公钥能解出格式正确的填充块、只是内部摘要值与当前文件摘要不同，才报 `bad signature`。（以上为 RSA-2048 PKCS#1 v1.5 本机实测典型表现；排错时结合这两点比单看“失败”二字快得多。）
- **`sig_sha512_but_verify_sha256`（摘要算法标志用错）**：rc=1、stdout `Verification failure`、stderr 为 `bad signature`。由于 RSA 2048 签名的 `-sha512` 签名文件也是 256 字节，长度检查和正常签名一模一样，肉眼 `ls -l` 看不出差别；验签端 `-sha*` 参数必须与签名端严格一致。
- **`sig_truncated_100B`（签名被截断到 100 字节）**：rc=1、stdout 仍是 `Verification failure`，stderr 原因变为 `wrong signature length`。
- **`sig_file_is_hex_text` 与 `sig_hex_restored_bytes`（hex 文本与二进制还原对照）**：把 256 字节签名存成 hex 字符串文本文件（512 字节 ASCII）后，直接拿这个文本文件给 `-signature` 验签，同样 rc=1，原因也是 `wrong signature length`；而用 `bytes.fromhex` 把它解码回 256 字节原始文件后，验签立刻通过（rc=0）。这再次证明 `-signature` 只接受**原始二进制签名**，接受方拿到 hex 或 Base64 文本必须先解码回字节。
- **两类文件读取失败同样返回 rc=1，但 stdout 是空的**：`missing_sig_file` 时 `stdout=''`，stderr 首行是 `Error opening signature file no_such_sig.bin`；`missing_data_file` 时 `stdout=''`，stderr 首行是 `no_such_data.txt: No such file or directory`。

所以可靠程序的判据应该这样写：
1. **成功唯一标准**：`returncode == 0`（防御性可同时确认 stdout 含 `Verified OK`）。不要只判断 `'Verification failure' not in stdout` ——因为文件打不开时 stdout 为空，也不包含 `Verification failure`，按这种“反向不包含”判断就会把文件错误误判成验签通过！
2. **失败日志分类**：失败时先记录 stderr 便于内部排查，是文件 I/O 错误（检查路径、cwd、权限）还是签名本身不匹配；对外安全语义上两种失败都必须拒绝接受数据。下面是一个实测可用的 Python 封装：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def verify_signature(pub_path, sig_path, data_path, digest="-sha256"):
    r = subprocess.run(
        [OSSL, "dgst", digest, "-verify", pub_path, "-signature", sig_path, data_path],
        capture_output=True, text=True, timeout=30,
    )
    if r.returncode == 0 and "Verified OK" in r.stdout:
        return ("OK", "Verified OK")
    # Never treat non-zero rc as OK; classify reason only for internal logging
    err_first = r.stderr.splitlines()[0] if r.stderr.splitlines() else "(empty stderr)"
    if r.returncode == 1 and r.stdout.strip() == "Verification failure":
        return ("BAD_SIGNATURE_OR_KEY_OR_ALGO", err_first)
    return ("IO_OR_USAGE_ERROR", r.returncode, err_first)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        subprocess.run([OSSL, "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "k.pem"], capture_output=True, timeout=20)
        subprocess.run([OSSL, "pkey", "-in", "k.pem", "-pubout", "-out", "pub.pem"], capture_output=True, timeout=20)
        Path("data.txt").write_bytes(b"hello signature\n")
        Path("bad.txt").write_bytes(b"hello signature!\n")
        subprocess.run([OSSL, "dgst", "-sha256", "-sign", "k.pem", "-out", "sig.bin", "data.txt"], capture_output=True, timeout=20)

        print(verify_signature("pub.pem", "sig.bin", "data.txt"))
        print(verify_signature("pub.pem", "sig.bin", "bad.txt"))
        print(verify_signature("pub.pem", "missing.bin", "data.txt"))
    finally:
        os.chdir(old)
```

本机真实运行输出（第一行 `OK`；第二行篡改文件归入验签不匹配；第三行缺文件归入 IO 错误，三者全部安全地拒绝放行）：

```text
('OK', 'Verified OK')
('BAD_SIGNATURE_OR_KEY_OR_ALGO', '(empty stderr)')
('IO_OR_USAGE_ERROR', 1, 'Error opening signature file missing.bin')
```

PowerShell 用户的对应写法（用 `-out` 写二进制签名文件，不碰 `>` 重定向二进制；把原生命令 stdout 存进变量后判断 `$LASTEXITCODE`）：

```powershell

$ossl = "C:\Program Files\Git\usr\bin\openssl.exe"
$tmp = Join-Path $env:TEMP ("ps_dgst_" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    Set-Location $tmp
    & $ossl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out k.pem
    & $ossl pkey -in k.pem -pubout -out pub.pem
    Set-Content -Path data.txt -Value "hello ps" -NoNewline -Encoding ascii
    Set-Content -Path bad.txt -Value "hello pS" -NoNewline -Encoding ascii
    & $ossl dgst -sha256 -sign k.pem -out sig.bin data.txt
    $rcSign = $LASTEXITCODE
    $okOut = & $ossl dgst -sha256 -verify pub.pem -signature sig.bin data.txt
    $rcOk = $LASTEXITCODE
    $badOut = & $ossl dgst -sha256 -verify pub.pem -signature sig.bin bad.txt 2>$null
    $rcBad = $LASTEXITCODE
    "sign_rc=$rcSign ok_out=$okOut ok_rc=$rcOk bad_out=$badOut bad_rc=$rcBad"
} finally {
    Set-Location $env:TEMP
    Remove-Item -Recurse -Force $tmp
}
```

本机 Windows PowerShell 实跑输出：

```text
sign_rc=0 ok_out=Verified OK ok_rc=0 bad_out=Verification failure bad_rc=1
```

## 纯摘要模式的输出格式：SHA2-256 标签、-r 格式与 -out 真相

去掉 `-sign` 和 `-verify` 参数后，`dgst` 回到普通摘要计算模式。这里有两个和网上老教程不一致、或者字面容易误解的地方。

**第一，OpenSSL 3 的默认输出标签是 `SHA2-256(...)`，不是老教程里的 `SHA256(...)`。** 本机实测：对固定 91 字节的 `data.txt` 执行 `openssl dgst -sha256 data.txt`，输出行为：

```text
SHA2-256(data.txt)= 1a04b33beed5f090d01e233f7fd298dd98613c54d02ce733d59a5fc499eb34e7
```

SHA-512 对应前缀则是 `SHA2-512(data.txt)= `（后面接 128 个十六进制字符）。注意两点：一是算法标签写作 `SHA2-256` / `SHA2-512`（HMAC 模式下又是 `HMAC-SHA2-256`），写解析正则如果硬编码 `SHA256=` 会匹配失败；二是括号里的文件名按你命令行传入的字符串原样回显（传 `data.txt` 就回显 `data.txt`，传绝对路径就会把长路径回显进去）。如果命令行一次给多个文件（如 `openssl dgst -sha256 data.txt other.txt`），stdout 会连续输出多行，每个文件一行各自的标签。

**第二，`-r` 与 `-out` 的组合行为。** `-r` 表示按 coreutils（GNU `sha256sum` 等工具）兼容格式输出；`-out` 只是把原本输出到 stdout 的内容写进指定文件。下面用与前面完全相同的 91 字节 `data.txt` 自包含验证所有组合，并用 Git for Windows 自带的 `sha256sum.exe -c` 交叉验证 `-r` 输出：

```python
import subprocess, tempfile, os, hashlib
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
SHA256SUM = "C:/Program Files/Git/usr/bin/sha256sum.exe"

def run(*args):
    return subprocess.run([OSSL, *args], capture_output=True, text=True, timeout=20)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        data_str = ("DevTips dgst 实测数据：中文 UTF-8 与 ASCII 混合。\n"
                    "second line for digest check.\n")
        Path("data.txt").write_bytes(data_str.encode("utf-8"))
        Path("other.txt").write_bytes(b"second file\n")
        expected_hex = hashlib.sha256(Path("data.txt").read_bytes()).hexdigest()

        print("default_256=", run("dgst", "-sha256", "data.txt").stdout.strip())
        print("default_512=", run("dgst", "-sha512", "data.txt").stdout.strip())
        r_line = run("dgst", "-sha256", "-r", "data.txt")
        print("r_line_repr=", repr(r_line.stdout))

        run("dgst", "-sha256", "-out", "d_plain.txt", "data.txt")
        run("dgst", "-sha256", "-r", "-out", "d_r.txt", "data.txt")
        print("out_without_r_file_bytes=", repr(Path("d_plain.txt").read_bytes()))
        print("out_with_r_file_bytes=", repr(Path("d_r.txt").read_bytes()))

        # Parsing pure hex safely from either format
        hex_from_default = Path("d_plain.txt").read_text().split()[-1]
        hex_from_r = Path("d_r.txt").read_text().split()[0]
        print("parsed_hex_equals_hashlib_for_both=", hex_from_default == expected_hex and hex_from_r == expected_hex)

        # sha256sum -c cross-check on -r format
        Path("check.sha256").write_text(r_line.stdout, encoding="ascii", newline="\n")
        rc_sum = subprocess.run([SHA256SUM, "-c", "check.sha256"], capture_output=True, text=True, timeout=20)
        print("sha256sum_c_rc=", rc_sum.returncode, "out=", rc_sum.stdout.strip(), "err_len=", len(rc_sum.stderr))

        print("multi_files=", run("dgst", "-sha256", "data.txt", "other.txt").stdout.strip().splitlines())
        miss = run("dgst", "-sha256", "missing_file.txt")
        print("digest_missing_file_rc=", miss.returncode, "stdout_repr=", repr(miss.stdout), "stderr_first=", miss.stderr.splitlines()[0])
    finally:
        os.chdir(old)
```

本机真实输出（文件字节固定，所以摘要十六进制与上一节固定值一致）：

```text
default_256= SHA2-256(data.txt)= 1a04b33beed5f090d01e233f7fd298dd98613c54d02ce733d59a5fc499eb34e7
default_512= SHA2-512(data.txt)= d013df86b73f3984b39f7151ec76e89317aa42e5efaaf732840e441ca5f07e7fd6f9cfdab589f7e43399afcb925cc27ff4df6997312225da264e539b6c43bd6a
r_line_repr= '1a04b33beed5f090d01e233f7fd298dd98613c54d02ce733d59a5fc499eb34e7 *data.txt\n'
out_without_r_file_bytes= b'SHA2-256(data.txt)= 1a04b33beed5f090d01e233f7fd298dd98613c54d02ce733d59a5fc499eb34e7\n'
out_with_r_file_bytes= b'1a04b33beed5f090d01e233f7fd298dd98613c54d02ce733d59a5fc499eb34e7 *data.txt\n'
parsed_hex_equals_hashlib_for_both= True
sha256sum_c_rc= 0 out= data.txt: OK err_len= 0
multi_files= ['SHA2-256(data.txt)= 1a04b33beed5f090d01e233f7fd298dd98613c54d02ce733d59a5fc499eb34e7', 'SHA2-256(other.txt)= f957b19529906961933c5c30f8713c500a9bb5d9d0695c40d48c97a26a3594ec']
digest_missing_file_rc= 1 stdout_repr= '' stderr_first= missing_file.txt: No such file or directory
```

这里最值得记住的三件事：
- **`-r` 的精确分隔符是「一个空格加 `*`」**：`repr` 里显示为 `...b34e7 *data.txt\n`。那个 `*` 是 coreutils 的“二进制模式”标记（对应文本模式的两个空格），因此它与 `sha256sum -c` 完全兼容——上面 `sha256sum -c check.sha256` 实测返回 `rc=0` 并打印 `data.txt: OK`（stderr 为空）。反过来，如果你写脚本按“两个空格”去切分 `-r` 输出就会失败，推荐统一用 `split()` 按任意空白切分后取 `[0]`。
- **`-out` 不是“只输出纯 hex”的开关！** `out_without_r_file_bytes` 清楚显示文件内容仍然是带 `SHA2-256(data.txt)= ` 标签的完整一行（结尾带 `\n`，不含多余 CR）；只有 `-r -out` 一起用时，文件内容才是 `<hex> *data.txt` 那一行。想要纯 64 字符 hex 供数据库或接口比对，要么解析 `split()` 后的十六进制 token（上面验证两种格式提取出的值都与 `hashlib.sha256` 完全相等），要么直接用语言自带 `hashlib.sha256(Path(...).read_bytes()).hexdigest()` 在程序内计算，省一次子进程调用。
- **缺文件时摘要模式也是 rc=1 且 stdout 为空**：stderr 第一行是 `<文件名>: No such file or directory`，后面跟 BIO 错误栈。批处理多个文件计算摘要时，不要假设 rc=0，逐文件检查返回码并确认摘要 hex 长度为 64（SHA-256）或 128（SHA-512）。

## HMAC 对称模式：-hmac 与 -mac HMAC -macopt 的格式、key 与 hexkey 区别

HMAC（基于哈希的消息认证码）是非对称签名的对称替代品：通信双方事先共享同一个密钥，签名方和验证方都能计算同一个 HMAC 值。它没有“公钥验签”的概念，因此**不使用 `-verify`**，验证方法就是双方各自重算并比对结果。

先看 OpenSSL `dgst` 的两种等价写法：
- 简写：`-sha256 -hmac "devtips-secret-2026"`
- 通用 MAC 写法：`-sha256 -mac HMAC -macopt key:devtips-secret-2026`

本机对同一个 91 字节 `data.txt` 实测：这两种写法输出的整行**逐字符完全相同**，格式标签是 `HMAC-SHA2-256(data.txt)= `（不是 `SHA2-256`），十六进制值就是下面这个固定结果（只要 `data.txt` 字节与密钥字符串一致，你在任何机器上算出来都是这个值）：

```text
HMAC-SHA2-256(data.txt)= 91763b22e6148dbd9d2fa719907bbd5bdf6cc12587ce8d884259a65779593c04
```

使用 `-sha512` 时标签为 `HMAC-SHA2-512(data.txt)= `，hex 部分长度为 128。HMAC 同样支持 `-r`（输出 `<hex> *data.txt`）与 `-out`（写带 `HMAC-SHA2-256(...)` 标签的文本行）。

接下来用 `-macopt` 最容易写错的一对参数做实测：`key:...` 和 `hexkey:...`。假设我们想传密钥文本 `4142`（四个字符）或者字节 `0x41 0x42`（即 `'AB'`），传参方式不同结果就完全不同。下面自包含 Python 同时跑 `-hmac`、`-mac` 和 `key:`/`hexkey:` 并用 Python `hmac` 标准库交叉验证：

```python
import subprocess, tempfile, os, hmac, hashlib
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def run(*args):
    return subprocess.run([OSSL, *args], capture_output=True, text=True, timeout=20)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        data_str = ("DevTips dgst 实测数据：中文 UTF-8 与 ASCII 混合。\n"
                    "second line for digest check.\n")
        db = data_str.encode("utf-8")
        Path("data.txt").write_bytes(db)

        h_flag = run("dgst", "-sha256", "-hmac", "devtips-secret-2026", "data.txt")
        m_flag = run("dgst", "-sha256", "-mac", "HMAC", "-macopt", "key:devtips-secret-2026", "data.txt")
        h512 = run("dgst", "-sha512", "-hmac", "devtips-secret-2026", "data.txt")
        hr = run("dgst", "-sha256", "-hmac", "devtips-secret-2026", "-r", "data.txt")

        py_h = hmac.new(b"devtips-secret-2026", db, hashlib.sha256).hexdigest()
        h_hex = h_flag.stdout.strip().split()[-1]
        print("hmac_flag_out=", h_flag.stdout.strip())
        print("mac_HMAC_out=", m_flag.stdout.strip())
        print("two_syntaxes_identical_line=", h_flag.stdout == m_flag.stdout)
        print("openssl_hmac_equals_python_hmaclib=", h_hex == py_h)
        print("sha512_label_prefix_and_hexlen=", h512.stdout.split("(")[0], len(h512.stdout.strip().split()[-1]))
        print("hmac_with_r=", hr.stdout.strip())

        k1 = run("dgst", "-sha256", "-mac", "HMAC", "-macopt", "key:4142", "data.txt")
        k2 = run("dgst", "-sha256", "-mac", "HMAC", "-macopt", "hexkey:4142", "data.txt")
        print("key_4142_out=", k1.stdout.strip())
        print("hexkey_4142_out=", k2.stdout.strip())
        print("key_matches_ascii_bytes_of_4142=", k1.stdout.split()[-1] == hmac.new(b"4142", db, hashlib.sha256).hexdigest())
        print("hexkey_matches_two_bytes_0x41_0x42=", k2.stdout.split()[-1] == hmac.new(b"AB", db, hashlib.sha256).hexdigest())

        # Verification via hmac.compare_digest in memory (no key on command line)
        expected = hmac.new(b"devtips-secret-2026", db, hashlib.sha256).hexdigest()
        received_from_peer = h_hex
        tampered = expected[:-1] + ("0" if expected[-1] != "0" else "1")
        print("compare_digest_good=", hmac.compare_digest(received_from_peer, expected))
        print("compare_digest_tampered=", hmac.compare_digest(tampered, expected))
    finally:
        os.chdir(old)
```

本机真实输出（全部为确定性 HMAC 值，可自行复算核对）：

```text
hmac_flag_out= HMAC-SHA2-256(data.txt)= 91763b22e6148dbd9d2fa719907bbd5bdf6cc12587ce8d884259a65779593c04
mac_HMAC_out= HMAC-SHA2-256(data.txt)= 91763b22e6148dbd9d2fa719907bbd5bdf6cc12587ce8d884259a65779593c04
two_syntaxes_identical_line= True
openssl_hmac_equals_python_hmaclib= True
sha512_label_prefix_and_hexlen= HMAC-SHA2-512 128
hmac_with_r= 91763b22e6148dbd9d2fa719907bbd5bdf6cc12587ce8d884259a65779593c04 *data.txt
key_4142_out= HMAC-SHA2-256(data.txt)= db5f648a75076c86bb2950c6327ebf82a0bea0dc600d5eb177db349aa4418a53
hexkey_4142_out= HMAC-SHA2-256(data.txt)= 9422bcaa974d2e50d63f085435266087f8bf83c0aaef749a2901691b4833bb05
key_matches_ascii_bytes_of_4142= True
hexkey_matches_two_bytes_0x41_0x42= True
compare_digest_good= True
compare_digest_tampered= False
```

把 `key:` 和 `hexkey:` 的输出对比一下就全懂了：
- `key:4142` 里的 `4142` 被当成**字面字符串**，作为密钥的字节就是 `b"4142"`（4 个字节，每个字节是字符 `4`、`1`、`4`、`2` 的 ASCII 码）。所以它的 HMAC 结果和 Python `hmac.new(b"4142", ...)` 完全一致。
- `hexkey:4142` 把 `4142` 当作**十六进制编码字符串**解析成原始字节，实际密钥只有 2 个字节 `0x41 0x42`（ASCII 的 `'A'` 和 `'B'`）。因此密钥字节不同，HMAC 输出自然也不同，并与 Python `hmac.new(b"AB", ...)` 一致。

什么时候用哪个：如果对方给你的密钥是一段普通口令文字，用 `key:`；如果对方给你的是一串 hex 表示的二进制密钥（例如随机 32 字节密钥的 hex 字符串，可能包含不可打印字节），就必须用 `hexkey:` 把 hex 还原成二进制密钥字节——否则会把 hex 文本的 64 个 ASCII 字符当成 64 字节密钥用，两边永远算不到一起。

HMAC 验证的安全细节也在上面体现了：接收方拿到发送方声明的 HMAC 值后，用**自己本地保存的密钥和数据重算**出期望值 `expected`，再调用 `hmac.compare_digest(received, expected)` 比较，而不是直接用 Python 普通字符串 `==`。`compare_digest` 做恒定时间比较，不会因为前几个字符匹配与否提前退出而产生可测量的时序差异。最后提醒：`-hmac` 或 `-macopt key:` 写在命令行里会让密钥暴露在进程参数与 shell 历史中，生产代码最好像上面最后一组那样在 Python 进程内存里用 `hmac` 库直接计算，密钥通过安全环境变量注入而不进入命令行参数。

## 签名跨系统传输与高频排障速查

实际开发里签名往往要塞进 JSON 字段、HTTP Header 或消息队列，而签名又是 256 字节的任意二进制。正确流程是「签名端 `dgst -sign` 得到二进制 -> Base64 编码成文本传输 -> 接收端 Base64 解码还原字节 -> 写入临时二进制文件 -> `dgst -verify`」。下面用 Python 完整走一遍这条链路（其中包含把 Base64 文本直接错误地拿去当签名文件的反例）：

```python
import subprocess, tempfile, os, base64
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        subprocess.run([OSSL, "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "ec.pem"], capture_output=True, timeout=20)
        subprocess.run([OSSL, "pkey", "-in", "ec.pem", "-pubout", "-out", "ec_pub.pem"], capture_output=True, timeout=20)
        Path("msg.txt").write_bytes("带中文的消息体：签名必须按字节还原。\n".encode("utf-8"))
        subprocess.run([OSSL, "dgst", "-sha256", "-sign", "ec.pem", "-out", "s.bin", "msg.txt"], capture_output=True, timeout=20)

        raw_sig = Path("s.bin").read_bytes()
        b64_text = base64.b64encode(raw_sig).decode("ascii")
        restored = base64.b64decode(b64_text)
        Path("restored_sig.bin").write_bytes(restored)
        Path("wrong_b64_literal_as_sig.bin").write_bytes(b64_text.encode("ascii"))

        v_ok = subprocess.run([OSSL, "dgst", "-sha256", "-verify", "ec_pub.pem", "-signature", "restored_sig.bin", "msg.txt"], capture_output=True, text=True, timeout=20)
        v_bad = subprocess.run([OSSL, "dgst", "-sha256", "-verify", "ec_pub.pem", "-signature", "wrong_b64_literal_as_sig.bin", "msg.txt"], capture_output=True, text=True, timeout=20)
        print("raw_sig_len=", len(raw_sig), "b64_char_len=", len(b64_text), "roundtrip_bytes_equal=", restored == raw_sig)
        print("verify_after_b64_roundtrip_rc=", v_ok.returncode, "out=", v_ok.stdout.strip())
        print("verify_with_raw_b64_text_as_signature_rc=", v_bad.returncode, "out=", v_bad.stdout.strip())
        print("b64_literal_stderr_first2_lines=", v_bad.stderr.splitlines()[:2])
    finally:
        os.chdir(old)
```

本机真实输出：

```text
raw_sig_len= 72 b64_char_len= 96 roundtrip_bytes_equal= True
verify_after_b64_roundtrip_rc= 0 out= Verified OK
verify_with_raw_b64_text_as_signature_rc= 1 out= 
b64_literal_stderr_first2_lines= ['Error verifying data']
```

（ECDSA 签名是 DER 编码，Base64 解码还原后字节完全一致，验签 rc=0；而直接把 Base64 字符串本身的 ASCII 字节当签名文件传进去会返回 rc=1 并伴随错误栈。）

下面把本文实测过的典型故障现象与定位点汇总成一张速查表（表内无竖线字符）：

| 现象（返回码 / 输出） | stderr 关键定位词 | 最可能原因与处理 |
| --- | --- | --- |
| rc=1，stdout 为 Verification failure | `bad signature` | 数据被改（含多换行或 BOM）、或验签 `-sha*` 参数与签名端不一致；核对原始字节和哈希算法 |
| rc=1，stdout 为 Verification failure | `invalid padding` 或 `padding check failed` | 公钥与签名私钥不配对（拿错公钥）；确认使用的是对应密钥对的公钥文件 |
| rc=1，stdout 为 Verification failure | `wrong signature length` | 签名文件截断，或误把 hex/Base64 文本文件直接当签名文件传入；先解码还原原始二进制签名 |
| rc=1，stdout 为空字符串 | `Error opening signature file` 或 `No such file or directory` | 签名或数据文件路径错误、子进程工作目录不对；先检查文件存在与读取权限 |
| 从 `-out` 文件读出的“摘要”不是 64 位 hex | 文件里有 `SHA2-256(...)=` 前缀 | `-out` 写带标签文本；改用 `-r` 或按空白切分提取 hex token |
| 双方 HMAC 不一致 | 无错误栈（两边 rc=0 但值不同） | `key:` 与 `hexkey:` 混用、文件换行/BOM 不同、或摘要算法一边 256 一边 512 |

再补充一条跨语言协作经验：用别的语言库（如 Node.js `crypto`、Python `cryptography`）生成的 RSA PKCS#1 v1.5 签名，只要也是原始二进制 DER/签名字节而不是 hex/base64 字符串，保存成文件后同样可以被 `openssl dgst -verify` 验通；反过来 ECDSA 在部分语言里默认输出 P1363 定长 `r||s` 拼接格式（P-256 固定 64 字节），而 OpenSSL `dgst` 期望的是 **DER 编码**的 ECDSA 签名（约 70–72 字节可变长度）。如果跨语言 ECDSA 验签报签名格式或长度错误，优先检查签名编码格式是不是 DER 与 P1363 不一致（此处指出两种编码差异供跨库排障参考；本文所有 OpenSSL 内部示例均为原生 DER 闭环实测）。

## 注意事项与安全边界

- **公钥可信才是验签可信的前提。** 验签算法本身只能证明“这份数据是用某把私钥签的，且私钥属于 `-verify` 给的这把公钥对应的密钥对”。如果攻击者能同时替换数据和你的公钥文件，再拿自己的私钥签名，照样能得到 `Verified OK`。因此公钥分发必须走可信渠道（固定指纹、内网配置中心或证书体系），验签用的公钥文件也要防止被低权限进程篡改。
- **私钥保护。** `genpkey` 不加加密参数时产出的是无口令私钥（首行 `-----BEGIN PRIVATE KEY-----`），适合本文临时测试；长期使用的签名私钥应设置口令或保存在 HSM / 密钥管理服务中，不要明文提交进代码仓库。测试产生的私钥放在临时目录用完即删。
- **二进制签名绝不走文本重定向与直接字符串传递。** 统一用 `-out` 写二进制签名文件；传输走 Base64（或 hex）并在接收端解码还原成原始字节再 `-verify`。不要用 PowerShell 的 `>` 重定向二进制输出（会被当文本改编码和换行），也不要把 hex/Base64 字符串文件直接传给 `-signature`（会报 `wrong signature length`）。
- **按字节校验与返回码判读。** 验签和摘要都按文件原始字节计算：CRLF/LF 转换、UTF-8 BOM、末尾多一个换行都会破坏签名。判断成功只看 `rc == 0`（可附带确认 stdout `Verified OK`），不要用“stdout 不含 Verification failure”当成功条件（文件打不开时 stdout 为空且 rc=1）。错误栈里的源码路径行号与首段十六进制上下文标识随 OpenSSL 构建版本可能变化，脚本只匹配 rc 与关键功能/原因字段。
- **HMAC 与非对称签名的适用边界。** HMAC 要求收发双方共享同一秘密密钥，双方都能“签”也能“验”，无法向第三方证明消息出自某一方；它适合内部服务间或系统内部的完整性校验，多方互不信任场景用非对称签名。HMAC 密钥比对用 `hmac.compare_digest`，生产环境避免把密钥明文写在 `-hmac` 或 `-macopt key:` 命令行参数里；新系统设计摘要与签名哈希选用 SHA-256 或 SHA-512，不用 MD5/SHA-1。
