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

## 本机实测结果

在 Node.js `v26.13.1` 下用上面真实文件执行，输出为：

```text
APP_NAME=devtips-demo APP_PORT=3100 APP_SECRET=quoted secret value
```

注意看 `APP_SECRET` 的值：`.env` 文件里写的是 `"quoted secret value"`（外面包了一层双引号，里面还有空格），读进 `process.env` 后**外面的双引号被正确剥掉了**，得到的是干净的 `quoted secret value`，中间的空格也完整保留。这是原生解析器比某些简陋 shell `export $(cat .env)` 脚本聪明的地方——用 shell 解析带引号和空格的 `.env` 很容易把引号也带进变量值里。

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
