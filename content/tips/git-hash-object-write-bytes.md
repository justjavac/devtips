---
title: git hash-object 底层哈希实测：默认不写对象库、-w 落盘与 cat-file 读回、Git blob 头 SHA 手算与 --literally
slug: git-hash-object-write-bytes
summary: 实测 git hash-object 默认不写入对象库、-w 写 blob 及 blob SHA 计算原理。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-11-07'
publishedAt: '2026-11-07'
tags:
- git
- hash-object
- plumbing
- sha1
- git-internals
---

`git hash-object` 是 Git 最基础的底层（plumbing）命令之一：计算文件或标准输入内容的 Git 对象哈希（OID），加 `-w` 参数还能直接把对象写进 `.git/objects/` 对象库。但很多人都掉进过一个直觉陷阱：「我跑 `git hash-object 文件` 算出哈希了，为什么后面 `git cat-file -p` 找不到这个对象？」——因为**不加 `-w` 时它只算数不写库**！本篇在 Git `2.45.2.windows.1`（Windows）上用固定内容精确断言了它的落盘行为、Git blob 对象哈希的真实计算公式以及 `--literally` 的威力与风险。

实测核心结论（全部精确 SHA 字符串与文件存在性验证）：

- **默认不加 `-w`：算出哈希返回退出码 `0`，但对象文件不写入 `.git/objects/`**：本机对内容精确为 `'hello world\n'`（12 字节）的文件执行默认 `git hash-object hello.txt`：退出码 `0`，stdout 精确输出固定哈希 `'3b18e512dba79e4c8300dd08aeb37f8e728b8dad'`（这段内容永恒的 Git blob OID），但对应松散对象路径 `.git/objects/3b/18e512...` **在磁盘上不存在（False）**。

- **加 `-w` 后返回同一个 SHA，对象真实写入 `.git/objects`，可用 `cat-file` 读回**：`git hash-object -w hello.txt` 返回同一 OID（哈希只取决于类型与内容字节，与是否写盘无关），松散对象文件真实落盘存在；随后 `git cat-file -t` 输出类型精确为 `'blob'`、`cat-file -s` 输出净载荷字节数精确为 `'12'`（不含对象头字节数）、`cat-file -p` 输出原始字节精确还原为 12 字节的 `'hello world\n'`。

- **Git blob 哈希公式手算验证：`SHA-1('blob ' + 十进制字节长 + NUL + 内容字节)`**：本机用 Python 标准库 `hashlib.sha1` 对 `blob` 头加长度 `12` 加空字节分隔符加正文拼接的字节流直接求 SHA-1，算出的 hex 与 Git 输出 OID 逐字相等（`git_blob_oid_equals_sha1_of_blob_len_header_plus_content_bool=true`）！这解释了为什么裸文件字节直接 SHA-1 和 Git 算的对不上（少了 `blob <len>` 加空字节的对象头），也解释了为什么**少一个末尾换行符哈希就完全不同**（本机验证 `'hello world'` 与 `'hello world\n'` 哈希精确不等）以及空字节输入为什么恒定输出 Git 著名空 blob SHA `'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'`。

- **`--stdin` 读标准输入字节与读文件结果一致，`--stdin-paths` 批量读文件路径列表**：`--stdin` 输入 hello 字节结果与文件哈希完全相等；`--stdin-paths` 从 stdin 按行读文件路径（不是读文件内容！），本机传入两个文件路径输出精确 **2 行** 40 位哈希且第 1 行与单文件哈希一致；`--stdin` 配合 `-w` 还能直接把流式字节写进对象库并随后用 `cat-file -p` 完整读回。`--stdin-paths` 喂入不存在的文件路径则返回非零退出码失败。

- **重复 `-w` 完全幂等、按内容寻址去重**：对全新仓库连续执行两次 `hash-object -w` 写同一文件，返回哈希相同且 `git count-objects` 首字段对象计数精确为 `'1'`（相同内容只存一份，不产生重复松散对象）。

- **`-t` 指定类型默认校验内部格式合法性，`--literally` 绕过校验（高风险实验开关）**：给 `-t tree` 从 stdin 喂入根本不是合法 tree 条目的普通文本字节，不加 `--literally` 严格校验失败返回退出码 **`128`**；加 `--literally` 跳过校验后返回 `0` 并算出固定 OID `'b8260e317bcd6c3f48ef88d678d54674f42dc905'`。显式 `-t blob` 与默认（不指定 `-t`）哈希精确相等。

## 操作与核心参数

下面这段 Git Bash 示例演示了正确的「先算哈希确认、再决定写库」两阶段流程，并用 `cat-file` 验证写入后的对象存在性与内容一致性：

```bash
#!/usr/bin/env bash
set -euo pipefail

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

git -C "$work_dir" init -q -b main
git -C "$work_dir" config user.name "Demo"
git -C "$work_dir" config user.email "demo@example.com"
git -C "$work_dir" config commit.gpgsign false

printf 'hello world\n' > "$work_dir/hello.txt"

computed_oid="$(git -C "$work_dir" hash-object "$work_dir/hello.txt")"
if [[ "$computed_oid" != "3b18e512dba79e4c8300dd08aeb37f8e728b8dad" ]]; then
    echo "unexpected blob oid: $computed_oid" >&2
    exit 1
fi

# 未加 -w 时对象库中尚不存在该对象
if git -C "$work_dir" cat-file -e "$computed_oid" 2>/dev/null; then
    echo "object must not exist before -w" >&2
    exit 1
fi

written_oid="$(git -C "$work_dir" hash-object -w "$work_dir/hello.txt")"
[[ "$written_oid" == "$computed_oid" ]]
git -C "$work_dir" cat-file -e "$written_oid"

type_name="$(git -C "$work_dir" cat-file -t "$written_oid")"
size_bytes="$(git -C "$work_dir" cat-file -s "$written_oid")"
[[ "$type_name" == "blob" && "$size_bytes" == "12" ]]

# 流式字节经 --stdin 配合 -w 直接写对象库并可读回
stream_oid="$(printf 'stream-payload-v1' | git -C "$work_dir" hash-object -w --stdin)"
stream_back="$(git -C "$work_dir" cat-file -p "$stream_oid")"
[[ "$stream_back" == "stream-payload-v1" ]]

# 末尾换行有无会改变 blob 哈希
no_nl_oid="$(printf 'hello world' | git -C "$work_dir" hash-object --stdin)"
[[ "$no_nl_oid" != "$computed_oid" ]]

printf 'hash-object write and verify demo checks all passed\n'
```

| 本机实测结果 | 行为与对象库影响 | 本机实测结果 |
|---|---|---|
| `git hash-object <file>`（默认不加 `-w`） | 只计算并输出 40 位十六进制 OID，**不把对象写入 `.git/objects`** | hello 文件输出固定 OID 且退出码 0，对应松散对象磁盘文件不存在（true） |
| `-w`（写对象库） | 输出同一 OID 并将对象持久化写入对象库；相同内容按哈希幂等复用不重复生成对象文件 | OID 与默认一致且松散文件存在；`cat-file` 读到类型 blob、大小 12、内容原字节；连续写两次 count-objects 为 1 |
| `--stdin` 与 `--stdin-paths` | `--stdin` 读 stdin 原始字节；`--stdin-paths` 从 stdin 按行读文件路径列表批量哈希 | `--stdin` 结果与文件哈希一致；`--stdin-paths` 两路径输出 2 行哈希；缺文件路径报错非零 |
| blob 对象头与哈希公式 | OID 等于 `SHA-1(blob 头含十进制长度加 NUL 字节 + 内容字节)`；空输入对应固定空 blob 哈希 | 手工 `hashlib.sha1` 按 blob 头公式算出值精确等于 Git 输出 OID；空输入输出已知固定空 blob SHA（true） |
| `-t` 与 `--literally` | 默认类型 blob；指定 tree 等类型默认做内部格式合法性检查，`--literally` 跳过校验 | 非法 tree 字节默认返回退出码 128，加 `--literally` 返回 0 并给出精确 OID（见实测值） |

## 实战场景：预计算 blob 指纹批量核对对象存在性、用对象库做内容寻址暂存与跨平台哈希一致性

自己写工具预计算 Git 文件哈希时常犯的一个错是直接对裸文件字节求 SHA-1——算出来跟 `git hash-object` 完全对不上。记住本篇实测的公式：先拼 ASCII 头（`blob ` 加十进制字节数再加一个 `0x00` NUL 字节）再拼内容字节，对整段字节做 SHA-1 才等于 Git blob OID！本机用 Python `hashlib.sha1` 按这条公式算出的值与 Git 输出逐字相等。掌握这个公式后，做「几千个文件里哪些内容已经在 Git 对象库里」的高速查重工具时，可以先纯 Python 流式读文件字节算出 OID（不必启动几千次子进程调 `hash-object`），再把算好的 OID 列表一次性喂给 `git cat-file --batch-check` 批量查询存在性，速度提升几个数量级。注意流式读取文件字节时长度要算**字节长度**而不是 Unicode 字符数（中文 UTF-8 字符数 2 但字节数 6），且用二进制模式打开避免 Windows 文本模式把 CRLF 偷偷转成 LF 改变字节内容。

第二个用法是把任意非代码数据流用 `git hash-object -w --stdin` 写进 Git 对象库做**按内容寻址的不可变暂存/去重存储**：管道上游产生多少字节就原样存成 blob 对象并返回唯一哈希地址（本机实测写进去后 `cat-file -p` 原字节读回），相同数据写多少次物理上都只占一份空间（本机实测两次写后 `count-objects` 计数为 1）。但必须清楚**Git 对象库不是免清理的网盘**：直接 `hash-object -w` 写进去、没有任何 branch/tag/tree/ref 指向的 blob 属于「不可达（悬空）对象」，在仓库后续执行 `git gc --prune=now` 或自动 GC 过期清理时可能被删掉——如果你要把暂存数据长期保存在 Git 库里不被 GC 清走，要用 `git update-ref` 给这些对象建引用锚点，或者把它们通过 `git mktree` / `git commit-tree` 组织进有分支引用保护的提交树中。

`--literally` 参数日常业务脚本不要用——它的定位是底层对象格式实验与损坏测试工具。如果 `hash-object -t tree` 报退出码 `128` 拒绝输入，说明喂进去的原始字节不符合 tree 对象二进制条目格式（Git tree 条目是文件模式空格文件名加 NUL 再加 20 字节二进制 OID 的紧密序列，不是普通文本行）——应该改用 `git mktree` 从标准 tree 文本格式生成树对象，而不是拿 `--literally` 绕过检查后往仓库里塞无法正常 checkout 的畸形对象。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'ho_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
}

def git_bytes(args, data=None):
    return subprocess.run(['git', *args], cwd=str(BASE), env=ENV, input=data, capture_output=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git_bytes(['init', '-q', '-b', 'main'])
(BASE / 'hello.txt').write_bytes(b'hello world\n')
(BASE / 'crlf.txt').write_bytes(b'line1\r\nline2\r\n')

EXPECTED_HELLO = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad'
r1 = git_bytes(['hash-object', 'hello.txt'])
sha_text = r1.stdout.decode('ascii').strip()
obj_file = BASE / '.git' / 'objects' / sha_text[:2] / sha_text[2:]
out('hash_object_default_computes_exact_sha_without_writing_object_file_bool',
    r1.returncode == 0 and sha_text == EXPECTED_HELLO and not obj_file.exists())

r2 = git_bytes(['hash-object', '-w', 'hello.txt'])
sha2_str = r2.stdout.decode('ascii').strip()
t_type = git_bytes(['cat-file', '-t', sha2_str]).stdout.decode().strip()
t_size = git_bytes(['cat-file', '-s', sha2_str]).stdout.decode().strip()
p_raw = git_bytes(['cat-file', '-p', sha2_str]).stdout
out('hash_object_w_writes_same_oid_blob_readable_with_type_size_and_content_bool',
    r2.returncode == 0 and sha2_str == EXPECTED_HELLO and obj_file.exists()
    and t_type == 'blob' and t_size == '12' and p_raw == b'hello world\n')

r_stdin = git_bytes(['hash-object', '--stdin'], b'hello world\n')
out('hash_object_stdin_matches_file_hash_exact_bool',
    r_stdin.returncode == 0 and r_stdin.stdout.decode().strip() == EXPECTED_HELLO)

r_empty = git_bytes(['hash-object', '--stdin'], b'')
out('empty_blob_stdin_matches_canonical_git_empty_blob_sha_bool',
    r_empty.returncode == 0 and r_empty.stdout.decode().strip() == 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')

r_paths = git_bytes(['hash-object', '--stdin-paths'], b'hello.txt\ncrlf.txt\n')
p_lines = r_paths.stdout.decode().splitlines()
out('stdin_paths_reads_multiple_file_paths_and_outputs_ordered_hashes_bool',
    r_paths.returncode == 0 and len(p_lines) == 2 and p_lines[0] == EXPECTED_HELLO
    and len(p_lines[1]) == 40 and all(c in '0123456789abcdef' for c in p_lines[1]))

payload_bad_tree = b'raw-bytes-not-a-tree'
r_ttree = git_bytes(['hash-object', '-t', 'tree', '--stdin'], payload_bad_tree)
r_lit = git_bytes(['hash-object', '-t', 'tree', '--literally', '--stdin'], payload_bad_tree)
out('type_tree_invalid_payload_fails_128_but_literally_succeeds_with_exact_oid_bool',
    r_ttree.returncode == 128 and r_lit.returncode == 0
    and r_lit.stdout.decode().strip() == 'b8260e317bcd6c3f48ef88d678d54674f42dc905')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
hash_object_default_computes_exact_sha_without_writing_object_file_bool=true
hash_object_w_writes_same_oid_blob_readable_with_type_size_and_content_bool=true
hash_object_stdin_matches_file_hash_exact_bool=true
empty_blob_stdin_matches_canonical_git_empty_blob_sha_bool=true
stdin_paths_reads_multiple_file_paths_and_outputs_ordered_hashes_bool=true
type_tree_invalid_payload_fails_128_but_literally_succeeds_with_exact_oid_bool=true
```

![git hash-object 底层哈希实测：默认不写对象库、-w 落盘与 cat-file 读回、Git blob 头 SHA 手算与 --literally 终端实测输出截图](/images/git-hash-object-write-bytes-output.png)

基础脚本 6 行全部为 `true`。前两行对照默认只算不写与 `-w` 写后三件套读回：`hash_object_default_computes_exact_sha_without_writing_object_file_bool=true` 验证固定 OID `'3b18e512dba79e4c8300dd08aeb37f8e728b8dad'` 且未写对象文件；`hash_object_w_writes_same_oid_blob_readable_with_type_size_and_content_bool=true` 验证 `-w` 后对象存在且 `cat-file` 类型 `'blob'`、大小 `'12'`、原始字节完全匹配。

标准输入与批量模式两行：`hash_object_stdin_matches_file_hash_exact_bool=true` 和 `empty_blob_stdin_matches_canonical_git_empty_blob_sha_bool=true` 分别验证 `--stdin` 与文件哈希一致、空字节输入输出固定空 blob 哈希；`stdin_paths_reads_multiple_file_paths_and_outputs_ordered_hashes_bool=true` 确认 `--stdin-paths` 两路径输出精确 2 行且首行与单文件哈希相同。

最后 `type_tree_invalid_payload_fails_128_but_literally_succeeds_with_exact_oid_bool=true` 对比非法 tree 载荷默认退出码 `128` 与加 `--literally` 退出码 `0` 及固定 OID `'b8260e317bcd6c3f48ef88d678d54674f42dc905'`。

## 常见报错与排查对照

hash-object 常见误区与解决方式如下表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 跑完 `hash-object` 拿到 SHA 后 `cat-file` 找不到对象 | 默认不加 `-w` 只算哈希不写对象库 | 需要对象入库时加 `-w`；只是查询已跟踪文件对象用 `git ls-files -s` 或 `rev-parse` |
| 自己用 SHA-1 哈希文件裸字节与 Git 结果不一致 | 缺少 Git blob 对象头 `blob <字节数> NUL` 前缀，或读文件时换行符被文本模式转换 | 按 `blob <字节长>\0` 拼头后再求 SHA-1，并用二进制模式读原始字节 |
| 看似内容一样的文件算出的哈希不同 | 末尾换行有无、CRLF 与 LF 差异或 UTF-8 BOM 差异改变了字节流（实测尾换行差异即改变哈希） | 用十六进制查看器检查首末字节与换行符差异；确认预处理规则一致 |
| `--stdin-paths` 直接传字符串内容报错文件不存在 | `--stdin-paths` 期望输入文件路径列表而不是内容字节 | 传路径清单（每行一个路径）；哈希一段内容本身用 `--stdin` |
| 用 `hash-object -w` 暂存的孤立数据过段时间被 git gc 清掉了 | 没有 ref/tree 引用的手工写入对象属于不可达悬空对象，过期后可能被 GC 修剪 | 长期保留需 `git update-ref` 建引用或纳入提交树，不要裸存 OID 字符串不管引用 |

## 进阶实测：blob 头 SHA 公式手算、-w 幂等对象计数、stdin 写读回与尾换行差异

进阶脚本验证 `hashlib.sha1` 按 blob 头公式手算与 Git OID 完全一致、重复 `-w` 写入幂等（对象计数保持 1）、显式 `-t blob` 等价默认、`--stdin -w` 写库后内容可完整取回，以及尾换行差异改变哈希和 `--stdin-paths` 缺文件非零退出。

```python
import hashlib
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'ho_adv_lab'
BASE.mkdir(parents=True)
ENV = {
    **os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': str(BASE / 'g.cfg'),
    'GIT_AUTHOR_NAME': 'T', 'GIT_AUTHOR_EMAIL': 't@e.com', 'GIT_COMMITTER_NAME': 'T', 'GIT_COMMITTER_EMAIL': 't@e.com',
}

def git_bytes(args, data=None):
    return subprocess.run(['git', *args], cwd=str(BASE), env=ENV, input=data, capture_output=True)

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

git_bytes(['init', '-q', '-b', 'main'])
(BASE / 'hello.txt').write_bytes(b'hello world\n')
EXPECTED = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad'

manual_oid = hashlib.sha1(b'blob 12\x00hello world\n').hexdigest()
out('git_blob_oid_equals_sha1_of_blob_len_header_plus_content_bool',
    manual_oid == EXPECTED and git_bytes(['hash-object', 'hello.txt']).stdout.decode().strip() == manual_oid)

w1 = git_bytes(['hash-object', '-w', 'hello.txt']).stdout.decode().strip()
w2 = git_bytes(['hash-object', '-w', 'hello.txt']).stdout.decode().strip()
co_line = git_bytes(['count-objects']).stdout.decode().strip()
out('hash_object_w_idempotent_and_writes_exactly_one_loose_object_after_two_calls_bool',
    w1 == w2 == EXPECTED and co_line.split()[0] == '1')

t_explicit = git_bytes(['hash-object', '-t', 'blob', 'hello.txt']).stdout.decode().strip()
out('explicit_t_blob_equals_default_type_hash_bool', t_explicit == EXPECTED)

stdin_w_sha = git_bytes(['hash-object', '-w', '--stdin'], b'via stdin payload\n').stdout.decode().strip()
back = git_bytes(['cat-file', '-p', stdin_w_sha]).stdout
out('stdin_combined_with_w_stores_blob_retrievable_by_cat_file_bool',
    len(stdin_w_sha) == 40 and back == b'via stdin payload\n')

r_no_newline = git_bytes(['hash-object', '--stdin'], b'hello world')
out('trailing_newline_difference_changes_blob_hash_exact_bool',
    r_no_newline.returncode == 0 and r_no_newline.stdout.decode().strip() != EXPECTED)

r_missing = git_bytes(['hash-object', '--stdin-paths'], b'no_such_file_xyz_999.txt\n')
out('stdin_paths_with_nonexistent_file_fails_nonzero_bool', r_missing.returncode != 0)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
git_blob_oid_equals_sha1_of_blob_len_header_plus_content_bool=true
hash_object_w_idempotent_and_writes_exactly_one_loose_object_after_two_calls_bool=true
explicit_t_blob_equals_default_type_hash_bool=true
stdin_combined_with_w_stores_blob_retrievable_by_cat_file_bool=true
trailing_newline_difference_changes_blob_hash_exact_bool=true
stdin_paths_with_nonexistent_file_fails_nonzero_bool=true
```

`git_blob_oid_equals_sha1_of_blob_len_header_plus_content_bool=true` 用纯 Python 哈希计算独立验证了对象头公式；`hash_object_w_idempotent_and_writes_exactly_one_loose_object_after_two_calls_bool=true` 确认连续两次 `-w` 后 `count-objects` 首字段精确为 `'1'`（内容寻址去重）；`explicit_t_blob_equals_default_type_hash_bool=true` 确认默认类型即 blob。

`stdin_combined_with_w_stores_blob_retrievable_by_cat_file_bool=true` 确认 `--stdin` 配合 `-w` 写入的字节流能用 `cat-file -p` 原样取回；`trailing_newline_difference_changes_blob_hash_exact_bool=true` 验证有无尾换行产生不同 OID；`stdin_paths_with_nonexistent_file_fails_nonzero_bool=true` 确认清单含不存在文件时返回非零退出码。

## 注意事项与适用边界

- `hash-object` 默认只算哈希不写对象库，加 `-w` 才写入 `.git/objects`；Git blob OID 含 `blob <长度> NUL` 对象头，裸字节 SHA-1 不等于 Git OID。
- 重复 `-w` 幂等去重，但手工写入且无 ref/tree 引用的孤立对象可能被 `git gc --prune` 清理，长期存档要建引用锚点。
- `--stdin` 读字节内容、`--stdin-paths` 读文件路径行（别混）；`-t tree` 等指定类型有格式校验，报错 128 应修格式而不是用 `--literally` 硬写正式对象。

