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

## 本机实测输出

我们在测试仓库里执行了三次不同提交：

1. `docs: complete a.txt content`（修改 `a.txt`）
2. `add needle`（向 `logtest.txt` 写入 `needleWord`）
3. `unrelated append`（向 `logtest.txt` 追加 `other`，不动 `needleWord`）

分别执行两种查询：

```bash
git log --oneline --grep="complete"
git log --oneline -S "needleWord"
```

本机实际输出：

```text
# git log --oneline --grep="complete" 的输出：
096f89b docs: complete a.txt content

# git log --oneline -S "needleWord" 的输出：
b24f7a8 add needle
```

第三次提交 `unrelated append` 虽然改了同一个文件，但它**没有增加或减少 `needleWord`**，所以 `-S` 正确地把它排除了。如果按文件路径 `git log -- logtest.txt` 查，三次中的后两次都会出现，干扰就多得多。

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
