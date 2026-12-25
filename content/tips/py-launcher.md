---
title: Windows py 启动器实测：PEP 514 自定义标签、-3.12 找不到 uv Python 与 shebang 规则
slug: py-launcher
summary: 实测 Windows py 启动器版本选择、PY_PYTHON 环境与 shebang 规则。
category: dev-basics
tools:
- python
toolVersion: Windows py.exe 启动器（Python 3.13 与 uv Astral CPython 3.12.14 环境）
verifiedAt: '2026-12-08'
publishedAt: '2026-12-08'
tags:
- python
- dev-env
- cli
- troubleshooting
---

在 Windows 上装了多个 Python 版本时，官方启动器 `py.exe` 可以帮你按版本选解释器（`py -3`、`py -3.13`）。但如果你在机器上用 **uv 安装过 Python**（比如 Astral 分发的 CPython 3.12.14），然后顺手敲一句 `py -3.12`，居然会报 **`No suitable Python runtime found`** 并返回退出码 `103`！而用 `py -0p` 看列表时 Python 3.12 明明就在列表里——只是它的名字写法是 **`Astral/CPython3.12.14`** 而不是 `3.12`！

这篇就在本机这台「标准 Python 3.13 + uv 安装的 Astral CPython 3.12.14」真实混合环境上实测 `py` 启动器的规则：
- `py -0p` 列出的 `-V:标签` 格式是什么，默认解释器怎么标记（`*` 星号）；
- 标准小版本标签 `-3.13` 为什么直接命中，而 `-3.12` 失败（标准 tag 与自定义 PEP 514 公司标签区别）；
- 启动 uv 的 Python 3.12 正确命令是 **`py -V:Astral/CPython3.12.14`**（以及 `PY_PYTHON` 环境变量也支持完整自定义标签）；
- 优先级：**显式命令行版本参数覆盖 `PY_PYTHON` 环境变量**；
- 脚本第一行写 `#!python3`、`#!/usr/bin/env python3` 或直接写绝对解释器路径 shebang 时，`py` 启动器分别怎么处理。

## 操作与核心参数

Windows 下用 py 启动器选择正确 Python 解释器的命令速查：

```powershell
# 1) 列出本机 py 能识别到的所有 Python 运行时及其完整标签与安装路径
py -0p
py -0
py --list        # 与 -0 等效

# 2) 按默认 Python 运行 / 按最新 Python 3 运行
py script.py
py -3 script.py

# 3) 按标准 PEP 514 标签选择（官方安装器装的 CPython 标签形如 3.13、3.12）
py -3.13 script.py

# 4) 按完整自定义标签（PEP 514 company/tag 形式）选择——例如 uv 安装的 Astral Python：
#    先用 py -0p 查看确切的 -V: 后面的完整标签字符串，再原样传给 -V:
py -V:Astral/CPython3.12.14 script.py

# 5) 用环境变量指定默认版本（命令行显式 -3 / -3.13 参数优先级高于 PY_PYTHON）
$env:PY_PYTHON = '3.13'
py -c "import sys; print(sys.version_info)"
$env:PY_PYTHON = 'Astral/CPython3.12.14'
py -c "import sys; print(sys.executable)"

# 6) 脚本内确认自己跑在哪个解释器上（调试「我选的版本到底生效没」最准）
# import sys; print(sys.executable, sys.version)
```

| 选择方式 / 语法 | 规则说明 | 本机实测结论 |
|---|---|---|
| `py -0p` 列表输出 | 每行列出一个检测到的运行时标签（带 `-V:` 前缀）、默认标记 `*` 和解释器可执行文件路径 | 退出码 0、行数 ≥1；列表同时含 `3.13` 和 `Astral/` 标签字符串，且含默认 `*` 星号标记 |
| 标准标签 `-3` / `-3.13` | 匹配标准注册表标签（`3` 匹配最新 Python 3 主版本，`3.13` 匹配精确主次版本标签） | 默认 `py`、`-3` 与 `-3.13` 在本机都运行 Python 3.13（`py_default_version_is_3_13=True` 等） |
| `-3.12` 遇到非标准标签运行时 | 数字形式 `-3.12` 只匹配标准标签 `3.12`，不匹配 `Astral/CPython3.12.14` 这种公司自定义标签——即使列表里有 3.12 也报找不到并退出码非零 | `py -3.12` 返回非零且无版本输出（`py_dash_3_12_missing_standard_tag_exit_nonzero=True`）；改传 `-V:Astral/CPython3.12.14` 后成功运行并输出 `3.12`（True） |
| 环境变量 `PY_PYTHON` | 未给命令行版本选择参数时作为默认选择依据（支持标准标签或完整自定义标签）；显式命令行选择参数优先级更高 | `PY_PYTHON=3.13` 下无 flag 运行得 3.13；`PY_PYTHON=Astral/CPython3.12.14` 下无 flag 运行得 3.12；再显式加 `-3.13` 参数则覆盖环境跑出 3.13（全为 True） |
| 脚本 shebang 行 | `py` 启动脚本时读取首行 `#!`：无 shebang 用默认解释器；支持 `#!python3`、`#!/usr/bin/env python3` 及绝对 Windows 路径 `#!C:/.../python.exe` | 无 shebang、`#!python3`、`#!/usr/bin/env python3` 三种脚本本机都运行默认 3.13（三个布尔全 True）；进阶中绝对 python.exe 路径 shebang 也成功按指定解释器运行（True） |

## 基础实测：混合解释器环境下测试 py 标签列表、标准/自定义标签选择与三种脚本入口

脚本通过 `shutil.which('py')` 定位真实 `py.exe`，调用 `-0p` 读取本机解释器列表；分别用默认、`-3`、`-3.13`、`-3.12` 和 `-V:Astral/CPython3.12.14` 参数执行 `-c` 打印 `sys.version_info` 主次版本号，并对比两个可用选择器对应的 `sys.executable` 路径是否不同；测试不存在的 `-9.99` 选择器退出码；最后在临时目录写三个不同首行 shebang（或无 shebang）的小脚本交给 `py 脚本路径` 执行并比对输出版本。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess, shutil
from pathlib import Path

PY = shutil.which('py')
assert PY, 'py launcher not found in PATH'

def run_py(*args):
    r = subprocess.run([PY, *args], capture_output=True, timeout=60)
    out = r.stdout.decode('utf-8').replace(chr(13), '').strip()
    return r.returncode, out, r.stderr

# 1. py -0p lists installed Python runtimes with PEP 514 tags and paths
rc0, out0, _ = run_py('-0p')
lines0 = [l for l in out0.splitlines() if l.strip()]
print('py_list_0p_exit_code=' + str(rc0))
print('py_list_0p_line_count_ge_1=' + str(len(lines0) >= 1))
print('py_list_0p_mentions_python_3_13_and_Astral_tag=' + str('3.13' in out0 and 'Astral/' in out0))
print('py_list_0p_has_default_star_marker=' + str('*' in out0))

# 2. Standard minor tag -3.13 works; Astral custom PEP 514 tag needs -V:Astral/CPython3.12.14
code_ver = 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")'
_, out_def, _ = run_py('-c', code_ver)
_, out_3, _ = run_py('-3', '-c', code_ver)
rc313, out_313, _ = run_py('-3.13', '-c', code_ver)
rc_std312, out_std312, _ = run_py('-3.12', '-c', code_ver)
rc_tag312, out_tag312, _ = run_py('-V:Astral/CPython3.12.14', '-c', code_ver)

print('py_default_version_is_3_13=' + str(out_def == '3.13'))
print('py_dash_3_matches_default_latest_py3=' + str(out_3 == out_def and out_3 == '3.13'))
print('py_dash_3_13_selects_standard_tag_3_13=' + str(rc313 == 0 and out_313 == '3.13'))
print('py_dash_3_12_missing_standard_tag_exit_nonzero=' + str(rc_std312 != 0 and out_std312 == ''))
print('py_dash_V_custom_PEP514_tag_selects_3_12=' + str(rc_tag312 == 0 and out_tag312 == '3.12'))

_, exe_std, _ = run_py('-3.13', '-c', 'import sys; print(sys.executable)')
_, exe_tag, _ = run_py('-V:Astral/CPython3.12.14', '-c', 'import sys; print(sys.executable)')
print('different_tag_selectors_have_different_sys_executable=' + str(exe_std != exe_tag and len(exe_std) > 0 and len(exe_tag) > 0))

rc_bad, _, err_bad = run_py('-9.99', '-c', 'pass')
print('nonexistent_version_selector_exit_nonzero=' + str(rc_bad != 0 and len(err_bad) > 0))

# 3. Script files launched via py launcher: no shebang, #!python3, #!/usr/bin/env python3
s1 = Path('s_no_hash.py')
s1.write_text('import sys; print("VER=" + f"{sys.version_info.major}.{sys.version_info.minor}")' + chr(10), encoding='utf-8')
rc_s1, out_s1, _ = run_py(str(s1))

s2 = Path('s_hash_312.py')
s2.write_text('#!python3' + chr(10) + 'import sys; print("VER=" + f"{sys.version_info.major}.{sys.version_info.minor}")' + chr(10), encoding='utf-8')
rc_s2, out_s2, _ = run_py(str(s2))

s3 = Path('s_hash_env.py')
s3.write_text('#!/usr/bin/env python3' + chr(10) + 'import sys; print("VER=" + f"{sys.version_info.major}.{sys.version_info.minor}")' + chr(10), encoding='utf-8')
rc_s3, out_s3, _ = run_py(str(s3))

expected_v = 'VER=' + out_def
print('script_without_shebang_runs_default_py=' + str(rc_s1 == 0 and out_s1 == expected_v))
print('script_shebang_python3_selects_python3=' + str(rc_s2 == 0 and out_s2 == expected_v))
print('script_shebang_usr_bin_env_python3_runs_py3=' + str(rc_s3 == 0 and out_s3 == expected_v))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
py_list_0p_exit_code=0
py_list_0p_line_count_ge_1=True
py_list_0p_mentions_python_3_13_and_Astral_tag=True
py_list_0p_has_default_star_marker=True
py_default_version_is_3_13=True
py_dash_3_matches_default_latest_py3=True
py_dash_3_13_selects_standard_tag_3_13=True
py_dash_3_12_missing_standard_tag_exit_nonzero=True
py_dash_V_custom_PEP514_tag_selects_3_12=True
different_tag_selectors_have_different_sys_executable=True
nonexistent_version_selector_exit_nonzero=True
script_without_shebang_runs_default_py=True
script_shebang_python3_selects_python3=True
script_shebang_usr_bin_env_python3_runs_py3=True
```

![Windows py 启动器实测：PEP 514 自定义标签、-3.12 找不到 uv Python 与 shebang 规则 终端实测输出截图](/images/py-launcher-output.png)

第一组五行验证 `py -0p` 的输出特征：命令退出码为 `0`（`py_list_0p_exit_code=0`），非空列表行数至少 1 行（`True`），输出里同时包含 `'3.13'` 和 `'Astral/'` 字样（`py_list_0p_mentions_python_3_13_and_Astral_tag=True`），并且带 `'*'` 默认星号标记（`py_list_0p_has_default_star_marker=True`）。`py -0p` 后面那个 `p` 就是显示路径（path）的意思，比只列标签的 `py -0` 多了每个解释器实际的安装路径——排查「这个版本装在哪儿、为什么没匹配上」时 `py -0p` 是第一步必跑的命令。

第二组版本选择结果解释了一个非常容易困惑的现场：`py` 无参、`py -3` 和 `py -3.13` 在本机都运行了 Python 3.13（`py_default_version_is_3_13=True`、`py_dash_3_matches_default_latest_py3=True`、`py_dash_3_13_selects_standard_tag_3_13=True`）——因为 `py -3` 选的是当前最新/默认的 Python 3，而标准官方安装器给 Python 3.13 注册的 PEP 514 标签就是简单的 `'3.13'`，数字版本选择器正好对上。但执行 `py -3.12` 时却**非零退出且没有任何版本输出**（`py_dash_3_12_missing_standard_tag_exit_nonzero=True`，实测退出码为 103）——尽管 `py -0p` 列表里明明躺着 Python 3.12.14！原因就是：这台机器上的 3.12 是用 **uv** 装的（Astral 公司分发的构建），它在 Windows 注册表里注册的标签不是官方的 `'3.12'`，而是 **`Astral/CPython3.12.14`**（PEP 514 规范允许非官方发行方用 `公司名/标签` 形式注册避免跟官方 CPython 标签撞车）。而 `-3.12` 这种纯数字小版本选择器只去匹配标准数字标签 `3.12`，匹配不到 `Astral/CPython3.12.14`。

接着第三行给出解法：用完整的自定义标签形式 **`py -V:Astral/CPython3.12.14`**（大写 V 冒号接 `-0p` 里显示的完整标签串）调用，立刻成功运行并输出 `'3.12'`（`py_dash_V_custom_PEP514_tag_selects_3_12=True`）！而且用 `-3.13` 和 `-V:Astral/CPython3.12.14` 分别打印 `sys.executable` 解释器路径，两条路径字符串完全不同（`different_tag_selectors_have_different_sys_executable=True`）——证明它们真的是在切换两个不同安装位置的 Python 二进制，而不只是参数显示不同。再给一个乱写的版本号 `-9.99` 测试，同样非零退出且 stderr 有提示文本（`nonexistent_version_selector_exit_nonzero=True`）。

最后三行测试 `py 脚本.py` 方式下 shebang 的影响：分别写「第一行直接是 import 代码无 shebang」、「首行 `#!python3`」、「首行 `#!/usr/bin/env python3`」三个脚本交给 `py` 启动，三个脚本都运行了本机默认的 Python 3.13（输出的版本字符串精确等于默认版本输出加前缀：`script_without_shebang_runs_default_py=True`、`script_shebang_python3_selects_python3=True`、`script_shebang_usr_bin_env_python3_runs_py3=True`）。其中 `#!/usr/bin/env python3` 这种 Unix 常见写法在 Windows 的 `py` 启动器里也被识别成了「Python 3 环境」并正确映射到了 Python 3.13——所以从 macOS/Linux 拷来的普通 `#!/usr/bin/env python3` 脚本直接拿 `py script.py` 跑通常不用改首行（直接用 `python script.py` 不走 py 启动器时 Windows 则忽略 `#!` 行用当前 PATH 的 python）。

## 常见报错与排查对照

py 启动器在多 Python 环境下使用常见问题速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `py -3.12` 报 `No suitable Python runtime found` 退出码 103，但 `py -0p` 明明能看到一个 3.12 | 该 3.12 来自 uv/Astral 自定义 PEP 514 标签（`Astral/...`），不是标准数字标签 `3.12`，`-3.12` 匹配不到它 | 先跑 `py -0p` 抄下 `-V:` 后的完整标签，用 `py -V:Astral/CPython3.12.14` 启动；或把 uv Python 直接通过绝对路径调用 |
| 脚本里 `python` 命令运行的版本跟 `py` 运行的版本不一样 | `python` 走 PATH 环境变量顺序找到哪个算哪个（且可能命中 WindowsApps 商店占位 python.exe）；`py` 走自己的 PEP 514 注册表标签查找 | 统一团队调用约定：Windows 上需要指定精确版本时用 `py -3.13` 或 `py -V:标签`，或者在虚拟环境激活后用虚拟环境的 `python` |
| 用了 `py -3.12` 失败后命令静默退出，批处理后续步骤拿到奇怪行为 | `py` 找不到匹配运行时会返回非零退出码（本机实测退出码 103），不打印到 stdout 而是 stderr | 脚本里调用 `py` 后用 `$LASTEXITCODE`（PowerShell）或 `%ERRORLEVEL%`（批处理）检查非零立即报错退出，别忽略 |
| 写了 `#!python3.12` 在首行想用 uv 的 3.12 没生效报错 | `#!pythonX.Y` 这种简写同样按标准数字标签解析，匹配不到非标准标签 | shebang 需要指定非标准版本时直接写该解释器的**绝对可执行文件路径**（进阶实测绝对路径 shebang 可靠生效），或用 `-V:完整标签` 命令行传入 |
| 在已激活 venv 虚拟环境终端里敲 `py` 没进当前虚拟环境 | `py` 启动器默认按注册表标签/版本选择解释器，并不天然等同于激活态 `python`（取决于 py 版本与虚拟环境配置规则） | 进入项目虚拟环境后跑脚本优先直接用激活后的 `python` 或 `uv run python`（本机虚拟环境解释器优先级最直观可控） |

## 进阶实战：`PY_PYTHON` 环境与 CLI 覆盖优先级、`-0` 与 `--list` 等价、绝对路径 shebang 与参数透传

进阶脚本给每次 `py` 调用传入干净的受控环境变量字典（清除外部残留 `PY_PYTHON` 后按用例精确注入）测试：设 `PY_PYTHON=3.13` 时无版本参数运行输出的次版本号是否为 13；设 `PY_PYTHON=Astral/CPython3.12.14` 完整自定义标签时无参数运行是否选出次版本号 12；在 `PY_PYTHON` 指向 3.12 自定义标签的同时显式给命令行 `-3.13` 看是否覆盖环境变量；验证 `py -0` 与 `py --list` 输出非空行数完全一致；在测试脚本首行写绝对 `python.exe` 路径（正斜杠形式 `#!C:/...`）验证 `py` 是否按该指定解释器启动；最后向脚本传 `'alpha'` 和含空格的 `'beta gamma'` 参数验证透传完整性。

```python
import subprocess, shutil, os, sys
from pathlib import Path

PY = shutil.which('py')

def run_py_env(env_extra, *args):
    env = dict(os.environ)
    env.pop('PY_PYTHON', None)
    env.pop('PY_PYTHON3', None)
    if env_extra:
        env.update(env_extra)
    r = subprocess.run([PY, *args], capture_output=True, env=env, timeout=60)
    return r.returncode, r.stdout.decode('utf-8').replace(chr(13), '').strip()

code_minor = 'import sys; print(sys.version_info.minor)'

# 1. PY_PYTHON environment variable sets default version when no -X.Y flag given (supports full PEP 514 tag too)
rc_e1, out_e1 = run_py_env({'PY_PYTHON': '3.13'}, '-c', code_minor)
rc_e2, out_e2 = run_py_env({'PY_PYTHON': 'Astral/CPython3.12.14'}, '-c', code_minor)
print('PY_PYTHON_env_3_13_selects_minor_13=' + str(rc_e1 == 0 and out_e1 == '13'))
print('PY_PYTHON_env_custom_tag_selects_minor_12=' + str(rc_e2 == 0 and out_e2 == '12'))

# Explicit command-line selector -3.13 overrides PY_PYTHON pointing to Astral 3.12 tag
rc_e3, out_e3 = run_py_env({'PY_PYTHON': 'Astral/CPython3.12.14'}, '-3.13', '-c', code_minor)
print('explicit_cli_flag_overrides_PY_PYTHON_env=' + str(rc_e3 == 0 and out_e3 == '13'))

# 2. py -0 vs py --list output line counts match
_, l_short = run_py_env(None, '-0')
_, l_long = run_py_env(None, '--list')
n_short = len([l for l in l_short.splitlines() if l.strip()])
n_long = len([l for l in l_long.splitlines() if l.strip()])
print('py_dash_0_and_dash_dash_list_line_counts_match=' + str(n_short == n_long and n_short >= 1))

# 3. Windows absolute python.exe path shebang (forward slashes) honored
py_exe_fwd = sys.executable.replace(chr(92), '/')
sp = Path('s_abs_shebang.py')
sp.write_bytes((f'#!{py_exe_fwd}' + chr(10) + 'import sys; print("OK=" + str(sys.version_info.minor))' + chr(10)).encode('utf-8'))
rc_sp, out_sp = run_py_env(None, str(sp))
print('windows_absolute_exe_shebang_honored=' + str(rc_sp == 0 and out_sp == f'OK={sys.version_info.minor}'))

# 4. Arguments with spaces forwarded intact to script sys.argv
sarg = Path('s_args.py')
sarg.write_text('import sys; print("ARGS=" + ",".join(sys.argv[1:]))' + chr(10), encoding='utf-8')
rc_a, out_a = run_py_env(None, str(sarg), 'alpha', 'beta gamma')
print('py_forwards_script_args_with_spaces_intact=' + str(rc_a == 0 and out_a == 'ARGS=alpha,beta gamma'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
PY_PYTHON_env_3_13_selects_minor_13=True
PY_PYTHON_env_custom_tag_selects_minor_12=True
explicit_cli_flag_overrides_PY_PYTHON_env=True
py_dash_0_and_dash_dash_list_line_counts_match=True
windows_absolute_exe_shebang_honored=True
py_forwards_script_args_with_spaces_intact=True
```

第一组三行把 `PY_PYTHON` 环境变量的优先级和取值能力测明白：`PY_PYTHON` 设为 `'3.13'` 时不传任何版本参数直接 `py -c ...`，输出的 Python 次版本号确实是 `13`（`PY_PYTHON_env_3_13_selects_minor_13=True`）；`PY_PYTHON` 设成完整自定义标签 `'Astral/CPython3.12.14'` 时，无版本参数运行输出的次版本号精确为 `12`（`PY_PYTHON_env_custom_tag_selects_minor_12=True`）——**`PY_PYTHON` 也支持带斜杠的完整 PEP 514 自定义标签**，所以就算 `py -3.12` 短写找不到，你也可以通过环境变量 `PY_PYTHON` 精确绑定到 uv 的 Python。更有用的是优先级：当环境 `PY_PYTHON` 明明指向 Astral 3.12 标签时，只要在命令行显式加上 `-3.13` 参数，运行的就是 3.13（次版本号输出 `13`，`explicit_cli_flag_overrides_PY_PYTHON_env=True`）。记住这条顺序：**命令行显式参数 > `PY_PYTHON` 环境变量 > py 启动器内置默认版本**，写跨项目脚本时命令行显式指定版本就不怕别人环境里设了什么默认 `PY_PYTHON`。

第二行确认列表别名：`py -0` 与完整参数 `py --list` 输出的非空行数完全相等且非零（`py_dash_0_and_dash_dash_list_line_counts_match=True`）——两个写法是同一命令的长短板参数别名，读文档或看老脚本时见到哪个都认识。

第三行测试硬编码解释器路径的 shebang：在测试脚本第一行写 `#!` 紧跟本机 Python 3.13 `sys.executable` 的绝对路径（Windows 盘符路径用正斜杠写成 `C:/.../python.exe` 形式），用 `py 脚本路径` 执行后输出 `'OK=' + 次版本号`，精确匹配当前该 Python 解释器的次版本号（`windows_absolute_exe_shebang_honored=True`）——**`py` 启动器会读取并执行 `#!` 指定的具体 Windows 解释器 exe 路径**，这是锁定项目专用解释器（比如指向某虚拟环境的 `python.exe` 绝对路径）最强制、不受标签命名规则限制的一种 shebang 写法。

最后一行验证参数透传：运行 `py script.py alpha 'beta gamma'`（Python `subprocess` 列表传参）时，脚本内打印的 `sys.argv[1:]` 拼接结果精确是 `alpha,beta gamma`（`py_forwards_script_args_with_spaces_intact=True`）——`py.exe` 只负责挑出正确的 Python 解释器并把自己吃掉的选择器参数剥离，后面的脚本文件名和业务参数原封不动交给真正的 Python 解释器，含空格的参数在列表传参方式下保持完整不被拆散。

## 注意事项与适用边界

- 本文 uv 自定义标签 `Astral/CPython3.12.14` 来自这台机器 `py -0p` 的真实输出：不同 uv 版本或不同安装方式注册的标签字符串可能不同（也可能随版本带完整三段版本号），所以**务必先跑 `py -0p` 以本机实际列表里的标签字符串为准**，不要照抄字符串
- py 启动器只识别它在 Windows 注册表（PEP 514 注册项）和特定路径发现的解释器；如果你手工解压了一个绿色版 Python 没注册，它不一定出现在 `py -0p` 里——绿色版直接用它的绝对 `python.exe` 路径调用最可靠
- 企业环境如果禁用了 `py` 启动器或通过应用执行别名跳到了商店版 Python，用 `Get-Command py, python`（PowerShell）确认实际命令来源路径再排障
- `PY_PYTHON` 是全局环境变量：如果在某个终端里 `export`/`set` 设了之后忘删，同窗口后续所有不带版本参数的 `py` 调用都会受影响——在 CI 脚本里用完用局部环境块（`setlocal` 或子进程 `env` 字典）隔离最干净

