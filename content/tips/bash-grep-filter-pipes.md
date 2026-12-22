---
title: 'grep 日志过滤四件套：-n 行号、-v 反选、-E 多模式与 -c 计数'
slug: bash-grep-filter-pipes
summary: 'grep 常用参数 -n/-v/-E/-c 组合过滤日志，几行命令快速定位错误与统计次数。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'GNU grep (WSL2 Ubuntu bash 5.2)'
verifiedAt: 2026-12-22
publishedAt: 2026-12-22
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
