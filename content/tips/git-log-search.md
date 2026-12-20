---
title: 'git log 检索历史：按提交说明找和按代码内容找（-S）'
slug: git-log-search
summary: 'git log --grep 搜提交说明，-S 按代码字符串增删搜，找“谁删了这行”用 -S。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
