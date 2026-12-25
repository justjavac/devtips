---
title: Git merge-base 与 --fork-point 实测：上游 reset 重写后的分叉点差异、--is-ancestor 0/1/128 退出码与
  octopus/independent
slug: git-merge-base-fork-point
summary: 实测 merge-base 与 fork-point 在改写历史下的差异及祖先判断退出码。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 + Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-26'
publishedAt: '2026-10-26'
tags:
- git
- merge-base
- fork-point
- 祖先
- 分支
---

想知道两个分支的共同祖先提交用 `git merge-base A B`；如果上游分支 `main` 被 rebase 或 `reset --hard` 改写回退过、你想找「分支最初从上游哪个旧提交点切出来的」，要用 `git merge-base --fork-point main feature`（它借助上游 reflog 查找），并用 `git merge-base --is-ancestor A B` 的退出码（0 是、1 否、128 引用无效）判断是否祖先关系。

在写自动化分支管理、rebase 脚本或者判断「这个功能分支合进主干没有」时，`git merge-base` 是使用频率极高但极易被想当然的命令之一。最常见的三个误区：

第一，以为「分支已合并进 main 之后，merge-base 还是当初分叉的那个点」。本机实测直接推翻了这个直觉：把 `feature` 用 merge 合进 `main` 后，`git merge-base main feature` 返回的已经不是最初的分叉点，而是 **`feature` 分支自己的顶端提交 SHA**——因为合并之后分支顶端本身已经成了 main 的祖先，最近的共同祖先自然就是它自己！所以判断「分支有没有合进 main」正确命令是 `git merge-base --is-ancestor feature main`（退出码 0 表示已合入），而不是比较 merge-base 是不是等于老分叉点。

第二，不知道 `--is-ancestor` 的退出码有三态：不是祖先返回 **1**（这是正常的布尔否定结果，不是命令执行失败！）、引用名写错或不存在返回 **128**、是祖先返回 **0**，而且成功或失败判定（0/1）时 stdout 都是**空字符串**（它不打印任何哈希，只通过退出码回答 yes/no）。

第三，以为 `--fork-point` 和普通的 `merge-base` 永远算出来一样。在分支从 `m2` 切出后上游 `main` 被回退重写到 `m1` 的场景下，本机实测普通 `merge-base` 算出 `m1` 而 `--fork-point` 算出 `m2`——因为 `--fork-point` 会翻上游分支的 **reflog（引用日志）**，把上游历史上待过的旧位置也纳入候选集来找共同祖先。本文用 Node 在隔离临时仓库里把这五种行为全部实机验证。

## 操作与核心参数

下面这份完整 Node.js（ESM）脚本封装了 `runGit`（同步子进程调用 git 并隔离 `GIT_CONFIG_NOSYSTEM` 与临时 `GIT_CONFIG_GLOBAL`）、`mergeBase` 与 `isAncestor`（把 0/1/128 三态退出码显式映射成 `'yes'`/`'no'` 或抛出引用无效错误）两个可复用函数，并在临时 Git 仓库里完整复现「上游分支 reset 回退改写后 `merge-base` 与 `--fork-point` 返回不同提交」的核心场景。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function runGit(repo, env, args) {
  const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', windowsHide: true });
  return { status: r.status, out: (r.stdout || '').trim(), err: r.stderr || '' };
}

function mergeBase(repo, env, a, b, useForkPoint = false) {
  const args = ['merge-base'];
  if (useForkPoint) args.push('--fork-point');
  args.push(a, b);
  const r = runGit(repo, env, args);
  if (r.status !== 0) return null;
  return r.out;
}

function isAncestor(repo, env, a, b) {
  const r = runGit(repo, env, ['merge-base', '--is-ancestor', a, b]);
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new Error('git merge-base --is-ancestor failed (bad revision or usage): status=' + r.status + ' ' + r.err);
}

function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mbcore-'));
  try {
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'g.ini'), GIT_PAGER: 'cat', LC_ALL: 'C' };
    delete env.GIT_CONFIG_PARAMETERS;
    runGit(repo, env, ['init', '-q', '-b', 'main']);
    runGit(repo, env, ['config', 'user.name', 'Demo']);
    runGit(repo, env, ['config', 'user.email', 'demo@example.com']);

    const commit = (file, text, msg) => {
      fs.writeFileSync(path.join(repo, file), text, 'utf8');
      runGit(repo, env, ['add', '--', file]);
      runGit(repo, env, ['commit', '-qm', msg]);
      return runGit(repo, env, ['rev-parse', 'HEAD']).out;
    };

    commit('f.txt', 'm0\n', 'm0');
    const m1 = commit('f.txt', 'm1\n', 'm1');
    const m2 = commit('f.txt', 'm2\n', 'm2');
    runGit(repo, env, ['checkout', '-qb', 'feature']);
    commit('feat.txt', 'feat\n', 'feat');
    runGit(repo, env, ['checkout', '-q', 'main']);
    runGit(repo, env, ['reset', '-q', '--hard', m1]);

    const mb = mergeBase(repo, env, 'main', 'feature');
    const fp = mergeBase(repo, env, 'main', 'feature', true);
    if (mb !== m1 || fp !== m2 || mb === fp) {
      throw new Error('unexpected mb/fp: ' + JSON.stringify({ mb, fp, m1, m2 }));
    }
    if (isAncestor(repo, env, m1, 'feature') !== true) throw new Error('m1 should be ancestor of feature');
    if (isAncestor(repo, env, m2, 'main') !== false) throw new Error('m2 should not be ancestor of reset main');
    let threwBadRef = false;
    try {
      isAncestor(repo, env, 'definitely_missing_ref_123', 'main');
    } catch {
      threwBadRef = true;
    }
    if (!threwBadRef) throw new Error('bad ref should throw');
    console.log('git merge-base vs fork-point and is-ancestor checks passed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

main();
```

| 本机实测结果（Git 2.45.2.windows.1） | 作用与输出格式 | 本机实测结果（Git 2.45.2.windows.1） |
|---|---|---|
| `git merge-base A B` | 输出 A 与 B 两个提交最近的共同祖先（best common ancestor）的 40 位小写十六进制提交 SHA；成功退出码 0，stdout 末尾带换行 | 本机测试返回精确 40 位匹配 `^[0-9a-f]{40}$` 的 SHA，`git cat-file -t` 验证类型为 `commit`；交换参数 `merge-base B A` 返回结果对称相同 |
| `git merge-base --is-ancestor A B` | 只通过退出码回答「A 是否是 B 的祖先」：是返回 **0**，不是返回 **1**，引用无效/用法错返回 **128**；0 和 1 时 stdout 均为空 | 实测三种场景退出码精确为 **0 / 1 / 128**，且返回 0 时原始 stdout 字节为 `''`（空字符串）——脚本必须检查退出码而不能用 `rc != 0` 一律当报错，也不能 parse stdout 找哈希 |
| 两分支无共同祖先时的 `git merge-base A B` | 找不到共同祖先时返回退出码 **1**、stdout 为空（与「有共同祖先但正常返回」由退出码区分） | 用 `checkout --orphan` 新建无共享历史的孤立分支后测试：`merge-base main <孤立分支SHA>` 退出码精确为 **1** 且 stdout 为空 |
| `git merge-base --fork-point <ref> <commit>` | 借助 `<ref>` 的 reflog 历史位置查找 `<commit>`（省略时默认 HEAD）与上游的分叉点 | 上游 `main` 有 `m1`、`m2` 两提交，`feature` 从 `m2` 切出后 `main` 被 `reset --hard m1` 回退：普通 `merge-base` 返回 `m1`，而 `--fork-point main feature` 通过 reflog 找回 `m2`，两者实测不同；上游未改写时两者一致 |
| `git merge-base --octopus A B C...` | 计算多个分支共同祖先（八爪鱼共同祖先），用于多方合并场景 | 从共同基点 `c0` 切出三条互不相干的修改分支后 `--octopus main feature other` 返回单行 `c0`（恰好一行输出）；两条完全无共同历史的孤立分支间 `--octopus` 同样返回退出码 1 与空输出 |
| `git merge-base --independent A B C...` | 从给定的提交集合中过滤掉「是其它给定提交的祖先」的项，只保留极大独立集 | 同时传入分支顶端 `t1`、`t2` 与它们的祖先 `c0` 时，`c0` 被滤掉，只返回 **2 行**（`t1` 和 `t2` 的 SHA 集合）；若一个分支顶端本身是另一分支顶端的祖先，只剩 **1 行**后代分支顶端 |
| 分支已 merge 进 main 后的 `merge-base` 变化 | 一旦分支被合并进主干，分支顶端成为主干的祖先，merge-base 就会推进到分支顶端（或更新的共同祖先） | 实测 `git merge --no-ff b1` 合并后 `merge-base main b1` 返回精确等于 `b1` 分支顶端 SHA（不再是最初分叉点 `c0`），同时 `--is-ancestor b1 main` 返回 0；cherry-pick 相同改动的提交因 commit 对象不同，`--is-ancestor 原SHA main` 仍返回 1 |
| 引用解析与短 SHA / 附注标签 | `merge-base` 接受分支名、标签、短 SHA 等可解析为提交的引用，输出统一归一为提交 SHA | 8 位短 SHA 可正常用于 `--is-ancestor` 并被 `rev-parse` 展开为完整 40 位；指向提交 `mainSha` 的附注标签对象（`cat-file -t` 为 `tag`，其对象 SHA 不等于提交 SHA）传给 `merge-base` 后输出自动解引用为该提交 SHA |

## 实战场景：上游主干 force push / rebase 改写后计算本地特性分支该重放哪些提交——为什么普通 merge-base 会把已丢弃的旧上游提交混进来

在团队协作里有一种相当常见但处理起来很棘手的情况：你基于主干 `main` 拉了一个特性分支 `feature` 写了几个提交，之后上游维护者用 `git reset` 或交互式 rebase **改写了 `main` 的历史并 force push**（或者你在本地为了对齐新上游对 `main` 做了回退重置）。现在你想在脚本里算出「`feature` 上哪些提交是我们自己的新提交、哪些是当初从老上游带过来应该剥离的」。

直觉上用 `git rev-list main..feature`（列出在 feature 上但不在 main 上的提交）或者拿 `git merge-base main feature` 当分界点，在普通线性推进时挺好用。可一旦上游历史被改写回退，情况就变了。本机基础实测第 6 项（`upstream_reset_rewrite_makes_fork_point_m2_differ_from_merge_base_m1_bool`）构造了一个最小而精确的重现仓库：

1. `main` 上依次提交 `m0 → m1 → m2`；
2. 从当前 `main`（指向 `m2`）切出分支 `feature`，并在上面提交了一个业务提交 `feat1`（此时 `feature` 的历史链是 `m0 → m1 → m2 → feat1`，也就是说 **`m2` 本身就在 `feature` 的祖先链里**）；
3. 切回 `main`，执行 `git reset --hard m1` 把主干硬回退到 `m1`（此时 `main` 的当前顶端是 `m1`，`m2` 从 `main` 分支指针可达范围里被甩掉了——但注意 **`m2` 仍然记录在 `main` 分支的 reflog 引用日志里**，作为上一次 HEAD 位置！）。

现在对 `main` 和 `feature` 分别跑两条命令：
- 普通 `git merge-base main feature` 返回 **`m1`**。道理很简单：它只在「当前 `main` 可达祖先」与「`feature` 可达祖先」的交集中找最近公共祖先——`m2` 已经不在当前 `main` 的可达祖先集里了，交集里最新的是 `m1`。
- 而 `git merge-base --fork-point main feature` 返回 **`m2`**！因为 `--fork-point` 会额外读取 `main` 的 **reflog** 里记录过的历史位置（其中包含刚刚被 reset 掉的 `m2`），并拿这些 reflog 位置分别与 `feature` 求共同祖先后选出最优的一个。`m2` 本身就是 `feature` 的直接父链祖先，所以最优公共祖先被选回了 `m2`！

这就是为什么 `git rebase` 底层理解「分支从哪里分叉出来」时偏爱 fork-point 逻辑：当上游引用移动或回退后，普通 merge-base 可能把上游已经抛弃的旧提交错认成「分支与上游的共同基点」，从而把本不该属于分支工作量的上游旧提交卷进重放范围；而 `--fork-point` 借助 reflog 还原了「分支当初实际切出来的那个真实历史点」`m2`。本机基础第 6 项实测精确验证了 `mb == m1`、`fp == m2` 且 `mb != fp`；进阶第 6 项则对照验证了另一种常见拓扑——如果 `feature` 分支切出后**没有动过**，只是 `main` 正常向前新增了提交（`main` 前移但没回退丢历史），此时普通 `merge-base` 和 `--fork-point` 结果**依然一致**（都等于最初分叉点 `c0`）。这帮你划清了「什么时候两者等价、什么时候会分叉」的边界。

第二个实战要点是**判断分支是否已合并进主干**。很多人在 CI 清理分支脚本里写「先算 `base = merge-base main feature`，如果 `base == merge-base main $(merge-base...)`」之类的复杂判断，其实官方给了直接原语 `git merge-base --is-ancestor feature main`。本机基础第 5、8 项与进阶第 7 项把它的边界讲得明明白白：
- 未合并时 `feature` 不是 `main` 的祖先，`--is-ancestor` 返回退出码 **1**；
- 执行 `git merge --no-ff feature` 合并后，`--is-ancestor` 返回 **0**，同时普通 `merge-base main feature` 的值直接变成了 `feature` 顶端的提交 SHA（因为分支顶端本身就是祖先链上的点了）——如果你按「merge-base 等于最初分叉点才说明没合并」去写逻辑，合并后这里会误判！
- 更微妙的对照在进阶第 7 项：如果我们把 `feature` 的改动 **cherry-pick** 到 `main`（把补丁复制应用生成了一个全新 SHA 的新提交，而不是把原提交对象纳入祖先链），改动内容明明已经进了 `main`，但 `git merge-base --is-ancestor <原提交SHA> main` 返回的依然是 **1**！因为 `--is-ancestor` 检查的是**提交对象图谱上的祖先可达关系**（看的是 commit 哈希链），不是补丁内容等价性！如果你的工作流大量使用 `git cherry-pick` 或 squash 合并（压缩合并也会生成新提交哈希），靠 `--is-ancestor` 判断「补丁是否已应用」会漏判——那种场景要用 `git cherry` 或基于补丁 ID（`git patch-id`）比较补丁等价性，而不能靠祖先关系。

第三点是脚本集成的健壮性细节。`--is-ancestor` 的退出码 **0 / 1 / 128** 必须分开处理：写 shell 或 Python/Node 包装函数时最常见错误是 `if r.returncode != 0: raise Error(...)`——这会把「正常返回否（1）」当成命令崩溃抛异常！本文 `coreCode` 里的 `isAncestor` 明确写了 `0 → true`、`1 → false`、其它值（如引用名打错的 `128`）抛带 stderr 的错误异常。另外无共同祖先时普通 `merge-base` 也是返回退出码 **1** 且 stdout 为空（本机基础第 5 项验证孤立分支场景），如果你不加判断直接把空 stdout 当 SHA 往下游传，后面 `git checkout ""` 之类命令就会报莫名其妙的错——包装函数 `mergeBase` 应该在非零退出时返回 `null`（或显式抛自定义「无共同祖先」错误）并在上层处理。

还有两个命令选项在多分支脚本里很顺手。`--octopus A B C` 一次算多个引用的共同祖先（本机实测三条从同基点分叉的分支返回单行共同基点 SHA；如果其中包含完全无共同历史的孤立分支，与两参数形式一样返回退出码 1 和空输出，见进阶第 4 项）。`--independent` 则专门用于「从一组提交里挑出没被其它给定提交包含的极大端点」：把分支顶端和它的祖先混在一起传给它，祖先会被滤掉（实测传两个分支顶端加它们的祖先 `c0` 返回恰好 2 行、且不含 `c0`；若一个是另一个的祖先则只剩 1 行，见进阶第 5 项），清理「已经被合并包含的旧分支指针集合」时非常实用。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(repo, env, args) {
  const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', windowsHide: true });
  return { status: r.status, out: (r.stdout || '').trim(), rawOut: r.stdout || '', err: r.stderr || '' };
}

function makeRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mbase-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'g.ini'), GIT_PAGER: 'cat', LC_ALL: 'C' };
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG_COUNT;
  git(repo, env, ['init', '-q', '-b', 'main']);
  git(repo, env, ['config', 'user.name', 'Tester']);
  git(repo, env, ['config', 'user.email', 'test@example.com']);
  return { base, repo, env };
}

function commitFile(repo, env, name, content, msg) {
  fs.writeFileSync(path.join(repo, name), content, 'utf8');
  git(repo, env, ['add', '--', name]);
  git(repo, env, ['commit', '-qm', msg]);
  return git(repo, env, ['rev-parse', 'HEAD']).out;
}

function cleanup(base) {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}

const SHA40 = /^[0-9a-f]{40}$/;

function main() {
  const checks = {};

  {
    const { base, repo, env } = makeRepo();
    try {
      const c0 = commitFile(repo, env, 'f.txt', 'v0\n', 'c0');
      git(repo, env, ['checkout', '-qb', 'feature']);
      const f1 = commitFile(repo, env, 'feat.txt', 'feat\n', 'feat1');
      git(repo, env, ['checkout', '-q', 'main']);
      const m1 = commitFile(repo, env, 'main1.txt', 'm1\n', 'm1');
      const mb = git(repo, env, ['merge-base', 'main', 'feature']);
      const mbRev = git(repo, env, ['merge-base', 'feature', 'main']);
      const fp = git(repo, env, ['merge-base', '--fork-point', 'main', 'feature']);
      checks['merge_base_common_ancestor_sha_and_symmetry_and_no_fork_divergence_bool'] = (
        mb.status === 0 && mb.out === c0 && mbRev.out === c0 && fp.out === c0 && mb.err === ''
      );
      checks['is_ancestor_exit_codes_0_1_128_and_empty_stdout_bool'] = (
        git(repo, env, ['merge-base', '--is-ancestor', c0, 'feature']).status === 0
        && git(repo, env, ['merge-base', '--is-ancestor', 'feature', c0]).status === 1
        && git(repo, env, ['merge-base', '--is-ancestor', 'no_such_branch_xyz', c0]).status === 128
        && git(repo, env, ['merge-base', '--is-ancestor', c0, 'feature']).rawOut === ''
      );
      checks['merge_base_outputs_full_40_lowercase_hex_commit_sha_bool'] = (
        SHA40.test(mb.out) && git(repo, env, ['cat-file', '-t', mb.out]).out === 'commit'
        && git(repo, env, ['merge-base', 'main', 'feature']).out !== f1 && mb.out !== m1
      );

      // octopus on three diverged branches from c0
      git(repo, env, ['branch', 'other', 'main']);
      git(repo, env, ['checkout', '-q', 'other']);
      commitFile(repo, env, 'other.txt', 'o\n', 'o1');
      const oct = git(repo, env, ['merge-base', '--octopus', 'main', 'feature', 'other']);
      checks['octopus_three_branches_single_common_ancestor_line_bool'] = (
        oct.status === 0 && oct.out === c0 && oct.out.split('\n').length === 1
      );
    } finally {
      cleanup(base);
    }
  }

  {
    const { base, repo, env } = makeRepo();
    try {
      const c0 = commitFile(repo, env, 'f.txt', 'v0\n', 'c0');
      git(repo, env, ['checkout', '-q', '--orphan', 'orphan2']);
      git(repo, env, ['rm', '-rf', '.']);
      const osha = commitFile(repo, env, 'o.txt', 'orphan\n', 'o0');
      const res = git(repo, env, ['merge-base', 'main', osha]);
      checks['no_common_ancestor_merge_base_rc_1_and_empty_stdout_bool'] = (
        res.status === 1 && res.rawOut === '' && osha !== c0
      );
    } finally {
      cleanup(base);
    }
  }

  {
    const { base, repo, env } = makeRepo();
    try {
      commitFile(repo, env, 'f.txt', 'v0\n', 'm0');
      const m1 = commitFile(repo, env, 'f.txt', 'v1\n', 'm1');
      const m2 = commitFile(repo, env, 'f.txt', 'v2\n', 'm2');
      git(repo, env, ['checkout', '-qb', 'feature']);
      commitFile(repo, env, 'feat.txt', 'feat\n', 'feat1');
      git(repo, env, ['checkout', '-q', 'main']);
      git(repo, env, ['reset', '-q', '--hard', m1]);
      const mb = git(repo, env, ['merge-base', 'main', 'feature']);
      const fp = git(repo, env, ['merge-base', '--fork-point', 'main', 'feature']);
      checks['upstream_reset_rewrite_makes_fork_point_m2_differ_from_merge_base_m1_bool'] = (
        mb.status === 0 && fp.status === 0 && mb.out === m1 && fp.out === m2 && mb.out !== fp.out
      );
    } finally {
      cleanup(base);
    }
  }

  {
    const { base, repo, env } = makeRepo();
    try {
      const c0 = commitFile(repo, env, 'f.txt', 'v0\n', 'base');
      git(repo, env, ['checkout', '-qb', 'b1']);
      const t1 = commitFile(repo, env, 'a1.txt', 'a1\n', 'b1');
      git(repo, env, ['checkout', '-q', 'main']);
      const t2 = commitFile(repo, env, 'a2.txt', 'a2\n', 'main2');
      const ind = git(repo, env, ['merge-base', '--independent', t1, t2, c0]);
      const lines = ind.out.split('\n').filter(Boolean);
      checks['independent_filters_ancestor_c0_leaving_two_maximal_branch_tips_bool'] = (
        ind.status === 0 && lines.length === 2 && new Set(lines).size === 2
        && lines.includes(t1) && lines.includes(t2) && !lines.includes(c0)
      );

      git(repo, env, ['checkout', '-q', 'main']);
      git(repo, env, ['merge', '-q', '--no-ff', 'b1', '-m', 'merge b1']);
      const mainAfterMerge = git(repo, env, ['rev-parse', 'main']).out;
      const mbAfter = git(repo, env, ['merge-base', 'main', 'b1']);
      checks['after_merging_branch_merge_base_equals_branch_tip_and_is_ancestor_0_bool'] = (
        mbAfter.out === t1 && git(repo, env, ['merge-base', '--is-ancestor', 'b1', 'main']).status === 0
        && mainAfterMerge !== t1
      );
    } finally {
      cleanup(base);
    }
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
merge_base_common_ancestor_sha_and_symmetry_and_no_fork_divergence_bool=true
is_ancestor_exit_codes_0_1_128_and_empty_stdout_bool=true
merge_base_outputs_full_40_lowercase_hex_commit_sha_bool=true
octopus_three_branches_single_common_ancestor_line_bool=true
no_common_ancestor_merge_base_rc_1_and_empty_stdout_bool=true
upstream_reset_rewrite_makes_fork_point_m2_differ_from_merge_base_m1_bool=true
independent_filters_ancestor_c0_leaving_two_maximal_branch_tips_bool=true
after_merging_branch_merge_base_equals_branch_tip_and_is_ancestor_0_bool=true
```

![Git merge-base 与 --fork-point 实测：上游 reset 重写后的分叉点差异、--is-ancestor 0/1/128 退出码与 octopus/independent 终端实测输出截图](/images/git-merge-base-fork-point-output.png)

基础脚本 8 行输出全部为 `true`，全部在自建临时目录下的隔离 Git 仓库（独立 `GIT_CONFIG_NOSYSTEM = 1`、临时全局配置、本地 user 配置，不碰用户真实仓库与全局 git 配置）里执行真实 `git` 子进程，测试后自动 `rmSync` 清理。第一、二、三项验证基础图谱与输出契约：`merge_base_common_ancestor_sha_and_symmetry_and_no_fork_divergence_bool=true` 确认 `feature` 从 `c0` 切出、`main` 前进后共同祖先精确为 `c0`、交换参数顺序结果对称一致且未改写时 `--fork-point` 也等于 `c0`；`is_ancestor_exit_codes_0_1_128_and_empty_stdout_bool=true` 精确测出「是祖先 rc=0、非祖先 rc=1、不存在引用 rc=128」，且 `rc = 0` 时原始 stdout 为 `''` 空串；`merge_base_outputs_full_40_lowercase_hex_commit_sha_bool=true` 验证输出匹配 `/^[0-9a-f]{40}$/`、`cat-file -t` 类型为 `'commit'` 且确实不是分支自身顶端提交。

多方与无共同祖先两项：`octopus_three_branches_single_common_ancestor_line_bool=true` 验证三条从 `c0` 各自分叉的分支 `--octopus` 返回单行 `c0`；`no_common_ancestor_merge_base_rc_1_and_empty_stdout_bool=true` 用 `--orphan` 创建的孤立分支（经 `git rm -rf .` 清空索引后独立提交）与 `main` 查询 merge-base，确认退出码为 1 且原始 stdout 为空（同时验证两提交哈希确实不同）。

核心分叉点差异与集合过滤三项：`upstream_reset_rewrite_makes_fork_point_m2_differ_from_merge_base_m1_bool=true` 完整重现 `m1→m2` 后从 `m2` 切分支再 `reset main` 回 `m1` 的拓扑，精确断言普通 merge-base 输出等于 `m1`、`--fork-point` 输出等于 `m2` 且两者不等；`independent_filters_ancestor_c0_leaving_two_maximal_branch_tips_bool=true` 验证 `--independent` 把作为其它给定提交祖先的 `c0` 滤掉，只留两个分支顶端两个 SHA（无重复、集合精确匹配）；`after_merging_branch_merge_base_equals_branch_tip_and_is_ancestor_0_bool=true` 验证 `--no-ff` 合并后 `merge-base main b1` 变为分支 `b1` 的顶端提交 `t1`（而合并提交 `mainAfterMerge` 本身不等于 `t1`），`--is-ancestor` 同时变为 0。

## 常见报错与排查对照

在脚本里使用 `git merge-base` 的常见错误与正确处理方式对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `--is-ancestor` 判断「不是祖先」的分支时脚本抛异常退出 | 错误地把所有非零退出码（包括正常的布尔否定码 1）当成执行错误 | 显式区分退出码：0 返回 true，1 返回 false，其它码（如 128）才当执行/引用错误处理 |
| 解析 `git merge-base --is-ancestor` 的 stdout 想拿一个 commit SHA，拿到空串 | `--is-ancestor` 是布尔查询只通过退出码表达结果，不往 stdout 打印 SHA | 改用退出码判断；要拿共同祖先哈希用不带 `--is-ancestor` 的 `git merge-base A B` |
| 上游 force push 回退后普通 merge-base 算出的分叉点不是分支当初切出的位置 | 普通 merge-base 只看上游当前分支顶端可达祖先，丢掉了已被 reset 的上游旧提交 | 上游 reflog 仍在的前提下改用 `git merge-base --fork-point 上游引用 分支引用` 借助 reflog 找原分叉点 |
| 分支已经 merge 进主干后，用 merge-base 值判断「未合并」逻辑出错 | 合并后共同祖先已推进到分支顶端本身，merge-base 不再是旧分叉点 | 判断「是否已合入」直接用 `git merge-base --is-ancestor 分支 主干` 的退出码 0 |
| 工作流大量使用 squash merge / cherry-pick，`--is-ancestor` 判断改动是否已应用漏判 | squash 和 cherry-pick 生成全新 commit SHA，原提交对象不在目标分支祖先链里 | 祖先判断只用于普通 merge/fast-forward 拓扑；补丁内容等价场景改用 `git cherry` 或 `git patch-id` |
| 对无共同祖先的孤立历史分支取 merge-base 后把空字符串当合法 SHA 继续执行 git 命令 | 无共同祖先时 `merge-base` 返回退出码 1 和空 stdout，未检查退出码直接往下传 | 检查退出码非 0 时返回 null 或抛出明确异常；跨独立历史仓库合并需求用 `--allow-unrelated-histories` 等业务命令自行决策 |

## 进阶实测：`--fork-point` 省略参数默认 HEAD、短 SHA 与附注标签解引用、孤立双根 octopus、`--independent` 单后代与 cherry-pick 非祖先

进阶脚本 7 项引用解析、默认参数与提交图语义测试全部为 `true`，补齐包装函数需要处理的边角行为。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(repo, env, args) {
  const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', windowsHide: true });
  return { status: r.status, out: (r.stdout || '').trim(), err: r.stderr || '' };
}

function makeRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mbadv-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'g.ini'), GIT_PAGER: 'cat', LC_ALL: 'C' };
  delete env.GIT_CONFIG_PARAMETERS;
  git(repo, env, ['init', '-q', '-b', 'main']);
  git(repo, env, ['config', 'user.name', 'Tester']);
  git(repo, env, ['config', 'user.email', 'test@example.com']);
  return { base, repo, env };
}

function commitFile(repo, env, name, content, msg) {
  fs.writeFileSync(path.join(repo, name), content, 'utf8');
  git(repo, env, ['add', '--', name]);
  git(repo, env, ['commit', '-qm', msg]);
  return git(repo, env, ['rev-parse', 'HEAD']).out;
}

function cleanup(base) {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}

function main() {
  const checks = {};

  {
    const { base, repo, env } = makeRepo();
    try {
      commitFile(repo, env, 'f.txt', 'v1\n', 'c1');
      git(repo, env, ['checkout', '-qb', 'feature']);
      commitFile(repo, env, 'feat.txt', 'f1\n', 'f1');
      git(repo, env, ['checkout', '-q', 'main']);
      const fHead = git(repo, env, ['rev-parse', 'feature']).out;
      // In feature branch with HEAD=feature, --fork-point main (omitting 2nd commit arg) defaults to HEAD
      git(repo, env, ['checkout', '-q', 'feature']);
      const fpDefault = git(repo, env, ['merge-base', '--fork-point', 'main']);
      const fpExplicit = git(repo, env, ['merge-base', '--fork-point', 'main', fHead]);
      checks['fork_point_omitted_commit_defaults_to_head_bool'] = (
        fpDefault.status === 0 && fpDefault.out === fpExplicit.out && fpExplicit.out.length === 40
      );

      const short8 = fHead.slice(0, 8);
      const ancShort = git(repo, env, ['merge-base', '--is-ancestor', short8, 'feature']);
      checks['short_8_hex_sha_accepted_by_is_ancestor_and_rev_parse_expands_bool'] = (
        ancShort.status === 0 && git(repo, env, ['rev-parse', short8]).out === fHead
      );

      // Annotated tag object resolves to commit SHA in merge-base output
      const mainSha = git(repo, env, ['rev-parse', 'main']).out;
      git(repo, env, ['tag', '-a', 'v1', '-m', 'annotated tag']);
      const tagObjSha = git(repo, env, ['rev-parse', 'v1']).out;
      const tagType = git(repo, env, ['cat-file', '-t', tagObjSha]).out;
      const mbTag = git(repo, env, ['merge-base', 'v1', 'feature']);
      checks['annotated_tag_dereferenced_to_commit_in_merge_base_output_bool'] = (
        tagType === 'tag' && tagObjSha !== mainSha && mbTag.status === 0
        && git(repo, env, ['cat-file', '-t', mbTag.out]).out === 'commit'
      );

      // Two unrelated roots: octopus across unrelated branches rc 1
      git(repo, env, ['checkout', '-q', '--orphan', 'root2']);
      git(repo, env, ['rm', '-rf', '.']);
      commitFile(repo, env, 'unrelated.txt', 'u\n', 'root2 commit');
      const octUnrel = git(repo, env, ['merge-base', '--octopus', 'main', 'root2']);
      checks['octopus_across_unrelated_roots_rc_1_empty_stdout_bool'] = (
        octUnrel.status === 1 && octUnrel.out === ''
      );
    } finally {
      cleanup(base);
    }
  }

  {
    const { base, repo, env } = makeRepo();
    try {
      const c0 = commitFile(repo, env, 'f.txt', '0\n', 'c0');
      git(repo, env, ['checkout', '-qb', 'topic']);
      commitFile(repo, env, 't.txt', 't\n', 't1');
      const topicTip = git(repo, env, ['rev-parse', 'HEAD']).out;
      // main has c0 only -> topic not ancestor of main, main tip c0 IS ancestor of topic -> independent keeps only topicTip
      const indAnc = git(repo, env, ['merge-base', '--independent', 'main', topicTip]);
      checks['independent_with_ancestor_branch_keeps_only_descendant_tip_single_line_bool'] = (
        indAnc.status === 0 && indAnc.out === topicTip && indAnc.out.split('\n').length === 1 && c0 !== topicTip
      );

      // --fork-point searches main reflog: after main advances to m1 (branch still at c0), merge-base is c0, fork-point uses reflog entries also finds c0
      git(repo, env, ['checkout', '-q', 'main']);
      const m1 = commitFile(repo, env, 'f.txt', 'm1\n', 'm1');
      const mbNow = git(repo, env, ['merge-base', 'main', 'topic']).out;
      const fpNow = git(repo, env, ['merge-base', '--fork-point', 'main', 'topic']).out;
      checks['advanced_upstream_without_branch_move_merge_base_and_fork_point_still_agree_bool'] = (
        mbNow === c0 && fpNow === c0 && git(repo, env, ['rev-parse', 'main']).out === m1
      );

      // cherry-picked equivalent commit: patch-id equivalence vs merge-base not treating cherry-picked patch as ancestor commit
      git(repo, env, ['checkout', '-qb', 'cherry_test']);
      commitFile(repo, env, 'c.txt', 'cherry content\n', 'cherry src');
      const cherrySha = git(repo, env, ['rev-parse', 'HEAD']).out;
      git(repo, env, ['checkout', '-q', 'main']);
      git(repo, env, ['cherry-pick', '--no-edit', cherrySha]);
      // main tip now contains cherry-picked patch but NOT the original commit object cherrySha
      const ancOrig = git(repo, env, ['merge-base', '--is-ancestor', cherrySha, 'main']).status;
      checks['cherry_picked_equivalent_change_is_not_commit_ancestor_is_ancestor_rc_1_bool'] = ancOrig === 1;
    } finally {
      cleanup(base);
    }
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
fork_point_omitted_commit_defaults_to_head_bool=true
short_8_hex_sha_accepted_by_is_ancestor_and_rev_parse_expands_bool=true
annotated_tag_dereferenced_to_commit_in_merge_base_output_bool=true
octopus_across_unrelated_roots_rc_1_empty_stdout_bool=true
independent_with_ancestor_branch_keeps_only_descendant_tip_single_line_bool=true
advanced_upstream_without_branch_move_merge_base_and_fork_point_still_agree_bool=true
cherry_picked_equivalent_change_is_not_commit_ancestor_is_ancestor_rc_1_bool=true
```

前三项测试引用解析与省略参数行为：`fork_point_omitted_commit_defaults_to_head_bool=true` 在切到 `feature` 分支后只传一个参数运行 `git merge-base --fork-point main`（省略第二个提交参数），验证返回结果与显式传 `feature` 完整 SHA 完全一致——官方约定第二个参数省略时默认取 `HEAD`，写包装函数给默认参数时要记住它会受**子进程 `cwd` 当前分支**影响（包装函数里 `cwd` 是哪个工作区就取哪个工作区的 HEAD，并发脚本最好显式传第二个参数避免歧义）；`short_8_hex_sha_accepted_by_is_ancestor_and_rev_parse_expands_bool=true` 验证 8 位短 SHA 可直接作为 `--is-ancestor` 参数返回退出码 0，且 `git rev-parse <短SHA>` 展开回相同的完整 40 位提交哈希；`annotated_tag_dereferenced_to_commit_in_merge_base_output_bool=true` 创建附注标签 `v1` 并验证标签对象自身哈希与提交哈希不同（`rev-parse v1` 是标签对象 SHA，`cat-file -t` 为 `'tag'`），把标签名传给 `merge-base v1 feature` 后返回的 SHA 经 `cat-file -t` 确认是 `'commit'`（Git 自动把标签解引用到其指向的提交再参与共同祖先计算，不会输出标签对象哈希）。

孤立历史与 `--independent` 单分支项：`octopus_across_unrelated_roots_rc_1_empty_stdout_bool=true` 验证 `--octopus` 面对两条完全无共同祖先的独立根提交分支时同样返回退出码 **1** 和空字符串输出（多方共同祖先不存在时与两参数形式遵循相同的失败约定）；`independent_with_ancestor_branch_keeps_only_descendant_tip_single_line_bool=true` 验证当传入的两个分支中 `main`（顶端 `c0`）本身就是另一分支 `topic`（顶端 `topicTip`）的祖先时，`merge-base --independent` 把祖先 `c0` 过滤掉，只返回后代分支顶端那一行 SHA（`indAnc.out === topicTip` 且按换行拆分只有 1 行）。

最后两项验证上游正常前移与 cherry-pick 内容等价性边界：`advanced_upstream_without_branch_move_merge_base_and_fork_point_still_agree_bool=true` 对照基础第 6 项的回退改写场景——当分支仍停在 `c0` 不动、只有 `main` 正常向前推进到 `m1`（历史未被改写，只是线性向前）时，普通 merge-base 和 `--fork-point` **仍然都等于 `c0`** 完全一致（尽管当前 `main` 指针已经是 `m1`），再次精确印证 fork-point 差异只在「上游 reflog 历史与当前分支可达祖先发生特殊偏离（如上游回退丢弃了分支上仍包含的上游提交）」时显现；`cherry_picked_equivalent_change_is_not_commit_ancestor_is_ancestor_rc_1_bool=true` 让分支 `cherry_test` 提交补丁内容 X 生成原提交 `cherrySha`，再 `git cherry-pick` 把相同补丁复制到 `main` 上生成新提交后，运行 `--is-ancestor cherrySha main` 返回退出码 **1**——直观证明 cherry-pick 复制的是补丁差异而非提交身份，原提交对象并不是新 `main` 的祖先，脚本做「分支是否已应用」清理逻辑时务必区分提交祖先与补丁等价两种概念。

## 注意事项与适用边界

- `--fork-point` 依赖 `<ref>` 对应的 reflog（引用日志）记录历史位置；在 reflog 被过期清理（`git reflog expire`/`git gc`）、bare 仓库未开启 reflog 或浅克隆（shallow clone）等场景下，reflog 信息可能缺失或不完整，结果可能退化为普通 merge-base。
- 本文 `fork-point` 返回 `m2` 的差异复现基于非 bare 本地仓库默认开启 `core.logAllRefUpdates`（分支 reflog 默认记录）；`core.logAllRefUpdates=false` 时不应假设 reflog 一定存在。
- `--is-ancestor` 检查提交对象哈希的祖先关系而非补丁内容是否已应用；对 squash merge、cherry-pick、patch 手工套用产生的等价改动会返回「非祖先」（rc 1）。
- 包装脚本调用 git 时建议像本文一样显式设置 `GIT_CONFIG_NOSYSTEM=1` 和隔离的 `GIT_CONFIG_GLOBAL` 并设置仓库本地 `user.name`/`user.email`，避免全局配置（如 `merge.ff`、别名或签名配置）或缺失提交身份干扰自动化测试行为。

