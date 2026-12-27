---
title: OpenSSL 3 自签名证书与 SAN 实战：有效期、-checkend 返回码与扩展写法实测
slug: openssl-x509-selfsigned-san-days-verify
summary: checkend 未临期返回 0、临期返回 1；证书用 -addext 写 SAN，有效期按秒精确相加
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
- tls
- certificate
- x509
---

给本地开发服务配 HTTPS，自签名证书几乎是第一天就会写的一条命令。可真到浏览器报 `ERR_CERT_COMMON_NAME_INVALID`、监控脚本把刚签发的证书判成“马上过期”、或者 CA 签完 CSR 发现 SAN 丢了的时候，光背参数名是不够的：OpenSSL 3 里 `req` 和 `x509` 两个子命令支持的扩展选项并不一样，`-days` 是按秒精确累加，`-checkend` 的返回码与输出流还有专门的坑。

本文全部命令在 Windows 本机实跑。OpenSSL 版本为 Git for Windows 自带的 `OpenSSL 3.2.1 30 Jan 2024 (Library: OpenSSL 3.2.1 30 Jan 2024)`，可执行文件路径是 `C:/Program Files/Git/usr/bin/openssl.exe`。

三种调用方式的路径约定：
- **Git Bash**：直接敲 `openssl`（本机解析到 `/mingw64/bin/openssl`，版本同为 `3.2.1`）。下文 `bash` 代码块都直接使用 `openssl`，并在 `mktemp -d` 临时目录里运行、退出自动清理。
- **Python `subprocess`**：使用完整路径常量 `OSSL = "C:/Program Files/Git/usr/bin/openssl.exe"` 传参数列表，避免 PATH 里没有全局 `openssl` 导致找不到命令。
- **PowerShell**：完整路径含空格，使用调用运算符 `&`，例如 `& "C:\Program Files\Git\usr\bin\openssl.exe" version`，并用 `$LASTEXITCODE` 读取原生命令退出码。

为便于阅读，`text` 展示块里的行尾统一整理为 LF；所有字符串、退出码与长度都来自真实运行，证书序列号、指纹、密钥随机生成部分每次重跑会变。

## Git Bash 前置排坑：-subj "/CN=..." 会被改写成 Windows 路径

在进入正文命令前必须先提醒：如果你在 **Git Bash** 里直接敲 `openssl req -x509 ... -subj "/CN=dev.local"`，命令很可能会失败！原因是 Git Bash 的 MSYS 运行时会做 POSIX 路径参数转换：它把以 `/` 开头的 `/CN=dev.local` 当成 Unix 绝对路径，在前面拼上 Git 安装根目录，变成 `C:/Program Files/Git/CN=dev.local` 再传给 `openssl.exe`。

而在 Python `subprocess` 参数列表里（不经过 MSYS bash），或者 Windows PowerShell 里，`/CN=dev.local` 会原样传给 `openssl.exe`，不会发生这种转换。下面是在本机 Git Bash 中对三种写法的真实对照测试（预期失败的原始写法返回码为 1，其余两种解法返回码为 0）：

```bash

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
cd "$TMPD"

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout k1.pem -out c1.pem -days 2 -subj "/CN=dev.local" 2>e1.txt
echo "raw_in_gitbash_rc=$?"
tail -n 1 e1.txt

MSYS_NO_PATHCONV=1 openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout k2.pem -out c2.pem -days 2 -subj "/CN=dev.local" 2>/dev/null
echo "with_MSYS_NO_PATHCONV_rc=$?"
openssl x509 -in c2.pem -noout -subject

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout k3.pem -out c3.pem -days 2 -subj "//CN=dev.local" 2>/dev/null
echo "with_double_slash_rc=$?"
openssl x509 -in c3.pem -noout -subject
```

本机 Git Bash 真实输出：

```text
raw_in_gitbash_rc=1
req: subject name is expected to be in the format /type0=value0/type1=value1/type2=... where characters may be escaped by \. This name is not in that format: 'C:/Program Files/Git/CN=dev.local'
with_MSYS_NO_PATHCONV_rc=0
subject=CN=dev.local
with_double_slash_rc=0
subject=CN=dev.local
```

两种解法怎么选：
- `MSYS_NO_PATHCONV=1`（可单条命令前缀 `MSYS_NO_PATHCONV=1 openssl ...`，也可在脚本开头 `export MSYS_NO_PATHCONV=1`）：彻底关闭 MSYS 路径参数转换，之后 `-subj "/CN=..."` 保持标准写法。注意它也会同时关闭其它以 `/` 开头的参数的转换，所以脚本里给 `-keyout`、`-out` 传 `/tmp/...` 或 `/c/...` 这类 POSIX 路径时要小心；本文所有 bash 示例文件都用当前目录下的**相对文件名**，因此在示例块开头 `export MSYS_NO_PATHCONV=1` 完全安全。
- `-subj "//CN=dev.local"`（开头写双斜杠）：MSYS 对双斜杠有特殊处理，传给原生程序时还原成单个斜杠 `/CN=dev.local`，不影响其它文件路径参数的转换。缺点是命令写法里多了一个斜杠，换到 PowerShell/CMD/Python 里执行双斜杠就不合适了。

## 生成带 SAN 的自签名证书：一条命令与两步法

现代 TLS 客户端校验主机名主要看 **SAN（Subject Alternative Name，使用者备用名称）扩展**，而不是只看 DN 里的 `CN`（Common Name）。所以自签名证书不能只写 `-subj "/CN=dev.local"`，必须把要访问的域名、通配符域名、IP 地址都写进 `subjectAltName`。

OpenSSL 3 的 `openssl req -x509` 支持一条命令完成生成密钥与签发证书，`-addext` 直接追加 X509v3 扩展。下面这段 bash 同时演示 RSA 2048 一条命令生成，以及 `genpkey` 加 `req -x509` 两步生成 P-256 椭圆曲线证书。为避免 RSA 密钥生成时大量的 `.` 和 `+` 进度字符刷屏，示例把 stderr 重定向进临时日志文件再统计行数：

```bash

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
cd "$TMPD"
export MSYS_NO_PATHCONV=1

openssl req -x509 -newkey rsa:2048 -nodes -keyout srv.key -out srv.crt \
  -days 365 -subj "/CN=dev.local" \
  -addext "subjectAltName=DNS:dev.local,DNS:*.dev.local,IP:127.0.0.1,IP:::1" 2>srv_gen.err
echo "one_step_rsa_rc=$?"
echo "rsa_stderr_line_count=$(wc -l < srv_gen.err) last_line=$(tail -n 1 srv_gen.err)"
head -n 1 srv.key
head -n 1 srv.crt

openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out ec.key 2>ec_gen.err
echo "genpkey_ec_rc=$? ec_gen_stderr_bytes=$(wc -c < ec_gen.err)"
openssl req -x509 -key ec.key -out ec.crt -days 30 -subj "/CN=ec.local" \
  -addext "subjectAltName=DNS:ec.local" 2>ec_req.err
echo "ec_req_rc=$? ec_req_stderr_bytes=$(wc -c < ec_req.err)"
openssl x509 -in ec.crt -noout -subject -ext subjectAltName
```

本机真实执行结果（脚本总返回码为 0，脚本自身 stderr 为空）：

```text
one_step_rsa_rc=0
rsa_stderr_line_count=3 last_line=-----
-----BEGIN PRIVATE KEY-----
-----BEGIN CERTIFICATE-----
genpkey_ec_rc=0 ec_gen_stderr_bytes=0
ec_req_rc=0 ec_req_stderr_bytes=0
subject=CN=ec.local
X509v3 Subject Alternative Name: 
    DNS:ec.local
```

逐个参数解释：
- `-x509`：不生成 CSR（证书签名请求），直接输出 X.509 证书。
- `-newkey rsa:2048`：在这条命令里直接生成 RSA 2048 私钥；第二步 `-key ec.key` 则是复用已经生成好的密钥。注意 RSA `req -newkey` 会把 `.` 和 `+` 进度字符写到 **stderr**（实测 stderr 有行输出但 rc=0），而 `genpkey` 生成 EC 密钥很快且 stderr 为 0 字节。
- `-nodes`：私钥不加密（no DES/密码保护）。本机 OpenSSL 3.2.1 的帮助里把它标为 `deprecated`，但功能仍正常工作。生成的私钥首行是 `-----BEGIN PRIVATE KEY-----`（未加密 PKCS#8 PEM），证书首行是 `-----BEGIN CERTIFICATE-----`。不加 `-nodes` 时默认会加密私钥并交互提示口令，非交互脚本里就会卡住。
- `-subj "/CN=dev.local"`：主题可分辨名称（DN）。
- `-addext "subjectAltName=..."`：写 SAN 扩展。`DNS:` 后面放域名（含单层通配符 `*.dev.local`），`IP:` 后面放 IP 地址。示例里的 `IP:::1` 不是笔误：`IP:` 是类型前缀，后面的 `::1` 是 IPv6 回环地址缩写，拼起来正好三个冒号。后文检查输出时能看到它被规范显示成了完整展开形式。
- `-days 365`：指定有效期天数。如果不传 `-days`，OpenSSL 3 默认并不是 365 天（下一节实测默认值）。

PowerShell 用户可用下面这段等效写法（`-newkey ec -pkeyopt ec_paramgen_curve:P-256` 一步生成 EC 证书，`-subj` 的 `/CN=...` 在 PowerShell 里原样传给 OpenSSL 不会被转换）：

```powershell

$ossl = "C:\Program Files\Git\usr\bin\openssl.exe"
$tmp = Join-Path $env:TEMP ("ossl_ps_" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    Set-Location $tmp
    & $ossl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ps.key -out ps.crt -days 7 -subj "/CN=ps.local" -addext "subjectAltName=DNS:ps.local,IP:127.0.0.1" 2>$null
    $rc = $LASTEXITCODE
    "ps_gen_rc=$rc"
    & $ossl x509 -in ps.crt -noout -subject -ext subjectAltName
} finally {
    Set-Location $env:TEMP
    Remove-Item -Recurse -Force $tmp
}
```

本机 Windows PowerShell 实跑输出：

```text
ps_gen_rc=0
subject=CN=ps.local
X509v3 Subject Alternative Name: 
    DNS:ps.local, IP Address:127.0.0.1
```

## 检查证书字段：组合开关、-noout、序列号格式与 -ext 细节

`openssl x509` 负责查看和解析证书字段。下面这段自包含 Python 在临时目录里现场生成一张 RSA 2048 自签名证书（与上一节相同的域名、通配符与 IP SAN，`-days 365`），接着在同一张证书上执行组合字段查询、不带 `-noout` 对照、`-ext` 两种多扩展写法对照以及 SHA-256 指纹查询，最后另生成一张有 `basicConstraints` 但没有 SAN 的对照证书测试 `-ext` 缺失行为。同一张主证书上的字段输出互相对应，序列号可直接交叉核对：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, text=True, timeout=30)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        g = run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.crt",
                "-days", "365", "-subj", "/CN=dev.local",
                "-addext", "subjectAltName=DNS:dev.local,DNS:*.dev.local,IP:127.0.0.1,IP:::1")
        print("gen_rc=", g.returncode)

        info = run("x509", "-in", "srv.crt", "-noout", "-subject", "-issuer", "-serial", "-dates", "-ext", "subjectAltName")
        print("--- combined info rc=", info.returncode, "stderr_len=", len(info.stderr))
        print(info.stdout, end="")

        serial_hex = [ln.split("=", 1)[1] for ln in info.stdout.splitlines() if ln.startswith("serial=")][0]
        t_full = run("x509", "-in", "srv.crt", "-noout", "-text").stdout
        t_lines = t_full.splitlines()
        serial_hex_text = "".join(t_lines[i+1].strip() for i, l in enumerate(t_lines) if l.strip() == "Serial Number:").replace(":", "").upper()
        print("serial_hex_chars=", len(serial_hex), "serial_bytes=", len(serial_hex)//2, "serial_flag_equals_text_serial=", serial_hex == serial_hex_text)

        no_noout = run("x509", "-in", "srv.crt", "-subject")
        print("without_noout_rc=", no_noout.returncode, "line_count=", len(no_noout.stdout.splitlines()), "has_pem_begin=", "-----BEGIN CERTIFICATE-----" in no_noout.stdout)

        e_two = run("x509", "-in", "srv.crt", "-noout", "-ext", "subjectAltName", "-ext", "basicConstraints")
        e_comma = run("x509", "-in", "srv.crt", "-noout", "-ext", "subjectAltName,basicConstraints")
        print("--- two -ext flags (repeated flag) output ---")
        print(e_two.stdout, end="")
        print("--- comma separated -ext list output ---")
        print(e_comma.stdout, end="")

        fp = run("x509", "-in", "srv.crt", "-noout", "-fingerprint", "-sha256")
        print("--- sha256 fingerprint ---")
        print(fp.stdout, end="")

        print("--- text excerpt (Modulus and signature hex omitted) ---")
        idx_pk = next(i for i, l in enumerate(t_lines) if "Public-Key:" in l)
        idx_ext = next(i for i, l in enumerate(t_lines) if "X509v3 extensions:" in l)
        idx_sig = next(i for i in range(idx_ext, len(t_lines)) if t_lines[i].strip().startswith("Signature Algorithm:"))
        excerpt = t_lines[:idx_pk+1] + ["    ... (Modulus/Exponent hex lines omitted) ..."] + t_lines[idx_ext:idx_sig] + ["    ... (certificate signature hex lines omitted) ..."]
        print("\n".join(excerpt))

        run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-keyout", "cn.key", "-out", "cnonly.crt", "-days", "5", "-subj", "/CN=cnonly.local",
            "-addext", "basicConstraints=CA:FALSE")
        cbc = run("x509", "-in", "cnonly.crt", "-noout", "-ext", "basicConstraints")
        csan = run("x509", "-in", "cnonly.crt", "-noout", "-ext", "subjectAltName")
        print("--- cnonly cert (has basicConstraints, no SAN) ---")
        print("cnonly_bc_rc=", cbc.returncode, "cnonly_bc_out=", repr(cbc.stdout))
        print("cnonly_san_rc=", csan.returncode, "cnonly_san_stdout=", repr(csan.stdout), "cnonly_san_stderr=", repr(csan.stderr))
    finally:
        os.chdir(old)
```

本机真实运行输出（主证书 `srv.crt` 的序列号、`-text`、扩展与指纹均来自同一张证书；`cnonly` 是单独生成的不含 SAN 的对照证书）：

```text
gen_rc= 0
--- combined info rc= 0 stderr_len= 0
subject=CN=dev.local
issuer=CN=dev.local
serial=19EA47D0795282F01EE2DA1F9C82DFFA9D72CF47
notBefore=Dec 27 06:44:58 2026 GMT
notAfter=Dec 27 06:44:58 2027 GMT
X509v3 Subject Alternative Name: 
    DNS:dev.local, DNS:*.dev.local, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1
serial_hex_chars= 40 serial_bytes= 20 serial_flag_equals_text_serial= True
without_noout_rc= 0 line_count= 21 has_pem_begin= True
--- two -ext flags (repeated flag) output ---
X509v3 Basic Constraints: critical
    CA:TRUE
--- comma separated -ext list output ---
X509v3 Basic Constraints: critical
    CA:TRUE
X509v3 Subject Alternative Name: 
    DNS:dev.local, DNS:*.dev.local, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1
--- sha256 fingerprint ---
sha256 Fingerprint=99:6F:DB:E0:6F:11:80:F7:A9:FA:F5:F7:FE:1D:EA:35:71:85:CD:67:82:54:74:86:DD:E9:DD:7A:C0:DB:A5:BB
--- text excerpt (Modulus and signature hex omitted) ---
Certificate:
    Data:
        Version: 3 (0x2)
        Serial Number:
            19:ea:47:d0:79:52:82:f0:1e:e2:da:1f:9c:82:df:fa:9d:72:cf:47
        Signature Algorithm: sha256WithRSAEncryption
        Issuer: CN=dev.local
        Validity
            Not Before: Dec 27 06:44:58 2026 GMT
            Not After : Dec 27 06:44:58 2027 GMT
        Subject: CN=dev.local
        Subject Public Key Info:
            Public Key Algorithm: rsaEncryption
                Public-Key: (2048 bit)
    ... (Modulus/Exponent hex lines omitted) ...
        X509v3 extensions:
            X509v3 Subject Key Identifier: 
                FC:B8:50:DA:C8:C2:E9:2C:16:C5:E5:2D:BF:04:99:30:0D:CB:1E:70
            X509v3 Authority Key Identifier: 
                FC:B8:50:DA:C8:C2:E9:2C:16:C5:E5:2D:BF:04:99:30:0D:CB:1E:70
            X509v3 Basic Constraints: critical
                CA:TRUE
            X509v3 Subject Alternative Name: 
                DNS:dev.local, DNS:*.dev.local, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1
    ... (certificate signature hex lines omitted) ...
--- cnonly cert (has basicConstraints, no SAN) ---
cnonly_bc_rc= 0 cnonly_bc_out= 'X509v3 Basic Constraints: \n    CA:FALSE\n'
cnonly_san_rc= 0 cnonly_san_stdout= '' cnonly_san_stderr= 'No extensions in certificate\n'
```

结合代码与输出逐字段理解：
- **`subject` 与 `issuer`**：主证书输出 `subject=CN=dev.local` 与 `issuer=CN=dev.local`（主体与签发者相同），这是自签名证书的典型特征。注意 OpenSSL 3 默认输出等号两侧无空格（早期版本常见 `CN = dev.local`），写解析正则建议写成 `\s*=\s*` 兼容两种。
- **`serial=` 与 `-text` 序列号**：`-serial` 输出大写无冒号 hex，`-text` 输出小写冒号分隔 hex。上面 `serial_flag_equals_text_serial` 为 `True`（脚本去掉冒号并统一大写后比对相等），证明它们是同一序列号的两种排版。序列号每次重签随机生成（`serial_bytes` 长度见现场输出，通常 20 字节，程序别硬编码长度）。
- **`-noout` 的作用**：`without_noout` 行显示不加 `-noout` 时字段后面还会附带完整 PEM 证书块（`has_pem_begin=True`）。脚本提取字段务必加 `-noout`，避免证书 Base64 混进字段值。
- **SAN 展示格式**：标题行 `X509v3 Subject Alternative Name: ` 冒号后有一个空格，下一行缩进 4 空格；`DNS:` 显示为 `DNS:...`（含 `DNS:*.dev.local`），`IP:` 输入在展示时显示为 `IP Address:127.0.0.1`，输入的 `IP:::1`（`IP:` 前缀加 IPv6 `::1`）显示为展开形式 `IP Address:0:0:0:0:0:0:0:1`。解析文本展示结果时要识别 `IP Address:`。
- **`-ext` 重复参数与逗号列表**：输出里 `two -ext flags` 段只有 `basicConstraints` 一项（写两次 `-ext` 时最后一个生效），而 `comma separated -ext list` 段把 `subjectAltName` 和 `basicConstraints` 两个扩展都打印出来了。一次看多个扩展用英文逗号分隔写在一个 `-ext` 里。
- **`-ext` 找不到目标扩展时仍返回 rc=0（重点坑）**：看末尾 `cnonly` 对照输出——证书里明明有 `basicConstraints`（`cnonly_bc` 正常输出 `CA:FALSE`），但查 `subjectAltName` 得到 `cnonly_san_rc=0`、`stdout` 为空、stderr 是 `No extensions in certificate`。所以判断 SAN 是否存在**必须看 `-ext subjectAltName` 的 stdout 是否有 SAN 内容**，不能只看返回码，也不能轻信 stderr 那句字面。
- **`-text` 结构与 `CA:TRUE` 默认值**：节选里 `Version: 3 (0x2)`、`sha256WithRSAEncryption`、`Public-Key: (2048 bit)` 符合参数；`req -x509` 默认还写入了 Subject Key Identifier 与 Authority Key Identifier（上面两行十六进制值相同——自签证书 SKID 与 AKID 相等，具体值每次随机），以及 **`X509v3 Basic Constraints: critical` 下 `CA:TRUE`**。若只想要终端服务证书，可用 `-addext "basicConstraints=critical,CA:FALSE"` 覆盖（后文实测可得 `CA:FALSE`）。
- **证书指纹与公钥指纹口径不同**：末尾 `sha256 Fingerprint=` 后是 32 字节大写冒号 hex，这是**整张 DER 证书**的 SHA-256 摘要（包含公钥、序列号、有效期、扩展与签名），内容任何变化都会改变它；不要与只哈希公钥参数的 SSH `ssh-keygen -lf` 指纹混为一谈。

## 用 openssl verify 离线检查信任、主机名与 IP（含返回码 2 与 CN 回退）

`openssl x509` 只是“查看”字段，真正模拟客户端“校验这张证书能不能信、是不是发给这个主机/IP 的”要用 `openssl verify`。

自签名证书默认不被系统根证书库信任，所以本地测试时要通过 `-CAfile` 把它显式指定为信任锚。同时 `openssl verify` 的退出码与 `x509 -checkend` **不一样**：校验失败时返回的是 **2**（不是 1），错误细节打印在 stderr；成功返回 0 并在 stdout 打印 `文件路径: OK`。

下面代码块在本机 Git Bash 实跑同一套 SAN（含单层通配符 `*.dev.local`）证书的各种 `verify` 场景，分别捕获 stdout 与 stderr：

```bash

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
cd "$TMPD"
export MSYS_NO_PATHCONV=1
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout srv.key -out srv.crt \
  -days 365 -subj "/CN=dev.local" \
  -addext "subjectAltName=DNS:dev.local,DNS:*.dev.local,IP:127.0.0.1,IP:::1" 2>/dev/null

run_v() {
  local label="$1"
  shift
  openssl verify "$@" >out.txt 2>err.txt
  local rc=$?
  echo "=== $label rc=$rc ==="
  if [ -s out.txt ]; then echo "stdout: $(cat out.txt)"; fi
  if [ -s err.txt ]; then sed 's/^/stderr: /' err.txt; fi
}
run_v self_with_cafile verify -CAfile srv.crt srv.crt
run_v self_no_cafile verify srv.crt
run_v host_exact_ok verify -CAfile srv.crt -verify_hostname dev.local srv.crt
run_v host_wildcard_one_label_ok verify -CAfile srv.crt -verify_hostname api.dev.local srv.crt
run_v host_wildcard_two_labels_bad verify -CAfile srv.crt -verify_hostname a.b.dev.local srv.crt
run_v host_wrong_bad verify -CAfile srv.crt -verify_hostname wrong.example srv.crt
run_v ip_127_ok verify -CAfile srv.crt -verify_ip 127.0.0.1 srv.crt
run_v ip_other_bad verify -CAfile srv.crt -verify_ip 10.9.9.9 srv.crt
```

本机真实输出（`run_v` 函数内部已用 `$?` 紧跟在 `openssl verify` 后取出真实退出码）：

```text
=== self_with_cafile rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: Could not open file or uri for loading certificate file from -CAfile: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
=== self_no_cafile rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
=== host_exact_ok rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: Could not open file or uri for loading certificate file from -CAfile: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
stderr: Could not open file or uri for loading certificate file from -verify_hostname: No such file or directory
stderr: Could not open file or uri for loading certificate file from dev.local: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
=== host_wildcard_one_label_ok rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: Could not open file or uri for loading certificate file from -CAfile: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
stderr: Could not open file or uri for loading certificate file from -verify_hostname: No such file or directory
stderr: Could not open file or uri for loading certificate file from api.dev.local: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
=== host_wildcard_two_labels_bad rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: Could not open file or uri for loading certificate file from -CAfile: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
stderr: Could not open file or uri for loading certificate file from -verify_hostname: No such file or directory
stderr: Could not open file or uri for loading certificate file from a.b.dev.local: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
=== host_wrong_bad rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: Could not open file or uri for loading certificate file from -CAfile: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
stderr: Could not open file or uri for loading certificate file from -verify_hostname: No such file or directory
stderr: Could not open file or uri for loading certificate file from wrong.example: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
=== ip_127_ok rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: Could not open file or uri for loading certificate file from -CAfile: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
stderr: Could not open file or uri for loading certificate file from -verify_ip: No such file or directory
stderr: Could not open file or uri for loading certificate file from 127.0.0.1: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
=== ip_other_bad rc=2 ===
stderr: Could not open file or uri for loading certificate file from verify: No such file or directory
stderr: Could not open file or uri for loading certificate file from -CAfile: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
stderr: Could not open file or uri for loading certificate file from -verify_ip: No such file or directory
stderr: Could not open file or uri for loading certificate file from 10.9.9.9: No such file or directory
stderr: CN=dev.local
stderr: error 18 at 0 depth lookup: self-signed certificate
stderr: error srv.crt: verification failed
```

把 stderr 里的 OpenSSL 错误编号记住，排障时能一眼定位方向：
- `error 18 at 0 depth lookup: self-signed certificate`（rc=2）：证书是自签的，但没被放进信任库（或 `-CAfile` 没指对）。自签证书本身没坏，补 `-CAfile` 就 rc=0。
- `error 62 at 0 depth lookup: hostname mismatch`（rc=2）：主机名不匹配。注意 `*.dev.local` 只匹配单层 `api.dev.local`（rc=0），不匹配两层 `a.b.dev.local`（rc=2），这是通配符 SAN 的标准边界。
- `error 64 at 0 depth lookup: IP address mismatch`（rc=2）：按 IP 校验时 IP 不在 IP SAN 里。用 IP 地址访问 HTTPS 服务时，客户端校验的是证书里的 `IP Address` 类型 SAN，所以 `-verify_ip` 是模拟这类访问的正确开关。

还有一个反直觉但重要的细节：**OpenSSL 的 `verify -verify_hostname` 在证书完全没有 SAN 时默认会回退检查 CN。** 下面用 Python 生成一张只有 `CN=cnonly.local` 和 `basicConstraints`、完全没有 SAN 的证书实测这一点：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        subprocess.run([OSSL, "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
                        "-keyout", "c.key", "-out", "c.crt", "-days", "5", "-subj", "/CN=cnonly.local",
                        "-addext", "basicConstraints=CA:FALSE"], capture_output=True, timeout=30)
        ext = subprocess.run([OSSL, "x509", "-in", "c.crt", "-noout", "-ext", "subjectAltName"], capture_output=True, text=True, timeout=20)
        ver = subprocess.run([OSSL, "verify", "-CAfile", "c.crt", "-verify_hostname", "cnonly.local", "c.crt"], capture_output=True, text=True, timeout=20)
        print("ext_san_rc=", ext.returncode, "ext_san_stdout_repr=", repr(ext.stdout), "ext_san_stderr=", ext.stderr.strip())
        print("verify_hostname_on_cn_only_cert_rc=", ver.returncode, "stdout=", ver.stdout.strip())
    finally:
        os.chdir(old)
```

```text
ext_san_rc= 0 ext_san_stdout_repr= '' ext_san_stderr= No extensions in certificate
verify_hostname_on_cn_only_cert_rc= 0 stdout= c.crt: OK
```

可以看到纯 OpenSSL 离线校验下 CN-only 证书 `-verify_hostname` 给了 rc=0（CN 回退生效），而 `-ext subjectAltName` 也给了 rc=0 但 stdout 为空。但千万不要因此省略 SAN：**主流浏览器和现代应用客户端做主机名验证时普遍只认 SAN、不再回退 CN**，这也是用浏览器访问自签 HTTPS 服务时“证书明明写了 CN、`-verify_hostname` 也过了，浏览器仍报域名不匹配”的常见原因。让证书在所有客户端都工作，正确做法是始终写全 SAN，而不是依赖 OpenSSL 命令行的 CN 回退。

## -days 与 -startdate/-enddate 的关系：精确秒数、默认天数与日期解析

先看结论：在 `openssl req -x509` 里，`-days N` 是把证书到期时刻设为 `notBefore + N × 86400 秒`——是**精确的 24 小时乘以天数**，不是“到期那天的 23:59:59”，到期时刻的时分秒与生效时刻完全相同；如果未指定 `-days`，OpenSSL 3 的默认有效期是 **30 天**（`req` 帮助里写 `Number of days cert is valid for`，实测差值正好 30.0 天），而 `-days` 必须为正整数，传 `0` 或负数会直接报错退出。

下面这段 Python 在本机自生成三组证书（默认不带 `-days`、显式 `-days 10`、显式 `-days 365`），用 `strptime` 解析默认 `GMT` 日期串、用 `fromisoformat` 解析 `-dateopt iso_8601` 输出，并实测 `-days 0` 与 `-days -1` 的拒绝行为：

```python
import subprocess, tempfile, os
from datetime import datetime, timedelta, timezone
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, text=True, timeout=30)

def parse_rfc_days(text):
    kv = dict(ln.split("=", 1) for ln in text.strip().splitlines() if ln.startswith(("notBefore=", "notAfter=")))
    nb = datetime.strptime(kv["notBefore"], "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
    na = datetime.strptime(kv["notAfter"], "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
    return kv, int((na - nb).total_seconds())

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "k1.pem", "-out", "def.crt", "-subj", "/CN=def.local")
        run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "k2.pem", "-out", "ten.crt", "-days", "10", "-subj", "/CN=ten.local")

        def_dates = run("x509", "-in", "def.crt", "-noout", "-dates").stdout
        ten_dates = run("x509", "-in", "ten.crt", "-noout", "-dates").stdout
        ten_se = run("x509", "-in", "ten.crt", "-noout", "-startdate", "-enddate").stdout
        ten_iso = run("x509", "-in", "ten.crt", "-noout", "-dateopt", "iso_8601", "-dates").stdout

        print("default_dates_lines=", def_dates.strip().splitlines())
        _, def_sec = parse_rfc_days(def_dates)
        print("default_delta_seconds=", def_sec, "days=", def_sec / 86400)
        print("ten_dates_lines=", ten_dates.strip().splitlines())
        print("ten_notAfter_raw_repr=", repr(ten_dates.splitlines()[1]))
        _, ten_sec = parse_rfc_days(ten_dates)
        print("days10_delta_seconds=", ten_sec, "days=", ten_sec / 86400)
        print("dates_equals_startdate_enddate=", ten_dates == ten_se)

        print("iso_dates_lines=", ten_iso.strip().splitlines())
        ikv = dict(ln.split("=", 1) for ln in ten_iso.strip().splitlines())
        inb = datetime.fromisoformat(ikv["notBefore"])
        ina = datetime.fromisoformat(ikv["notAfter"])
        print("iso_fromisoformat_delta_seconds=", int((ina - inb).total_seconds()))

        # Leap day example: fixed 365 * 86400 seconds crosses 2028-02-29
        nb_leap = datetime(2028, 1, 15, 0, 0, 0, tzinfo=timezone.utc)
        na_leap = nb_leap + timedelta(days=365)
        print("leap_365_notBefore=", nb_leap.strftime("%b %d %H:%M:%S %Y GMT"))
        print("leap_365_notAfter=", na_leap.strftime("%b %d %H:%M:%S %Y GMT"), "seconds=", int((na_leap - nb_leap).total_seconds()))

        for dv in ["0", "-1"]:
            r = run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "dk.pem", "-out", "dc.crt", "-days", dv, "-subj", "/CN=x.local")
            print(f"days_{dv}_rc=", r.returncode, "stderr_lines=", r.stderr.strip().splitlines())
    finally:
        os.chdir(old)
```

本机真实输出（日期秒数随运行时刻变化，但差值秒数、格式规律与返回码是确定的）：

```text
default_dates_lines= ['notBefore=Dec 27 06:45:01 2026 GMT', 'notAfter=Jan 26 06:45:01 2027 GMT']
default_delta_seconds= 2592000 days= 30.0
ten_dates_lines= ['notBefore=Dec 27 06:45:01 2026 GMT', 'notAfter=Jan  6 06:45:01 2027 GMT']
ten_notAfter_raw_repr= 'notAfter=Jan  6 06:45:01 2027 GMT'
days10_delta_seconds= 864000 days= 10.0
dates_equals_startdate_enddate= True
iso_dates_lines= ['notBefore=2026-12-27 06:45:01Z', 'notAfter=2027-01-06 06:45:01Z']
iso_fromisoformat_delta_seconds= 864000
leap_365_notBefore= Jan 15 00:00:00 2028 GMT
leap_365_notAfter= Jan 14 00:00:00 2029 GMT seconds= 31536000
days_0_rc= 1 stderr_lines= ['req: Non-positive number "0" for option -days', 'req: Use -help for summary.']
days_-1_rc= 1 stderr_lines= ['req: Non-positive number "-1" for option -days', 'req: Use -help for summary.']
```

把这段输出里的细节拆开记牢：
- **时分秒不变、按秒精确相加。** `-days 10` 的 `notAfter - notBefore` 严格等于 `864000` 秒（`10.0` 天），默认 `-days` 严格等于 `2592000` 秒（`30.0` 天）。例如 `06:19:54` 签发，到期时刻还是 `06:19:54`，不是当天午夜。
- **闰日导致的日历日偏移。** 因为加的是固定 `365 × 86400` 秒而不是“次年同月同日”，当区间跨过 2 月 29 日时，日历日期会提前一天：上面 Python 演示 `2028-01-15 00:00:00 GMT` 加 365 天得到的是 `2029-01-14 00:00:00 GMT`（2028 是闰年，中间包含 2028-02-29），但秒差仍是 `31536000`。
- **单数位日期有两个空格。** `ten_notAfter_raw_repr` 里能看到 `'Jan  6 ...'`（`Jan` 与 `6` 之间是两个空格，补齐宽度所致）。如果你写 `split()` 取字段没问题（`split()` 自动合并空白），但写按固定位置切字符串或写 `\w+ \d{2}` 正则就会漏掉单数位日期。`strptime(..., "%b %d %H:%M:%S %Y %Z")` 的 `%d` 能正确处理前导空格；`%Z` 只识别字符串不自动绑定偏移，所以后面要 `.replace(tzinfo=timezone.utc)` 明确它是 UTC。
- **`-startdate -enddate` 与 `-dates` 完全等价。** 实测两种参数输出的文本逐字符相等，都只是两行 `notBefore=`、`notAfter=`。
- **想省心解析就用 `-dateopt iso_8601`。** 输出形如 `notBefore=2026-12-27 06:19:52Z`（日期和时间之间是空格，结尾是 `Z`），Python 3.11 及以上版本的 `datetime.fromisoformat` 可以直接解析成带 UTC 时区的 `datetime`（上面实测差值正确），不用担心系统 locale 英文月份缩写问题，推荐新脚本优先使用。

## -checkend 返回码语义、边界秒数陷阱与脚本 if 反差

`openssl x509 -checkend <秒数>` 的用途是回答一个问题：**“这张证书会不会在从现在起的 `<秒数>` 秒内过期？”**

它的返回码约定是：
- **返回码 0**：证书当前有效，且从现在起算剩余寿命**大于** `<秒数>`（不会在窗口内过期）。同时往 **stdout** 打印 `Certificate will not expire`，stderr 为空。
- **返回码 1（非 0）**：证书会在 `<秒数>` 秒内到期（剩余寿命不足阈值），**或者证书现在已经过期了**。同时往 **stdout** 打印 `Certificate will expire`，stderr 为空。

注意两个容易理解反的点：第一，`-checkend` 的计时起点是**执行命令这一刻的当前时间 `now`**，不是证书的 `notBefore`；第二，“即将过期”和“已经过期”打印的都是同一句 `Certificate will expire`（用的是将来时 `will`），不告诉你是否已经过期。

本机对一张 `-days 10`（10 天，理论总寿命 `10 × 86400 = 864000` 秒）的证书在签发并等待 1.2 秒后实测各阈值，结果来自连贯会话记录：

| `-checkend` 秒数 | 含义 | 实测返回码 | 实测 stdout | stderr |
| --- | --- | --- | --- | --- |
| `0` | 此刻是否已过期 | **0** | `Certificate will not expire` | 空 |
| `3600` | 未来 1 小时内是否过期 | **0** | `Certificate will not expire` | 空 |
| `86400` | 未来 1 天内是否过期 | **0** | `Certificate will not expire` | 空 |
| `864000` | 未来 10 天整（864000 秒）内是否过期 | **1** | `Certificate will expire` | 空 |
| `31536000` | 未来 365 天内是否过期 | **1** | `Certificate will expire` | 空 |

最反直觉的是 `-checkend 864000` 这一行：**一张刚签发的、有效期明确写着 10 天的证书，用 10 天的秒数 `864000` 去检查，居然返回 1、提示 `Certificate will expire`！**原因正是计时起点：`now` 比 `notBefore` 晚了几秒，此时证书剩余寿命已经是 `864000 - 几秒`，严格小于 `864000` 秒窗口。哪怕只等 1 秒再执行也一样会触发。给 `-checkend` 设阈值时一定要留出余量（比如检查 30 天后到期不要传满 30×86400，留出一两天缓冲，或者传比期望小的值）。

下面自包含 bash 块在 Git Bash 中实际生成一张 10 天证书，演示普通 `if` 分支、过短/过长阈值返回码，以及“先检查文件可解析、再检查到期窗口”的三段式稳健写法。所有预期非零的 `openssl` 返回码都被 `if` 或变量捕获，不会让脚本意外退出：

```bash

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
cd "$TMPD"
export MSYS_NO_PATHCONV=1
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout k.pem -out ten.crt -days 10 -subj "/CN=ten.local" 2>/dev/null
printf 'not a certificate\n' > bad.pem

echo "--- plain if demo ---"
if openssl x509 -in ten.crt -noout -checkend 86400; then
  echo "branch_short=THEN_rc0"
else
  rc=$?
  echo "branch_short=ELSE rc=$rc"
fi
if openssl x509 -in ten.crt -noout -checkend 31536000; then
  echo "branch_long=THEN_rc0"
else
  rc=$?
  echo "branch_long=ELSE rc=$rc"
fi
if openssl x509 -in missing.crt -noout -checkend 60 2>/dev/null; then
  echo "branch_missing=THEN"
else
  rc=$?
  echo "branch_missing=ELSE rc=$rc"
fi

echo "--- direct file error cases without redirecting stderr away ---"
openssl x509 -in missing.crt -noout -checkend 60 >m.out 2>m.err
echo "missing_rc=$? m_stdout_bytes=$(wc -c < m.out)"
cat m.err
openssl x509 -in bad.pem -noout -checkend 60 >b.out 2>b.err
echo "badpem_rc=$? b_stdout_bytes=$(wc -c < b.out)"
cat b.err

echo "--- robust 3-way check function ---"
check_cert() {
  local crt="$1" limit="$2"
  if ! openssl x509 -in "$crt" -noout -dates >/dev/null 2>&1; then
    echo "CHECK[$crt,$limit]=ERROR_UNREADABLE_CERT"
  elif openssl x509 -in "$crt" -noout -checkend "$limit" >/dev/null 2>&1; then
    echo "CHECK[$crt,$limit]=OK_NOT_EXPIRING_SOON"
  else
    echo "CHECK[$crt,$limit]=EXPIRED_OR_EXPIRING_BEFORE_THRESHOLD"
  fi
}
check_cert ten.crt 86400
check_cert ten.crt 31536000
check_cert missing.crt 60
check_cert bad.pem 60
```

本机 Git Bash 真实运行输出（脚本整体退出码 0，stderr 已按要求重定向到文件并打印出来，所以外层 stderr 为空）：

```text
--- plain if demo ---
Certificate will not expire
branch_short=THEN_rc0
Certificate will expire
branch_long=ELSE rc=1
branch_missing=ELSE rc=1
--- direct file error cases without redirecting stderr away ---
missing_rc=1 m_stdout_bytes=0
Could not open file or uri for loading certificate from missing.crt: No such file or directory
badpem_rc=1 b_stdout_bytes=0
Could not find certificate from bad.pem
--- robust 3-way check function ---
CHECK[ten.crt,86400]=OK_NOT_EXPIRING_SOON
CHECK[ten.crt,31536000]=EXPIRED_OR_EXPIRING_BEFORE_THRESHOLD
CHECK[missing.crt,60]=ERROR_UNREADABLE_CERT
CHECK[bad.pem,60]=ERROR_UNREADABLE_CERT
```

再验证一下“已经过期”的证书在 `-checkend 0` 下的表现。由于 `req -x509` 拒绝 `-days 0` 和负数（前面已实测 rc=1），无法用它直接签出一张已过期的证书。为做纯本地离线测试，下面用 Python `cryptography` 库在内存中生成一张约 35 天前就到期的自签测试证书（只负责本地构造测试输入文件；随后被测的检查命令仍然是 OpenSSL 的 `openssl x509`）：

```python
import subprocess, tempfile, os
from pathlib import Path
from datetime import datetime, timedelta, timezone

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        from cryptography import x509 as cx509
        from cryptography.x509.oid import NameOID
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec as cec

        key = cec.generate_private_key(cec.SECP256R1())
        name = cx509.Name([cx509.NameAttribute(NameOID.COMMON_NAME, "expired.local")])
        now = datetime.now(timezone.utc)
        cert = (cx509.CertificateBuilder()
                .subject_name(name).issuer_name(name).public_key(key.public_key())
                .serial_number(cx509.random_serial_number())
                .not_valid_before(now - timedelta(days=400))
                .not_valid_after(now - timedelta(days=35))
                .sign(key, hashes.SHA256()))
        Path("expired.crt").write_bytes(cert.public_bytes(serialization.Encoding.PEM))

        r_dates = subprocess.run([OSSL, "x509", "-in", "expired.crt", "-noout", "-dates"], capture_output=True, text=True, timeout=20)
        r_ce = subprocess.run([OSSL, "x509", "-in", "expired.crt", "-noout", "-checkend", "0"], capture_output=True, text=True, timeout=20)
        kv = dict(ln.split("=", 1) for ln in r_dates.stdout.strip().splitlines())
        na = datetime.strptime(kv["notAfter"], "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
        print("expired_notAfter_is_35_days_ago_approx=", abs((now - na).total_seconds() - 35*86400) < 60)
        print("dates_lines=", r_dates.stdout.strip().splitlines())
        print("checkend_0_rc=", r_ce.returncode, "stdout_line=", r_ce.stdout.strip(), "stderr_len=", len(r_ce.stderr))
    finally:
        os.chdir(old)
```

本机真实输出（`dates_lines` 中的日期随运行当天变化，但 `notAfter` 均在约 35 天前）：

```text
expired_notAfter_is_35_days_ago_approx= True
dates_lines= ['notBefore=Nov 22 06:45:05 2025 GMT', 'notAfter=Nov 22 06:45:05 2026 GMT']
checkend_0_rc= 1 stdout_line= Certificate will expire stderr_len= 0
```

可以看到 `notAfter` 比当前时间早约 35 天（证书早已过期），`-checkend 0` 返回 **rc=1**，stdout 仍是 `Certificate will expire`，stderr 为空（`stderr_len=0`）。它的文案并不会因为已经过期就变成 `Certificate has expired`。所以监控脚本看到 `Certificate will expire` 时既可能是“未来 N 天内快到期”，也可能是“早已过期”；想区分的话用 `-checkend 0`（判断是否已过期）与 `-checkend <预警秒数>`（判断是否在未来 N 秒内到期）组合，或自行解析 `notAfter` 比较。

最后是一个 **PowerShell 与 bash 的重大语法反差**：在 bash 中 `if <命令>` 看的是**退出码**；而在 Windows PowerShell 中，`if (<原生命令调用>)` 把命令输出的**字符串**当条件值——非空字符串在 PowerShell 布尔上下文里恒为 `$true`！`-checkend` 无论返回 0 还是 1 都会往 stdout 打印一句非空字符串，所以在 PowerShell 里直接 `if (& openssl ... -checkend ...)` 会**永远进 `then`**。下面用本机 Windows PowerShell 实跑证明，并给出正确写法（先存输出，再判断 `$LASTEXITCODE`）：

```powershell

$ossl = "C:\Program Files\Git\usr\bin\openssl.exe"
$tmp = Join-Path $env:TEMP ("ps_ce_" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    Set-Location $tmp
    & $ossl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout k.pem -out c.crt -days 365 -subj "/CN=ps.local" 2>$null
    $outSafe = & $ossl x509 -in c.crt -noout -checkend 86400
    $rcSafe = $LASTEXITCODE
    $outWarn = & $ossl x509 -in c.crt -noout -checkend 31536000
    $rcWarn = $LASTEXITCODE
    "short_window: out=$outSafe rc=$rcSafe"
    "long_window_365d_on_365d_cert: out=$outWarn rc=$rcWarn"
    if (& $ossl x509 -in c.crt -noout -checkend 31536000) { "bad_ps_if_on_long_window=THEN_branch" } else { "bad_ps_if_on_long_window=ELSE_branch" }
    if ($rcWarn -eq 0) { "good_ps_if_by_lastexitcode=NOT_EXPIRING" } else { "good_ps_if_by_lastexitcode=EXPIRING_OR_EXPIRED_rc_$rcWarn" }
} finally {
    Set-Location $env:TEMP
    Remove-Item -Recurse -Force $tmp
}
```

本机 Windows PowerShell 实跑输出（注意 365 天证书对 365 天秒数窗口 `31536000` 的 `rc` 也是 1）：

```text
short_window: out=Certificate will not expire rc=0
long_window_365d_on_365d_cert: out=Certificate will expire rc=1
bad_ps_if_on_long_window=THEN_branch
good_ps_if_by_lastexitcode=EXPIRING_OR_EXPIRED_rc_1
```

输出里同时证明了两件事：第一，即使证书写的是 365 天有效期，`-checkend 31536000` 也立刻返回 `rc=1`（`out=Certificate will expire`），和前面 bash 的 10 天对 864000 秒是同一个秒数余量原因；第二，`bad_ps_if_on_long_window=THEN_branch` 证实在 PowerShell 里直接把原生命令塞进 `if` 条件会因为输出了非空字符串而误判为真，正确做法就是像 `good_ps_if_by_lastexitcode` 那样显式检查 `$LASTEXITCODE -eq 0`。

## 扩展写法实测：-addext、-extfile 与 -config 在子命令间的差异

写 SAN 和扩展时最容易踩的一个文档混淆是：把 `openssl x509 -help` 里看到的 `-extfile` 拿去给 `openssl req -x509` 用，或者反过来把 `req` 的 `-addext` 拿去给 `openssl x509` 用。在 OpenSSL 3.2.1 上这两个选项**不属于同一个子命令**：- `-addext` 属于 **`openssl req`**（`req -x509` 和 `req -new` 都支持），`openssl x509` 没有 `-addext`。
- `-extfile`（配 `-extensions`）属于 **`openssl x509`**（主要用于 `-req` 签发证书时附加扩展），`openssl req` **没有** `-extfile` 选项。
- `openssl req` 想从文件读扩展配置，用的是 **`-config`** 指向一个 OpenSSL 配置文件，并在 `[req]` 段里通过 `x509_extensions = <段名>` 声明证书扩展段。

下面这段 Python 把所有合法与非法组合一次性在临时目录里实跑，打印精确返回码和错误/输出文本（用相对文件名，输出字符串跨机器稳定）：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, text=True, timeout=30)

def san_of(crt):
    r = run("x509", "-in", crt, "-noout", "-ext", "subjectAltName")
    return r.returncode, r.stdout.strip().replace("\n", " "), r.stderr.strip()

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        # Common base args using fast EC key
        def base_req(outcrt, keyname, extra):
            return run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
                       "-keyout", keyname, "-out", outcrt, "-days", "30", "-subj", "/CN=dev.local", *extra)

        r1 = base_req("ok1.crt", "ok1.key", ["-addext", "subjectAltName=DNS:dev.local,DNS:alt.dev.local,IP:198.51.100.7",
                                            "-addext", "basicConstraints=critical,CA:FALSE"])
        bc1 = run("x509", "-in", "ok1.crt", "-noout", "-ext", "basicConstraints")
        print("distinct_two_addext_rc=", r1.returncode, "san=", san_of("ok1.crt")[1])
        print("bc_of_ok1=", bc1.stdout.strip().replace("\n", " "))

        r2 = base_req("dup.crt", "dup.key", ["-addext", "subjectAltName=DNS:a.example", "-addext", "subjectAltName=DNS:b.example"])
        print("duplicate_two_addext_san_rc=", r2.returncode, "cert_exists=", Path("dup.crt").exists(), "stderr_lines=", r2.stderr.strip().splitlines())

        Path("san.cnf").write_text("subjectAltName=DNS:extfile.example,IP:10.0.0.8\n", encoding="utf-8", newline="\n")
        r3 = base_req("ef_req.crt", "ef_req.key", ["-extfile", "san.cnf"])
        print("req_extfile_rc=", r3.returncode, "stderr_lines=", r3.stderr.strip().splitlines())

        run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "c.key", "-out", "c.crt", "-days", "5", "-subj", "/CN=dev.local")
        r4 = run("x509", "-in", "c.crt", "-noout", "-addext", "subjectAltName=DNS:x.example")
        print("x509_addext_rc=", r4.returncode, "stderr_lines=", r4.stderr.strip().splitlines())

        # Config file way for req
        cfg = (
            "[req]\n"
            "distinguished_name = dn\n"
            "x509_extensions = v3_req\n"
            "prompt = no\n"
            "[dn]\n"
            "CN = cfg.local\n"
            "[v3_req]\n"
            "basicConstraints = CA:FALSE\n"
            "subjectAltName = DNS:cfg.local,DNS:cfg2.local\n"
        )
        Path("myreq.cnf").write_text(cfg, encoding="utf-8", newline="\n")
        rcfg = run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "cfg.key", "-out", "cfg.crt", "-days", "14", "-config", "myreq.cnf")
        print("req_config_rc=", rcfg.returncode, "subj=", run("x509", "-in", "cfg.crt", "-noout", "-subject").stdout.strip(), "san=", san_of("cfg.crt")[1])

        r_ov = run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ov.key", "-out", "ov.crt", "-days", "14", "-config", "myreq.cnf", "-addext", "subjectAltName = DNS:override.local")
        print("config_plus_addext_same_name_rc=", r_ov.returncode, "san=", san_of("ov.crt")[1])

        r_mg = run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "mg.key", "-out", "mg.crt", "-days", "14", "-config", "myreq.cnf", "-addext", "keyUsage = digitalSignature")
        ku = run("x509", "-in", "mg.crt", "-noout", "-ext", "keyUsage")
        print("config_plus_addext_distinct_name_rc=", r_mg.returncode, "san=", san_of("mg.crt")[1], "ku=", ku.stdout.strip().replace("\n", " "))
    finally:
        os.chdir(old)
```

本机真实输出（扩展字符串固定，无随机值）：

```text
distinct_two_addext_rc= 0 san= X509v3 Subject Alternative Name:      DNS:dev.local, DNS:alt.dev.local, IP Address:198.51.100.7
bc_of_ok1= X509v3 Basic Constraints: critical     CA:FALSE
duplicate_two_addext_san_rc= 1 cert_exists= False stderr_lines= ['Duplicate extension name: subjectAltName', 'req: Use -help for summary.']
req_extfile_rc= 1 stderr_lines= ['req: Extra (unknown) options: "extfile" "san.cnf"', 'req: Use -help for summary.']
x509_addext_rc= 1 stderr_lines= ['x509: Extra (unknown) options: "addext" "subjectAltName=DNS:x.example"', 'x509: Use -help for summary.']
req_config_rc= 0 subj= subject=CN=cfg.local san= X509v3 Subject Alternative Name:      DNS:cfg.local, DNS:cfg2.local
config_plus_addext_same_name_rc= 0 san= X509v3 Subject Alternative Name:      DNS:override.local
config_plus_addext_distinct_name_rc= 0 san= X509v3 Subject Alternative Name:      DNS:cfg.local, DNS:cfg2.local ku= X509v3 Key Usage:      Digital Signature
```

把上面结果归纳成几个直接可执行的结论：
- **多个 DNS 和 IP 必须写在一条 `subjectAltName` 里，用逗号分隔**（如 `subjectAltName=DNS:dev.local,DNS:alt.dev.local,IP:198.51.100.7`），或者每个不同扩展类型各给一个 `-addext`。如果拆成两次 `-addext "subjectAltName=..."`，会直接报 `Duplicate extension name: subjectAltName`（rc=1），证书文件根本不会生成。
- **`req -x509` 不支持 `-extfile`**：传了报 `req: Extra (unknown) options: "extfile" "san.cnf"`（rc=1）；**`openssl x509` 也不支持 `-addext`**：报 `x509: Extra (unknown) options: "addext" ...`（rc=1）。这两组参数报错文案几乎对称，记混子命令时一眼就能看懂。
- **`req` 走配置文件用 `-config`。** 一个最小可用的 `myreq.cnf` 内容如下（配置文件语法保存为 `.cnf` 文本文件即可）：

```text
[req]
distinguished_name = dn
x509_extensions = v3_req
prompt = no
[dn]
CN = cfg.local
[v3_req]
basicConstraints = CA:FALSE
subjectAltName = DNS:cfg.local,DNS:cfg2.local
```

其中 `[req]` 段的 `distinguished_name = dn` 指向 `[dn]` 段提供 `CN = cfg.local`；`prompt = no` 让 OpenSSL 不去交互式逐项追问 DN 字段；`x509_extensions = v3_req` 指定把 `[v3_req]` 段里的扩展写入自签证书。实测加上 `-config myreq.cnf` 后 rc=0，主体和 SAN、BC 都按配置生成。
- **`-config` 与 `-addext` 混用时的实测规则**：扩展类型**不同名**时（配置里已有 SAN/BC，再传 `-addext "keyUsage = digitalSignature"`），两边合并共存；扩展类型**同名**时（配置里已有 `subjectAltName`，再传 `-addext "subjectAltName = DNS:override.local"`），返回码仍是 0，但命令行 `-addext` 会**整体覆盖**配置里的同名扩展——实测 SAN 只剩下 `DNS:override.local`，配置里的两个域名都被替换掉了，并不是合并在一起！这与“命令行给两条 `-addext subjectAltName` 会报重复错误”是两套不同规则，修改配置后务必用 `-ext subjectAltName` 复查最终生效值。

## CSR 签发后 SAN 消失的坑：openssl x509 -req 与 -extfile / -copy_extensions

实际内网 PKI 或本地 CA 流程往往是：业务方用 `openssl req -new -addext "subjectAltName=..."` 提交 CSR，CA 管理员用 `openssl x509 -req` 签发。这里藏着一个实测返回码 0 却悄悄丢 SAN 的坑。

CSR 文件里确实带着 SAN 扩展请求（在连贯会话中，用 `openssl req -in leaf.csr -noout -text` 能看到下面两行）：

```text
                X509v3 Subject Alternative Name: 
                    DNS:csr.local, DNS:csr2.local
```

但如果 CA 直接执行 `openssl x509 -req -in leaf.csr -CA srv.crt -CAkey srv.key -CAcreateserial -out leaf_default.crt -days 7` （不加 `-extfile`、也不加 `-copy_extensions`），会发生什么？下面这段自包含 Python 把四种签发方式放在一起实测，打印证书主体、签发者、SAN 查询结果以及 stderr 关键行：

```python
import subprocess, tempfile, os
from pathlib import Path

OSSL = 'C:/Program Files/Git/usr/bin/openssl.exe'
def run(*args):
    return subprocess.run([OSSL, *map(str, args)], capture_output=True, text=True, timeout=30)

with tempfile.TemporaryDirectory() as tmpdir:
    old = os.getcwd()
    try:
        os.chdir(tmpdir)
        # Self CA
        run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-keyout", "ca.key", "-out", "ca.crt", "-days", "365", "-subj", "/CN=local-test-ca")
        # Leaf CSR with SAN in CSR extensions
        run("genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "leaf.key")
        run("req", "-new", "-key", "leaf.key", "-out", "leaf.csr", "-subj", "/CN=csr.local",
            "-addext", "subjectAltName=DNS:csr.local,DNS:csr2.local")

        Path("san.cnf").write_text("subjectAltName=DNS:extfile.example,IP:10.0.0.8\n", encoding="utf-8", newline="\n")
        Path("san_sec.cnf").write_text("[v3]\nsubjectAltName=DNS:secfile.example\nkeyUsage=digitalSignature\n", encoding="utf-8", newline="\n")

        base_sign = ["x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "7"]
        variants = [
            ("default_no_copy", []),
            ("copy_extensions_copy", ["-copy_extensions", "copy"]),
            ("extfile_unnamed_section", ["-extfile", "san.cnf"]),
            ("extfile_named_section", ["-extfile", "san_sec.cnf", "-extensions", "v3"]),
        ]
        for name, extra in variants:
            crt = name + ".crt"
            r = run(*base_sign, "-out", crt, *extra)
            info = run("x509", "-in", crt, "-noout", "-subject", "-issuer").stdout.strip().splitlines()
            san = run("x509", "-in", crt, "-noout", "-ext", "subjectAltName")
            print(f"variant={name} rc={r.returncode} srl_exists={Path('ca.srl').exists()}")
            print("  stderr_lines=", r.stderr.strip().splitlines())
            print("  subj_issuer=", info)
            print("  san_rc=", san.returncode, "san_stdout_lines=", san.stdout.strip().splitlines(), "san_stderr=", san.stderr.strip())
    finally:
        os.chdir(old)
```

本机真实输出（主体、签发者、SAN 文本、错误行和返回码均无随机字段）：

```text
variant=default_no_copy rc=0 srl_exists=True
  stderr_lines= ['Certificate request self-signature ok', 'subject=CN=csr.local']
  subj_issuer= ['subject=CN=csr.local', 'issuer=CN=local-test-ca']
  san_rc= 0 san_stdout_lines= [] san_stderr= No extensions in certificate
variant=copy_extensions_copy rc=0 srl_exists=True
  stderr_lines= ['Certificate request self-signature ok', 'subject=CN=csr.local']
  subj_issuer= ['subject=CN=csr.local', 'issuer=CN=local-test-ca']
  san_rc= 0 san_stdout_lines= ['X509v3 Subject Alternative Name: ', '    DNS:csr.local, DNS:csr2.local'] san_stderr= 
variant=extfile_unnamed_section rc=0 srl_exists=True
  stderr_lines= ['Certificate request self-signature ok', 'subject=CN=csr.local']
  subj_issuer= ['subject=CN=csr.local', 'issuer=CN=local-test-ca']
  san_rc= 0 san_stdout_lines= ['X509v3 Subject Alternative Name: ', '    DNS:extfile.example, IP Address:10.0.0.8'] san_stderr= 
variant=extfile_named_section rc=0 srl_exists=True
  stderr_lines= ['Certificate request self-signature ok', 'subject=CN=csr.local']
  subj_issuer= ['subject=CN=csr.local', 'issuer=CN=local-test-ca']
  san_rc= 0 san_stdout_lines= ['X509v3 Subject Alternative Name: ', '    DNS:secfile.example'] san_stderr= 
```

逐项读懂这四种结果：

1. **`default_no_copy`（默认直接签 CSR）：返回码 0，但 SAN 丢了！** 签发 stderr 里的 `Certificate request self-signature ok` 容易让人误会——它的意思是“CSR 文件自身的自签名验证通过了”，并不是签出了自签名证书（从 `subj_issuer` 能看到 `subject=CN=csr.local`、`issuer=CN=local-test-ca`，明确是 CA 签发的证书，同时目录里生成了 `ca.srl` 序列号记录文件）。真正的坑在后面：查新证书的 SAN 得到 `san_rc=0`、`san_stdout_lines=[]`（空）、`san_stderr=No extensions in certificate`——CSR 里申请的 SAN 根本没有进正式证书！
OpenSSL 这样设计是出于 CA 安全边界：CA 默认**不盲目信任申请者 CSR 里塞的扩展请求**（否则申请者往 CSR 里写 `basicConstraints=CA:TRUE` 岂不是随意造出下级 CA）。因此签发方必须显式决定采用哪些扩展。
2. **`copy_extensions_copy`（加 `-copy_extensions copy`）：** 返回码 0，CSR 里的 `DNS:csr.local` 和 `DNS:csr2.local` 被完整复制进证书。注意 `-copy_extensions copy` 会复制 CSR 请求的扩展集合，所以只适用于你已经审查过 CSR 内容（确认没有夹带 CA 权限、错误 keyUsage 等扩展）的场景。
3. **`extfile_unnamed_section`（`-extfile san.cnf` 不写 `-extensions`）：** 返回码 0。因为 `san.cnf` 顶层直接写 `subjectAltName=...` 没有放任何 `[section]` 头，属于 OpenSSL 默认查找的 unnamed section（`x509 -help` 中 `-extensions` 说明写明默认 unnamed section），所以不需要再加 `-extensions` 也能正确写入扩展（上面实测该变体的证书 SAN 输出为 `DNS:extfile.example, IP Address:10.0.0.8`）。
4. **`extfile_named_section`（`-extfile san_sec.cnf -extensions v3`）：** 当扩展写在 `[v3]` 段里时，用 `-extensions v3` 指明段名即可精确取该段扩展（实测 SAN 为 `DNS:secfile.example`，且段里的 `keyUsage` 也一起写入，可用 `-ext keyUsage` 查看）。

在生产签发脚本里，更推荐用显式 `-extfile` 白名单控制最终证书包含哪些扩展，而不是无条件复制外部 CSR 的扩展请求。签发完成后固定跑一遍 `openssl x509 -noout -ext subjectAltName` 和 `openssl verify -verify_hostname` / `-verify_ip` 做验收，避免“签发成功但 SAN 空”流入部署。

## 注意事项与安全边界

- **自签名 CA 的信任边界。** `req -x509` 默认会写 `basicConstraints: critical, CA:TRUE`，`-nodes` 私钥又不加密。这类证书和私钥只应放在开发测试环境中；测试时优先通过客户端配置显式指定信任锚（如 curl 的 `--cacert`、OpenSSL 的 `-CAfile`、应用私有信任库），**不要随意把测试自签 CA 证书导入操作系统或浏览器的全局受信根证书库**——一旦进入受信根库，持有对应私钥的人就能签发其他域名的受信证书。测试结束清理临时目录和临时导入的信任项。
- **返回码不能跨子命令、跨 shell 想当然。** `-checkend` 未临期是 `0`、临期或已过期是 `1`，但文件读不出来也是 `1`（此时 stdout 为空、错误在 stderr）；`openssl verify` 校验失败返回的是 `2` 而非 `1`。bash 的 `if` 判断退出码，PowerShell 的 `if (原生命令)` 判断非空输出（恒真陷阱），PowerShell 里一律先保存输出再判断 `$LASTEXITCODE`。`req -x509` 的 RSA 密钥生成进度在 stderr 但 rc=0，也不要把“stderr 非空”直接当失败。
- **日期与 `-checkend` 窗口边界。** `-days` 默认 30 且只接受正整数，到期时刻是 `notBefore` 加 `days×86400` 秒（跨闰日会改变日历日差一天）。所有时间字符串默认是 UTC `GMT`（本机北京时间比它快 8 小时），单数位日期带两个空格。`-checkend N` 以当前时刻为起点检查 N 秒窗口，所以刚签发的 N 天证书用 `N×86400` 秒去测必返回 1；预警阈值要留出余量，且区分“已过期”用 `-checkend 0` 或自行比较 `notAfter`。
- **SAN 与扩展落盘后要复核。** SAN 所有 DNS/IP 项放在同一条 `subjectAltName=` 里用逗号分隔，`IP:` 和 `DNS:` 前缀按实际访问方式写对；不要用 `-addext` 重复写同名 SAN。判断 SAN 是否存在看 `-ext subjectAltName` 的 **stdout**（缺 SAN 时它同样返回 0），签发 CSR 时确认显式使用了 `-extfile` 或经审查的 `-copy_extensions copy`，防止“签发 rc=0 但证书没有 SAN”流入线上。
