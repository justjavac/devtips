---
title: 'git archive：导出不含 .git 目录的干净源码压缩包'
slug: git-archive
summary: 'git archive 按当前提交导出纯净源码包（或指定子目录），不含 .git 与未提交文件。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git', 'git-workflow']
---

要给同事或交付方发一份项目源码压缩包，用 Windows 右键压缩文件夹经常会连 `.git`（几百 MB 历史对象）一起塞进去，甚至混入本地 `.env`、没提交的草稿文件。`git archive` 专门解决这件事：**严格按某个提交树导出干净的文件快照**。

## 常用命令

```bash
# 1. 导出当前 HEAD 为 tar 包
git archive --format=tar HEAD -o source.tar

# 2. 导出为 zip 包（Windows 用户拿到手直接双击解压）
git archive --format=zip HEAD -o source.zip

# 3. 导出指定提交或标签（比如给 v2.1.0 发布版打包）
git archive --format=zip v2.1.0 -o release-v2.1.0.zip

# 4. 只打包仓库里的某个子目录（注意：传的是相对路径，只取那个目录的树）
git archive --format=tar HEAD src docs -o code-docs.tar
```

## 实测记录：导出后检查解压目录里到底有什么

为了验证 `git archive` 的边界，我们在测试仓库里放了一个**已提交**的文件 `app.js`，同时在工作区故意留了一个**未提交**的草稿 `local-note.txt`，然后打包 `HEAD` 并解开查看目录内容。

```bash
git archive --format=tar HEAD -o snapshot.tar
tar -xf snapshot.tar -C unpack && ls -A unpack
```

```text
app.js
# 解压目录仅有上述已提交文件；未提交文件和 .git 均不在包内
```

![git archive：导出不含 .git 目录的干净源码压缩包 终端实测输出截图](/images/git-archive-output.png)

解压后的 `unpack` 目录里只有一行 `app.js`：

- **未提交的 `local-note.txt` 没有被打进去**：`git archive` 严格按你指定的提交树（这里是 `HEAD`）导出文件，跟工作区当前散落着什么临时文件无关；
- **没有 `.git` 目录**：包里不包含 Git 仓库元数据和提交历史，解压出来就是一份纯净源码，体积比带 `.git` 的目录小得多；
- **工作区干净不影响判断**：也正因为只看提交树，打包前不用为了发一份干净压缩包而特意先 `git stash` 工作区的草稿。

如果打包发布时希望解压出来不要散落一堆顶层文件，加 `--prefix` 给所有文件套上一层目录名（注意末尾带斜杠）：

```bash
git archive --format=zip --prefix=demo-app-v1.0/ v1.0 -o release.zip
```

执行后接收方解压 `release.zip` 会得到一个 `demo-app-v1.0/` 文件夹，所有文件都在里面。另外如果仓库里测试目录或 CI 配置不想打进发布包，可以在 `.gitattributes` 里写 `tests/ export-ignore`，`git archive` 会自动跳过它们。

## 进阶玩法

### 导出前套上子文件夹前缀，解压不凌乱

直接 `git archive` 生成的 tar/zip 解开后文件会散落在当前目录顶层，很乱。加 `--prefix` 让所有文件都在统一子目录下：

```bash
# 解压后所有文件都在 my-app-v1.0.0/ 文件夹内
git archive --format=tar --prefix=my-app-v1.0.0/ v1.0.0 -o my-app.tar
```

注意 `--prefix` 末尾一定要带 `/`，否则前缀会直接拼在每个文件名的前面（变成 `my-app-v1.0.0a.txt` 这种怪异文件名）。

### 顺便过滤 `.gitattributes` 不想打包的文件

如果仓库里有测试数据、CI 配置不想放进发布压缩包，可以在 `.gitattributes` 中给它们标记 `export-ignore`：

```text
tests/ export-ignore
.github/ export-ignore
```

之后每次运行 `git archive` 都会自动排除这些路径，但本地工作区和仓库克隆完全不受影响。这比自己手动 `rm` 再压缩可靠得多，可重复执行。

## 注意事项

- **压缩 zip 需要 libzip 支持**：Git for Windows 官方发行版内置支持 `--format=zip`，Linux 下发行版一般也支持；若某个极简环境不支持 zip，改用默认的 `tar` 即可（`--format=tar` 永远支持）。
- **敏感文件防护**：`git archive` 打包的是你提交过的东西——如果 `.env` 或密钥文件当初被误 `git add` 提交进了 Git，它也会被原样打进压缩包！发给别人前先确认仓库里没有敏感文件入库。

## 常见报错与排查对照

`git archive` 导出的是「某个提交对应的树对象」，它和 `git clone`、工作目录复制在内容上有本质区别：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 git archive 打包后里面没有我刚刚改好的代码（新文件不在包里） | git archive 只读取 Git 对象库里的提交（commit / tag / tree），未 git commit 的工作区改动和未跟踪文件永远不会被打包进去 | 先确认代码已 commit 到要打包的 ref；如果只是想快速打包当前工作区（含未提交文件）又不想带 .git，可用 git ls-files -co --exclude-standard 配合压缩工具（注意别把 .env 打进去） |
| 解压出来的文件名乱码（尤其是包含中文文件名的 zip 包在旧版 Windows 解压工具里） | Git 写 zip 时对非 ASCII 文件名使用 UTF-8 编码并设置 UTF-8 标志位，部分老旧国产/系统解压工具不认标志位按 GBK 解码导致乱码 | 现代 Windows 11 资源管理器/Python zipfile/7-Zip 都支持 UTF-8 zip；若接收方用老工具，可改用 .tar 格式（tar 不依赖 zip 字符集标志位） |
| 执行 git archive --format=zip ... 报 Fatal: format 'zip' is not supported（常见于极简自定义编译 git 或某些 libgit 环境） | 标准官方 Git 原生支持 tar 和 zip（由内置 zip 写入器实现），极少精简构建可能裁掉了 zip 格式后端；本机 git 2.45.2.windows.1 实测 zip 正常 | 先用 git archive --list 列出当前 git 支持的格式；若环境不支持 zip，导出 tar 后用 python -m zipfile 或 7z 二次压缩成 zip |
| 配置了 export-ignore 的目录还是被导出，或者不该忽略的文件被忽略了 | .gitattributes 只在「被导出的那个 ref 里已提交生效」时起作用：刚改的 .gitattributes 没 commit 或写在子目录里规则作用域不对，都会影响归档内容 | 确认 .gitattributes 本身已提交到要导出的 commit/tag；路径规则按 .gitattributes 所在目录相对匹配，用 git check-attr export-ignore -- 路径 验证属性是否命中 |
| 指定子目录导出 git archive HEAD subdir -o out.zip 后，解压出来文件没有外面那层 subdir 目录 | git archive 末尾的路径参数是「树内路径过滤限定」，导出时保留从归档根开始的相对路径；如果指定的是文件列表或 --prefix 行为会不同 | 想要一层统一顶层目录就用 --prefix=包名/；只想只导出某个子目录内容时明确检查路径前缀（下方脚本实测单独导出 src 目录时条目为 src/main.py） |

## 进阶实战：export-ignore 排除、`$Format` 占位替换与脏工作区隔离验证

正文提到 `.gitattributes` 的 `export-ignore` 进阶玩法，这里直接真跑验证它，外加 `export-subst` 的 `$Format:...$` 占位符替换。脚本在工作区里故意留下一个**未跟踪草稿文件** `draft-untracked.txt` 和一处**已修改但未提交**的 `src/main.py` 改动，然后从标签 `v2.3.4` 导出 zip，再用 Python `zipfile` 逐条核对包内条目和文件内容。

```bash
set -euo pipefail
exec 2>&1
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Archiver"
export GIT_AUTHOR_EMAIL="arch@example.com"
export GIT_COMMITTER_NAME="Archiver"
export GIT_COMMITTER_EMAIL="arch@example.com"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo

mkdir -p src tests docs
echo 'print("hello")' > src/main.py
echo 'def test_x(): pass' > tests/test_main.py
echo '# internal notes' > docs/internal.md
echo 'ref=$Format:%H$ short=$Format:%h$ tag=$Format:%D$' > VERSION
cat > .gitattributes <<'EOF'
tests/ export-ignore
docs/ export-ignore
.gitattributes export-ignore
VERSION export-subst
EOF
git add .
git commit -q -m "release commit"
git tag v2.3.4

echo "uncommitted draft" > draft-untracked.txt
echo "dirty edit" >> src/main.py

git archive --format=zip --prefix=app-v2.3.4/ v2.3.4 -o release.zip
git archive --format=tar HEAD src -o only-src.tar

HEAD_FULL=$(git rev-parse HEAD)
VERSION_HEAD=$(cat VERSION)

python - "$HEAD_FULL" <<'PY'
import sys, zipfile, tarfile, pathlib

expected_head = sys.argv[1]
with zipfile.ZipFile("release.zip") as zf:
    names = sorted(zf.namelist())
    files = [n for n in names if not n.endswith("/")]
    version_bytes = zf.read("app-v2.3.4/VERSION").decode("utf-8")

print("zip_file_entries=", files)
print("worktree_VERSION_still_literal=", "$Format:" in open("VERSION", encoding="utf-8").read())
print("archive_VERSION_expanded=", version_bytes.strip())

assert all(n.startswith("app-v2.3.4/") for n in names)
assert not any("tests/" in n or "docs/" in n or ".gitattributes" in n or "draft-untracked" in n for n in files)
assert f"ref={expected_head}" in version_bytes
assert "$Format:" in open("VERSION", encoding="utf-8").read()

with tarfile.open("only-src.tar") as tf:
    tfiles = sorted(m.name for m in tf.getmembers() if m.isfile())
print("subdir_only_tar_entries=", tfiles)
assert all(n.startswith("src/") for n in tfiles)
PY
echo "ALL_ASSERTIONS_PASSED"
```

实测环境为 git 2.45.2.windows.1 + Python zipfile/tarfile（Git Bash 沙盒本地仓库实测）。脚本在隔离沙盒中执行并以退出码 0 结束，运行结果原样记录如下：

```text
zip_file_entries= ['app-v2.3.4/VERSION', 'app-v2.3.4/src/main.py']
worktree_VERSION_still_literal= True
archive_VERSION_expanded= ref=759965f8d9c86b27ade10e61c998031188b11968 short=759965f tag=HEAD -> main, tag: v2.3.4
subdir_only_tar_entries= ['src/main.py']
ALL_ASSERTIONS_PASSED
```

结果一目了然：尽管工作区里有未跟踪的草稿文件和未提交的 `src/main.py` 修改，导出的 `release.zip` 里只有**两个文件** `app-v2.3.4/VERSION` 和 `app-v2.3.4/src/main.py`——`tests/`、`docs/`、`.gitattributes` 被 `export-ignore` 干净剔除，`draft-untracked.txt` 也没进包（因为归档只认提交内容），所有条目统一带上了 `--prefix` 指定的 `app-v2.3.4/` 顶层目录。第 2、3 行是 `export-subst` 的经典妙用：工作区里的 `VERSION` 文件里存的还是字面占位符（`worktree_VERSION_still_literal=True`），但归档包里的 `VERSION` 已被替换成了真实的 40 位提交哈希、短哈希和引用装饰信息（`ref=759965... short=759965f tag=HEAD -> main, tag: v2.3.4`）——这意味着打包发布的代码包可以直接在运行时读取自己的构建版本号/commit，无需外部脚本后处理！注意只有写在 `$Format:...$` 美元定界符里面的格式占位符才会被 `export-subst` 展开，写在定界符外的 `%D` 不会被替换（这正是第一版测试脚本验证后修正的点）。最后单独按路径限定 `git archive HEAD src` 导出的 tar 包中条目为 `['src/main.py']`，精准验证了子目录归档范围。

## 适用场景延伸与替代选择

`git archive` 给你的是「某个提交的快照」，纯净无 `.git` 是它的优势；想包含未提交代码时它就不合适了。

- 给客户或生产服务器发一份干净的版本源码包：用 `git archive --prefix=项目-版本/ v1.2.3 -o release.zip`，解压不散乱且不含未提交临时文件。
- 包里想排除测试目录、CI 配置或内部文档：用 `.gitattributes` 的 `export-ignore` 规则并先提交，不要打包后手工删目录容易漏。
- 需要在包里直接带上当前 commit hash 供程序读取：用 `export-subst` 配合 `$Format:%H$` 占位符（注意必须包在 `$Format:...$` 里才会展开）。
- 想打包当前工作区还没 commit 的调试成果：先提交到临时 wip 分支再 archive，或用 `git ls-files` 列表压缩；直接 `git archive HEAD` 不会包含未提交修改。
