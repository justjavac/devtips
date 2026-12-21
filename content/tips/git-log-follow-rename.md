---
title: 'git log --follow：文件改名后也能追到完整历史提交'
slug: git-log-follow-rename
summary: 'git log 默认不追改名前历史，加 --follow 可跨重命名追踪文件演变。'
category: git-github
tools: ['git']
toolVersion: 'git 2.45.2 (Windows)'
verifiedAt: 2026-12-21
publishedAt: 2026-12-21
tags: ['git', 'troubleshooting']
---
排查一个老配置文件为什么变成今天这样时，运行 `git log -- <文件名>` 经常只出来一两行——不是文件才改过两次，而是它中途被 `git mv` 重命名过。**默认情况下，`git log` 只追踪路径字符串**，文件路径变了，Git 就把路径变化当作「旧文件消失、新文件出现」，不再往前追。

`git log --follow -- <文件>` 就是专门解决「跨重命名追踪单文件历史」的。

## 实测场景：文件改过 2 次后改名，再改 2 次

我们在临时仓库中：

1. 创建 `settings.ini` 并提交（第 1 笔）；
2. 往里面加一行 `retries` 并提交（第 2 笔）；
3. 执行 `git mv settings.ini app-config.ini` 改名并提交（第 3 笔）；
4. 修改改名后的 `app-config.ini` 内容再提交（第 4 笔）。

分别在改名后的新文件名上执行不带 `--follow` 和带 `--follow` 的 `git log`：

```powershell
git log --oneline -- app-config.ini   # 不带 --follow
```

```text
05fcc6e chore: increase timeout to 20
d27dbb5 refactor: rename settings to app-config
# 只追到改名后的 2 笔
```

```powershell
git log --oneline --follow -- app-config.ini   # 带 --follow
```

```text
05fcc6e chore: increase timeout to 20
d27dbb5 refactor: rename settings to app-config
034e795 chore: add retries option
f989155 chore: add initial settings file
# 追到改名前历史，共 4 笔
```

![git log --follow：文件改名后也能追到完整历史提交 终端实测输出截图](/images/git-log-follow-rename-output.png)

## 实测结果对照

| 命令 | 查到的提交数 | 结果说明 |
|---|---|---|
| `git log --oneline -- app-config.ini` | **2 笔** | 只显示改名提交本身以及改名后的修改，改名前的两次提交完全不见了 |
| `git log --follow --oneline -- app-config.ini` | **4 笔** | 顺着改名关系往回追到 `settings.ini` 时期的 2 笔早期历史，完整呈现全部 4 次变更 |

如果想知道某一笔具体改了什么，找到 SHA 后直接 `git show <SHA>` 即可（`git show` 不需要加 `--follow` 也能看当时的完整补丁内容）。

## 进阶排查：`--follow` 跟丢了怎么办？

Git 并不是靠记住 `git mv` 元数据来识别改名的（Git 对象库里**根本不存「改名事件」**，只存快照），它是靠**对比前后两个提交里文件内容的相似度**推断出「这是同一个文件改名了」的。

这带来两个实际限制：

- **改名同时做了大改，相似度低于阈值会追丢**：Git 默认的文件改名相似度阈值是 **50%**。如果你把 `old.ini` 改名为 `new.ini` 的同时重写了一大半内容（比如换了格式或删改过半），Git 判断它更像「删旧建新」，普通 `--follow` 就可能断在改名那一笔。可以用 `--find-renames=<阈值>` 主动调低阈值再试：
  ```bash
  # 把相似度判定门槛降到 30%（参数数值支持百分比）
  git log --oneline --follow --find-renames=30% -- app-config.ini
  ```
- **`--follow` 一次只能跟一个具体文件**：不能写 `git log --follow -- src/` 跟整个目录，也不能同时传两个文件路径让 Git 分别追踪。要跟多个文件的历史，循环逐个文件跑即可：

  ```bash
  for f in src/a.js src/b.js; do
    echo "=== $f ==="
    git log --oneline --follow -- "$f" | head -5
  done
  ```

另外如果你想看的不只是提交说明、还想连**每次补丁**（含改名前后的 diff）一起翻出来看，直接在后面加 `-p` 即可：`git log -p --follow -- app-config.ini`——在改名那一笔的 diff 头部能看到 `rename from settings.ini` 和 `rename to app-config.ini` 的字样。
