---
title: git interpret-trailers 实测：--parse 尾块边界、--if-exists 去重策略、--where 插入位置与选项冲突退出码
slug: git-interpret-trailers-edit
summary: 实测 git interpret-trailers 解析边界、去重策略与插入位置。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-06'
publishedAt: '2026-11-06'
tags:
- git
- trailers
- commit-msg
- git-hooks
- cli
---

Git 提交信息末尾的「键: 值」尾注块（commit trailers，例如 `Signed-off-by: ...`、`Reviewed-by: ...`、`Change-Id: ...`）是 Gerrit 代码评审、DCO 签署检查、自动化 changelog 生成和 GitHub 协作元数据的事实标准格式。手工用 `sed` 或 Python 正则去增删这些尾注很容易把正文里长得像尾注的行误删、把折行展开错，或者把注释行混进去。Git 自带的 `git interpret-trailers` 就是官方专门解析和改写 trailer 块的工具，但它的 `--parse`、`--only-trailers`、`--only-input`、`--if-exists`、`--where` 组合起来有不少反直觉细节。本篇在 Windows 上的 Git 2.45.2.windows.1 中用精确字节比对（断言 stdout 字节完全相等且 stderr 为空）把各选项行为钉死。

实测核心结论：

- **`--parse` 只提取末尾真正的 trailer 块，输出干净无多余空行**：对输入 `Subject\n\nSigned-off-by: Alice <a@e.com>\nReviewed-by: Bob\n`，`--parse` 精确输出 `b'Signed-off-by: Alice <a@e.com>\nReviewed-by: Bob\n'`（不含 Subject，末尾也没有多余空行）。`--parse` 等价于 `--only-trailers --only-input --unfold` 的语义组合：被普通正文行隔开的前部「伪 trailer」（如正文里的 `Body: looks-like-trailer-but-body`）会被正确忽略，只认末尾连续的 trailer 块（本机该用例只输出 `b'Real-Key: AtEnd\n'`）。

- **自动展开 RFC 风格折行续行、跳过 `#` 注释行，非默认分隔符 `=` 的行不算 trailer**：`Description: first line\n  second line` 被 `--parse` 折叠合并成单行精确输出 `b'Description: first line second line\n'`；尾部的 `# comment line` 注释行被跳过，不影响上面的 `Key: V` 被识别。但末尾如果是 `Ticket=42`（默认 trailer 分隔符是冒号 `:` 不是等号），它不被视为合法 trailer 行，还会打断它上面的 `Acked-by: Carol`，导致尾部块不完整而 `--parse` 输出空字节串 `b''`！纯正文无 trailer 时同样输出 `b''`。

- **`--trailer` 添加尾注时自动补空行分隔，且把参数中的 `=` 规范化为冒号 `:`**：对 `'Subject\n\nBody\n'` 加 `--trailer 'Reviewed-by: Bob'`，输出精确为 `b'Subject\n\nBody\n\nReviewed-by: Bob\n'`（自动在正文和 trailer 块之间补一个空行）；传 `--trailer 'Change-Id=Iabc123'` 也能识别并输出规范化的 `b'Subject\n\nChange-Id: Iabc123\n'`。如果 `--trailer` 参数里既没有 `:` 也没有 `=`（如 `'K#V'`），整串会被当成 key，输出精确为 `b'Subject\n\nK#V: \n'`（冒号后带一个空格再换行）。

- **重复 key 默认全部保留（追加），用 `--if-exists` 精细控制覆盖/忽略/去重策略**：已有 `Reviewed-by: Alice` 时再 `--trailer 'Reviewed-by: Bob'`，默认输出两行——`Reviewed-by: Alice` 和 `Reviewed-by: Bob` 都在。加 `--if-exists replace` 会删掉旧同 key 行并把新值放到 trailer 块末尾（本机输入含 `Keep: Yes` 时精确输出 `b'Subject\n\nKeep: Yes\nReviewed-by: Bob\n'`——注意新值排在 `Keep: Yes` 后面而不是原位替换！）。`doNothing` 保留原值忽略新值；`addIfDifferent` 跳过相同键值但追加不同值；`addIfDifferentNeighbor` 只跳过与相邻位置重复的键值（本机相邻同 `A: old` 追加 `A: old` 被跳过保持单行）。

- **`--where` 的 `start`/`end`/`before`/`after` 精确控制落点**：`--where start` 插到所有 trailer 最前面（`New: First` 排在 `Old: One` 前）；`--where end`（默认位置）放最后；`--where before` 插到整个 trailer 块第一个元素之前（与 `start` 类似，本机 `before` 用例输出 `b'Subject\n\nNew: Z\nA: 1\nB: 2\n'`）；`--where after` 则是插到**同 key 的最后一个 trailer 之后**——本机输入 `Reviewed-by: Old\nAcked-by: B`，加 `--where after --trailer 'Reviewed-by: New'` 后精确输出 `b'Subject\n\nReviewed-by: Old\nReviewed-by: New\nAcked-by: B\n'`（紧跟同 key 后面，而不是塞到全块末尾 `Acked-by` 之后）。

- **`--only-trailers` 与 `--only-input` 过滤输出，但 `--only-input` 与 `--trailer` 同时用会直接报用法错误退出码 `129`**：`--only-trailers --trailer 'X-New: 1'` 输出精确为 `b'Existing: 0\nX-New: 1\n'`（只有 trailer 行，不含 Subject）；`--only-trailers --only-input` 也合法，输出输入原有的 `b'Existing: 0\n'`；但把 `--only-input` 和 `--trailer 'X-New: 1'` 一起传（既然只输出输入已有内容却又指定新增 trailer，语义冲突），Git 返回退出码 **`129`** 且 stdout 精确为空 `b''`！另外不带任何选项运行 `git interpret-trailers` 会保留原消息折行并在末尾补空行（本机输出以 `\n\n` 结尾），`--only-input` 不带 `--only-trailers` 则保留整条消息含正文并忽略新增。

## 操作与核心参数

下面这段 Bash 脚本在临时目录中直接调用 `git interpret-trailers`，用 `cmp` 对 stdout 做逐字节精确比对（连换行和空格都不放过），并验证选项冲突的真实退出码：

```bash
#!/usr/bin/env bash
set -euo pipefail

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL="$tmp/no-global.gitconfig"

check_exact() {
  local expected="$1" input="$2"
  shift 2
  printf '%s' "$input" | git interpret-trailers "$@" > "$tmp/out" 2> "$tmp/err"
  test ! -s "$tmp/err"
  printf '%s' "$expected" > "$tmp/expected"
  cmp -s "$tmp/expected" "$tmp/out" || { echo "MISMATCH for args: $*" >&2; exit 1; }
}

check_exact $'Signed-off-by: Alice <a@e.com>\nReviewed-by: Bob\n' \
  $'Subject\n\nSigned-off-by: Alice <a@e.com>\nReviewed-by: Bob\n' --parse

check_exact $'Description: first line second line\n' \
  $'Subject\n\nDescription: first line\n  second line\n' --parse

check_exact $'Subject\n\nBody\n\nReviewed-by: Bob\n' \
  $'Subject\n\nBody\n' --trailer 'Reviewed-by: Bob'

check_exact $'Subject\n\nChange-Id: Iabc123\n' \
  $'Subject\n' --trailer 'Change-Id=Iabc123'

check_exact $'Subject\n\nKeep: Yes\nReviewed-by: Bob\n' \
  $'Subject\n\nReviewed-by: Alice\nKeep: Yes\n' --if-exists replace --trailer 'Reviewed-by: Bob'

check_exact $'Subject\n\nReviewed-by: Old\nReviewed-by: New\nAcked-by: B\n' \
  $'Subject\n\nReviewed-by: Old\nAcked-by: B\n' --where after --trailer 'Reviewed-by: New'

check_exact $'Existing: 0\n' \
  $'Subject\n\nExisting: 0\n' --only-trailers --only-input

set +e
printf 'Subject\n\nExisting: 0\n' | git interpret-trailers --only-trailers --only-input --trailer 'X-New: 1' > "$tmp/conflict_out" 2> "$tmp/conflict_err"
rc=$?
set -e
test "$rc" -eq 129
test ! -s "$tmp/conflict_out"

echo "git interpret-trailers byte-exact checks passed"
```

| 本机实测精确字节输出或退出码 | 语义与行为规则 | 本机实测精确字节输出或退出码 |
|---|---|---|
| `--parse` | 只输出末尾 trailer 块并展开折行、跳过注释（等于 `--only-trailers --only-input --unfold`） | 多行尾注精确输出对应行且末尾无多余空行；折行合并为单空格连接；被正文隔开的前部伪 trailer 被忽略 |
| `--trailer 'Key: Val'` 或 `'Key=Val'` | 添加 trailer；自动规范化 `=` 为冒号并在正文与 trailer 块间补空行；无分隔符时整串当 key 补空值 | `'Change-Id=Iabc123'` 输出 `Change-Id: Iabc123`；`'K#V'` 输出精确字节 `Subject` 空行后接 `K#V: ` 加换行 |
| `--if-exists replace` | 移除同 key 旧 trailer，把新值放到 trailer 块末尾 | 输入 `Reviewed-by: Alice` 与 `Keep: Yes` 替换后输出 `Keep: Yes` 在前、`Reviewed-by: Bob` 在后 |
| `--if-exists doNothing` 与 `addIfDifferent` | `doNothing` 保留旧值忽略同 key 新值；`addIfDifferent` 只跳过完全相同键值对 | `doNothing` 对 `A: old` 加 `A: new` 仍输出 `A: old`；`addIfDifferent` 跳过重复 Alice 追加 Bob |
| `--where start` / `end` / `before` / `after` | 控制新 trailer 插入位置；`after` 插到同 key 最后一条之后 | `after` 在 `Reviewed-by: Old` 与 `Acked-by: B` 之间插入 `Reviewed-by: New`（精确字节匹配） |
| `--only-trailers`、`--only-input` 组合 | 只输出 trailer 行、只保留输入已有 trailer；`--only-input` 与 `--trailer` 语义冲突 | `--only-trailers --only-input` 输出 `b'Existing: 0\n'`；三者加 `--trailer` 同时传退出码精确 `129` 且 stdout 为空 |

## 实战场景：编写 commit-msg 钩子自动补签署行与 Change-Id，避免手写正则破坏提交说明

在团队的 `commit-msg` 钩子里自动追加 `Signed-off-by` 或 Gerrit `Change-Id` 时，很多脚本直接用 `echo "Signed-off-by: $NAME <$EMAIL>" >> "$1"` 往提交信息文件末尾追加——这在用户提交信息末尾有 `# Please enter the commit message...` 注释块、或者已经签过名时会出问题：写在 `#` 注释下面的行会被 `git commit` 默认清理注释时直接删掉，导致签署行根本没进提交！正确姿势是用 `git interpret-trailers --in-place --if-exists addIfDifferentNeighbor --trailer "Signed-off-by: $NAME <$EMAIL>" "$1"` 处理文件：它会正确跳过注释行、识别末尾 trailer 块位置，并且通过 `addIfDifferentNeighbor` 避免用户重复执行 `git commit --amend` 时堆出一排一模一样的签署行（本机实测相邻相同键值追加被精确跳过）。

如果你的 CI 流水线要从一个 PR 的提交信息里提取所有 `Reviewed-by` 或 `Ticket` 标签做门禁检查，千万不要直接 grep 整个提交信息正文——正文讨论里完全可能引用一句 `Example-Key: foo` 作为说明文字，本机实测这类不在末尾独立 trailer 块里的行会被 `--parse` 干净排除。推荐流水线命令直接写 `git log -1 --format=%B | git interpret-trailers --parse`，拿到纯净尾注流后再按 `:` 切分键值；如果键值里包含换行折叠说明，也不用担心，`--parse` 已经自动把缩进续行合并成单行并用单个空格连接。

还要注意跨工具兼容的两个小坑：一是很多外部系统用 `=` 传参（比如脚本封装 `--trailer "$KEY=$VAL"`），`git interpret-trailers` 在**命令参数**里认 `=` 并规范化为冒号，但在**提交信息正文**里默认只认冒号分隔符——所以正文里手写 `Ticket=42` 不会被当成 trailer，还会把它前面紧邻的 trailer 一起挤掉出尾部块（本机 `--parse` 直接返回空字节串）。二是脚本里组合过滤选项时别同时传 `--only-input` 和 `--trailer`，本机实测 Git 会按参数冲突返回退出码 `129`（Git 用法错误专用退出码，区别于普通失败的 `1`）且 stdout 为空，若你的 shell 脚本开了 `set -e` 会直接中断退出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess

ENV = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': 'D:/tmp/nonexist-trailers-g.cfg'}

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def it_ok(args, data, expected):
    r = subprocess.run(['git', 'interpret-trailers', *args], input=data, capture_output=True, env=ENV)
    return r.returncode == 0 and r.stdout == expected and r.stderr == b''

out('parse_extracts_only_trailing_trailer_block_exact_lines_bool',
    it_ok(['--parse'], b'Subject\n\nSigned-off-by: Alice <a@e.com>\nReviewed-by: Bob\n', b'Signed-off-by: Alice <a@e.com>\nReviewed-by: Bob\n'))

out('parse_ignores_body_lines_looking_like_trailers_before_blank_separator_bool',
    it_ok(['--parse'], b'Subject\n\nBody: looks-like-trailer-but-body\nNormal body text here.\n\nReal-Key: AtEnd\n', b'Real-Key: AtEnd\n'))

out('parse_unfolds_folded_continuation_lines_with_single_space_bool',
    it_ok(['--parse'], b'Subject\n\nDescription: first line\n  second line\n', b'Description: first line second line\n'))

out('parse_skips_hash_comment_lines_and_ignores_non_colon_equals_lines_bool',
    it_ok(['--parse'], b'Subject\n\nKey: V\n# comment line\n', b'Key: V\n')
    and it_ok(['--parse'], b'Subject\n\nAcked-by: Carol\nTicket=42\n', b'')
    and it_ok(['--parse'], b'Just a subject line\n\nSome body only\n', b''))

out('trailer_option_appends_and_normalizes_equals_to_colon_bool',
    it_ok(['--trailer', 'Reviewed-by: Bob'], b'Subject\n\nBody\n', b'Subject\n\nBody\n\nReviewed-by: Bob\n')
    and it_ok(['--trailer', 'Change-Id=Iabc123'], b'Subject\n', b'Subject\n\nChange-Id: Iabc123\n'))

out('duplicate_trailer_key_default_appends_both_values_bool',
    it_ok(['--trailer', 'Reviewed-by: Bob'], b'Subject\n\nReviewed-by: Alice\n', b'Subject\n\nReviewed-by: Alice\nReviewed-by: Bob\n'))

out('if_exists_replace_moves_new_value_to_end_of_trailer_block_bool',
    it_ok(['--if-exists', 'replace', '--trailer', 'Reviewed-by: Bob'], b'Subject\n\nReviewed-by: Alice\nKeep: Yes\n', b'Subject\n\nKeep: Yes\nReviewed-by: Bob\n'))

out('if_exists_doNothing_and_addIfDifferent_behaviors_bool',
    it_ok(['--if-exists', 'doNothing', '--trailer', 'A: new'], b'Subject\n\nA: old\n', b'Subject\n\nA: old\n')
    and it_ok(['--if-exists', 'addIfDifferent', '--trailer', 'Reviewed-by: Alice', '--trailer', 'Reviewed-by: Bob'], b'Subject\n\nReviewed-by: Alice\n', b'Subject\n\nReviewed-by: Alice\nReviewed-by: Bob\n'))

out('where_start_and_where_end_control_insertion_position_exact_bool',
    it_ok(['--where', 'start', '--trailer', 'New: First'], b'Subject\n\nOld: One\nOlder: Two\n', b'Subject\n\nNew: First\nOld: One\nOlder: Two\n')
    and it_ok(['--where', 'end', '--trailer', 'New: Z'], b'Subject\n\nA: 1\nB: 2\n', b'Subject\n\nA: 1\nB: 2\nNew: Z\n'))

out('only_trailers_with_trailer_arg_and_with_only_input_filter_bool',
    it_ok(['--only-trailers', '--trailer', 'X-New: 1'], b'Subject\n\nExisting: 0\n', b'Existing: 0\nX-New: 1\n')
    and it_ok(['--only-trailers', '--only-input'], b'Subject\n\nExisting: 0\n', b'Existing: 0\n'))

out('only_input_conflicts_with_trailer_option_exits_129_empty_stdout_bool',
    (lambda r: r.returncode == 129 and r.stdout == b'')(subprocess.run(['git', 'interpret-trailers', '--only-trailers', '--only-input', '--trailer', 'X-New: 1'], input=b'Subject\n\nExisting: 0\n', capture_output=True, env=ENV)))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
parse_extracts_only_trailing_trailer_block_exact_lines_bool=true
parse_ignores_body_lines_looking_like_trailers_before_blank_separator_bool=true
parse_unfolds_folded_continuation_lines_with_single_space_bool=true
parse_skips_hash_comment_lines_and_ignores_non_colon_equals_lines_bool=true
trailer_option_appends_and_normalizes_equals_to_colon_bool=true
duplicate_trailer_key_default_appends_both_values_bool=true
if_exists_replace_moves_new_value_to_end_of_trailer_block_bool=true
if_exists_doNothing_and_addIfDifferent_behaviors_bool=true
where_start_and_where_end_control_insertion_position_exact_bool=true
only_trailers_with_trailer_arg_and_with_only_input_filter_bool=true
only_input_conflicts_with_trailer_option_exits_129_empty_stdout_bool=true
```

![git interpret-trailers 实测：--parse 尾块边界、--if-exists 去重策略、--where 插入位置与选项冲突退出码 终端实测输出截图](/images/git-interpret-trailers-edit-output.png)

基础脚本 11 行全部为 `true`，每个断言都同时校验退出码 `0`、stderr 为空和 stdout **逐字节精确相等**。前 4 行验证 `--parse`：`parse_extracts_only_trailing_trailer_block_exact_lines_bool=true` 确认只输出末尾两行签署/评审 trailer；`parse_ignores_body_lines_looking_like_trailers_before_blank_separator_bool=true` 确认正文中的 `Body: ...` 被忽略只输出末尾 `Real-Key: AtEnd\n`；`parse_unfolds_folded_continuation_lines_with_single_space_bool=true` 确认折行以单空格展开；`parse_skips_hash_comment_lines_and_ignores_non_colon_equals_lines_bool=true` 同时验证 `#` 注释跳过、末尾 `Ticket = 42` 打断尾块导致输出空字节串、纯消息输出空字节串三种边界。

后 7 行验证新增、去重与位置参数：`trailer_option_appends_and_normalizes_equals_to_colon_bool=true` 验证 `--trailer` 补空行及 `=` 转 `:`；`duplicate_trailer_key_default_appends_both_values_bool=true` 验证默认重复 key 两行并存；`if_exists_replace_moves_new_value_to_end_of_trailer_block_bool=true` 验证 `replace` 后新值移到末尾 `Keep: Yes` 之后；`if_exists_doNothing_and_addIfDifferent_behaviors_bool=true` 验证保留旧值与按值去重；`where_start_and_where_end_control_insertion_position_exact_bool=true` 验证首尾插入精确位置；`only_trailers_with_trailer_arg_and_with_only_input_filter_bool=true` 验证 `--only-trailers` 搭配 `--trailer` 和搭配 `--only-input` 两种合法组合；`only_input_conflicts_with_trailer_option_exits_129_empty_stdout_bool=true` 精确捕获冲突组合退出码 `129` 与空 stdout。

## 常见报错与排查对照

使用 `git interpret-trailers` 编写钩子或 CI 解析脚本时的常见意外，对照下表排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `--parse` 什么都没输出（空字符串）但明明末尾有 `Key=Value` | 默认 trailer 分隔符是冒号 `:`，等号 `=` 行不被视为 trailer 且会截断尾部块 | 提交信息 trailer 统一用 `Key: Value` 冒号格式，或在配置中设置 `trailer.separators` |
| `--if-exists replace` 后新值跑到了别的 trailer 后面 | `replace` 是删除旧同 key 项再按插入规则（默认末尾）放入新值，不是原地替换 | 若必须严格固定在特定位置，配合 `--where before/after` 指定锚点 trailer |
| 在 `commit-msg` 钩子里手工 `>>` 追加的行提交后消失 | 追加位置落在 `#` 注释块之后，被 `git commit` 清理注释时一并删掉 | 改用 `git interpret-trailers --in-place --trailer ... <file>` 自动插到注释前的正确尾块位置 |
| `--amend` 几次后签署行重复好几行 | 默认 `--if-exists` 策略是追加，允许同名 key 多条并存 | 改传 `--if-exists addIfDifferentNeighbor` 或 `addIfDifferent` 自动跳过重复值 |
| 脚本报退出码 `129` 且没有任何 stdout | `--only-input` 与 `--trailer` 选项互斥触发 Git 命令行用法错误 | 只筛输入已有 trailer 时去掉 `--trailer`；要新增 trailer 时去掉 `--only-input` |
| 正文里写的类似 `Note: something` 被误当成尾注提取出来 | 没有用 `--parse` 或手工 grep 全文，把正文行当成了 trailer | 提取尾注一律走 `git interpret-trailers --parse`，让 Git 自己判定尾部 trailer 块边界 |

## 进阶实测：默认折行保留、--only-input 全文行为、where before/after 锚点与无分隔符参数

进阶脚本 6 项字节级精确比对全部为 `true`，补齐默认无参行为、`--only-input` 不带 `--only-trailers` 的表现，以及 `before`/`after` 的真实锚点差异。

```python
import os
import subprocess

ENV = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': 'D:/tmp/nonexist-trailers-adv-g.cfg'}

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

def it(args, data):
    r = subprocess.run(['git', 'interpret-trailers', *args], input=data, capture_output=True, env=ENV)
    return r.returncode, r.stdout, r.stderr

folded_in = b'Subject\n\nBody text\nReviewed-by: Alice\n  Extended line\nAcked-by: Bob\n'
rc1, o1, e1 = it([], folded_in)
out('default_no_option_preserves_folded_lines_and_appends_trailing_blank_line_bool',
    rc1 == 0 and o1 == b'Subject\n\nBody text\nReviewed-by: Alice\n  Extended line\nAcked-by: Bob\n\n' and e1 == b'')

rc2, o2, _ = it(['--only-input'], b'Subject\n\nBody text\nAcked-by: Bob\n')
out('only_input_keeps_input_trailers_in_full_message_without_adding_new_bool',
    rc2 == 0 and o2 == b'Subject\n\nBody text\nAcked-by: Bob\n\n')

rc3, o3, _ = it(['--where', 'before', '--trailer', 'New: Z'], b'Subject\n\nA: 1\nB: 2\n')
out('where_before_inserts_new_trailer_before_first_existing_trailer_bool',
    rc3 == 0 and o3 == b'Subject\n\nNew: Z\nA: 1\nB: 2\n')

rc4, o4, _ = it(['--where', 'after', '--trailer', 'Reviewed-by: New'], b'Subject\n\nReviewed-by: Old\nAcked-by: B\n')
out('where_after_places_new_trailer_after_matching_key_trailer_bool',
    rc4 == 0 and o4 == b'Subject\n\nReviewed-by: Old\nReviewed-by: New\nAcked-by: B\n')

rc5, o5, _ = it(['--if-exists', 'addIfDifferentNeighbor', '--trailer', 'A: old'], b'Subject\n\nA: old\n')
out('if_exists_addIfDifferentNeighbor_skips_duplicate_of_adjacent_value_bool',
    rc5 == 0 and o5 == b'Subject\n\nA: old\n')

rc6, o6, _ = it(['--trailer', 'K#V'], b'Subject\n')
out('trailer_arg_without_separator_appends_colon_with_empty_value_bool',
    rc6 == 0 and o6 == b'Subject\n\nK#V: \n')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_no_option_preserves_folded_lines_and_appends_trailing_blank_line_bool=true
only_input_keeps_input_trailers_in_full_message_without_adding_new_bool=true
where_before_inserts_new_trailer_before_first_existing_trailer_bool=true
where_after_places_new_trailer_after_matching_key_trailer_bool=true
if_exists_addIfDifferentNeighbor_skips_duplicate_of_adjacent_value_bool=true
trailer_arg_without_separator_appends_colon_with_empty_value_bool=true
```

`default_no_option_preserves_folded_lines_and_appends_trailing_blank_line_bool=true` 与 `only_input_keeps_input_trailers_in_full_message_without_adding_new_bool=true` 揭示了一个很容易忽略的输出细节：**不带 `--only-trailers` 时，`interpret-trailers` 输出的是完整消息（含 Subject 和正文）而不是只输出尾注**，并且末尾会保留/补出一个空行（精确字节以 `\n\n` 结束），原有折行 `'Reviewed-by: Alice\n  Extended line\n'` 在无 `--parse` 时保持不展开。只有加上 `--parse`（或显式加 `--unfold --only-trailers`）才会展开折行并剥掉正文。

`where_before_inserts_new_trailer_before_first_existing_trailer_bool=true` 验证 `--where before` 输出精确为 `New: Z` 排在 `A: 1` 与 `B: 2` 之前；`where_after_places_new_trailer_after_matching_key_trailer_bool=true` 验证 `--where after` 按「同 key 最后一个匹配项之后」定位——输入 `Reviewed-by: Old` 后跟 `Acked-by: B` 时，`Reviewed-by: New` 精确落在 `Old` 与 `Acked-by` 之间。

`if_exists_addIfDifferentNeighbor_skips_duplicate_of_adjacent_value_bool=true` 确认 `addIfDifferentNeighbor` 对相邻重复 `A: old` 保持原样单行输出；`trailer_arg_without_separator_appends_colon_with_empty_value_bool=true` 确认 `--trailer 'K#V'`（不含 `:` 和 `=`）被整体视为 key 并精确输出 `b'Subject\n\nK#V: \n'`（注意冒号后那个空格真实存在）。

## 注意事项与适用边界

- `--only-trailers` 才剥掉 Subject 和正文——只写 `git interpret-trailers --trailer ...` 输出的是整条完整提交信息，在只想要 trailer 列表的管道里别忘了加 `--only-trailers`。
- `--parse` 默认不认等号分隔符，正文末尾一行 `Ticket=42` 会让前面的 trailer 也解析不出来——如果仓库历史用了自定义分隔符，需显式配置 `trailer.<token>.key` 或调整 `trailer.separators`。
- `--where after` 的锚点是「同 key 的最后一条 trailer」，不是「整个 trailer 块的最后一条」——想放到全块末尾请用默认的 `--where end`。
- `--only-input` 与 `--trailer` 同传退出码为 `129`（用法错误）而非 `1`——脚本做条件分支判断失败原因时不要把所有非零退出码都当成「无匹配 trailer」。

