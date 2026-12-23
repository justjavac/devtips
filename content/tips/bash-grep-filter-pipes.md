---
title: 'grep 日志过滤四件套：-n 行号、-v 反选、-E 多模式与 -c 计数'
slug: bash-grep-filter-pipes
summary: 'grep 常用参数 -n/-v/-E/-c 组合过滤日志，几行命令快速定位错误与统计次数。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'GNU grep (WSL2 Ubuntu bash 5.2)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
updatedAt: 2026-12-23
tags: ['wsl', 'bash', 'cli']
---
在服务器或 WSL 里排查问题，九成时间都在翻日志。一个几百 MB 甚至几 GB 的日志文件直接 `cat` 或者拉到底部看既慢又找不到重点，而掌握 `grep` 最常用的四个参数组合，几秒钟就能把 ERROR 行连同时间行号精准捞出来。

## 本机实测：一段模拟应用日志的四种筛法

我们在 WSL Bash 里造了一段 6 行的模拟服务日志：

```text
10:00 INFO  server started
10:01 DEBUG db connect
10:02 ERROR payment failed
10:03 INFO  request ok
10:04 ERROR timeout on api
10:05 WARN  retry queue
```

依次执行 `grep -n`（带行号搜 ERROR）、`grep -vE`（反向排除 INFO 和 DEBUG）、`grep -c`（统计 ERROR 出现次数），看真实输出：

```bash
grep -n "ERROR" sample.log
```

```text
3:10:02 ERROR payment failed
5:10:04 ERROR timeout on api
```

```bash
grep -vE "DEBUG|INFO" sample.log
```

```text
10:02 ERROR payment failed
10:04 ERROR timeout on api
10:05 WARN  retry queue
```

```bash
grep -c "ERROR" sample.log
```

```text
2
```

![grep 日志过滤四件套：-n 行号、-v 反选、-E 多模式与 -c 计数 终端实测输出截图](/images/bash-grep-filter-pipes-output.png)

## 四个核心参数的含义与组合

1. **`-n`（显示行号）**：输出每行行首的 `3:`、`5:` 就是原日志文件里的行号。知道行号后下一步用 `sed -n '30,40p' app.log` 或编辑器跳转就能直接看那行前后的上下文，排查连锁报错特别有用。
2. **`-v`（反向筛选 / 排除）**：只输出**不匹配**的行。示例里 `grep -vE "DEBUG|INFO"` 把日常噪音的 `INFO` 和 `DEBUG` 行全滤掉了，剩下的正好全是需要关注的 `ERROR` 和 `WARN` 行——日志越吵，反选过滤越清爽。
3. **`-E`（扩展正则 ERE）**：不加 `-E` 时传统基础正则里 `|` 只是普通竖线字符，写 `"DEBUG|INFO"` 匹配不到「DEBUG 或 INFO」；加上 `-E` 后就可以直接用 `(A|B)` 多选一、`+`（一次或多次）、`?`（零次或一次）等标准扩展正则写法。多选关键词也可以用不带 `-E` 的多个 `-e` 参数：`grep -e ERROR -e WARN app.log`。
4. **`-c`（只统计命中行数不打印内容）**：输出数字 `2` 表示日志里有 2 行匹配 `ERROR`。写巡检告警脚本时配合 `if [ "$(grep -c 'ERROR' app.log)" -gt 5 ]; then ...` 判断错误数超阈值就发告警非常方便。

## 实战中最常用的组合命令

把参数叠加起来就是日常运维的真实工作流：

```bash
# 1. 实时跟踪日志文件，同时只盯着 ERROR 和 WARN（运维盯着排障神器）
tail -f app.log | grep --line-buffered -E "ERROR|WARN"

# 2. 递归在目录里搜某个错误码，显示文件名和行号，忽略大小写
grep -rn -i "timeout" /var/log/myapp/

# 3. 先过滤出 ERROR，再统计排在前列的错误来源 IP（日志分析三板斧：过滤 → 提取 → 排序计数）
grep "ERROR" access.log | awk '{print $1}' | sort | uniq -c | sort -nr | head -10

# 4. 排除二进制文件或压缩文件干扰（加 -I 跳过二进制文件）
grep -rnI "api_key" /etc/
```

解释一下第 1 条里的 `--line-buffered`：当 `tail -f` 的输出接进管道时，`grep` 默认会改成「块缓冲」（攒够 4KB 才输出一次），导致日志明明有新错误你却几秒都看不到；加上 `--line-buffered` 强制**每读到一行匹配就立即输出一行**，实时盯日志才不会慢半拍。

第 3 条的管道也值得拆开记一下它的通用套路：`grep "ERROR" access.log`（捞出错误行）→ `awk '{print $1}'`（取出第 1 列比如客户端 IP）→ `sort`（排序把相同的放一起）→ `uniq -c`（相邻去重并统计出现次数）→ `sort -nr`（按数字从大到小排序）→ `head -10`（只取前 10 名）——一条命令做出「报错最多的 Top 10 IP 榜单」，不需要写一行 Python。

## 退出码小提示（写脚本判断「有没有匹配到」）

`grep` 找到匹配行退出码为 **0**；**一行都没匹配到退出码为 `1`**（注意此时不是报错，只是没找到！只有文件不存在等真错误才是退出码 `2`）。所以在带 `set -e` 的脚本里如果直接写 `grep "NOT_EXIST_KEY" file.log` 会因为退出码 1 让脚本意外中止，这种情况改用 `grep ... || true` 或放进 `if grep -q ...; then` 条件判断里最安全。

## 常见报错与排查对照

grep 写进脚本后和交互式敲命令的行为差别很大，尤其是退出码、二进制文件判定、缓冲策略和别名颜色这几处：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 只打印 grep: xxx.log: binary file matches，匹配行本身不出来 | 文件里混入了 NUL 字节被 GNU grep 判为二进制文件，默认只提示「有匹配」而不打印正文 | 日志目录统一加 -I 跳过二进制或损坏文件；确需检查二进制内容时用 -a 强制按文本处理 |
| 开启 set -e 的脚本在 grep 没匹配到关键字时直接退出 | grep 退出码 1 表示「未找到匹配」而非程序崩溃，0 才是找到匹配，2 才是读写或参数错误 | 用 if grep -q "ERROR" app.log; then ... fi 判断有无；纯统计场景先取出 grep -c 结果并单独兼容退出码 1 |
| grep -rc ERROR logs 输出一堆 文件名:数字，没法直接做整数比较 | 多文件或递归模式下 -c 按每个文件分别计数并带文件名前缀 | 统计总匹配行数用 先用 grep -rhI --include="*.log" ERROR logs 输出匹配行，再经管道交给 wc -l 计数，或按文件名用循环逐个读取计数 |
| tail -f 管道给 grep 后终端迟迟不出新日志，积压一批才一起刷出来 | stdout 接到管道时 grep 默认使用块缓冲（通常 4KB），不是按行立即输出 | GNU grep 加 --line-buffered 强制行缓冲，例如 tail -f app.log 经管道交给 grep --line-buffered -e ERROR -e FATAL |
| 管道下游正则明明能匹配，却因字符串里多出乱码比对失败 | 交互式 shell 配置了 alias grep="grep --color=auto"，或输出被外层工具加了 ANSI 颜色码 | 脚本里显式写 grep --color=never 或用 command grep 绕过别名函数，保证输出是纯文本 |

## 进阶实战：带二进制保护的状态码统计与堆栈上下文提取

真实日志目录里经常混着写坏的二进制缓存文件、健康检查心跳日志和多行异常堆栈。下面脚本造出两个正常 `.log` 文件和一个含 NUL 字节且藏有假 `status=599` 的 `corrupt.log`，演示如何只统计有效文本日志、按状态码做频次排行并抓取崩溃上下文。

```bash
set -euo pipefail
exec 2>&1
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
mkdir -p logs

cat > logs/api.log <<'LOG'
2026-12-22T10:00:01 INFO  request ok status=200 trace=TR-01
2026-12-22T10:00:02 ERROR upstream timeout status=504 trace=TR-02
  at HttpClient.send (client.js:88)
  at Router.dispatch (router.js:41)
2026-12-22T10:00:03 INFO  health status=200 trace=TR-03
2026-12-22T10:00:04 FATAL database pool exhausted trace=TR-04
  at Pool.acquire (pool.js:19)
LOG

cat > logs/worker.log <<'LOG'
2026-12-22T10:00:05 WARN  retrying job status=503 trace=TR-05
2026-12-22T10:00:06 ERROR job failed status=500 trace=TR-06
2026-12-22T10:00:07 INFO  job done status=200 trace=TR-07
LOG

printf 'binary ERROR status=599 \x00\x01\x02 hidden' > logs/corrupt.log

echo "== 1. 递归过滤 *.log 且用 -I 跳过含 NUL 的二进制文件 =="
grep -rnI --include='*.log' -E 'ERROR|FATAL' logs || true
echo "error_lines=$(grep -rhI --include='*.log' -E 'ERROR|FATAL' logs | wc -l) (binary skipped)"

echo "== 2. -o 只截取匹配的状态码部分并做频次排行 =="
grep -rhoIE --include='*.log' 'status=[0-9]{3}' logs | sort | uniq -c | sort -rn

echo "== 3. -A 2 抓取 FATAL 后面的两行堆栈上下文 =="
grep -A 2 'FATAL' logs/api.log

echo "== 4. 先 -v 剔除健康检查，再统计业务 ERROR 行数 =="
biz_err=$(grep -v 'trace=TR-03' logs/api.log | grep -c 'ERROR' || true)
echo "api_biz_error_lines=$biz_err"
[ "$biz_err" -eq 1 ]

echo "== 5. 用 -l 只列出含 ERROR 的文件名（适合脚本批量收集问题文件） =="
grep -rlI --include='*.log' 'ERROR' logs | sort
```

在 WSL2 Ubuntu（GNU grep 3.11 / bash 5.2.21） 下完整执行上面脚本并跑完全部检查项，退出码 0；实际屏幕输出如下所示：

```text
== 1. 递归过滤 *.log 且用 -I 跳过含 NUL 的二进制文件 ==
logs/worker.log:2:2026-12-22T10:00:06 ERROR job failed status=500 trace=TR-06
logs/api.log:2:2026-12-22T10:00:02 ERROR upstream timeout status=504 trace=TR-02
logs/api.log:6:2026-12-22T10:00:04 FATAL database pool exhausted trace=TR-04
error_lines=3 (binary skipped)
== 2. -o 只截取匹配的状态码部分并做频次排行 ==
      3 status=200
      1 status=504
      1 status=503
      1 status=500
== 3. -A 2 抓取 FATAL 后面的两行堆栈上下文 ==
2026-12-22T10:00:04 FATAL database pool exhausted trace=TR-04
  at Pool.acquire (pool.js:19)
== 4. 先 -v 剔除健康检查，再统计业务 ERROR 行数 ==
api_biz_error_lines=1
== 5. 用 -l 只列出含 ERROR 的文件名（适合脚本批量收集问题文件） ==
logs/api.log
logs/worker.log
```

输出第 2 步里 `status=599` 完全没出现在频次排行中，因为加了 `-I` 后 `corrupt.log` 被整体跳过，最终 `error_lines=3` 与两个文本日志里的 3 条 ERROR/FATAL 精确一致。第 3 步 `grep -A 2` 只打印出一行堆栈，是因为示例文件里 FATAL 行后面本来就只有一行内容了——`-A 2` 的含义是「最多向后多带 2 行」，遇到文件结束不会硬凑。若要把这套逻辑用于 `set -e` 脚本，建议像第 4 步那样给可能零匹配的管道显式加 `|| true`，避免计数为 0 时误杀整个脚本。

## 落地使用建议：选对场景用对工具

grep 适合按行快速筛文本日志；面对结构化日志或复杂多步统计时，换专用工具往往更短更稳。

- 临时排障快速看报错行号与上下文：`grep -n -C 3 -E` 最顺手，再加 `--color=never` 避免颜色码干扰复制。
- 日志已经是 JSON 每行一条（NDJSON）：不要靠正则抠字段，改用 `jq` 或 `node -e` 解析字段再过滤，字段含空格或嵌套时不会切错。
- 需要长时间挂后台持续收集匹配日志：`tail -F`（大写 F 支持日志轮转重建后重开）配 `grep --line-buffered`，比 `tail -f` 更抗日志切割。
- 跨几千个压缩归档日志（`.gz`）找关键字：用 `zgrep -I` 或先 `zcat` 流式喂给 grep，省去手工逐个解压再清理的步骤。
