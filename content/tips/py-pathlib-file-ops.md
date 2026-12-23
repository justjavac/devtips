---
title: 'Python pathlib 读写文件与 Windows 默认 GBK 编码大坑'
slug: py-pathlib-file-ops
summary: 'pathlib 路径拼接与文件读写必显式传 encoding=utf-8，避开 GBK 报错。'
category: dev-basics
tools: ['python']
toolVersion: 'Python 3.13.10 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
updatedAt: 2026-12-23
tags: ['python', 'dev-env', 'troubleshooting']
---
写 Python 脚本处理文件路径时，用 `os.path.join` 拼一长串字符串加斜杠既啰嗦又容易在 Windows 反斜杠上出问题；而直接 `open('config.json', 'w').write('中文')` 在中文 Windows 上还藏着一颗大雷——**不传 `encoding` 参数时，Python 默认用系统区域编码（简体中文 Windows 是 GBK / cp936）读写文件**，一旦写入或读取 UTF-8 字符就可能报 `UnicodeEncodeError` / `UnicodeDecodeError`。

这篇用 `pathlib` 替代繁琐的 `os.path`，并实测展示 Windows 默认编码的真实坑。

## 完整示例脚本（含故意触发默认编码报错）

`demo.py` 完整内容如下（用 `pathlib` 创建多级目录、写入 UTF-8 JSON 并读回，再用不带 `encoding` 的传统 `open()` 写一个含欧元符号 `€` 的字符串测试默认编码）：

```python
import sys, locale
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
print("preferred encoding:", locale.getpreferredencoding(False))

root = Path(r".\demo-data")
sub = root / "configs" / "app.json"
sub.parent.mkdir(parents=True, exist_ok=True)
sub.write_text('{"name": "测试", "ok": true}', encoding="utf-8")

print("written:", sub.name, "| stem:", sub.stem, "| suffix:", sub.suffix)
print("read back:", sub.read_text(encoding="utf-8"))

try:
    with open(sub.parent / "bad.txt", "w") as f:
        f.write("价格: €100")  # 故意不传 encoding，使用系统默认编码
except UnicodeEncodeError as e:
    print("default open() error:", type(e).__name__, str(e)[:48])
```

在本机（Windows 11 简体中文环境，Python 3.13.10）直接运行 `python demo.py`：

```bash
python demo.py
```

```text
preferred encoding: cp936
written: app.json | stem: app | suffix: .json
read back: {"name": "测试", "ok": true}
default open() error: UnicodeEncodeError 'gbk' codec can't encode character '\u20ac' in p
```

![Python pathlib 读写文件与 Windows 默认 GBK 编码大坑 终端实测输出截图](/images/py-pathlib-file-ops-output.png)

## 实测结果解读：为什么 `€` 在 GBK 下报错而中文能写

1. **`preferred encoding: cp936`**：本机 `locale.getpreferredencoding(False)` 返回 `cp936`（简体中文 Windows 默认的 GBK 代码页）。注意中文 GBK 是覆盖常用汉字的，所以默认编码写「测试」「中文」通常不会立刻报错——**这也是为什么这个坑平时潜伏着很难发现**；一旦碰到 GBK 字符集之外的符号（如欧元符号 `€`，Unicode 码位 `\u20ac`），GBK 表里没这个字符，立刻抛出 `UnicodeEncodeError: 'gbk' codec can't encode character '\u20ac'`。
2. **UTF-8 显式写入完全正常**：`sub.write_text(..., encoding="utf-8")` 写入的 JSON 含中文 `"测试"`，用 `read_text(encoding="utf-8")` 原样读回没有任何乱码。
3. **`pathlib` 的路径与属性链式操作**：`root / "configs" / "app.json"` 用 `/` 运算符拼路径（在 Windows 上自动用 `\`、在 Linux/macOS 上用 `/`），`mkdir(parents=True, exist_ok=True)` 一次建好父级子级目录（`parents=True` 补建缺失的父目录，`exist_ok=True` 已存在不报错）；`sub.name`（`app.json`）、`sub.stem`（`app`，去后缀名）、`sub.suffix`（`.json`，带点后缀）取属性直接了当。

## 三种解决办法（按推荐顺序）

- **方法一（最推荐，代码级根治）**：所有 `open()`、`Path.read_text()`、`Path.write_text()` 都**显式写上 `encoding="utf-8"`**。无论是读别人给的 UTF-8 文件还是写文件，行为在任何操作系统上都一致，不靠猜。
- **方法二（全局运行级别开启 Python UTF-8 模式）**：运行时加 `-X utf8` 参数或设环境变量 `PYTHONUTF8=1`，让 Python 在进程内强制把默认文本编码切换成 UTF-8：
  ```powershell
  python -X utf8 demo.py
  # 或在 PowerShell 临时设置环境变量后再运行：
  $env:PYTHONUTF8 = "1"; python demo.py
  ```
- **注意 `utf-8` 与 `utf-8-sig` 的区别**：读 UTF-8 文件时如果文件开头带 BOM（常见于 Windows 记事本或 Excel 另存的文件），用 `encoding="utf-8"` 会把 BOM 当成普通字符留在第一行/第一个键名里（关于 BOM 的完整实测见本站 [Python 处理带 BOM 的 CSV 转 JSON](/tips/py-csv-json-convert/)，那篇专门演示了 `utf-8-sig` 的用法）。

另外判断路径类型时用 `.exists()`、`.is_file()`、`.is_dir()`，查找匹配文件用 `.glob('*.json')`（只搜当前层）或 `.rglob('*.json')`（递归搜所有子目录），返回的都是 `Path` 对象可直接继续用 `/` 拼接和链式调用。

## 常见报错与排查对照

pathlib 让路径拼接清爽很多，但在 Windows 上仍有几类跨平台与文件系统语义陷阱：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| p.with_suffix('.zip') 处理后缀为 .tar.gz 的文件，结果得到 release.tar.zip | suffix / stem 只认最后一个点号：Path('release.tar.gz').stem 是 'release.tar'，with_suffix 只替换最后一段 '.gz' | 复合后缀先完整剥掉（如 p.name.removesuffix(".tar.gz") 再拼新后缀），或用 with_name 替换完整文件名 |
| 写入一半进程崩溃/断电，磁盘上的 JSON 配置文件只剩前半截或 0 字节，程序重启报 JSONDecodeError | 直接 Path.write_text() 覆盖已存在文件时会先清空原文件内容再写新数据，非原子操作 | 采用「写同目录临时文件 → os.replace(tmp, target)」原子替换模式：os.replace 在 Windows 上也能覆盖已存在目标，读者要么看到完整旧文件要么看到完整新文件 |
| 脚本在 Windows 能跑，放到 Linux/Mac 上路径解析或比较出问题 | Windows 路径不区分大小写且分隔符是 \，字符串按 + 拼 '/' 或 '\' 硬编码在跨系统时容易出错；正斜杠在 Windows API 也接受但 Path 对象更稳 | 所有拼接用 Path 的 / 运算符（root / "sub" / name）或 Join-Path；传给需要跨平台统一格式日志时用 p.as_posix() 输出正斜杠 |
| 担心路径相对遍历（如 ../../etc）越权访问，直接用字符串 '..' in str(p) 判断 | 字符串包含 .. 不代表真的跳出目录（如目录名叫 my..data），而 resolve() 后也不等于一定包含 .. 字符串 | 用 (p.resolve()).is_relative_to(root.resolve()) 做真实路径祖先判断（Python 3.9+），要支持跳出方向算相对路径用 relative_to(..., walk_up=True)（3.12+） |
| 本以为 glob('*.txt') 大小写不敏感，结果在 Linux 上漏掉 README.TXT | pathlib 的 glob 遵循底层文件系统大小写规则：Windows 默认不区分大小写，Linux ext4 区分大小写 | 跨平台筛选后缀时统一按 p.suffix.lower() in {".txt", ".md"} 过滤 rglob("*") 结果，别依赖通配符大小写行为 |

## 进阶实战：原子写 JSON、复合后缀清理与路径越界防护

下面脚本在临时目录里完整实现并测试了一个 `write_json_atomic` 函数（同目录临时文件 + `os.replace` 覆盖已存在文件），顺带实测 `.tar.gz` 的 `.stem`/`with_suffix` 结果、`pathlib.glob` 是否匹配 `.env` 隐藏文件，以及关闭 Python UTF-8 模式后子进程默认编码回到 cp936 的真实表现。

```python
import json
import locale
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")


def write_json_atomic(path: Path, obj) -> None:
    data = json.dumps(obj, ensure_ascii=False, indent=2)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(data, encoding="utf-8")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()


with tempfile.TemporaryDirectory() as td:
    root = Path(td) / "proj"
    root.mkdir()

    print("== 1. 复合后缀与重命名边界 ==")
    p = root / "release.tar.gz"
    naive = p.with_suffix(".zip")
    proper = p.with_name(p.name[: -len(".tar.gz")] + ".zip") if p.name.endswith(".tar.gz") else p.with_suffix(".zip")
    print(f"with_suffix_zip={naive.name} proper_zip={proper.name} stem_only={p.stem}")
    assert naive.name == "release.tar.zip"
    assert proper.name == "release.zip"

    print("== 2. 原子写覆盖已存在目标且中文/emoji 无损 ==")
    target = root / "config.json"
    write_json_atomic(target, {"v": 1})
    write_json_atomic(target, {"v": 2, "msg": "中文与 emoji 🎉", "raw": "€"})
    loaded = json.loads(target.read_text(encoding="utf-8"))
    leftovers = [x.name for x in root.iterdir() if x.name.endswith(".tmp")]
    print(f"loaded_v={loaded['v']} msg={loaded['msg']} leftover_tmp_files={len(leftovers)}")
    assert loaded["v"] == 2 and not leftovers

    print("== 3. pathlib glob 会匹配以点开头的隐藏配置文件 ==")
    (root / ".env").write_text("SECRET=x", encoding="utf-8")
    (root / "app.py").write_text("pass", encoding="utf-8")
    (root / "sub").mkdir()
    (root / "sub" / "deep.txt").write_text("x", encoding="utf-8")
    names_top = sorted(x.name for x in root.glob("*") if x.is_file())
    rels_rglob = sorted(str(x.relative_to(root)).replace("\\", "/") for x in root.rglob("*.txt"))
    print(f"glob_files_including_dot={names_top} rglob_txt={rels_rglob}")
    assert ".env" in names_top

    print("== 4. 路径归属校验与 Python 3.12+ walk_up ==")
    inside = (root / "sub" / ".." / "app.py").resolve()
    outside = (root / ".." / "outside.txt").resolve()
    print(f"is_relative_to_root inside={inside.is_relative_to(root.resolve())} outside={outside.is_relative_to(root.resolve())}")
    print(f"walk_up_relative={Path(outside).relative_to(root.resolve(), walk_up=True)}")
    assert inside.is_relative_to(root.resolve()) and not outside.is_relative_to(root.resolve())

    env_child = dict(os.environ)
    env_child["PYTHONUTF8"] = "0"
    env_child.pop("PYTHONIOENCODING", None)
    code = (
        "import locale, sys; from pathlib import Path; "
        "print('child_utf8_mode=' + str(sys.flags.utf8_mode), 'preferred=' + locale.getpreferredencoding(False)); "
        "p = Path(sys.argv[1]); "
        "\ntry:\n    p.write_text('€', encoding='gbk')\n    print('gbk_euro_write=ok')\nexcept UnicodeEncodeError as e:\n    print('gbk_euro_write_error=' + e.reason[:30])"
    )
    r = subprocess.run([sys.executable, "-c", code, str(root / "gbk.txt")], env=env_child, capture_output=True, text=True, encoding="utf-8")
    print("non_utf8_mode_child:", r.stdout.strip())
    assert "cp936" in r.stdout and "gbk_euro_write_error" in r.stdout

    print("ALL_ASSERTIONS_PASSED")
```

下面是在 Python 3.13.10 (Windows)（显式 UTF-8 读写，另用子进程关闭 UTF-8 模式对照 cp936 默认编码） 环境实测执行这段脚本后的真实输出（进程正常结束，退出码 0）：

```text
== 1. 复合后缀与重命名边界 ==
with_suffix_zip=release.tar.zip proper_zip=release.zip stem_only=release.tar
== 2. 原子写覆盖已存在目标且中文/emoji 无损 ==
loaded_v=2 msg=中文与 emoji 🎉 leftover_tmp_files=0
== 3. pathlib glob 会匹配以点开头的隐藏配置文件 ==
glob_files_including_dot=['.env', 'app.py', 'config.json'] rglob_txt=['sub/deep.txt']
== 4. 路径归属校验与 Python 3.12+ walk_up ==
is_relative_to_root inside=True outside=False
walk_up_relative=..\outside.txt
non_utf8_mode_child: child_utf8_mode=0 preferred=cp936
gbk_euro_write_error=illegal multibyte sequence
ALL_ASSERTIONS_PASSED
```

第 1 步再次验证 `release.tar.gz` 的 `stem` 是 `release.tar`，`with_suffix('.zip')` 只换掉了 `.gz` 得到 `release.tar.zip`，而用 `removesuffix` 思路完整去后缀得到的是干净的 `release.zip`。第 2 步先写 `{v:1}` 再覆盖写含中文、`🎉` emoji 和 `€` 的内容，`loaded_v=2` 且中文与 emoji 完整读出、没有任何 `.tmp` 文件残留——`os.replace` 在 Windows 上原子覆盖已有文件完全可行。第 3 步结果 `['.env', 'app.py', 'config.json']` 说明 **Python `pathlib.glob('*')` 会匹配 `.env` 这类点开头的隐藏文件**（这点和 bash 的 `*` 默认不匹配点开头的文件正好相反！所以批量遍历目录上传/打包时如果只想处理普通文件要记得显式排除或按需包含 `.env` 等敏感文件）。第 4 步 `is_relative_to` 正确区分了内部路径与外部路径，`walk_up=True` 算出了 `..\outside.txt`；最后一组把子进程 `PYTHONUTF8` 设为 `0` 后，`preferred` 立刻变回 `cp936`，写 `€` 到默认编码时立即报 `illegal multibyte sequence`——在函数里显式写 `encoding='utf-8'` 才是真解药。

## 适用场景延伸与替代选择

`pathlib` 管路径结构，`encoding='utf-8'` 管字符安全，`os.replace` 管写入原子性——三件配合才有可靠的文件读写。

- 任何跨平台 Python 项目读写文本文件：永远显式写 `encoding='utf-8'`（读外部 Windows 文件可先用 `utf-8-sig`），不要依赖 Windows 默认 cp936 或 locale 推断。
- 程序运行中要更新配置 JSON/状态文件，怕中途崩溃留下半截坏文件：写到同目录临时文件后 `os.replace(tmp, target)` 原子替换（Windows 上也能直接覆盖已有目标）。
- 处理 `.tar.gz` 等复合后缀：`Path.stem` 只去掉最后一节（剩 `app.tar`），`with_suffix` 同理；剥复合后缀用 `name.removesuffix('.tar.gz')` 再拼新后缀。
- 批量遍历目录处理用户上传文件名防越界：用 `p.resolve().is_relative_to(root.resolve())` 检查目标解析后的真实路径仍在根目录内（注意 `pathlib.glob('*')` 会匹配 `.env` 等隐藏文件）。
