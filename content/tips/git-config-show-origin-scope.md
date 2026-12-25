---
title: Git 配置溯源实战：git config --show-origin --show-scope、-z NUL 分隔解析、五层优先级与退出码
slug: git-config-show-origin-scope
summary: 实测 git config 来源与作用域参数、-z 解析格式、五层优先级和退出码矩阵。
category: git-github
tools:
- git
- nodejs
toolVersion: Git 2.45.2.windows.1 + Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-29'
publishedAt: '2026-10-29'
tags:
- git
- git-config
- 配置优先级
- includeif
- 脚本解析
---

排查「我的 git 配置明明改了为什么不生效」时，用 `git config --list --show-origin --show-scope` 一次性看清每个键来自哪个文件、属于哪一层作用域，写解析脚本时再加 `-z`（`--null`）并用「`key` 与 `value` 之间是换行符 `\n`」的规则解析。

Git 的配置来源非常多：系统级（system）、用户全局（global）、仓库本地（local）、worktree 专属（worktree）、`include` 或 `includeIf` 引入的外部文件、命令行 `-c` 参数、以及 `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_*` 环境变量。线上 CI 或者同事电脑里某个 `core.sshCommand`、`http.proxy`、`user.email` 没按预期生效，99% 是因为有更高优先级的来源把它覆盖了，或者 `include` 引入顺序跟你想的不一样。

但要让脚本自动解析 `git config` 的输出，光看非 `-z` 的文本格式极易翻车：路径带空格或反斜杠时 Git 会给路径套上双引号并把反斜杠转义成 `\\`；`--default` 参数并不是所有读取模式都能用（配 `--get-all` 直接退出码 129）；多值键直接 `git config key value` 赋值会报退出码 5。本文在隔离的临时全局/系统配置环境中把这些问题全部实机跑了一遍。

## 操作与核心参数

下面这份 Node.js（ESM）脚本封装了两个可复用函数：`parseTriplesZ` 把带 `--show-origin --show-scope` 的 `-z` 输出解析成 `{ scope, origin, key, value }` 结构数组，`explainKey` 列出指定配置键在所有来源中的出现记录与最终生效值（对应 `git config --get` 的最后一条）。脚本在临时目录自建隔离的 Git 仓库与配置文件完成断言，不读写你的真实全局配置。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function parseTriplesZ(buf) {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  if (text.length === 0) return [];
  const body = text.endsWith('\0') ? text.slice(0, -1) : text;
  const parts = body.split('\0');
  const rows = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const scope = parts[i];
    const origin = parts[i + 1];
    const third = parts[i + 2];
    const nl = third.indexOf('\n');
    if (nl === -1) {
      rows.push({ scope, origin, key: null, value: third });
    } else {
      rows.push({ scope, origin, key: third.slice(0, nl), value: third.slice(nl + 1) });
    }
  }
  return rows;
}

function runGit(args, cwd, env) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'buffer', windowsHide: true });
  return {
    status: r.status,
    out: (r.stdout || Buffer.alloc(0)).toString('utf8'),
    buf: r.stdout || Buffer.alloc(0),
    err: (r.stderr || Buffer.alloc(0)).toString('utf8'),
  };
}

export function explainKey(key, { cwd, env }) {
  const list = parseTriplesZ(
    runGit(['config', '-z', '--show-origin', '--show-scope', '--list'], cwd, env).buf,
  ).filter(r => r.key === key);
  const getAll = parseTriplesZ(
    runGit(['config', '-z', '--show-origin', '--show-scope', '--get-all', key], cwd, env).buf,
  ).map(r => r.value);
  const single = runGit(['config', '--get', key], cwd, env);
  return {
    sources: list.map(r => ({ scope: r.scope, origin: r.origin, value: r.value })),
    values: getAll,
    effective: single.status === 0 ? single.out.replace(/\n$/, '') : null,
  };
}

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'explain-cfg-'));
  try {
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    const globalFile = path.join(base, 'global.gitconfig');
    fs.writeFileSync(globalFile, '[demo]\n\tendpoint = https://global.example/api\n\tmode = global-mode\n');
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: globalFile,
      GIT_PAGER: 'cat',
    };
    delete env.GIT_CONFIG_SYSTEM;
    delete env.GIT_CONFIG_PARAMETERS;
    delete env.GIT_CONFIG_COUNT;

    let r = runGit(['init', '-q'], repo, env);
    if (r.status !== 0) throw new Error(r.err);
    r = runGit(['config', 'demo.mode', 'local-mode'], repo, env);
    if (r.status !== 0) throw new Error(r.err);
    runGit(['config', '--add', 'demo.endpoint', 'https://local.example/api'], repo, env);

    const info = explainKey('demo.mode', { cwd: repo, env });
    if (JSON.stringify(info.values) !== JSON.stringify(['global-mode', 'local-mode'])) {
      throw new Error('unexpected mode values: ' + JSON.stringify(info.values));
    }
    if (info.effective !== 'local-mode') throw new Error('local should win');

    const infoEp = explainKey('demo.endpoint', { cwd: repo, env });
    if (infoEp.values[0] !== 'https://global.example/api' || infoEp.values[1] !== 'https://local.example/api') {
      throw new Error('endpoint values mismatch: ' + JSON.stringify(infoEp.values));
    }
    if (infoEp.sources[0].scope !== 'global' || infoEp.sources[1].scope !== 'local') {
      throw new Error('scope order mismatch');
    }
    console.log('git config -z source/scope parser and precedence checks passed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
```

| 本机实测要点 | 输出格式与作用 | 本机实测要点 |
|---|---|---|
| `--show-origin` | 在每条配置前附加来源标识（`file:路径` 或 `command line:`） | 非 `-z` 时用制表符 `\t` 分隔；路径含空格或反斜杠时会用双引号包起来并把 反斜杠 转义为 `\\` |
| `--show-scope` | 在每条配置前附加作用域名称 | 标准作用域有 `system`、`global`、`local`、`worktree`、`command` 五种；`--file` 指定的外部文件显示为 `command` |
| `--show-origin --show-scope` 同时加（非 `-z`） | 输出每行是 `scope\torigin\tkey=value` 三段制表符分隔结构 | `scope` 和 `origin` 内部都不含制表符，按 `\t` 切分成恰好 3 段即可稳定取出 |
| `-z`（`--null`）配合 `--list` 及上述两参数 | 以 NUL（`\0`）替代换行与制表符作记录分隔 | 每 3 个 NUL 分隔 token 为一组：`scope`、`origin`、第三段是 **`key\nvalue`（换行分隔键和值，不是等号！）** |
| `-z` 配合 `--get-all` 及上述两参数 | 单键多值查询同样带 scope 和 origin | 三元组第三段只有 `value` 本身（不含键名和换行），例如 `command\0command line:\0fromcmd\0` |
| `--type=int` / `--type=bool` | 读取值时按指定类型做语法解析和规范化 | `--type=int` 能把十六进制 `0x10` 转成十进制字符串 `16`；`--type=bool` 把 `yes` 规范化为 `true` |
| `--default <值>` | 仅在 `--get` 查询不到对应键时返回默认兜底值 | 只能和 `--get` 搭配！与 `--get-all` 同用直接报 `error: --default is only applicable to --get` 并以退出码 129 退出 |
| `--local` / `--worktree` 等写入位置选项 | 限定读取或写入某一作用域的配置文件 | `--worktree` 等选项要放在 `git config` **子命令之后**（如 `git config --worktree --get k`），放到 `git` 和 `config` 之间会报 `unknown option` 退出码 129 |

## 实战场景：CI 流水线代理配置不生效、提交邮箱错乱，如何用脚本一秒定位是谁覆盖了谁

几乎每个团队都遇到过这类「玄学」配置问题：CI 日志里 `git push` 走了代理超时，检查仓库 `.git/config` 明明写的是 `proxy = http://127.0.0.1:7890`，怎么测都不通；或者开发者抱怨自己提交了代码，作者邮箱却变成了公司默认邮箱，而不是项目目录专属邮箱。

这时候单靠肉眼看文件顺序很容易漏掉三类隐形来源。第一类是 **`include` / `includeIf` 引入的外部文件**：全局 `.gitconfig` 里一行 `[include] path = extra.gitconfig` 就会把外部文件的键值插到全局读取序列里。本机实测（`include_relative_path_origin_points_to_included_file_bool`）确认：相对路径 `extra.gitconfig` 是相对于**包含它的那个 `.gitconfig` 文件所在目录**解析的，而 `--show-origin` 显示的 `file:` 路径精准指向 `extra.gitconfig` 本身，而不是主 `.gitconfig`——这让溯源真正落到了具体文件上。

第二类是 **命令行 `-c` 与 `GIT_CONFIG_*` 环境变量同名同源**。很多人以为 `command line:` 来源一定意味着有人在命令里敲了 `git -c foo=bar`，结果排查半天找不到是谁传的。本机实测 `git_config_env_vars_also_reported_as_command_scope_bool` 证明：通过 `GIT_CONFIG_COUNT=1`、`GIT_CONFIG_KEY_0=demo.envkey`、`GIT_CONFIG_VALUE_0=fromenv` 环境变量注入的配置，在 `--show-origin --show-scope` 里同样显示为 `command` 作用域、`command line:` 来源！如果你的 CI runner 环境里残留了这组变量，它会像 `-c` 一样压在仓库 local 配置之上。

第三类是 **多值键「累加」与「覆盖」的错觉**。像 `demo.multi` 这种同名键在全局写了一行、本地写了两行，`git config --get-all demo.multi` 会把它们全部列出来（先全局 `g1`，再本地 `l1`、`l2`），而 `git config --get demo.multi` 只返回最后一条（本地最后写的值）。因此写读取脚本时先想清楚语义：要收集所有来源列表用 `--get-all`，要拿最终生效标量值用 `--get`（因为 Git 对标量键的覆盖规则就是「后面的赢」，返回最后一条）。另外修改多值键时千万别直接 `git config demo.m newval`，它发现当前作用域有多个值会直接拒绝写入（退出码 5，`warning: demo.m has multiple values`），必须用 `--add` 追加或 `--replace-all` 替换本作用域内的所有匹配值——本机实测 `--replace-all` 只改 local 文件里的值，不会碰 system 和 global 里的同名键。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(args, opts) {
  const r = spawnSync('git', args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'buffer',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: r.status,
    out: (r.stdout || Buffer.alloc(0)).toString('utf8'),
    buf: r.stdout || Buffer.alloc(0),
    err: (r.stderr || Buffer.alloc(0)).toString('utf8'),
  };
}

function parseTriplesZ(buf) {
  const text = buf.toString('utf8');
  if (text.length === 0) return [];
  const trimmed = text.endsWith('\0') ? text.slice(0, -1) : text;
  const parts = trimmed.split('\0');
  const triples = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    triples.push([parts[i], parts[i + 1], parts[i + 2]]);
  }
  return triples;
}

function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gitcfg-b-'));
  try {
    const repo = path.join(base, 'repo');
    fs.mkdirSync(repo);
    const globalFile = path.join(base, 'global.gitconfig');
    fs.writeFileSync(globalFile, '[demo]\n\tkey = fromglobal\n\tmulti = g1\n[include]\n\tpath = extra.gitconfig\n');
    fs.writeFileSync(path.join(base, 'extra.gitconfig'), '[demo]\n\tinc = yes\n');

    const baseEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalFile, GIT_PAGER: 'cat', LC_ALL: 'C' };
    delete baseEnv.GIT_CONFIG_SYSTEM;
    delete baseEnv.GIT_CONFIG_PARAMETERS;
    delete baseEnv.GIT_CONFIG_COUNT;
    delete baseEnv.GIT_CONFIG_KEY_0;
    delete baseEnv.GIT_CONFIG_VALUE_0;

    git(['init', '-q'], { cwd: repo, env: baseEnv });
    fs.appendFileSync(path.join(repo, '.git', 'config'), '[demo]\n\tkey = fromlocal\n\tmulti = l1\n\tmulti = l2\n\tflag = yes\n\tnum = 0x10\n\turl = https://example.com/?a=1&b=2\n');

    const envEnv = { ...baseEnv, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'demo.envkey', GIT_CONFIG_VALUE_0: 'fromenv' };
    const nonZ = git(['config', '--list', '--show-origin', '--show-scope'], { cwd: repo, env: envEnv });
    const nonZLines = nonZ.out.split('\n').filter(l => l.includes('demo.key='));
    const localLine = nonZLines.find(l => l.endsWith('\tdemo.key=fromlocal')) || '';
    const localParts = localLine.split('\t');

    const zList = parseTriplesZ(git(['config', '-z', '--list', '--show-origin', '--show-scope'], { cwd: repo, env: envEnv }).buf);
    const keyTriples = zList.filter(t => t[2].startsWith('demo.key\n'));
    const incTriple = zList.find(t => t[2].startsWith('demo.inc\n')) || ['', '', ''];
    const envTriple = zList.find(t => t[2].startsWith('demo.envkey\n')) || ['', '', ''];
    const urlTriple = zList.find(t => t[2].startsWith('demo.url\n')) || ['', '', ''];
    const urlThird = urlTriple[2] || '';
    const urlNl = urlThird.indexOf('\n');

    const getKey = git(['config', '--get', 'demo.key'], { cwd: repo, env: baseEnv });
    const cmdGetAll = parseTriplesZ(git(['-c', 'demo.key=fromcmd', 'config', '-z', '--show-origin', '--show-scope', '--get-all', 'demo.key'], { cwd: repo, env: baseEnv }).buf);
    const lastCmdTriple = cmdGetAll.length > 0 ? cmdGetAll[cmdGetAll.length - 1] : [];

    const typeInt = git(['config', '--type=int', '--get', 'demo.num'], { cwd: repo, env: baseEnv });
    const typeBool = git(['config', '--type=bool', '--get', 'demo.flag'], { cwd: repo, env: baseEnv });
    const defGet = git(['config', '--default', 'fallback', '--get', 'demo.missing'], { cwd: repo, env: baseEnv });
    const defGetAll = git(['config', '--default', 'fallback', '--get-all', 'demo.missing'], { cwd: repo, env: baseEnv });

    const spDir = path.join(base, 'dir with space');
    fs.mkdirSync(spDir);
    const spFile = path.join(spDir, 'c space.ini');
    fs.writeFileSync(spFile, '[a]\n\ts = spaced\n');
    const spZ = parseTriplesZ(git(['config', '--file', spFile, '-z', '--list', '--show-origin', '--show-scope'], { cwd: repo, env: baseEnv }).buf);
    const spNonZ = git(['config', '--file', spFile, '--list', '--show-origin', '--show-scope'], { cwd: repo, env: baseEnv }).out.trim().split('\t');
    const spTriple = spZ.length > 0 ? spZ[0] : [];
    const spOrigin = spTriple.length > 1 ? spTriple[1] : '';

    const checks = {
      non_z_list_three_tab_fields_scope_origin_key_equals_value_bool: localParts.length === 3 && localParts[0] === 'local' && localParts[1] === 'file:.git/config' && localParts[2] === 'demo.key=fromlocal',
      show_scope_origin_lists_precedence_global_before_local_bool: keyTriples.length === 2 && keyTriples[0][0] === 'global' && keyTriples[1][0] === 'local',
      single_get_returns_last_winning_local_value_bool: getKey.status === 0 && getKey.out === 'fromlocal\n' && getKey.err === '',
      include_relative_path_origin_points_to_included_file_bool: incTriple[2] === 'demo.inc\nyes' && incTriple[1].startsWith('file:') && incTriple[1].includes('extra.gitconfig') && !incTriple[1].includes('global.gitconfig'),
      dash_c_appears_as_command_scope_and_command_line_origin_bool: lastCmdTriple.length === 3 && lastCmdTriple[0] === 'command' && lastCmdTriple[1] === 'command line:' && lastCmdTriple[2] === 'fromcmd',
      git_config_env_vars_also_reported_as_command_scope_bool: envTriple.length === 3 && envTriple[0] === 'command' && envTriple[1] === 'command line:' && envTriple[2] === 'demo.envkey\nfromenv',
      type_int_parses_hex_and_type_bool_normalizes_yes_bool: typeInt.status === 0 && typeInt.out === '16\n' && typeBool.status === 0 && typeBool.out === 'true\n',
      default_works_with_get_but_rejected_with_get_all_rc_129_bool: defGet.status === 0 && defGet.out === 'fallback\n' && defGetAll.status === 129 && defGetAll.err.includes('--default is only applicable to --get'),
      z_list_third_token_uses_newline_between_key_and_value_preserving_equals_bool: urlNl > 0 && urlThird.slice(0, urlNl) === 'demo.url' && urlThird.slice(urlNl + 1) === 'https://example.com/?a=1&b=2' && urlTriple[2].startsWith('demo.url\nhttps://'),
      z_keeps_spaced_path_unquoted_and_dash_file_scope_is_command_bool: spTriple.length === 3 && spTriple[0] === 'command' && spOrigin === 'file:' + spFile && spOrigin.indexOf('"') === -1 && spNonZ[0] === 'command' && spNonZ[1].startsWith('file:"') && spNonZ[1].endsWith('"'),
    };
    for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
non_z_list_three_tab_fields_scope_origin_key_equals_value_bool=true
show_scope_origin_lists_precedence_global_before_local_bool=true
single_get_returns_last_winning_local_value_bool=true
include_relative_path_origin_points_to_included_file_bool=true
dash_c_appears_as_command_scope_and_command_line_origin_bool=true
git_config_env_vars_also_reported_as_command_scope_bool=true
type_int_parses_hex_and_type_bool_normalizes_yes_bool=true
default_works_with_get_but_rejected_with_get_all_rc_129_bool=true
z_list_third_token_uses_newline_between_key_and_value_preserving_equals_bool=true
z_keeps_spaced_path_unquoted_and_dash_file_scope_is_command_bool=true
```

![Git 配置溯源实战：git config --show-origin --show-scope、-z NUL 分隔解析、五层优先级与退出码 终端实测输出截图](/images/git-config-show-origin-scope-output.png)

基础脚本在临时目录里用 `GIT_CONFIG_NOSYSTEM = 1` 与独立的 `GIT_CONFIG_GLOBAL` 环境变量把系统级和全局级配置彻底隔离到临时文件（绝不触碰本机真实配置），Node 通过 `spawnSync` 调用 Git 2.45.2 执行 10 组断言，输出全部为 `true`。

非 `-z` 文本格式方面，`non_z_list_three_tab_fields_scope_origin_key_equals_value_bool=true` 验证本地覆盖行精确切分为 `['local', 'file:.git/config', 'demo.key=fromlocal']` 三段；`show_scope_origin_lists_precedence_global_before_local_bool=true` 确认同名键先列 global 再列 local；`single_get_returns_last_winning_local_value_bool=true` 验证普通 `--get` 返回本地值 `'fromlocal'` 而非全局值。

来源追踪三项直指隐形来源：`include_relative_path_origin_points_to_included_file_bool=true` 确认 `[include]` 引入的键 origin 指向 `extra.gitconfig` 而不含 `global.gitconfig`；`dash_c_appears_as_command_scope_and_command_line_origin_bool=true` 显示 `git -c demo.key=fromcmd config -z --show-origin --show-scope --get-all demo.key` 解析出的最后一个三元组精确为 `['command', 'command line:', 'fromcmd']`（三元组第三段在这里就是纯值 `'fromcmd'`）；`git_config_env_vars_also_reported_as_command_scope_bool=true` 验证环境变量注入的配置同样报为 `command` + `command line:`。

类型转换、参数互斥与 `-z` 分隔符细节由最后四项钉死：`type_int_parses_hex_and_type_bool_normalizes_yes_bool=true`（`0x10` 解析为 `'16'`、`yes` 规范为 `'true'`）；`default_works_with_get_but_rejected_with_get_all_rc_129_bool=true`（`--default` 配 `--get` 正常返回 `fallback`，配 `--get-all` 退出码 129）；`z_list_third_token_uses_newline_between_key_and_value_preserving_equals_bool=true` 用值里自带两个 `=` 的 URL `https://example.com/?a=1&b=2` 证明 `-z` 下键值之间用第一个换行 `\n` 分隔，值里的等号完整保留不受干扰；`z_keeps_spaced_path_unquoted_and_dash_file_scope_is_command_bool=true` 验证带空格路径在 `-z` 下与 `file:` 后的原始路径字符串逐字节相等（不加双引号、不转义反斜杠），非 `-z` 时 origin 被双引号包裹，且 `--file` 外部文件的 scope 显示为 `'command'`。

## 常见报错与排查对照

Git 配置查询与写入各失败场景的退出码与处理方式（本机 Git 2.45.2 实测）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `--get` 查不到的键返回退出码 1、stdout 和 stderr 都是空 | 这是「键不存在」的正常约定退出码，不是命令崩溃 | 脚本里把 `status === 1` 当缺省分支处理；想省分支判断可用 `--default 默认值 --get 键` |
| `git config key value` 报 warning: ... has multiple values 退出码 5 | 目标作用域文件里该键已有多行，普通赋值不知道改哪一行 | 追加用 `--add`，替换当前作用域内全部旧值用 `--replace-all`；取消单值或不存在键的 `--unset` 失败也返回 5 |
| 报 `error: --default is only applicable to --get` 退出码 129 | `--default` 与 `--get-all` 参数组合不兼容，属于用法错误（usage error 统一返回 129） | 需要多值且允许为空时不传 `--default`，由脚本自己把空结果映射成默认值 |
| 报 `fatal: --local can only be used inside a git repository` 退出码 128 | 在非 Git 仓库目录执行了带 `--local` 的 `git config`（例如 CI 脚本 cwd 配错） | 先 `git rev-parse --is-inside-work-tree` 确认目录，或显式用 `--file <路径>` 操作指定配置文件 |
| 报 `fatal: bad boolean config value ...` 退出码 128 | 配置值写的是自定义字符串却用了 `--type=bool` 读取 | 去掉 `--type=bool` 按字符串读，或把配置值规范写成 `true/false/yes/no/1/0` |
| 键名写成 `git config invalidkey x` 报 `does not contain a section` 退出码 2 | Git 键名必须包含 section（`section.key` 或 `section.sub.key`），不能没有 section 部分 | 补全 `section.` 前缀；正则匹配报 `invalid key pattern` 时退出码为 6 |

## 进阶实测：五层作用域完整排序、worktree 参数位置、退出码矩阵与大小写/替换范围

进阶脚本构造了 system、global、local、worktree、command 五层全部齐全的隔离环境，10 项检查全部为 `true`。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(args, opts) {
  const r = spawnSync('git', args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'buffer',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: r.status,
    out: (r.stdout || Buffer.alloc(0)).toString('utf8'),
    buf: r.stdout || Buffer.alloc(0),
    err: (r.stderr || Buffer.alloc(0)).toString('utf8'),
  };
}

function parseTriplesZ(buf) {
  const text = buf.toString('utf8');
  if (text.length === 0) return [];
  const trimmed = text.endsWith('\0') ? text.slice(0, -1) : text;
  const parts = trimmed.split('\0');
  const triples = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    triples.push([parts[i], parts[i + 1], parts[i + 2]]);
  }
  return triples;
}

function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gitcfg-a-'));
  try {
    const repo = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(repo);
    fs.mkdirSync(outside);
    const sysFile = path.join(base, 'system.gitconfig');
    const globalFile = path.join(base, 'global.gitconfig');
    fs.writeFileSync(sysFile, '[demo]\n\tord = sys\n\tm = s\n');
    fs.writeFileSync(globalFile, '[demo]\n\tord = glob\n\tm = g\n');

    const env = { ...process.env, GIT_CONFIG_SYSTEM: sysFile, GIT_CONFIG_GLOBAL: globalFile, GIT_PAGER: 'cat', LC_ALL: 'C' };
    delete env.GIT_CONFIG_NOSYSTEM;
    delete env.GIT_CONFIG_PARAMETERS;
    delete env.GIT_CONFIG_COUNT;

    git(['init', '-q'], { cwd: repo, env });
    git(['config', 'demo.ord', 'loc'], { cwd: repo, env });
    git(['config', '--add', 'demo.m', 'l1'], { cwd: repo, env });
    git(['config', '--add', 'demo.m', 'l2'], { cwd: repo, env });
    git(['config', '--local', 'extensions.worktreeConfig', 'true'], { cwd: repo, env });
    git(['config', '--worktree', 'demo.ord', 'wt'], { cwd: repo, env });

    const fiveZ = parseTriplesZ(git(['-c', 'demo.ord=cmd', 'config', '-z', '--list', '--show-origin', '--show-scope'], { cwd: repo, env }).buf);
    const ordTriples = fiveZ.filter(t => t[2].startsWith('demo.ord\n'));
    const scopes = ordTriples.map(t => t[0]);
    const vals = ordTriples.map(t => t[2].slice(t[2].indexOf('\n') + 1));

    const wtAfter = git(['config', '--worktree', '--get', 'demo.ord'], { cwd: repo, env });
    const wtBefore = git(['--worktree', 'config', '--list'], { cwd: repo, env });

    const missGet = git(['config', '--get', 'demo.absent'], { cwd: repo, env });
    const badSec = git(['config', 'invalidkey_without_section', 'x'], { cwd: repo, env });
    const plainSetMulti = git(['config', 'demo.m', 'newval'], { cwd: repo, env });
    const mAfterFail = git(['config', '--get-all', 'demo.m'], { cwd: repo, env });
    const unsetMiss = git(['config', '--unset', 'demo.never'], { cwd: repo, env });
    const badRe = git(['config', '--get-regexp', '['], { cwd: repo, env });

    git(['config', 'demo.badbool', 'maybe'], { cwd: repo, env });
    const badBool = git(['config', '--type=bool', '--get', 'demo.badbool'], { cwd: repo, env });
    const localOut = git(['config', '--local', '--list'], { cwd: outside, env });

    const caseSet = git(['config', 'Core.Editor', 'vim'], { cwd: repo, env });
    const caseGet = git(['config', '--get', 'CORE.EDITOR'], { cwd: repo, env });

    const repAll = git(['config', '--replace-all', 'demo.m', 'replaced'], { cwd: repo, env });
    const mAfterRep = git(['config', '--get-all', 'demo.m'], { cwd: repo, env });
    git(['config', '--add', 'demo.m', 'second'], { cwd: repo, env });
    const mAfterAdd = git(['config', '--get-all', 'demo.m'], { cwd: repo, env });
    const getHighest = git(['config', '--get', 'demo.ord'], { cwd: repo, env });

    const checks = {
      five_scopes_ordered_system_global_local_worktree_command_values_match_bool: JSON.stringify(scopes) === JSON.stringify(['system', 'global', 'local', 'worktree', 'command']) && JSON.stringify(vals) === JSON.stringify(['sys', 'glob', 'loc', 'wt', 'cmd']),
      worktree_flag_after_subcommand_ok_before_subcommand_fails_bool: wtAfter.status === 0 && wtAfter.out.trim() === 'wt' && wtBefore.status === 129 && wtBefore.err.includes('unknown option: --worktree'),
      exit_code_1_missing_key_get_empty_stdout_stderr_bool: missGet.status === 1 && missGet.out === '' && missGet.err === '',
      exit_code_2_key_without_section_error_bool: badSec.status === 2 && badSec.err.includes('does not contain a section'),
      exit_code_5_plain_set_multi_value_and_unset_missing_bool: plainSetMulti.status === 5 && plainSetMulti.err.includes('has multiple values') && mAfterFail.out === 's\ng\nl1\nl2\n' && unsetMiss.status === 5,
      exit_code_6_invalid_get_regexp_pattern_bool: badRe.status === 6 && badRe.err.includes('invalid key pattern'),
      exit_code_128_bad_bool_value_and_local_outside_repo_bool: badBool.status === 128 && badBool.err.includes('bad boolean config value') && localOut.status === 128 && localOut.err.includes('--local can only be used inside a git repository'),
      section_and_variable_names_case_insensitive_core_editor_bool: caseSet.status === 0 && caseGet.status === 0 && caseGet.out.trim() === 'vim',
      replace_all_targets_local_scope_only_leaves_global_and_system_values_bool: repAll.status === 0 && mAfterRep.out === 's\ng\nreplaced\n',
      add_appends_value_and_get_returns_highest_scope_value_bool: mAfterAdd.out === 's\ng\nreplaced\nsecond\n' && getHighest.status === 0 && getHighest.out.trim() === 'wt',
    };
    for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
five_scopes_ordered_system_global_local_worktree_command_values_match_bool=true
worktree_flag_after_subcommand_ok_before_subcommand_fails_bool=true
exit_code_1_missing_key_get_empty_stdout_stderr_bool=true
exit_code_2_key_without_section_error_bool=true
exit_code_5_plain_set_multi_value_and_unset_missing_bool=true
exit_code_6_invalid_get_regexp_pattern_bool=true
exit_code_128_bad_bool_value_and_local_outside_repo_bool=true
section_and_variable_names_case_insensitive_core_editor_bool=true
replace_all_targets_local_scope_only_leaves_global_and_system_values_bool=true
add_appends_value_and_get_returns_highest_scope_value_bool=true
```

第一项 `five_scopes_ordered_system_global_local_worktree_command_values_match_bool=true` 一次性拉通了五个来源层级：在没有设置 `GIT_CONFIG_NOSYSTEM` 的前提下把 `GIT_CONFIG_SYSTEM` 指向临时 system 文件、开启 `extensions.worktreeConfig = true` 并通过 `git config --worktree demo.ord wt` 写入 worktree 配置，再叠加 `-c demo.ord=cmd`，用 `git -c ... config -z --list --show-origin --show-scope` 解析出的 `demo.ord` 作用域序列精确等于 `['system', 'global', 'local', 'worktree', 'command']`，对应值依次为 `sys → glob → loc → wt → cmd`。这也回答了 worktree 层在优先级中的确切位置：排在 local 之后、command 之前。

第二项 `worktree_flag_after_subcommand_ok_before_subcommand_fails_bool=true` 验证了一个极易混淆的命令行位置差异：`git config --worktree --get demo.ord` 正常返回 `'wt'`，但写成 `git --worktree config --list`（把 `--worktree` 放到 `git` 顶层）会报 `unknown option: --worktree` 并以 129 退出（`git` 顶层只有长得不同的 `--work-tree=<路径>`，含义也完全不同）。

接下来五组退出码断言把脚本分支处理要用的数字全部锁定：`exit_code_1_missing_key_get_empty_stdout_stderr_bool=true`（未命中且无 `--default` 返回 1，两路输出全空）、`exit_code_2_key_without_section_error_bool=true`（键名缺 section 返回 2）、`exit_code_5_plain_set_multi_value_and_unset_missing_bool=true`（对多值键直接 `set` 和 `--unset` 不存在的键都返回 5，且多值键保持 `s, g, l1, l2` 原值未被破坏）、`exit_code_6_invalid_get_regexp_pattern_bool=true`（`--get-regexp '['` 非法正则返回 6）、`exit_code_128_bad_bool_value_and_local_outside_repo_bool=true`（非法布尔类型值与非仓库目录 `--local` 均返回 128 `fatal:`）。

最后三项验证读写边界：`section_and_variable_names_case_insensitive_core_editor_bool=true` 显示写入 `Core.Editor` 后用 `CORE.EDITOR` 也能读到（Git 的 section 名和变量名不区分大小写，只有子 section 引号内名称区分）；`replace_all_targets_local_scope_only_leaves_global_and_system_values_bool=true` 确认在仓库内执行 `--replace-all demo.m replaced` 只把 local 文件的 `l1/l2` 换掉，`--get-all` 结果精确为 `'s\ng\nreplaced\n'`（system 与 global 的值原样保留）；`add_appends_value_and_get_returns_highest_scope_value_bool=true` 验证 `--add` 在 local 尾部追加 `second`，而 `demo.ord` 的普通 `--get` 返回最高优先级 worktree/command 层的 `'wt'`（注：此处未带 `-c` 时返回 worktree 层 `'wt'`）。

## 注意事项与适用边界

- 本文退出码数值（0、1、2、5、6、128、129）在 Git 2.45.2 上实测确认，虽然这些约定长期稳定，跨主版本写严格脚本时建议同时结合 stderr 前缀区分 fatal 与 usage 错误。
- `--show-origin` 在非 `-z` 模式下的路径 C 风格转义与正/反斜杠表现会随路径字符和环境变量传值方式变化，脚本解析请统一加 `-z` 避免猜测引号规则。
- `GIT_CONFIG_KEY_*` 环境变量注入的配置与命令行 `-c` 共享 `command` 作用域和 `command line:` 来源标签，在 CI 里排查时也要检查 runner 环境变量。
- `--replace-all` 默认只作用于命令选中的目标文件（仓库内默认 local），需要改全局文件时必须显式加 `--global`，切勿以为它会跨层清理同名键。

