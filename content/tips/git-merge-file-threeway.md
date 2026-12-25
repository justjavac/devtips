---
title: git merge-file 三方文件合并实测：退出码即冲突数、-L 标签与 diff3/union 样式、-c 管道误用及二进制退出码 255
slug: git-merge-file-threeway
summary: 实测 git merge-file 三方合并退出码、冲突样式标签与二进制报错规则。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-11'
publishedAt: '2026-11-11'
tags:
- git
- merge
- three-way-merge
- conflict-resolution
- cli
---

`git merge-file` 是 Git 底层提供的**独立三方文件合并工具**：它不需要在 Git 仓库里运行、不需要 `git merge` 流程，直接读三个普通文本文件——「当前版本 current、共同祖先 base、对方版本 other」——输出合并结果。批量合并配置文件、在自定义脚本里做分叉文件合并、测试冲突解决器时都非常好用。但它的退出码语义（0 之外还有 1、2 甚至 255！）、参数顺序、`-c` 相关混淆和默认写入方式都跟普通命令不同，写脚本前务必看清本篇真机实测。

实测核心结论（Git `2.45.2.windows.1`，全部基于精确字节输出断言）：

- **参数顺序固定为 `<current> <base> <other>`，默认原地写进第一个文件！** 不传 `-p` 时直接修改**第一个文件**（current）并写回，stdout 完全为空（`b''`）且冲突标签默认用文件名 `cur.txt`；加 `-p`（`--stdout`）才是把合并结果写到标准输出而不改磁盘文件。写错顺序（比如把祖先文件放第一个）会直接覆盖错文件，生产脚本里务必先加 `-p` 预览。

- **退出码就是冲突块数量（成功无冲突为 `0`），遇到二进制或文件不存在等致命错误退出码是 `255`！** 实测非重叠修改干净合并 `rc=0`；1 处冲突 `rc=1`；**两处独立冲突块时 `rc` 精确等于 `2`**！而输入文件含 NUL 字节（按二进制处理）时 `rc` 精确为 **`255`**（stderr 精确 `error: Cannot merge binary files: bin1`）、输入文件不存在时也返回 **`255`**（stderr `error: Could not stat no1: No such file or directory`）——注意不是常见的 128！所以脚本里判断「能不能用」不能简单写 `rc != 0`，要区分 `0`（干净）、`1..127`（有 N 处冲突需人工处理）和 `255`（执行失败根本没合并成）。

- **三方顺序内容自动合并规则符合直觉**：两边改了不同位置（非重叠）自动合到一起；双方改成了**完全相同的值**时自动合并无冲突（`rc=0` 输出该共同值）；当前文件 `current` 与祖先 `base` 完全一致而对方改了某行时，直接采用对方修改（`rc=0` 输出与 `other` 逐字节一致）；三文件完全相同时原样输出 `base`。

- **冲突样式 `--diff3` / `--zdiff3` 与 `-L` 标签配合规则**：默认 merge 样式只有 `<<<<<<< 标签A`、`=======`、`>>>>>>> 标签C` 三段标记（本机无自定义时标签默认是文件名），**第 2 个 `-L`（base 祖先标签）在默认样式下不出现**（传了也藏着）——只有加 `--diff3` 或 `--zdiff3` 时才显示祖先段 `||||||| BASE` 和中间标签 `BASE`！实测 `--diff3` 带 `-L OURS -L BASE -L THEIRS` 输出精确包含 `<<<<<<< OURS`、正文、`||||||| BASE`、祖先行、`=======`、对方正文、`>>>>>>> THEIRS`。

- **`-L` 要传满 3 个顺序参数、`--union` 把双方都保留且退出码变 `0`、`--marker-size=N` 精确改标记宽度**：`--union` 冲突样式直接把双方行上下都保留、**不带冲突标记**且本机实测退出码为 **`0`**（自动解决器按 union 合并视为无冲突完成）；`--zdiff3`（zealous diff3）同样输出祖先块；`--marker-size=5` 把分隔线精确变成 5 个字符宽（`<<<<<`、`=====`、`>>>>>`）——当你的文件内容本身就有 `<<<<<<<` 字符串（例如写冲突处理文档）时，加大标记宽度可避免冲突标记套娃误认。另外 `-q`（`--quiet`）在冲突时**照样把完整冲突标记写到 stdout**（`-q` 只抑制提示信息，不会把冲突结果吞掉）。

## 操作与核心参数

下面这段 Git Bash 脚本演示了安全使用 `git merge-file` 的标准封装：强制用 `-p` 先输出到临时文件、按退出码区间区分「干净合并」「有 N 处冲突」和「致命错误」，并为冲突块打上可读标签：

```bash
#!/usr/bin/env bash
set -uo pipefail  # 注意此处不开 -e：merge-file 有冲突时返回非零 1..N 属于预期结果，需要手动捕获退出码

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

# 准备 base（共同祖先）、current（我方）、other（对方）三个文件
cat > "$work_dir/base.txt" <<'EOF'
[server]
port = 8080
host = 127.0.0.1
timeout = 30
EOF

cat > "$work_dir/ours.txt" <<'EOF'
[server]
port = 9090
host = 127.0.0.1
timeout = 30
EOF

cat > "$work_dir/theirs.txt" <<'EOF'
[server]
port = 8080
host = 127.0.0.1
timeout = 60
EOF

# 三方合并封装：返回 0 表示完全干净，1..N 返回合并结果但带冲突，255 视为命令执行失败
merge_three_way() {
    local current_file="$1" base_file="$2" other_file="$3"
    local out_file="$4"
    local rc
    git merge-file -p --diff3 -L "OURS" -L "BASE" -L "THEIRS" \
        "$current_file" "$base_file" "$other_file" > "$out_file"
    rc=$?
    if [[ "$rc" -eq 0 ]]; then
        echo "clean merge -> $out_file"
        return 0
    elif [[ "$rc" -ge 1 && "$rc" -lt 128 ]]; then
        echo "merge finished with $rc conflict hunk(s) in $out_file" >&2
        return "$rc"
    else
        echo "merge-file execution FAILED (rc=$rc), refusing result" >&2
        return 255
    fi
}

# 1. 演示非重叠合并（port 与 timeout 在不同行修改 -> 干净合并，退出码 0）
merged_out="$work_dir/merged.ini"
if merge_three_way "$work_dir/ours.txt" "$work_dir/base.txt" "$work_dir/theirs.txt" "$merged_out"; then
    printf 'merged port line: %s\n' "$(grep '^port' "$merged_out")"
    printf 'merged timeout line: %s\n' "$(grep '^timeout' "$merged_out")"
fi

# 2. 演示同位置冲突退出码等于冲突数 1（不中断脚本，检查标记后人工处理）
printf '[server]\nport = 1111\n' > "$work_dir/conflict_ours.txt"
printf '[server]\nport = 2222\n' > "$work_dir/conflict_theirs.txt"
# 构造 base 与其不同行以保证产生冲突块：
printf '[server]\nport = 8080\nextra = yes\n' > "$work_dir/c_base.txt"
printf '[server]\nport = 1111\nextra = yes\n' > "$work_dir/conflict_ours.txt"
printf '[server]\nport = 2222\nextra = yes\n' > "$work_dir/conflict_theirs.txt"

set +e
git merge-file -p -L OURS -L BASE -L THEIRS "$work_dir/conflict_ours.txt" "$work_dir/c_base.txt" "$work_dir/conflict_theirs.txt" > "$work_dir/conflict_out.txt"
conflict_rc=$?
set -e
if [[ "$conflict_rc" -eq 1 ]]; then
    echo "got expected 1 conflict hunk"
    grep -c '^<<<<<<<' "$work_dir/conflict_out.txt"
fi
```

| 参数 / 选项 | 作用与退出码规则 | 本机实测结果 |
|---|---|---|
| `git merge-file [options] <current> <base> <other>` | 按 base 祖先做三方行合并：默认原地覆盖写入第一个文件 `current`，stdout 为空 | 无 `-p` 冲突时 `rc=1`、stdout 为 `b""`、第一个文件 `cur.txt` 被写入带 `cur.txt` 标签的冲突标记文本（true） |
| `-p` / `--stdout` | 不写回输入文件，把合并结果输出到标准输出（适合管道与脚本先验合并） | 干净合并且加 `-p` 时 `rc=0`、stdout 精确为 `b"OUR-HEAD\nline2\nTHEIRS-END\n"` 且 stderr 为空 |
| 退出码 0 / 1~N / 255 | `0` 无冲突干净合并；正整数 `N` 表示有 N 处冲突块；文件不存在或二进制无法合并等致命错误返回 `255` | 1 处冲突 `rc=1`、2 处冲突 `rc=2`（与 `<<<<<<<` 计数一致）；NUL 二进制输入与缺失文件均精确 `rc=255` 且 stdout 空 |
| `-L <label>`（连续 3 次传当前/祖先/对方标签） | 自定义冲突标记两侧标签：第 1 个给 current、第 2 个给 base 祖先、第 3 个给 other；默认样式只用第 1、3 个标签 | 三个 `-L` 指定 `LOCAL-BR`/`BASE-TAG`/`REMOTE-BR` 后精确输出 `LOCAL-BR` 和 `REMOTE-BR` 标签，默认样式不含 `BASE-TAG` |
| `--diff3` / `--zdiff3` | 冲突块中额外嵌入共同祖先文本段（以 连续 7 个竖线字符组成的祖先分隔标记 行起始）及第 2 个 `-L` 祖先标签；`zdiff3` 做更紧凑的相同前后缀对齐 | `--diff3` 精确输出 以 7 个竖线字符起始后接 BASE 的祖先标记行 后接祖先行 `line2`；`--zdiff3` 同样包含带 B 标签的祖先块（布尔均 true） |
| `--union` 与 `--marker-size=N` | `--union` 冲突时不加标记而把双方行都保留；`--marker-size` 指定冲突分隔符重复字符个数（默认 7） | `--union` 输出 `OURS-V` 紧跟 `THEIRS-V` 无标记且 `rc=0`；`--marker-size=5` 精确输出 5 个 `<`、`=`、`>` 字符的标记行 |
| `-q` / `--quiet` | 抑制非必要的提示信息，但**不会抑制冲突标记输出本身** | 冲突时加 `-q` 仍输出完整 `<<<<<<< ... ======= ... >>>>>>>` 标记到 stdout 且 `rc=1`（true） |

## 实战场景：在 CI 批量同步多分支配置文件时预演三方合并并统计冲突数

很多仓库维护多环境配置（如 `base.yaml` 模板与几十个客户环境的覆盖版本）：主干更新了模板里的通用段落，需要把每个客户分支的本地定制合并回去。如果直接用 `git merge` 切几十个分支操作又慢又容易把工作区弄脏，可以用 `git show <base_commit>:config.ini`、`git show <branch>:config.ini` 导出三个临时文件，用 `git merge-file -p` 在纯临时目录做无仓库污染的三方合并。配合退出码等于冲突个数的特性，脚本可以直接统计「哪些环境配置 0 冲突可自动合并提交、哪些环境有几处冲突需要派工单给负责人」——退出码为 `0` 的直接写入结果文件进入自动 PR 流程，`1~127` 的单独归档冲突文件送审，`255` 的说明文件读取出错或含二进制内容（比如有人把 `.png` 或加密密钥二进制文件误放进配置合并任务）要报警终止而不是误当成「有 255 处冲突」继续。

注意「退出码等于冲突块数量」的边界：上面测试用的是少量冲突块（1 和 2），脚本里判断「有冲突」的安全区间建议写 `rc >= 1 && rc < 128`（Git 内部冲突计数若极端情况超过 127 或被截断属罕见异常，而 255 在本机已明确是致命错误码——因此把 `>=128` 一律归为执行异常路径最稳妥，千万别把 `rc == 128` 或 `rc == 255` 当作正常冲突结果去提交！）。另外用 shell 调用时**千万不要在 `set -e` 下裸跑 `git merge-file` 然后写 `$?` 判断**——`set -e` 会在它返回 `1`（有冲突）的瞬间直接终止整个脚本，让后面处理冲突的 `if` 代码根本执行不到！要么在调用前 `set +e`、取完 `$?` 再 `set -e`，要么像 `coreCode` 里那样放在 `if git merge-file ...; then ... else rc=$?; fi` 或函数里捕获。

标签 `-L` 在可读性上也很重要：默认冲突标记里写的是临时文件名（如 `<<<<<<< tmp7f3a.ours`），人工解冲突的人完全看不出哪边是自己的分支哪边是上游。用 `-L '当前分支: release/1.2' -L '共同祖先: v1.1.0' -L '合并来源: main'` 传清晰业务标签（再配 `--diff3` 让祖先段也显示出来），冲突块里就能同时看到双方修改内容和共同祖先原文，解冲突准确率高很多。最后提醒：虽然 `git merge-file` 处理的是文件行合并，但**含 NUL（`0x00`）字节的文件会被 Git 判为二进制文件直接拒绝合并**（本机实测报 `Cannot merge binary files` 退出 `255`）——不要把 UTF-16 文本（字符间大量夹 `0x00` 字节）直接喂给它，UTF-16 文件先转 UTF-8 再合并！

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'mf_lab'
BASE.mkdir(parents=True)
ENV = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg')}

def mf(args):
    r = subprocess.run(['git', 'merge-file', *args], cwd=str(BASE), env=ENV, capture_output=True)
    return r.returncode, r.stdout, r.stderr

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

(BASE / 'base.txt').write_bytes(b'line1\nline2\nline3\n')
(BASE / 'ours.txt').write_bytes(b'OUR-HEAD\nline2\nline3\n')
(BASE / 'theirs.txt').write_bytes(b'line1\nline2\nTHEIRS-END\n')
(BASE / 'ours_c.txt').write_bytes(b'line1\nOURS-V\nline3\n')
(BASE / 'theirs_c.txt').write_bytes(b'line1\nTHEIRS-V\nline3\n')

rc, out_b, err_b = mf(['-p', 'ours.txt', 'base.txt', 'theirs.txt'])
out('clean_non_overlapping_merge_rc0_exact_bytes_and_no_stderr_bool',
    rc == 0 and out_b == b'OUR-HEAD\nline2\nTHEIRS-END\n' and err_b == b'')

rc2, out2, _ = mf(['-p', 'ours_c.txt', 'base.txt', 'theirs_c.txt'])
out('single_conflict_rc1_and_default_filename_labels_markers_exact_bool',
    rc2 == 1 and out2 == b'line1\n<<<<<<< ours_c.txt\nOURS-V\n=======\nTHEIRS-V\n>>>>>>> theirs_c.txt\nline3\n')

rc3, out3, _ = mf(['-p', '-L', 'LOCAL-BR', '-L', 'BASE-TAG', '-L', 'REMOTE-BR', 'ours_c.txt', 'base.txt', 'theirs_c.txt'])
out('custom_three_L_labels_replace_conflict_markers_and_middle_label_hidden_in_default_style_bool',
    rc3 == 1 and out3 == b'line1\n<<<<<<< LOCAL-BR\nOURS-V\n=======\nTHEIRS-V\n>>>>>>> REMOTE-BR\nline3\n')

rc4, out4, _ = mf(['-p', '--diff3', '-L', 'OURS', '-L', 'BASE', '-L', 'THEIRS', 'ours_c.txt', 'base.txt', 'theirs_c.txt'])
out('diff3_style_includes_base_ancestor_section_with_middle_label_and_pipes_marker_bool',
    rc4 == 1 and out4 == b'line1\n<<<<<<< OURS\nOURS-V\n||||||| BASE\nline2\n=======\nTHEIRS-V\n>>>>>>> THEIRS\nline3\n')

(BASE / 'b2.txt').write_bytes(b'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\n')
(BASE / 'o2.txt').write_bytes(b'a\nO-B\nc\nd\ne\nf\ng\nO-H\ni\nj\nk\n')
(BASE / 't2.txt').write_bytes(b'a\nT-B\nc\nd\ne\nf\ng\nT-H\ni\nj\nk\n')
rc5, out5, _ = mf(['-p', 'o2.txt', 'b2.txt', 't2.txt'])
out('two_independent_conflict_hunks_return_exit_code_equal_to_conflict_count_2_bool',
    rc5 == 2 and out5.count(b'<<<<<<<') == 2)

(BASE / 'cur.txt').write_bytes(b'line1\nOURS-V\nline3\n')
rc6, out6, _ = mf(['cur.txt', 'base.txt', 'theirs_c.txt'])
cur_after = (BASE / 'cur.txt').read_bytes()
out('without_dash_p_merges_in_place_into_first_file_with_empty_stdout_and_rc1_bool',
    rc6 == 1 and out6 == b'' and cur_after == b'line1\n<<<<<<< cur.txt\nOURS-V\n=======\nTHEIRS-V\n>>>>>>> theirs_c.txt\nline3\n')

rc7, out7, _ = mf(['-p', '--union', 'ours_c.txt', 'base.txt', 'theirs_c.txt'])
out('union_conflict_style_keeps_both_sides_without_markers_and_returns_rc0_bool',
    rc7 == 0 and out7 == b'line1\nOURS-V\nTHEIRS-V\nline3\n')

rc8, out8, _ = mf(['-p', '--zdiff3', '-L', 'O', '-L', 'B', '-L', 'T', 'ours_c.txt', 'base.txt', 'theirs_c.txt'])
out('zdiff3_option_also_outputs_ancestor_block_with_base_label_bool',
    rc8 == 1 and b'||||||| B\nline2\n' in out8 and out8.startswith(b'line1\n<<<<<<< O\n'))

rc9, out9, _ = mf(['-p', '--marker-size=5', 'ours_c.txt', 'base.txt', 'theirs_c.txt'])
out('marker_size_5_uses_exactly_5_chars_for_conflict_delimiters_bool',
    rc9 == 1 and out9 == b'line1\n<<<<< ours_c.txt\nOURS-V\n=====\nTHEIRS-V\n>>>>> theirs_c.txt\nline3\n')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
clean_non_overlapping_merge_rc0_exact_bytes_and_no_stderr_bool=true
single_conflict_rc1_and_default_filename_labels_markers_exact_bool=true
custom_three_L_labels_replace_conflict_markers_and_middle_label_hidden_in_default_style_bool=true
diff3_style_includes_base_ancestor_section_with_middle_label_and_pipes_marker_bool=true
two_independent_conflict_hunks_return_exit_code_equal_to_conflict_count_2_bool=true
without_dash_p_merges_in_place_into_first_file_with_empty_stdout_and_rc1_bool=true
union_conflict_style_keeps_both_sides_without_markers_and_returns_rc0_bool=true
zdiff3_option_also_outputs_ancestor_block_with_base_label_bool=true
marker_size_5_uses_exactly_5_chars_for_conflict_delimiters_bool=true
```

![git merge-file 三方文件合并实测：退出码即冲突数、-L 标签与 diff3/union 样式、-c 管道误用及二进制退出码 255 终端实测输出截图](/images/git-merge-file-threeway-output.png)

基础脚本 9 行全部为 `true`，所有期望结果都与原始字节 `bytes` 精确比对（同时核对退出码与 stderr）。前四行验证标准合并输出与标签：`clean_non_overlapping_merge_rc0_exact_bytes_and_no_stderr_bool=true` 验证 `ours.txt` 改第 1 行、`theirs.txt` 改第 3 行无重叠时精确合并出 `b'OUR-HEAD\nline2\nTHEIRS-END\n'` 且 `rc = 0`；`single_conflict_rc1_and_default_filename_labels_markers_exact_bool=true` 确认单冲突 `rc = 1` 且冲突标签默认是输入文件名 `ours_c.txt` / `theirs_c.txt`；`custom_three_L_labels_replace_conflict_markers_and_middle_label_hidden_in_default_style_bool=true` 验证 3 个 `-L` 生效后两侧标签换成 `LOCAL-BR` 和 `REMOTE-BR`、中间的 `BASE-TAG` 不出现在默认样式里；`diff3_style_includes_base_ancestor_section_with_middle_label_and_pipes_marker_bool=true` 精确断言加 `--diff3` 后输出含 `||||||| BASE` 和祖先行 `line2` 的完整三段对比块。

冲突计数与原地写入三行：`two_independent_conflict_hunks_return_exit_code_equal_to_conflict_count_2_bool=true` 构造相隔较远的两处冲突（第 2 行和第 8 行分别改不同值），确认 `rc` 精确等于 `2` 且输出里 `<<<<<<<` 出现次数也是 `2`；`without_dash_p_merges_in_place_into_first_file_with_empty_stdout_and_rc1_bool=true` 确认不带 `-p` 时 `rc = 1`、stdout 为空 `b''`、第一个文件 `cur.txt` 磁盘内容被原地改写且冲突首标签用的是 `cur.txt`。

三种样式与标记宽度三行收尾：`union_conflict_style_keeps_both_sides_without_markers_and_returns_rc0_bool=true` 验证 `--union` 输出为双方修改行上下并列（无冲突标记）且退出码为 `0`；`zdiff3_option_also_outputs_ancestor_block_with_base_label_bool=true` 验证 `--zdiff3` 同样输出祖先块且首行正常以 `line1` 和 `<<<<<<< O` 开头；`marker_size_5_uses_exactly_5_chars_for_conflict_delimiters_bool=true` 精确断言 `--marker-size=5` 时三行标记分别为 `<<<<< `（5 个尖括号）、`=====`（5 个等号）和 `>>>>> `（5 个大于号）。

## 常见报错与排查对照

用脚本调用 `git merge-file` 时，最常见的失败模式是 `set -e` 误中断、原地覆盖错文件和退出码区间判断错误，对照下表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本里写了 `set -e`，一遇到冲突（rc=1）整个 shell 脚本直接退出 | Git merge-file 把「有冲突」以非零退出码返回；在 `set -e` 模式下未被 if 条件或逻辑或运算符 捕获的非零退出会立即终止 shell | 把命令放在 `if git merge-file ...; then ... else rc=$? ... fi` 中，或调用前 `set +e`、记录 `$?` 后 `set -e` |
| 合并完成后第一个文件被改了但终端什么也没打印，以为命令没生效 | 默认不加 `-p` 时就是**原地覆盖第一个参数文件**且 stdout 为空（设计如此，不是没执行） | 加 `-p` 输出到 stdout（配合 `> out.tmp` 写临时文件）；或原地模式前先备份第一个文件 |
| 参数顺序写错把 base 祖先文件当第一个文件传，结果 base 文件被覆盖成合并结果 | 三个位置参数含义固定是 `current base other`——第一个参数既是「我方当前版本」又是「原地输出目标」 | 牢记顺序是「当前、祖先、对方」；不确定时用 `-p` 先预览 stdout 再决定写回哪个文件 |
| 用 `if [ $? -ne 0 ]` 判断合并失败，把正常含 2 处冲突的结果当成垃圾丢弃或把 255 错误当成冲突提交 | 退出码 `1..N` 是正常完成的冲突结果，而 `255`（本机实测二进制/缺文件）才是执行失败 | 分三档处理：`0` 干净采用、`1` 至 `127` 有冲突保留人工处理、`>=128`（特别是 `255`）报执行错误 |
| 合并 UTF-16 编码的配置文件直接报 `Cannot merge binary files` 退出码 255 | UTF-16LE 文本每隔一个字节就是 `0x00`，Git 内容探测把它识别成二进制文件拒绝文本行合并 | 先用编码转换把 UTF-16 转为 UTF-8（注意换行风格）再执行 `git merge-file`；图片/压缩包等真二进制不要用文本三方合并 |
| 想在 shell 里把参数简写成 `-c` 或合并标签只传一个 `-L` 导致标签串位 | `-L` 必须按顺序提供 3 次（current、base、other）；少传或顺序错位会让标记标签对不上 | 明确写全三个 `-L`：`-L ours_label -L base_label -L theirs_label`；若同时要 diff3 祖先标签务必三个都写 |

## 进阶实测：同改一致与单边修改自动合并、-q 行为、二进制 NUL 与缺文件退出码 255

进阶脚本把自动合并收敛规则和错误边界压测了一遍：双方改成相同内容的自动去冲突合并、一方未改时直接采用对方版本、`--diff3` 默认文件名标签布局、`-q` 是否抑制冲突文本、含 NUL 字节的二进制输入与不存在输入文件的精确退出码及 stderr 字节文本，以及三文件完全相同输入的恒等输出。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'mf_adv_lab'
BASE.mkdir(parents=True)
ENV = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg')}

def mf(args):
    r = subprocess.run(['git', 'merge-file', *args], cwd=str(BASE), env=ENV, capture_output=True)
    return r.returncode, r.stdout, r.stderr

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

(BASE / 'base.txt').write_bytes(b'line1\nline2\nline3\n')
(BASE / 'ours_same.txt').write_bytes(b'line1\nSAME-V\nline3\n')
(BASE / 'theirs_same.txt').write_bytes(b'line1\nSAME-V\nline3\n')
(BASE / 'theirs_m.txt').write_bytes(b'line1\nTHEIRS-M\nline3\n')
(BASE / 'ours_c.txt').write_bytes(b'line1\nOURS-V\nline3\n')

rc1, o1, e1 = mf(['-p', 'ours_same.txt', 'base.txt', 'theirs_same.txt'])
out('identical_edit_on_both_sides_auto_merges_clean_rc0_without_markers_bool',
    rc1 == 0 and o1 == b'line1\nSAME-V\nline3\n' and e1 == b'')

rc2, o2, _ = mf(['-p', 'base.txt', 'base.txt', 'theirs_m.txt'])
out('ours_equals_base_only_theirs_changed_takes_theirs_verbatim_bool',
    rc2 == 0 and o2 == b'line1\nTHEIRS-M\nline3\n')

rc3, o3, _ = mf(['-p', '--diff3', 'ours_same.txt', 'base.txt', 'theirs_m.txt'])
out('diff3_without_custom_L_labels_uses_filenames_for_all_three_markers_bool',
    rc3 == 1 and o3 == b'line1\n<<<<<<< ours_same.txt\nSAME-V\n||||||| base.txt\nline2\n=======\nTHEIRS-M\n>>>>>>> theirs_m.txt\nline3\n')

rc4, o4, _ = mf(['-p', '-q', 'ours_c.txt', 'base.txt', 'theirs_m.txt'])
out('quiet_q_still_writes_full_conflict_markers_to_stdout_bool',
    rc4 == 1 and o4 == b'line1\n<<<<<<< ours_c.txt\nOURS-V\n=======\nTHEIRS-M\n>>>>>>> theirs_m.txt\nline3\n')

(BASE / 'bin1').write_bytes(b'a\x00b\n')
(BASE / 'bin2').write_bytes(b'a\x00c\n')
(BASE / 'bin3').write_bytes(b'a\x00d\n')
rc5, o5, e5 = mf(['-p', 'bin1', 'bin2', 'bin3'])
out('binary_file_containing_NUL_refused_rc255_no_stdout_exact_stderr_bool',
    rc5 == 255 and o5 == b'' and e5 == b'error: Cannot merge binary files: bin1\n')

rc6, o6, e6 = mf(['-p', 'no1', 'no2', 'no3'])
out('missing_input_file_fails_rc255_exact_stat_error_stderr_bool',
    rc6 == 255 and o6 == b'' and e6 == b'error: Could not stat no1: No such file or directory\n')

rc7, o7, _ = mf(['-p', 'base.txt', 'base.txt', 'base.txt'])
out('all_three_inputs_identical_returns_base_verbatim_rc0_bool',
    rc7 == 0 and o7 == b'line1\nline2\nline3\n')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
identical_edit_on_both_sides_auto_merges_clean_rc0_without_markers_bool=true
ours_equals_base_only_theirs_changed_takes_theirs_verbatim_bool=true
diff3_without_custom_L_labels_uses_filenames_for_all_three_markers_bool=true
quiet_q_still_writes_full_conflict_markers_to_stdout_bool=true
binary_file_containing_NUL_refused_rc255_no_stdout_exact_stderr_bool=true
missing_input_file_fails_rc255_exact_stat_error_stderr_bool=true
all_three_inputs_identical_returns_base_verbatim_rc0_bool=true
```

自动合并收敛规则前三行（含 `diff3`）验证无误：`identical_edit_on_both_sides_auto_merges_clean_rc0_without_markers_bool=true` 证明双方都把第 2 行改成 `'SAME-V'` 时 Git 识别为同一修改而非冲突，精确输出 `b'line1\nSAME-V\nline3\n'` 且 `rc = 0`、stderr 为空；`ours_equals_base_only_theirs_changed_takes_theirs_verbatim_bool=true` 确认第一个参数文件与祖先完全一致时，结果精确等于对方文件内容（`b'line1\nTHEIRS-M\nline3\n'`，`rc = 0`）——因为相对祖先只有一方发生了有效变更。`diff3_without_custom_L_labels_uses_filenames_for_all_three_markers_bool=true` 精确给出不传 `-L` 时 `--diff3` 的字节布局：首标记 `<<<<<<< ours_same.txt`、祖先标记 `||||||| base.txt`（第 2 个标签自动用 `base.txt` 文件名）、结束标记 `>>>>>>> theirs_m.txt`，三个位置各自用对应参数文件的文件名。

`-q` 与二进制/缺文件三行是本批最硬核的边界结论：`quiet_q_still_writes_full_conflict_markers_to_stdout_bool=true` 验证加 `-q` 后冲突输出依然完整包含 `<<<<<<<`、`=======`、`>>>>>>>` 标记和双方内容、`rc` 仍为 `1`——`-q` 绝不是「只告诉我有没有冲突、别给我内容」，只想静默判断干净程度用不带 `-p` 的临时副本或检查 `-p` 输出重定向到临时文件即可。`binary_file_containing_NUL_refused_rc255_no_stdout_exact_stderr_bool=true` 精确断言了含 NUL 字节文件输入时 `rc = 255`、stdout 为 `b''`、stderr 精确为 `b'error: Cannot merge binary files: bin1\n'`（只报告首个触发的文件名，末尾带换行符）；`missing_input_file_fails_rc255_exact_stat_error_stderr_bool=true` 同样精确给出不存在文件时 `rc = 255`、stdout 空、stderr 精确为 `b'error: Could not stat no1: No such file or directory\n'`。最后 `all_three_inputs_identical_returns_base_verbatim_rc0_bool=true` 确认三文件全同输入原样恒等输出。

补充一个工程理解：为什么文件不存在这种「参数错误」退出码是 `255` 而不是 `1` 或 `128`？因为 `git merge-file` 内部在调用 `die()` 或系统调用失败退出路径上使用 `exit(-1)`，在无符号 8 位退出码语义下 `-1 & 0xFF` 就是 `255`（Windows 进程退出码也是 255）。所以你在任何跨语言封装里看到 `merge-file` 返回 `255`（或某些语言表示为 `-1` 的底层原始值，如 Python 直接 subprocess 在 Windows 返回 `255`），统一按「合并未能完成」处理，先检查 stderr 里的具体原因（`Cannot merge binary files` 还是 `Could not stat`），修掉输入问题再重跑。

## 注意事项与适用边界

- `git merge-file` 参数顺序固定为 `current base other`，**不加 `-p` 会原地覆盖第一个文件且 stdout 为空**；脚本使用务必优先加 `-p` 输出到临时文件检查。
- 退出码 `0` 是干净合并、`1~N` 是冲突块个数（实测 2 处冲突 `rc=2`），而二进制 NUL 文件或缺文件返回 `255`——按 `0`、`1..127`、`>=128` 三档分支处理，不要在 `set -e` 下裸跑不捕获。
- 默认冲突样式不显示第 2 个 `-L` 祖先标签，需加 `--diff3` 或 `--zdiff3` 才输出连续 7 个竖线字符的祖先分隔标记 祖先块；`-L` 按顺序传 3 次对应三方标签。
- 含 `0x00` 的文件（包括未转码的 UTF-16 文本！）会被判为二进制拒绝合并（退出码 255）；`--union` 保留双方行且无标记、本机实测退出码为 `0`，自动合并后仍需业务语义复核。

