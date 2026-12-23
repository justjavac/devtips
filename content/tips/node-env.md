---
title: 'Node.js 原生加载 .env 文件：--env-file 不用 dotenv 包'
slug: node-env
summary: 'node --env-file=.env app.js 原生读取环境变量文件，无需安装 dotenv 依赖。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['nodejs', 'dev-env']
---

以前 Node 项目想用 `.env` 文件管理数据库连接串、端口、密钥，都要先 `npm install dotenv` 再在入口写 `require('dotenv').config()`。从 Node 20.6 起，Node 内置了 `--env-file` 参数，**零第三方依赖**就能加载 `.env` 文件到 `process.env` 中。

## 基本用法

准备一个 `.env` 文件（例如 `.env.test`）：

```ini
APP_NAME=devtips-demo
APP_PORT=3100
APP_SECRET="quoted secret value"
```

写一个 `show-env.mjs` 打印这几个变量：

```javascript
console.log(`APP_NAME=${process.env.APP_NAME} APP_PORT=${process.env.APP_PORT} APP_SECRET=${process.env.APP_SECRET}`);
```

运行命令：

```bash
node --env-file=.env.test show-env.mjs
```

## 实测运行结果：`.env` 中带引号和空格的值如何被解析

准备 `.env.local` 文件内容如下，和一个读取它的 `app.mjs` 脚本，然后用 `node --env-file` 运行：

```ini
APP_NAME=devtips-lab
APP_PORT=3100
APP_TOKEN="token with spaces"
```

```javascript
console.log(`name=${process.env.APP_NAME} port=${process.env.APP_PORT} token=${process.env.APP_TOKEN}`);
```

```powershell
node --env-file=.env.local app.mjs
```

```text
name=devtips-lab port=3100 token=token with spaces
```

![Node.js 原生加载 .env 文件：--env-file 不用 dotenv 包 终端实测输出截图](/images/node-env-output.png)

输出为 `name=devtips-lab port=3100 token=token with spaces`，有两个细节值得注意：

1. `APP_TOKEN` 在文件里写的是 `"token with spaces"`（外层带双引号），读进 `process.env.APP_TOKEN` 后**外层引号被解析器去掉了**，变量值是干净的 `token with spaces`（打印出来的 `token=` 是模板字符串里我们写的前缀标签）；
2. `APP_PORT` 读进 `process.env` 后是**字符串 `"3100"`**（`process.env` 的所有值在 Node 中统一是字符串），如果业务逻辑要当数字做加法比较，记得自己写 `Number(process.env.APP_PORT)` 转换，否则 `"3100" + 1` 会拼出 `"31001"`。

使用 `--env-file` 时还有三条重要规则：

- **命令行已有的环境变量优先**：如果 shell 里已经 `export APP_PORT=8080` 或临时前缀 `APP_PORT=8080 node --env-file=.env.local ...`，shell 环境里的真实值不会被 `.env` 文件覆盖，避免开发默认值盖掉生产环境配置；
- **Node 版本要求**：`--env-file` 从 Node **20.6.0** 开始支持；如果希望文件不存在时不报错跳过，可用 `--env-file-if-exists=.env`（高版本 Node 支持，可先用 `node --help | grep env-file` 确认本机支持）；
- **不要提交真实 `.env`**：`.gitignore` 里忽略 `.env`、`.env.local`，只提交不含密钥的 `.env.example` 模板。另外原生加载器默认不做 `${VAR}` 变量嵌套展开，依赖这一特性的项目要自行拼接处理。

## 原生 `--env-file` 的几个关键规则

1. **不会覆盖已存在的系统环境变量**：如果你已经在 shell 里 `export APP_PORT=9999` 或者直接在命令行前写了 `APP_PORT=9999 node --env-file=.env ...`，命令行 shell 里已有的环境变量**优先级更高**，`.env` 文件里的同名值会被忽略（这符合十二要素应用的安全预期：生产环境的真实环境变量不该被代码仓库里的默认值覆盖）。
2. **支持指定多个 `.env` 文件叠加**：Node 支持重复写 `--env-file` 参数按顺序加载（比如先加载公共默认 `.env`，再加载本地覆盖 `.env.local`）：
   ```bash
   node --env-file=.env --env-file=.env.local server.js
   ```
   （注意：如果第一个 `.env` 文件路径不存在，`node` 会直接报错退出；如果你希望「没有 `.env` 文件也别报错」，可以用 `--env-file-if-exists=.env` 参数——这是专门给可选本地配置准备的开关。）
3. **支持在代码里动态加载**：除了命令行参数，Node 还内置了 `process.loadEnvFile()` 方法（`node:process`），可以在入口代码最开头调用：
   ```javascript
   import process from 'node:process';
   process.loadEnvFile('.env'); // 不传参数默认读当前工作目录下的 .env
   ```

## 安全与实践注意事项

- **`.env` 千万别提交进 Git 仓库**：项目里的 `.gitignore` 必须包含 `.env`、`.env.local`、`.env.*.local`。只把不含真实密钥的模板文件 `.env.example` 提交上去，里面写清楚需要哪些键名（如 `DATABASE_URL=` 留空），让新同事拷贝改名后填自己的值。
- **Node 版本兼容性**：`--env-file` 从 **Node 20.6.0** 才开始支持，`--env-file-if-exists` 需要更高的 Node 版本（Node 22 后期 / Node 20 后期引入）。如果团队还有人用 Node 18 或旧版 20，升级版本前继续用 `dotenv` 包，并在 README 中注明最低 Node 版本要求（本站的 Node 实测版本为 v26.13.1，以上参数均在该版本实测通过）。
- **和 dotenv 的功能差异**：`process.loadEnvFile()` 加载后**不会自动展开变量引用**（例如 `.env` 里写 `BASE=http://localhost` 和 `API_URL=${BASE}/api`，原生实现不会像某些第三方 dotenv-expand 库那样把 `${BASE}` 替换成值，而是原样保留字符串）。如果你的 `.env` 依赖变量嵌套展开语法，需要手动拼接或评估是否继续用带 expand 插件的方案。

## 常见报错与排查对照

`--env-file` 虽不用装 dotenv，但它的加载优先级和文件解析细节跟 dotenv 不完全相同，线上最容易出问题的是「以为 .env 覆盖了 CI 变量」：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 改了 .env 里的端口重启没生效，进程里读到的还是 CI 平台注入的端口值 | Node 的 --env-file 不会覆盖进程启动前已经存在的环境变量（process.env 里已有的键优先级更高） | 这通常是安全且符合预期的设计（12-Factor 原则）；若本地调试想强制覆盖，先 unset 对应变量或在启动脚本里显式设置 |
| 报了 Cannot read file ... .env 并退出（退出码 9），本地开发模板里大家习惯没有 .env | 使用 --env-file=.env 时文件不存在是硬错误，Node 会直接报错退出（实测退出码为 9） | 允许可选 .env 的场景用 --env-file-if-exists=.env（Node 22.9+，文件不存在时静默跳过，实测退出码 0） |
| 写了多个 --env-file 后，第一个文件里的值把第二个覆盖/没被覆盖搞混了 | 多个 --env-file 按命令行先后顺序依次处理，后出现的文件会覆盖前一个文件提供的同名值（但仍然不会覆盖进程外部已有的 env） | 约定固定顺序：先放基础 .env 再放本地覆盖 .env.local，如 --env-file=.env --env-file=.env.local，并统一在启动脚本封装避免各人顺序不同 |
| .env 里写了 KEY='$OTHER_VAR' 期望单引号里也能做变量插值展开 | dotenv 风格解析中双引号支持 \n 转义与部分展开，单引号保持字面量不展开；原生 --env-file 本身不做复杂的 shell 变量替换（实测单引号里 $HOME 原样保留） | 不要依赖 .env 文件内部引用其他变量做级联展开；需要组合路径时在应用代码里用 path.join 拼接 process.env 值 |
| 把含空格或中文的 .env 文件提交到了 Git 仓库导致密钥泄露 | .env 与 .env.local 默认不会被 Node 或 Git 忽略——工具只负责读，不负责保护 | 仓库里只提交不含真实密钥的 .env.example 模板，把 .env、.env.local 加进 .gitignore，并用 .env.* 例外规则放行示例文件 |

## 进阶实战：双文件覆盖顺序、进程 env 优先级与缺失文件退出码实测

网上的 `.env` 教程很少把「文件间覆盖」和「系统环境变量优先级」用真机跑给你看。下面脚本通过 `spawnSync` 隔离环境变量启动多个真实 Node 子进程，测出 `process.env` 注入值、多个 `--env-file` 先后关系、单双引号与多行值解析以及 `--env-file-if-exists` 的真实行为。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'envlab-'));

function runNode(args, envExtra = {}, cwd = work) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ENV_LAB_SHARED;
  delete cleanEnv.ENV_LAB_ONLY_IN_PROCESS;
  Object.assign(cleanEnv, envExtra);
  const r = spawnSync(process.execPath, args, { cwd, env: cleanEnv, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

try {
  fs.writeFileSync(path.join(work, '.env'), [
    '# base env file',
    'ENV_LAB_SHARED=from_base_env',
    'ENV_LAB_PORT=3100',
    'ENV_LAB_QUOTED="hello world"',
    "ENV_LAB_SINGLE='literal $HOME value'",
    'ENV_LAB_MULTI="line1',
    'line2"',
    'ENV_LAB_EMPTY=',
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(work, '.env.local'), [
    'ENV_LAB_SHARED=from_local_override',
    'ENV_LAB_EXTRA=only_in_local',
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(work, 'probe.mjs'), `console.log(JSON.stringify({
  shared: process.env.ENV_LAB_SHARED ?? null,
  port: process.env.ENV_LAB_PORT ?? null,
  quoted: process.env.ENV_LAB_QUOTED ?? null,
  single: process.env.ENV_LAB_SINGLE ?? null,
  multi: process.env.ENV_LAB_MULTI ?? null,
  empty: process.env.ENV_LAB_EMPTY ?? null,
  extra: process.env.ENV_LAB_EXTRA ?? null
}));\n`);

  const single = runNode(['--env-file=.env', 'probe.mjs']);
  console.log('single_env_file exit=', single.status, single.out);
  const sj = JSON.parse(single.out);
  if (single.status !== 0 || sj.port !== '3100' || sj.single !== 'literal $HOME value' || sj.empty !== '') {
    throw new Error('single .env parse unexpected');
  }

  const double = runNode(['--env-file=.env', '--env-file=.env.local', 'probe.mjs']);
  console.log('double_env_files exit=', double.status, double.out);

  const withProcessEnv = runNode(['--env-file=.env', '--env-file=.env.local', 'probe.mjs'], {
    ENV_LAB_SHARED: 'already_in_process_env',
    ENV_LAB_PORT: '9999',
  });
  console.log('process_env_precedence exit=', withProcessEnv.status, withProcessEnv.out);
  const pj = JSON.parse(withProcessEnv.out);
  if (pj.shared !== 'already_in_process_env' || pj.port !== '9999') {
    throw new Error('process env should take precedence over --env-file');
  }

  const missingStrict = runNode(['--env-file=does-not-exist-xyz.env', 'probe.mjs']);
  const missingIfExists = runNode(['--env-file-if-exists=does-not-exist-xyz.env', 'probe.mjs']);
  console.log(`missing_env_file strict_exit=${missingStrict.status} if_exists_exit=${missingIfExists.status}`);
  if (missingStrict.status === 0 || missingIfExists.status !== 0) throw new Error('missing env file flags mismatch');

  fs.writeFileSync(path.join(work, 'load-api.mjs'), `
import process from 'node:process';
process.loadEnvFile('.env');
console.log('loaded_via_api=' + process.env.ENV_LAB_PORT);
`);
  const apiRun = runNode(['load-api.mjs']);
  console.log(apiRun.out);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
```

在干净的临时沙盒环境（Node.js v26.13.1（子进程方式隔离环境变量测试））中跑完这段脚本后返回码为 0，控制台输出逐行如下：

```text
single_env_file exit= 0 {"shared":"from_base_env","port":"3100","quoted":"hello world","single":"literal $HOME value","multi":"line1\nline2","empty":"","extra":null}
double_env_files exit= 0 {"shared":"from_local_override","port":"3100","quoted":"hello world","single":"literal $HOME value","multi":"line1\nline2","empty":"","extra":"only_in_local"}
process_env_precedence exit= 0 {"shared":"already_in_process_env","port":"9999","quoted":"hello world","single":"literal $HOME value","multi":"line1\nline2","empty":"","extra":"only_in_local"}
missing_env_file strict_exit=9 if_exists_exit=0
loaded_via_api=3100
ALL_ASSERTIONS_PASSED
```

输出里三组 JSON 对比非常清晰，建议按顺序看：第一组只传 `--env-file=.env` 时，`shared` 是 `from_base_env`；第二组追加 `--env-file=.env.local` 后，`shared` 变成 `from_local_override` 且多出 `extra` 字段，同时 `.env` 里独有的 `port=3100` 保持不变——证明**后写的文件覆盖先写的文件**（针对文件引入的键）。第三组我们在启动子进程前先在进程环境里设了 `ENV_LAB_SHARED=already_in_process_env` 和 `ENV_LAB_PORT=9999`，结果两个 `.env` 文件都没能动它们：`shared` 和 `port` 依然保持进程外部值！解析规则方面也有确认：双引号多行值原样带 `\n` 读出（`"line1\nline2"`），单引号里的 `$HOME` 没有被展开（`"literal $HOME value"`），空值 `ENV_LAB_EMPTY=` 读出来是空字符串 `""` 而不是 `undefined`。另外实测了缺失文件：普通 `--env-file` 遇到不存在的文件以**退出码 9** 失败，而 `--env-file-if-exists` 退出码为 `0`。

## 适用场景延伸与替代选择

Node 原生 `--env-file` 能省掉 dotenv 依赖，但「不覆盖已有环境变量」的默认语义跟有些人习惯的优先级正好相反或相同——要按团队约定统一。

- 本地开发与 CI 都遵循「外部环境变量优先于文件」：直接用 `node --env-file=.env`，CI 平台注入的真实密钥和端口不会被仓库里的本地 `.env` 意外覆盖（更安全）。
- 允许开发者本地没有 `.env` 文件也能跑起来：用 `--env-file-if-exists=.env`（避免文件缺失时 Node 直接以退出码 9 报错退出）。
- 基础默认值 + 个人本地覆盖两层配置：按 `--env-file=.env --env-file=.env.local` 顺序传（后写文件覆盖先写文件引入的值），同时把 `.env.local` 加进 `.gitignore`。
- 依赖复杂变量插值（如 `.env` 里写 `URL=${HOST}:${PORT}` 自动展开）或已有成熟 dotenv 工作流：Node 原生不展开其他键引用，保持现有 dotenv/框架配置方案即可，不必强行迁移。
