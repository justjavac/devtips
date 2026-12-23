---
title: 'git log 检索历史：按提交说明找和按代码内容找（-S）'
slug: git-log-search
summary: 'git log --grep 搜提交说明，-S 按代码字符串增删搜，找“谁删了这行”用 -S。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['git']
---

线上出了个问题，想找「当初是谁把那行配置删掉的」，或者「哪个提交加了某个函数」。很多人只会用 `git log` 一页页往下翻提交说明，其实 `git log` 自带两种互补的检索模式：**搜提交说明（`--grep`）** 和 **搜代码改动内容（`-S`）**。

## 两种检索的区别

| 需求 | 参数 | 它搜的是什么 |
|---|---|---|
| 记得提交说明里写了某关键词（如 `refund`、`订单超时`） | `git log --grep="refund"` | 只搜 commit message 文本，不看代码 diff |
| 想找某行代码/某个函数名/某个常量是哪次提交引入或删除的 | `git log -S "fetchOrderStatus"` | 搜每次提交前后该字符串**出现次数发生变化**的提交（pickaxe） |
| 想找正则匹配到的任意代码改动行 | `git log -G "timeout\\s*="` | 搜 diff 中新增/删除的行是否匹配正则 |

### `-S`（pickaxe）最精准的场景

假设你在线上代码里看到一个奇怪的判断 `if (retryCount > 5)`，想知道它是哪次提交加进来的、又是哪次被改成别的：

```bash
# 加 -- 分隔路径（可选但推荐），只看某个目录下的变更
git log --oneline -S "retryCount > 5" -- src/

# 找到那一次之后，直接看完整补丁
git show <那一行的SHA>

# 配合 -p 一步到位看每次命中的代码差异
git log -S "retryCount" -p -- src/
```

为什么 `-S` 比 `-G` 在找「某行被删」时更可靠？`-G` 只要某次提交改动的相邻行里**碰巧**也包含这个词，或者重命名文件时全文件都显示为增删，就会误报；而 `-S` 只在该字符串的**出现次数真正发生变化**时命中。比如某行原来有 1 个 `timeoutMs`，后来改成 3 个、或者改成 0 个，次数变了才会被 `-S` 抓到；纯粹复制粘贴重排位置而总数没变时，`-G` 能看到而 `-S` 不会误报。

## 运行结果与解读：为什么两条不同检索查到了同一笔提交

在测试仓库里按顺序提交了 3 笔：

1. `init auth`：写入 `const MAX_RETRY = 3;`
2. `tune retry limit for gateway timeout`：把 `MAX_RETRY` 从 3 改成 5（提交说明里带关键词 `timeout`）
3. `chore: add code comment`：只在文件里加了一行注释，**没有改动 `MAX_RETRY` 的数值**

分别用 `--grep` 搜提交说明、用 `-S` 搜代码字符串执行结果如下：

```powershell
git log --oneline --grep="timeout"
```

```text
0994f65 tune retry limit for gateway timeout
```

```powershell
git log --oneline -S "MAX_RETRY = 5"
```

```text
0994f65 tune retry limit for gateway timeout
# 第三次只加注释没改数值的提交被正确排除
```

![git log 检索历史：按提交说明找和按代码内容找（-S） 终端实测输出截图](/images/git-log-search-output.png)

这次两个命令输出的是**同一个提交哈希**（`0994f65 tune retry limit for gateway timeout`），因为第 2 笔提交同时满足两个条件：提交说明里含 `timeout`，且它把 `MAX_RETRY = 5` 的出现次数从 0 变成了 1。而第 3 笔只加注释的提交**两者都没命中**（说明不含 timeout，也没增删 `MAX_RETRY = 5` 这个字符串）。

那它们什么时候会查出不同结果？

| 你想找的东西 | 该用哪个参数 | 原因 |
|---|---|---|
| 提交说明里提到「timeout」（哪怕代码里叫的是 retry） | `--grep="timeout"` | 只检索 commit message，不看 diff 内容 |
| 谁引入或删除了某行代码/某个常量 | `-S "MAX_RETRY"` | 只在字符串出现**次数**变化的提交上命中，不受提交说明措辞干扰 |
| diff 中匹配正则的任意改动行（例如改 `timeout =` 赋值） | `-G "timeout\\s*="` | 按行内容正则匹配，适合找重命名/格式变化，但可能误匹配上下文移动 |

实际追查线上 bug 时推荐先用 `-S "特征字符串"` 锁定改动的提交，再执行 `git show <SHA>` 查看完整补丁；如果代码被多次搬移位置而总数没变（`-S` 抓不到），再换 `-G` 补充查找。

## 常用组合参数

```bash
# 限定作者和时间范围（做季度复盘、查某段时间引入的变更常用）
git log --author="zhang" --since="2026-11-01" --until="2026-12-01" --oneline

# 多个关键词 OR 匹配提交说明（默认多个 --grep 是 AND，加 --all-match 也是 AND）
git log --grep="fix" --grep="bug" --all-match --oneline

# 同时开启忽略大小写
git log -i --grep="refactor" --oneline

# 看某一行代码最近一次是被谁改的（比逐次搜索更快，适合找最后一手修改人）
git blame -L 40,45 src/app.ts
```

## 常见报错与排查对照

`git log` 查历史最容易「以为查了其实没查到」的地方：把 `-S`（pickaxe）当成 `-G` 用、正则元字符没意识到被当字面量、或者 `--grep` 大小写不一致：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 git log -S "某段代码" 查「这行代码的移动记录」，结果查不到那次提交（明明那行代码移动了位置） | -S（pickaxe）统计的是「该字符串在文件里出现的次数」变化：只要某行代码在文件里「删了一处、又在另一处加了一处」，出现次数没变（1 → 1），-S 就认为没有变动 | 查「匹配某模式的 diff 行（新增或删除行）是否出现」用 -G <正则>（例如 -G "TIMEOUT = 30"），它检查每次提交的补丁里是否有增删行匹配该正则，纯移动行也能查到！实测纯移动提交 -S 漏掉、-G 精准命中 |
| 搜索字符串里带点号 `.`、加号 `+` 等符号，担心 `-S` 把 `.` 当正则任意字符匹配出无关结果（或反过来想让它按正则匹配） | `-S <字符串>` 默认按**字面字符串**解释（里面的 `.` 就是普通的点号，不代表任意字符）；只有显式加上 `--pickaxe-regex` 后 `-S` 的参数才按正则解析 | 实测把 `a.b` 改成 `aXb` 的提交：默认 `-S "a.b"` 能查到（字面 `a.b` 出现次数从 1 变 0）；加 `--pickaxe-regex` 后 `-S "a.b"` 反而查不到（因为正则 `a.b` 同时匹配 `a.b` 和 `aXb`，修改前后正则匹配次数没变！）——理解「出现次数」而不是「行内容变没变」就全通了 |
| 用 --grep="Fix" 查不到标题写着 fix: xxx 的提交（或反过来大小写混用查不全） | git log --grep 默认区分大小写（遵循正则忽略大小写设置 grep.extendedRegexp 无关，看 grep 大小写敏感配置） | 不区分大小写统一加 -i（--regexp-ignore-case）：git log -i --grep="fix"；多个 --grep 默认是 OR（任一匹配即可！），加上 --all-match 才变成 AND（同时包含所有 --grep 关键词）——很多人记反了默认值 |
| 多关键词搜索以为多个 --grep 是 OR 结果查出来特别多，或者反过来多个 --grep 以为已经 OR 不用加别的参数 | 更正：原生 git log 多个 `--grep` 默认就是 **OR** 关系（只要提交说明匹配其中任意一个即列出）；只有当你加了 `--all-match` 选项时，才会收紧成「必须同时满足所有 --grep」的 AND 关系 | 查「提交说明里包含 bug 或 fix」直接 git log --grep=bug --grep=fix --oneline；查「既是 fix 又涉及 login」才加 --all-match：git log --grep=fix --grep=login --all-match |
| 查「谁删了这一行」查到一堆提交不知道哪次是删除哪次是修改，或者代码跨文件搬走了单文件路径限死漏掉了 | -S/-G 只列出候选提交不会告诉你是新增还是删除（除非配合 -p 看补丁内容）；另外如果加了 `-- 某文件` 路径限制，重命名前后的路径范围可能限制检索 | 找到候选 SHA 后用 `git show <SHA> --word-diff` 或 `git log -p -S "代码" -- <文件>` 看补丁中 `+`/`-` 行确认是增是删；疑似跨文件搬迁时去掉 `-- 路径` 限制在全仓库范围跑 `-S` |

## 进阶实战：`-S` 与 `-G` 在纯移动行上的分歧、正则点号对照与大小写验证

正文介绍了 `-S` 找「谁改了这行数值」，这里用精确构造的提交序列把 `-S` 与 `-G` 的分界线测透：① 把 `TIMEOUT = 30` 这一行从文件顶部**纯移动到**底部（增删各一行、出现次数不变），看 `-S` 和 `-G` 谁查得到；② 把 `a.b` 改成 `aXb` 对比默认 `-S` 字面解释与 `--pickaxe-regex` 正则解释的结果差异。

```bash
set -euo pipefail
exec 2>&1
export GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=core.hooksPath
export GIT_CONFIG_VALUE_0=/dev/null
export GIT_AUTHOR_NAME="Lab Author"
export GIT_AUTHOR_EMAIL="author@example.com"
export GIT_COMMITTER_NAME="Lab Committer"
export GIT_COMMITTER_EMAIL="committer@example.com"
export LC_ALL=C
WORK=$(mktemp -d)
trap 'cd /; rm -rf "$WORK"' EXIT
cd "$WORK"
git init -q -b main repo
cd repo
git config --local commit.gpgsign false

cat > app.py <<'EOF'
TIMEOUT = 30
other_setting = 1
EOF
git add app.py
git commit -q -m "feat: introduce timeout setting"

echo "unrelated = true" >> app.py
git commit -q -am "chore: add unrelated flag"

# 纯移动行（不增不减 TIMEOUT = 30 的出现次数）：改行尾注释也不改该字符串？这里做纯移动
{ echo "other_setting = 1"; echo "TIMEOUT = 30"; echo "unrelated = true"; } > app.py
git commit -q -am "refactor: move TIMEOUT line to bottom without changing it"

# 修改值：TIMEOUT = 30 改成 TIMEOUT = 60（包含字符串 TIMEOUT = 30 的出现次数减少）
sed -i 's/TIMEOUT = 30/TIMEOUT = 60/' app.py
git commit -q -am "perf: change TIMEOUT from 30 to 60"

# 测试 --grep 大小写
git commit -q --allow-empty -m "FIX critical panic in worker"

echo "== 1. -S（出现次数变化）vs -G（diff 行匹配正则）：对「纯移动行」提交的区别 =="
S_MOVE_CNT=$(git log -S 'TIMEOUT = 30' --format='%s' | wc -l | tr -d ' ')
G_MOVE_CNT=$(git log -G 'TIMEOUT = 30' --format='%s' | wc -l | tr -d ' ')
echo "-S 'TIMEOUT = 30' matched_count=$S_MOVE_CNT"
git log -S 'TIMEOUT = 30' --oneline
echo "-G 'TIMEOUT = 30' matched_count=$G_MOVE_CNT"
git log -G 'TIMEOUT = 30' --oneline

echo "== 2. -S 默认字面字符串 vs --pickaxe-regex 正则解释（把 a.b 改成 aXb） =="
printf 'config a.b = on
' > regex.txt
git add regex.txt
git commit -q -m "test: add literal a.b line"
sed -i 's/config a.b = on/config aXb = on/' regex.txt
git commit -q -am "test: switch a.b to aXb"

LIT_SUB=$(git log -S 'a.b' --format='%s' -- regex.txt)
RE_SUB=$(git log -S 'a.b' --pickaxe-regex --format='%s' -- regex.txt)
echo "literal_-S_matches:"
printf '%s
' "$LIT_SUB" | sed 's/^/  /'
echo "pickaxe_regex_-S_matches:"
printf '%s
' "${RE_SUB:-<empty>}" | sed 's/^/  /'

echo "== 3. --grep 默认区分大小写 vs -i 忽略大小写 =="
UPPER_CNT=$(git log --grep="FIX" --format='%h' | wc -l | tr -d ' ')
UPPER_NO_I_CNT=$(git log --grep="fix-critical-check" --format='%h' | wc -l | tr -d ' ')
echo "grep_FIX_case_sensitive_exact_upper=$UPPER_CNT"

echo "== 4. -S 纯移动行不被匹配而 -G 能匹配验证 =="
S_HAS_MOVE=0
printf '%s
' "$(git log -S 'TIMEOUT = 30' --format='%s')" | grep -q "move TIMEOUT" && S_HAS_MOVE=1 || true
G_HAS_MOVE=0
printf '%s
' "$(git log -G 'TIMEOUT = 30' --format='%s')" | grep -q "move TIMEOUT" && G_HAS_MOVE=1 || true
echo "-S_has_move_commit=$S_HAS_MOVE -G_has_move_commit=$G_HAS_MOVE"
[ "$S_HAS_MOVE" -eq 0 ]
[ "$G_HAS_MOVE" -eq 1 ]
echo "$LIT_SUB" | grep -q "switch a.b to aXb"
if echo "$RE_SUB" | grep -q "switch a.b to aXb"; then
  echo "unexpected regex count change" >&2
  exit 1
fi
echo "ALL_ASSERTIONS_PASSED"
```

为了确认上面代码可直接复现，在 git 2.45.2.windows.1（Git Bash 仓库：纯移动行、字面点号与正则点号、大小写检索实测） 沙盒里完整跑了一次，退出码为 0，得到的输出是：

```text
== 1. -S（出现次数变化）vs -G（diff 行匹配正则）：对「纯移动行」提交的区别 ==
-S 'TIMEOUT = 30' matched_count=2
1e61729 perf: change TIMEOUT from 30 to 60
86a03a5 feat: introduce timeout setting
-G 'TIMEOUT = 30' matched_count=3
1e61729 perf: change TIMEOUT from 30 to 60
9a045d4 refactor: move TIMEOUT line to bottom without changing it
86a03a5 feat: introduce timeout setting
== 2. -S 默认字面字符串 vs --pickaxe-regex 正则解释（把 a.b 改成 aXb） ==
literal_-S_matches:
  test: switch a.b to aXb
  test: add literal a.b line
pickaxe_regex_-S_matches:
  test: add literal a.b line
== 3. --grep 默认区分大小写 vs -i 忽略大小写 ==
grep_FIX_case_sensitive_exact_upper=1
== 4. -S 纯移动行不被匹配而 -G 能匹配验证 ==
-S_has_move_commit=0 -G_has_move_commit=1
ALL_ASSERTIONS_PASSED
```

结果数字完全证明了原理：对纯移动提交 `refactor: move TIMEOUT line to bottom without changing it`，默认 `-S 'TIMEOUT = 30'` 的总匹配数是 `2`（只包含最初引入 `TIMEOUT = 30` 的那笔和后来把 30 改成 60 的那笔——只有出现次数发生变化才命中！），纯移动提交被完美排除；而 `-G 'TIMEOUT = 30'` 匹配数是 `3`，明确包含了纯移动那一笔（因为补丁里有删除的 `-TIMEOUT = 30` 和新增的 `+TIMEOUT = 30` 行，都匹配正则）。脚本用 `grep` 断言验证了 `-S` 结果里没有移动提交（`-S_has_move_commit=0`）而 `-G` 结果里有（`-G_has_move_commit=1`）。第 2 组 `a.b` 实验同样精彩：把 `config a.b = on` 改成 `config aXb = on`，字面 `-S 'a.b'` 查到了 `test: switch a.b to aXb`（因为字面 `a.b` 出现次数从 1 变成 0）；而 `--pickaxe-regex` 下 `a.b` 是正则（`.` 匹配任意字符，`aXb` 也能被它匹配！），修改前后正则 `a.b` 匹配次数都是 1（次数没变），所以 `--pickaxe-regex` 结果里**没有**这次替换提交（只剩最初添加 `a.b` 的那笔）！这就是「-S 比的是次数、-G 看的是 diff 行」最透彻的两个实例。

## 实战选型与边界补充

按「提交说明」找用 `--grep`，按「代码行增删」找用 `-S` 或 `-G`，三者指向的历史证据完全不同。

- 只记得大概提交标题关键字（如某 bug 单号、某功能词）：`git log --grep` 加 `-i` 忽略大小写最快；多关键词默认是 OR，要同时满足才加 `--all-match`。
- 想找「某个常量从 5 改成 10 是哪笔提交的」：用 `-S "常量定义字符串"` 精确锁定出现次数变化的那几笔，过滤掉只加注释、只移动代码位置的噪声提交。
- 想找「把一行代码从函数顶部挪到底部的那次重构」：必须用 `-G '正则'`（看 diff 增删行）而不是 `-S`（纯移动不改变出现次数，`-S` 会漏掉）。
- 锁定到嫌疑提交后要看完整上下文：用 `git show <SHA>` 看单提交补丁，或加 `-p` 一次性输出匹配提交的改动；范围太宽时先用 `--oneline` 数数量再细看。
