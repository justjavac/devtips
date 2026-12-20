---
title: 'Node.js 原生加载 .env 文件：--env-file 不用 dotenv 包'
slug: node-env
summary: 'node --env-file=.env app.js 原生读取环境变量文件，无需安装 dotenv 依赖。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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
