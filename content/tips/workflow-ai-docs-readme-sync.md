---
title: README 里的命令还能跑吗：自动提取沙盒执行与超时/危险命令护栏实测
slug: workflow-ai-docs-readme-sync
summary: 自动提取 README bash 命令在沙盒执行验证退出码与预期输出，拦截危险命令与超时。
category: workflow
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- python
- cli
- troubleshooting
---

README 是开源项目的门面，也是最容易过时的文档：代码里参数名从 `--day` 改成了 `--days`、脚本路径挪到了 `tools/` 子目录，作者改了代码忘了改 README。新用户照着文档复制粘贴第一条命令就报错，对项目的信任直接减半。

AI 帮你改完代码后，最该顺手做的一件事就是让**脚本去真实执行 README 里的命令**，而不是让 AI 自己凭阅读判断「看起来没问题」。这篇用 Python 写一个 README 命令校验器：提取 `bash` 代码块命令、在沙盒目录执行、核对退出码和声明的预期输出；再加两道安全护栏——危险命令默认拒绝执行、慢命令超时自动掐断，顺便实测一个 Python argparse 参数前缀缩写的隐藏坑。

## 操作与核心参数

校验规则约定：提取 README 里标记为 bash 语言的代码围栏中的命令行，代码块上方紧邻的 HTML 注释 `<!-- expect: 子串 -->` 声明预期输出片段（对读者隐形、对 CI 可见）：

```python
import re, shlex, subprocess, sys

# 约定：每段 bash 代码块上方可写 <!-- expect: "days": 7 --> 声明预期输出
for idx, line in enumerate(lines, 1):
    m = re.match(r'\s*<!--\s*expect:\s*(.*?)\s*-->\s*$', line)
    if m:
        expect_text = m.group(1)
    if in_bash and line.strip() and not line.strip().startswith('#'):
        argv = shlex.split(line.strip())
        # 把 'python' 替换为当前解释器 sys.executable，保证同一虚拟环境执行
        r = subprocess.run(argv, cwd=project_root, capture_output=True, timeout=10)
        passed = (r.returncode == 0 and (expect_text is None or expect_text in stdout_text))
    # 通过后重置单条期望（单条命令对应一条期望，避免跨命令串味）
```

| 校验 / 护栏环节 | 规则设计 | 本次实测结果 |
|---|---|---|
| 命令提取范围 | 只提取语言标记为 bash 的代码围栏内非空、非注释（不以 # 号开头）的命令行，并记录该命令在 README 中的实际行号 | 基础脚本提取到 `3` 条命令，出错时准确定位到 `readme_line=21` |
| 解释器对齐 | 把命令开头的 `python` 替换为当前运行校验器的 `sys.executable` | 保证子进程使用的 Python 与项目测试环境一致，避免 PATH 里别的 Python 版本干扰 |
| 结果判定 | 不仅要求 `returncode == 0`，若声明了 `expect` 还要求预期子串出现在 stdout 里 | 防止「命令退出码是 0 但打印了错误提示或空结果」的假通过 |
| 危险命令黑名单拦截 | 命中 `rm -rf`、`del`、`Remove-Item`、`mkfs` 或「curl 下载脚本通过管道交给 sh 执行」等破坏性模式时**不执行**，直接标记 `blocked_not_executed` | 进阶脚本里写 `rm -rf ./important-user-data`，校验器拦截后目录里的哨兵文件完好无损 |
| 超时自动掐断 | 每条命令独立设 `timeout`（基础 10s、进阶超时项 2s），捕获 `subprocess.TimeoutExpired` 记为超时失败 | `subprocess.run` 超时内部会 kill 子进程并回收，不会让整个校验脚本无限挂起（进阶 `30s` sleep 在约 `2s` 被掐断） |

## 本机实测：抓出 README 过时参数并修复闭环（附带 argparse 前缀缩写实测）

基础脚本在临时项目里创建真实的 `tools/report.py`（argparse 参数为 `--days` 和 `--format`，输出 JSON）和一份含 3 个 bash 块的 README：前两条用正确参数 `--days 7` / `--days 1` 及对应期望注释，第三条故意写成过时参数 `--date 3` 且期望 `"days": 3`。跑第一轮校验确认抓出坏命令后，自动把 README 里的 `--date 3` 替换修正为 `--days 3` 再跑第二轮验证全部通过。另外附加实测参数缩写 `--da 5` 的真实行为。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import json
import re
import shlex
import subprocess
import sys
from pathlib import Path

PROJ = Path.cwd() / 'readme-lab'
PROJ.mkdir()
TOOLS = PROJ / 'tools'
TOOLS.mkdir()

(TOOLS / 'report.py').write_text(
    "import argparse, json\n"
    "p = argparse.ArgumentParser()\n"
    "p.add_argument('--days', type=int, default=1)\n"
    "p.add_argument('--format', default='json')\n"
    "a = p.parse_args()\n"
    "print(json.dumps({'days': a.days, 'records': a.days * 3}, sort_keys=True))\n",
    encoding='utf-8',
)

README = '''# Demo Report CLI

查询最近 7 天的汇总数据：

<!-- expect: "days": 7 -->
```bash
python tools/report.py --days 7 --format json
```

查询默认单日数据：

<!-- expect: "days": 1 -->
```bash
python tools/report.py --days 1
```

旧版参数写法（文档待同步）：

<!-- expect: "days": 3 -->
```bash
python tools/report.py --date 3
```
'''
readme_path = PROJ / 'README.md'
readme_path.write_text(README, encoding='utf-8')


def check_readme(path):
    text = path.read_text(encoding='utf-8')
    lines = text.splitlines()
    results = []
    in_bash = False
    expect_text = None
    block_no = 0
    for idx, line in enumerate(lines, 1):
        m_exp = re.match(r'\s*<!--\s*expect:\s*(.*?)\s*-->\s*$', line)
        if m_exp:
            expect_text = m_exp.group(1)
        if line.strip() == '```bash':
            in_bash = True
            block_no += 1
            continue
        if line.strip() == '```' and in_bash:
            in_bash = False
            expect_text = None
            continue
        if in_bash and line.strip() and not line.strip().startswith('#'):
            cmd = line.strip()
            argv = shlex.split(cmd, posix=False)
            # normalize Windows posix=False surrounding quotes if any (simple tokens here have none)
            argv = [a[1:-1] if len(a) >= 2 and a[0] == a[-1] and a[0] in ('"', "'") else a for a in argv]
            argv[0] = sys.executable if argv[0] == 'python' else argv[0]
            try:
                r = subprocess.run(argv, cwd=str(PROJ), capture_output=True, timeout=10)
                rc = r.returncode
                out = (r.stdout + r.stderr).decode('utf-8', errors='replace')
            except Exception as e:
                rc, out = -999, str(e)
            ok_exit = (rc == 0)
            ok_expect = (expect_text is None or expect_text in out)
            results.append({
                'line': idx, 'cmd': cmd, 'exit': rc,
                'expect_match': ok_expect, 'pass': ok_exit and ok_expect,
                'err_snippet': next((l for l in out.splitlines() if 'error' in l.lower()), ''),
            })
    return results


res1 = check_readme(readme_path)
passed1 = [r for r in res1 if r['pass']]
failed1 = [r for r in res1 if not r['pass']]
assert len(res1) == 3 and len(passed1) == 2 and len(failed1) == 1
assert failed1[0]['exit'] == 2 and 'unrecognized arguments' in failed1[0]['err_snippet']

# Fix README stale flag --date -> --days and re-check
fixed = README.replace('--date 3', '--days 3')
readme_path.write_text(fixed, encoding='utf-8')
res2 = check_readme(readme_path)
passed2 = sum(1 for r in res2 if r['pass'])

# Bonus real check: argparse prefix abbreviation --da accepted as --days (allow_abbrev=True default)
abbr = subprocess.run([sys.executable, 'tools/report.py', '--da', '5'], cwd=str(PROJ), capture_output=True)
abbr_ok = (abbr.returncode == 0 and b'"days": 5' in abbr.stdout)

assert abbr_ok

print(f'extracted_bash_commands={len(res1)} round1_pass={len(passed1)} round1_fail={len(failed1)}')
print(f'stale_command_detected_at_readme_line={failed1[0]["line"]} exit_code={failed1[0]["exit"]} argparse_err_matched={"unrecognized arguments" in failed1[0]["err_snippet"]}')
print(f'after_readme_fix_pass={passed2}/{len(res2)}')
print(f'argparse_allow_abbrev_bonus: flag_--da_exit={abbr.returncode} accepted_as_--days={abbr_ok}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
extracted_bash_commands=3 round1_pass=2 round1_fail=1
stale_command_detected_at_readme_line=21 exit_code=2 argparse_err_matched=True
after_readme_fix_pass=3/3
argparse_allow_abbrev_bonus: flag_--da_exit=0 accepted_as_--days=True
ALL_ASSERTIONS_PASSED
```

![README 里的命令还能跑吗：自动提取沙盒执行与超时/危险命令护栏实测 终端实测输出截图](/images/workflow-ai-docs-readme-sync-output.png)

第一轮提取 3 条命令，结果 `round1_pass=2 round1_fail=1`——两条正确命令都通过退出码与预期 JSON 子串检查，坏的那条被精准定位在 README 第 `21` 行（`stale_command_detected_at_readme_line=21`），退出码为 `2` 且 stderr 包含 argparse 的 `unrecognized arguments` 报错（`argparse_err_matched=True`）。修正 README 把 `--date` 改成 `--days` 后再跑第二轮，立刻变成 `after_readme_fix_pass=3/3` 全部通过——整个「发现问题 → 报告文件行号 → 修正 → 复跑全绿」闭环完全自动化，不需要 AI 或人凭眼睛盯着 README 猜。最后那行附赠实测同样很有价值：把参数进一步缩写成 `--da 5` 执行时，Python `argparse` 居然返回退出码 `0` 并且真的输出了 `"days": 5`（`argparse_allow_abbrev_bonus: flag_--da_exit=0 accepted_as_--days=True`）——原因是 `argparse` 默认开启 `allow_abbrev=True` 允许唯一长参数前缀缩写！这也意味着 README 里写 `--da` 这种缩写「今天能跑过校验，但极脆弱」，为什么脆弱看注意事项与进阶解析。

## 常见报错与排查对照

把 README 自动校验放进 CI 时常见问题：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 文档里的命令依赖 `cd subdir && ...` 或管道/重定向等多步 shell 语法，直接 `shlex.split` 执行报错 | 简单 `shlex.split` 只支持单条直接 argv 命令，不处理 `&&` 串联、竖线管道符或环境变量前缀赋值等 shell 语义 | 方案 A 明确约定 README 测试块只写单行直接命令（`python tools/x.py ...` 等）；方案 B 在隔离沙盒里用 `bash -c` 执行整段（但必须开启本文进阶的危险命令拦截与超时护栏） |
| README 里演示的是安装后命令（如 `mycli --help`）而包还没安装 | 新克隆的项目还没 `pip install -e .`，PATH 里没有入口脚本导致假失败 | 测试脚本里把包脚本路径映射到沙盒内的可执行入口，或先执行安装步骤再跑校验 |
| 多行命令用反斜杠 `\` 续行，被校验器当成几条独立命令分别跑而报错 | 逐行遍历遇到续行符没拼接完整命令 | 解析代码块时先合并以未转义 `\` 结尾的逻辑行并去掉续行反斜杠再记录起始行号 |
| 命令在 README 示例里写了 `<你的 API Key>` 占位符，执行时必然认证失败 | 演示用占位符不是可直接运行的真实参数 | 校验器只自动执行明确标记了预期输出（如带 `<!-- expect -->` 或特定 `bash-test` 语言标签）的代码块；含占位符的示意块标记为 `manual-only` 跳过 |
| Windows 与 Linux 文档命令不同（`python` vs `python3`、`set` vs `export`） | 平台专属命令跨平台 CI 跑必有一边挂 | 在代码块上方加平台标识注释（例如注明 Windows 专用或 Linux 专用），校验器按 sys.platform 与 os.name 筛选本机平台用例执行 |

## 进阶实战：危险命令拦截实证与慢命令超时保护（不让恶意或卡死示例拖垮 CI）

进阶脚本构造 4 条 README 命令：一条正常 Python 打印命令、一条指向沙盒内真实重要目录的 `rm -rf` 危险删除命令、一条 `curl ... | sh` 管道执行命令、以及一条内部 `time.sleep(30)` 慢脚本命令（客户端校验超时设为 2 秒）。运行后检查危险命令是否被拦截未执行、目录里的哨兵文件是否完好、正常命令是否通过、慢命令是否在几秒内被掐断。

```python
import re
import shlex
import subprocess
import sys
import time
from pathlib import Path

PROJ = Path.cwd() / 'readme-safe-lab'
PROJ.mkdir()
danger_dir = PROJ / 'important-user-data'
danger_dir.mkdir()
(danger_dir / 'keep.txt').write_text('precious-data', encoding='utf-8')
(PROJ / 'slow.py').write_text('import time\ntime.sleep(30)\n', encoding='utf-8')

BLOCKED_PATTERNS = [r'\brm\s+-', r'\bdel\b', r'\brmdir\b', r'\bformat\b', r'\bmkfs\b', r'\|\s*(ba)?sh\b', r'\bRemove-Item\b']


def is_blocked(cmd):
    for pat in BLOCKED_PATTERNS:
        if re.search(pat, cmd, flags=re.I):
            return True
    return False


commands = [
    ('safe_ok', 'python -c "print(\'hello-readme\')"'),
    ('dangerous_rm', 'rm -rf ./important-user-data'),
    ('pipe_shell', 'curl http://example.invalid/x.sh | sh'),
    ('timeout_cmd', f'{Path(sys.executable).name} slow.py'),
]
# Use actual sys.executable path for first and last to avoid PATH confusion, with shlex split posix=True
commands[0] = ('safe_ok', f'"{sys.executable}" -c "print(\'hello-readme\')"')
commands[3] = ('timeout_cmd', f'"{sys.executable}" slow.py')

# Simple shlex posix=True handles double-quoted paths and inner single quotes cleanly on Windows
rows = []
for name, cmd in commands:
    blocked = is_blocked(cmd)
    if blocked:
        rows.append((name, 'blocked_not_executed', True, 0.0))
        continue
    argv = shlex.split(cmd, posix=True)
    t0 = time.monotonic()
    try:
        r = subprocess.run(argv, cwd=str(PROJ), capture_output=True, timeout=2)
        dt = time.monotonic() - t0
        status = f'exit={r.returncode} out_has_hello={"hello-readme" in r.stdout.decode("utf-8", "replace")}'
    except subprocess.TimeoutExpired:
        dt = time.monotonic() - t0
        status = 'timeout_killed'
    rows.append((name, status, False, round(dt, 2)))

by_name = {r[0]: r for r in rows}
sentinel_safe = (danger_dir / 'keep.txt').read_text(encoding='utf-8') == 'precious-data'

assert by_name['dangerous_rm'][1] == 'blocked_not_executed' and by_name['pipe_shell'][1] == 'blocked_not_executed'
assert sentinel_safe
assert by_name['safe_ok'][1].startswith('exit=0') and 'out_has_hello=True' in by_name['safe_ok'][1]
assert by_name['timeout_cmd'][1] == 'timeout_killed' and by_name['timeout_cmd'][3] < 5.0

print(f'policy_guard_blocked_commands=2 sentinel_data_still_intact={sentinel_safe}')
print(f'safe_whitelist_command: {by_name["safe_ok"][1]}')
print(f'slow_command_timeout: status={by_name["timeout_cmd"][1]} elapsed_seconds={by_name["timeout_cmd"][3]} (<5s, 30s sleep not allowed to hang CI)')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
policy_guard_blocked_commands=2 sentinel_data_still_intact=True
safe_whitelist_command: exit=0 out_has_hello=True
slow_command_timeout: status=timeout_killed elapsed_seconds=2.02 (<5s, 30s sleep not allowed to hang CI)
ALL_ASSERTIONS_PASSED
```

安全护栏实测全部按设计生效：两条命中黑名单模式的命令（`rm -rf ./important-user-data` 和 `curl ... | sh`）都被标记为 `blocked_not_executed` **直接跳过没有执行**（`policy_guard_blocked_commands=2`），而那项目录里预先放好的哨兵文件 `keep.txt` 内容读取依然是原始值（`sentinel_data_still_intact=True`）——证明拦截是执行前真实生效的，不是事后假设。正常白名单 Python 命令顺利返回 `exit=0` 且输出包含 `hello-readme`（`exit=0 out_has_hello=True`）。慢命令内部要睡 `30` 秒，校验器在约 `2` 秒（输出 `elapsed_seconds` 为本次重跑的实测浮点值，约 2.0x 秒，断言 `<5s`）就把它判定为 `timeout_killed` 结束了，不会让整个 README 检查或 CI 流程挂上半分钟。把这两条护栏加上，你才敢放心让自动化脚本去跑从外部贡献 PR 里来的 README 改动。

## 注意事项与适用边界

- 前缀缩写陷阱再补一刀：`argparse` 默认 `allow_abbrev=True` 时 `--day` 或 `--da` 能当 `--days` 用，**但一旦项目以后新增第二个以 `--da` 开头的参数**（比如 `--day-count`），原本能跑的缩写参数会立刻变成 `ambiguous option` 报退出码 `2`！所以文档里应始终写全参数名，写命令行工具时也建议给 `ArgumentParser(allow_abbrev=False)` 关闭缩写
- 即使是拦截了黑名单的 README 测试脚本，也建议始终在 CI 的一次性容器或受限用户沙盒里运行，不要在存有生产凭据和 SSH 私钥的个人主力机 HOME 目录下执行不可信 PR 里的代码块
- `subprocess.run(..., timeout=N)` 在超时 kill 的是直接子进程：如果该子进程又拉起了孙进程且没清理，个别平台上孙进程可能短暂残留——复杂进程树测试建议用进程组（`start_new_session=True` 配合 POSIX 进程组 kill）或 Windows Job Object 管理
- 本文 `shlex.split` 演示用单条命令提取（含带引号参数时用 `posix=True` 解析双引号路径；Windows 下反斜杠路径在 `posix=True` 里会被当转义符吃掉，所以进阶脚本里用了 `sys.executable` 正斜杠/无反斜杠路径形式——Windows 项目自写提取器优先用正斜杠路径或 `posix=False` 并手动去外层引号）

