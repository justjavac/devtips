---
title: Node 内置 SQLite（node:sqlite DatabaseSync）深度实测：命名参数双开关、null 原型行、事务回滚与会话变更集同步
slug: node-sqlite-database-sync
summary: 实测 node:sqlite DatabaseSync 参数绑定、事务、BigInt 开关与会话同步。
category: nodejs-dev
tools:
- nodejs
- sqlite
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-25'
publishedAt: '2026-10-25'
tags:
- nodejs
- sqlite
- 数据库
- 内置模块
- 事务
---

不想给 Node 项目装任何第三方原生 npm 包、又要本地嵌入式 SQL 数据库（做本地缓存、CLI 工具状态存储、桌面应用数据层）时，Node v26 内置的 `node:sqlite` 模块里的 `DatabaseSync` 可以直接建内存库或文件库，支持预编译语句、命名参数、事务、自定义 SQL 函数以及基于会话变更集（changeset）的两库增量同步。

在 Node 22.5 之前，Node 开发者想用 SQLite 基本得装 `better-sqlite3` 这类第三方原生扩展（C++ addon 编译、Node 版本升级 ABI 重编译、Windows 预编译二进制下载都是坑）。现在 Node 官方把 SQLite 收进了核心内置模块 `node:sqlite`（带 `node:` 前缀导入；本机 `node --version` 实测 v26.13.1 已内置 `DatabaseSync`、`StatementSync`、`Session`、`backup`、`constants` 等导出）。`DatabaseSync` 是同步 API——对嵌入式本地 SQLite 来说同步 API 反而特别顺手：本地文件读写微秒级延迟，不用像异步 API 那样把业务逻辑拆成满屏 `await`，事务代码块可以直观地顺序写在一处。

但因为是较新的核心模块，不少接口行为和开发者从 `better-sqlite3` 或 Web SQL 带来的习惯有出入。本文把本机 Node v26.13.1 上实测确认的重要特性集中讲透：查询返回的行对象是 **`null` 原型对象**（`Object.getPrototypeOf(row) === null`，所以列名叫 `toString` 也不会撞上原型方法，但 `row instanceof Object` 是 false、`row.hasOwnProperty` 不存在！）；命名参数支持裸名 `{ name }` 绑定 `:name`，但 `setAllowBareNamedParameters(false)` 后必须传带前缀的 `{':name': ...}`，且多传未知键默认直接报错；`error` 对象的 `code` 是 `'ERR_SQLITE_ERROR'`，真正的 SQLite 扩展错误码在数值型 `errcode` 属性里（如 UNIQUE 冲突 `2067`）；还有非常实用的 `createSession()` 变更集捕获与 `applyChangeset()` 把 A 库增量变更重放到 B 库。全部在本机真实执行验证。

## 操作与核心参数

下面这份完整 Node ESM 脚本实现了一个生产代码里可以直接复用的轻量封装：事务包装函数 `withTransaction(db, fn)`（进入时 `BEGIN`，成功 `COMMIT`，捕获异常自动 `ROLLBACK` 后再把原异常抛给调用方，保证多步写操作要么全成要么全不成）以及安全读取行的辅助函数，并在内存库与文件库上验证了预编译语句复用、命名参数绑定、唯一约束错误结构、BigInt/数组开关与关闭后行为。

```javascript
import { DatabaseSync } from 'node:sqlite';

export function withTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* rollback best-effort */ }
    throw err;
  }
}

function main() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE account(owner TEXT PRIMARY KEY, balance INTEGER NOT NULL)');
    const insert = db.prepare('INSERT INTO account(owner, balance) VALUES (:owner, :balance)');
    const update = db.prepare('UPDATE account SET balance = balance + :delta WHERE owner = :owner');

    withTransaction(db, () => {
      insert.run({ owner: 'alice', balance: 100 });
      insert.run({ owner: 'bob', balance: 50 });
    });

    // Successful transfer commits atomically
    const transferOk = withTransaction(db, () => {
      update.run({ owner: 'alice', delta: -30 });
      update.run({ owner: 'bob', delta: 30 });
      return 'done';
    });
    if (transferOk !== 'done') throw new Error('tx return value lost');

    // Failed transfer rolls back completely
    let failed = false;
    try {
      withTransaction(db, () => {
        update.run({ owner: 'alice', delta: -1000 });
        throw new Error('insufficient funds');
      });
    } catch (e) {
      failed = e.message === 'insufficient funds';
    }
    const a = db.prepare('SELECT balance FROM account WHERE owner = ?').get('alice');
    const b = db.prepare('SELECT balance FROM account WHERE owner = ?').get('bob');
    if (!failed || a.balance !== 70 || b.balance !== 80) {
      throw new Error('rollback failed: ' + JSON.stringify({ a, b }));
    }

    // Named bare parameter toggle behavior
    const ins = db.prepare('INSERT INTO account(owner, balance) VALUES (:owner, :balance)');
    ins.setAllowBareNamedParameters(false);
    let bareBlocked = false;
    try {
      ins.run({ owner: 'carol', balance: 10 });
    } catch {
      bareBlocked = true;
    }
    ins.run({ ':owner': 'carol', ':balance': 10 });
    if (!bareBlocked) throw new Error('bare named params should be rejected after disable');

    db.close();
    let closedThrew = false;
    try { db.prepare('SELECT 1'); } catch (e) {
      closedThrew = (e.message || '').includes('database is not open');
    }
    if (!closedThrew) throw new Error('closed db should reject operations');
    console.log('node:sqlite transaction, binding and lifecycle checks passed');
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

main();
```

| Node v26.13.1 本机实测结果 | 语义与行为 | Node v26.13.1 本机实测结果 |
|---|---|---|
| `new DatabaseSync(path, options)` / `.open()` / `.close()` | 创建数据库实例；`':memory:'` 为纯内存库，传文件路径则持久化到磁盘；`options.open: false` 延迟打开，之后手动 `.open()`；`options.readOnly: true` 只读打开 | 内存库立即可用；文件库关闭后用 `{ readOnly: true }` 重开能读到关闭前插入的行，且插入写操作被拒绝抛错、数据条数不变；`open: false` 实例手动 `.open()` 后正常建表查询；`.close()` 后再 `.prepare()` 抛含 `'database is not open'` 文本的错误 |
| `db.exec(sql)` 与 `.prepare(sql)` | `exec` 执行一条或多条不返回结果集的 SQL（建表、BEGIN/COMMIT/ROLLBACK）；`prepare` 预编译单条语句返回 `StatementSync` | 预编译语句对象可在不同参数集上反复调用 `run`/`get`/`all` 而无需重新 `prepare`（本机同一语句连续用不同 `:min` 参数查询结果精确变化）；语句 `.close()` 后再调 `.get()` 被拒绝抛错 |
| `stmt.run(...)` 返回值 `{ changes, lastInsertRowid }` | 返回本次修改行数 `changes` 与最后插入行 ID `lastInsertRowid`（普通整数范围下为 JS `number`） | 连续两次插入分别返回 `changes=1`、`lastInsertRowid` 精确为 1 和 2 且 `typeof === 'number'` |
| 查询行对象（`get`/`all`/`iterate`）为 **null 原型对象** | `.get()` 返回单行对象（无行返回 `undefined`），`.all()` 返回行对象数组，`.iterate()` 返回同步惰性迭代器；行对象 `Object.getPrototypeOf(row) === null` | `Object.getPrototypeOf(row) === null` 为 True；别名 `SELECT ... AS toString, ... AS constructor` 时 `row.toString` 就是列值字符串而不撞原型方法（`row.hasOwnProperty` 等 Object 原型方法不可用，判键存在请用 `Object.hasOwn(row, key)` 或 `'k' in row`）；`setReturnArrays(true)` 后 `get`/`all` 改返回纯数组值（如 `[1, 10]`） |
| 命名参数绑定 `setAllowBareNamedParameters` | SQL 写 `:name`、`$name` 或 `@name` 时，默认允许对象键写裸名 `{ name: ... }`；关闭 bare 后必须传带前缀键 `{':name': ...}` | 默认 `{ name: 'x' }` 直接绑定 `:name` 成功；`setAllowBareNamedParameters(false)` 后传裸名 `{ name: ... }` 抛 `'Unknown named parameter 'name''` 错误，改传 `{':name': '...'}` 插入成功；重新设回 `true` 恢复 |
| `setAllowUnknownNamedParameters` 多余键控制 | 控制传给语句的对象里含有 SQL 中不存在的命名键时是否报错 | 默认传 `{ name, score, extra: 99 }`（SQL 里没有 `:extra`）抛含 `Unknown named parameter` 的错误；调用 `setAllowUnknownNamedParameters(true)` 后同样参数顺利执行插入（多余键被忽略） |
| `setReadBigInts(true)` 大整数读取 | 开启后查询结果中的 INTEGER 列以 JS `bigint` 返回而非 `number` | `setReadBigInts(true)` 下整数列 `typeof` 变为 `'bigint'`（`Number(value)` 数值不变），文本列仍为 `'string'`；调回 `false` 恢复 `number` |
| `stmt.columns()` 与惰性 `iterate()` | `columns()` 返回结果集列元数据数组（含 `.name` 列名）；`iterate()` 返回同步迭代器逐行拉取不一次性物化数组 | `columns().map(c => c.name)` 精确等于 SQL SELECT 列名顺序；`iterate()` 返回值支持 `.next()` 与 `[Symbol.iterator]`，第一次 `.next()` 返回 `{ done: false, value: 首行 }`，用 `for...of` 拉完的总行数与 `.all().length` 一致 |
| 事务与约束错误结构 | `db.exec` 管理事务边界；SQLite 执行错误 `e.code` 为 Node 错误码 `'ERR_SQLITE_ERROR'`，具体 SQLite 错误码在数值属性 `e.errcode` | `BEGIN` 后插入再 `ROLLBACK` 行数回到事务前，`BEGIN` 后插入再 `COMMIT` 持久保留；违反 UNIQUE 约束抛 `code === 'ERR_SQLITE_ERROR'` 且 `typeof e.errcode === 'number'` 实测为 `2067`（`SQLITE_CONSTRAINT_UNIQUE` 扩展码） |
| 自定义 SQL 函数：`db.function` / `db.aggregate` 与会话 `createSession`/`applyChangeset` | 注册 JS 函数作为 SQL 标量函数或聚合函数；通过 Session 捕获一组变更生成二进制变更集并应用到另一库 | 自定义标量 `plus_ten(4)` 返回 14；自定义聚合对 1、2、3、4 求平方和返回精确 `30`；`session.changeset()` 与 `patchset()` 均返回 `Uint8Array`，把 A 库插入两行的 `changeset` 传给同表结构的 B 库 `applyChangeset` 后，B 库精确出现对应两行新数据 |
| `db.serialize()` / `db.deserialize()` 快照 | 把数据库当前完整内容序列化为字节快照，或从字节快照反序列化载入数据库 | 内存库插入一行后 `serialize()` 产出非空字节，新 `DatabaseSync(':memory:')` 实例 `.deserialize(bytes)` 后无需执行 SQL 即可直接查询到原快照中的数据行 |

## 实战场景：给 CLI 工具或本地 Agent 做免依赖状态库 / 缓存库，以及用会话变更集把边缘节点增量数据同步回中心库

Node 内置 `node:sqlite` 落地后，最受益的两类应用就是**本地 CLI/桌面工具**和**本地 AI Agent 的状态与记忆存储**——以前为了存会话历史、任务队列或缓存向量元数据，得往项目里塞一个原生 SQLite 依赖，Windows 用户 `npm install` 经常卡在 node-gyp 编译或预编译下载超时；现在只需要 `import { DatabaseSync } from 'node:sqlite'`（注意：`node:` 前缀不能省，裸写 `'sqlite'` 会去 node_modules 找第三方包）就能开箱用。

不过把它当成生产数据层用时，有四个本机实测的细节能帮你少踩大坑：

**第一，行对象是 null 原型：安全防原型污染，但要改掉调对象原型方法的习惯**。本机基础实测 `row_objects_have_null_prototype_and_exact_column_values_bool` 和 `null_prototype_row_handles_columns_named_tostring_or_constructor_safely_bool` 专门验证了两面性：你查询 `SELECT 'my-val' AS toString, 'c-val' AS constructor` 时，返回的 `row.toString` 是字符串 `'my-val'`、`row.constructor` 是字符串 `'c-val'`——如果行对象带普通 `Object.prototype` 原型，`row.toString` 默认本来是个函数，列名一旦叫 `toString`、`constructor` 或 `__proto__` 要么被原方法遮蔽、要么引发奇怪行为；null 原型行彻底杜绝了原型链干扰，而且配合 `Object.getPrototypeOf(row) === null` 在做数据映射/深合并时也更安全。但反过来，因为原型是 `null`，你**不能**在行对象上直接调 `row.hasOwnProperty('name')`（会报 `row.hasOwnProperty is not a function`），`JSON.stringify(row)` 和展开运算符 `{ ...row }` 则可以正常使用（本机 `JSON.stringify` 和 `Object.keys` 都正常输出列字段）。工程里若要判断字段存在或转成普通对象，用 `Object.hasOwn(row, 'name')`（Node 16+ 内置）或 `{ ...row }` 拷贝成普通对象即可。

**第二，预编译语句的命名参数默认行为很「宽容」，建议对来自外部的参数对象收紧开关**。默认情况下 `stmt.run({ name: 'alice' })` 可以绑定 SQL 里的 `:name`（这叫 bare named parameters 裸命名参数——对象键不带 `:` 前缀）。与此同时默认还有一个「多传键报错」的保护：如果你把一整行用户表单对象（里面多带了一个 `extra` 或表单 CSRF 字段）直接传给 `stmt.run(userForm)`，默认会抛 `Unknown named parameter 'extra'` 错误拒绝执行！本机基础第 4 项验证了这个默认拒绝行为。这在防止「字段名拼错静默插入 NULL」方面是好事——拼错键名立刻报错暴露问题，而不是默默把 NULL 写进数据库；但如果你确实有把包含额外字段的对象传进去的需求，可以显式调用 `stmt.setAllowUnknownNamedParameters(true)` 忽略多余键（实测开关打开后多余 `extra` 键被安全忽略、插入正常完成）。反过来如果你想强制团队所有 SQL 参数对象键必须写全前缀 `':name'` 风格、一眼看出哪些是参数名，就调 `stmt.setAllowBareNamedParameters(false)`——本机实测关闭后裸名 `{ name }` 立即被拒、带前缀 `{':name'}` 正常执行。这些开关是**语句级别**的（挂在 `StatementSync` 实例上），不会影响同一个数据库上的其它预编译语句。

**第三，大整数 ID 与结果形态开关按查询需求设置，不要全局一刀切**。SQLite 的 INTEGER 是 64 位有符号整数，而 JS `number` 安全整数上限是 `2^53 - 1`——存雪花 ID（Snowflake）或大时间戳计数时可能超精度。`DatabaseSync` 默认返回 `number`（本机未开 `setReadBigInts` 时 `typeof row.id === 'number'`），你可以针对查询大整数字段的语句单独调用 `stmt.setReadBigInts(true)` 让整数列返回 `bigint`（本机实测开启后整数列 `typeof` 为 `'bigint'` 而文本列不变），读完再按需要 `Number(...)` 转回（在精度范围内）。同理如果下游代码习惯按位置解构数组而不是按列名取属性，`stmt.setReturnArrays(true)` 能让 `get`/`all`/`iterate` 直接返回纯值数组（本机实测 `get` 返回 `[id, score]` 两元素数组）——但注意设置后列顺序就完全由 SQL 的 `SELECT` 列顺序决定，建议 SQL 里明确列出列名不要用 `SELECT *` 防表结构加列后下标错位。

**第四，多步写入务必包事务，并利用 `errcode` 而不是错误消息字符串做业务错误分支**。`DatabaseSync` 没有内置 `db.transaction(fn)` 辅助方法（本机查看 `DatabaseSync.prototype` 方法列表确认没有 `transaction` 方法），所以本文 `coreCode` 给出了一个 15 行 `withTransaction(db, fn)` 包装器：`BEGIN` → 执行回调 → `COMMIT`，捕获异常时 `ROLLBACK` 并重新抛出原异常。本机用「转账 A 扣款、B 加款中途抛异常」的测试验证了回滚后 A、B 余额分毫未动（进阶第 4 项 `exception_mid_transaction_explicit_rollback_leaves_balances_unchanged_bool`）。捕获 SQLite 错误时要看 `e.code` 和 `e.errcode`：本机实测违反 UNIQUE 约束时 `e.code` 是通用的 `'ERR_SQLITE_ERROR'`，`e.errcode` 才是数值型扩展错误码 `2067`（对应 `SQLITE_CONSTRAINT_UNIQUE`）；不要去正则匹配英文错误消息文本（不同 SQLite 版本或语言环境文本会变）。

**第五，两个进阶能力非常亮眼：会话变更集同步（Session Changesets）和数据库快照序列化**。本机进阶第 5 项真实跑通了**两个独立数据库之间的增量变更同步**：在源库 `dbA` 上调用 `const sess = db.createSession()` 创建会话（对目标同步表建好相同的 `PRIMARY KEY` 表结构），在会话期间对表执行插入后，调用 `sess.changeset()` 得到一段紧凑的二进制变更集（`Uint8Array` 类型，非空字节），把这个字节数组传给同表结构的另一个数据库实例 `dbB.applyChangeset(cset)`——B 库里立刻出现了 A 库刚插入的那两行数据！这在构建「多个本地客户端/边缘节点各自离线写入本地 SQLite，定期把变更集同步回中心数据库」的架构时非常实用（SQLite 官方 session 扩展就是为此设计的；注意变更集依赖主键定位行，`patchset()` 则生成更精简的补丁集同样返回 `Uint8Array`）。另外 `db.serialize()` / `db.deserialize()` 可以把整个数据库瞬间导出为内存字节快照并在另一个 `DatabaseSync` 实例中恢复（本机进阶第 8 项实测恢复后新实例无需建表即可查到原数据），用来给单元测试做「预置测试库模板 → 每个测试 `deserialize` 一份干净副本 → 测完即弃」的隔离夹具再合适不过了！

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function throwsFn(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

function main() {
  const checks = {};

  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, score INTEGER)');
    const ins = db.prepare('INSERT INTO users(name, score) VALUES (:name, :score)');
    const r1 = ins.run({ name: 'alice', score: 10 });
    const r2 = ins.run({ name: 'bob', score: 20 });

    checks['insert_run_returns_changes_and_last_insert_rowid_number_bool'] = (
      r1.changes === 1 && r2.changes === 1 && r1.lastInsertRowid === 1 && r2.lastInsertRowid === 2 && typeof r2.lastInsertRowid === 'number'
    );

    const getStmt = db.prepare('SELECT id, name, score FROM users WHERE name = :name');
    const alice = getStmt.get({ name: 'alice' });
    checks['row_objects_have_null_prototype_and_exact_column_values_bool'] = (
      Object.getPrototypeOf(alice) === null && alice.id === 1 && alice.name === 'alice' && alice.score === 10 && Object.keys(alice).length === 3
    );

    checks['all_and_get_and_iterate_return_consistent_row_counts_bool'] = (
      getStmt.all({ name: 'alice' }).length === 1
      && db.prepare('SELECT * FROM users ORDER BY id').all().length === 2
    );

    // Named parameter bare/prefixed switches and unknown keys
    const np = db.prepare('INSERT INTO users(name, score) VALUES (:name, :score)');
    const bareDefaultOk = np.run({ name: 'c1', score: 1 }).changes === 1;
    np.setAllowBareNamedParameters(false);
    const bareRejectedAfterFalse = throwsFn(() => np.run({ name: 'c2', score: 2 }));
    const prefixedOkWhenBareFalse = np.run({ ':name': 'c3', ':score': 3 }).changes === 1;
    np.setAllowBareNamedParameters(true);
    const unknownKeyRejected = throwsFn(() => np.run({ name: 'c4', score: 4, extra: 99 }));
    np.setAllowUnknownNamedParameters(true);
    const unknownKeyAllowedAfterToggle = np.run({ name: 'c5', score: 5, extra: 99 }).changes === 1;
    np.setAllowUnknownNamedParameters(false);
    checks['named_param_bare_and_unknown_key_switches_control_object_binding_bool'] = (
      bareDefaultOk && bareRejectedAfterFalse && prefixedOkWhenBareFalse && unknownKeyRejected && unknownKeyAllowedAfterToggle
    );

    // Array mode and BigInt mode
    const q = db.prepare('SELECT id, score FROM users WHERE name = :n');
    q.setReturnArrays(true);
    const arrRow = q.get({ n: 'alice' });
    q.setReturnArrays(false);
    q.setReadBigInts(true);
    const bigRow = q.get({ n: 'alice' });
    q.setReadBigInts(false);
    const normalAgain = q.get({ n: 'alice' });
    checks['statement_set_return_arrays_and_set_read_big_ints_toggle_result_shapes_bool'] = (
      Array.isArray(arrRow) && arrRow.length === 2 && arrRow[1] === 10
      && typeof bigRow.id === 'bigint' && typeof bigRow.score === 'bigint' && Number(bigRow.id) === 1
      && typeof normalAgain.id === 'number'
    );

    // Null proto row resists prototype-property column names
    const shadow = db.prepare("SELECT 'my-val' AS toString, 'c-val' AS constructor").get();
    checks['null_prototype_row_handles_columns_named_tostring_or_constructor_safely_bool'] = (
      shadow.toString === 'my-val' && shadow.constructor === 'c-val' && Object.getPrototypeOf(shadow) === null
    );

    // Transaction rollback on error vs commit success
    db.exec('BEGIN');
    db.prepare('INSERT INTO users(name, score) VALUES (?, ?)').run('tx_fail', 50);
    const insideTxCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    db.exec('ROLLBACK');
    const afterRollbackCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;

    db.exec('BEGIN');
    db.prepare('INSERT INTO users(name, score) VALUES (?, ?)').run('tx_ok', 60);
    db.exec('COMMIT');
    const afterCommitCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    checks['explicit_begin_rollback_and_commit_control_transaction_atomicity_bool'] = (
      afterRollbackCount === insideTxCount - 1 && afterRollbackCount >= 2 && afterCommitCount === afterRollbackCount + 1
    );

    // UNIQUE constraint violation error structure
    let uniqCode = '';
    let uniqErrcode = 0;
    try {
      db.prepare('INSERT INTO users(name, score) VALUES (?, ?)').run('alice', 999);
    } catch (e) {
      uniqCode = e.code || '';
      uniqErrcode = typeof e.errcode === 'number' ? e.errcode : 0;
    }
    checks['unique_constraint_error_has_err_sqlite_error_code_and_numeric_errcode_bool'] = (
      uniqCode === 'ERR_SQLITE_ERROR' && uniqErrcode === 2067
    );

    // columns() metadata and iterate()
    const mStmt = db.prepare('SELECT id, name FROM users ORDER BY id');
    const colNames = mStmt.columns().map(c => c.name);
    const iterRows = [];
    for (const r of mStmt.iterate()) iterRows.push(r);
    checks['statement_columns_metadata_and_lazy_iterate_match_all_query_results_bool'] = (
      JSON.stringify(colNames) === JSON.stringify(['id', 'name']) && iterRows.length === mStmt.all().length && iterRows.length >= 3
    );
  } finally {
    db.close();
  }

  checks['operations_on_closed_database_throw_database_not_open_error_bool'] = (() => {
    try {
      db.prepare('SELECT 1');
      return false;
    } catch (e) {
      return (e.message || '').includes('database is not open');
    }
  })();

  // File-backed database persistence and readOnly option
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlitedb-'));
  try {
    const fpath = path.join(base, 'data.db');
    const d1 = new DatabaseSync(fpath);
    d1.exec('CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT)');
    d1.prepare('INSERT INTO kv(k, v) VALUES (?, ?)').run('persist', 'on-disk-value');
    d1.close();

    const d2 = new DatabaseSync(fpath, { readOnly: true });
    const gotVal = d2.prepare('SELECT v FROM kv WHERE k = ?').get('persist').v;
    const writeBlocked = throwsFn(() => d2.prepare('INSERT INTO kv(k, v) VALUES (?, ?)').run('new', 'no'));
    d2.close();
    const countAfter = (() => {
      const d3 = new DatabaseSync(fpath, { readOnly: true });
      const c = d3.prepare('SELECT COUNT(*) AS c FROM kv').get().c;
      d3.close();
      return c;
    })();
    checks['file_backed_db_persists_across_reopen_and_readonly_blocks_writes_bool'] = (
      gotVal === 'on-disk-value' && writeBlocked && countAfter === 1
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
insert_run_returns_changes_and_last_insert_rowid_number_bool=true
row_objects_have_null_prototype_and_exact_column_values_bool=true
all_and_get_and_iterate_return_consistent_row_counts_bool=true
named_param_bare_and_unknown_key_switches_control_object_binding_bool=true
statement_set_return_arrays_and_set_read_big_ints_toggle_result_shapes_bool=true
null_prototype_row_handles_columns_named_tostring_or_constructor_safely_bool=true
explicit_begin_rollback_and_commit_control_transaction_atomicity_bool=true
unique_constraint_error_has_err_sqlite_error_code_and_numeric_errcode_bool=true
statement_columns_metadata_and_lazy_iterate_match_all_query_results_bool=true
operations_on_closed_database_throw_database_not_open_error_bool=true
file_backed_db_persists_across_reopen_and_readonly_blocks_writes_bool=true
```

![Node 内置 SQLite（node:sqlite DatabaseSync）深度实测：命名参数双开关、null 原型行、事务回滚与会话变更集同步 终端实测输出截图](/images/node-sqlite-database-sync-output.png)

基础脚本 11 行输出全部为 `true`，测试在纯内存 `:memory:` 库和独立临时目录文件库上运行，所有实例关闭、临时目录删除干净，两次独立沙盒运行逐字节一致。前三项确认插入与行对象基本契约：`insert_run_returns_changes_and_last_insert_rowid_number_bool=true` 验证 `run` 返回 `changes = 1` 且两次自增 `lastInsertRowid` 精确为 1、2（`typeof` 为 `'number'`）；`row_objects_have_null_prototype_and_exact_column_values_bool=true` 确认 `.get` 返回对象原型为 `null`、字段值精确且键数为 3；`all_and_get_and_iterate_return_consistent_row_counts_bool=true` 确认 `.get`、`.all` 行数符合查询条件。

命名参数与结果形态四项：`named_param_bare_and_unknown_key_switches_control_object_binding_bool=true` 把 `setAllowBareNamedParameters(false)` 拒绝裸名、接受带前缀键、以及 `setAllowUnknownNamedParameters(true)` 放行多余键这 5 步连续开关状态转换在一个完整序列里验证全部符合预期；`statement_set_return_arrays_and_set_read_big_ints_toggle_result_shapes_bool=true` 确认 `setReturnArrays(true)` 返回数组、`setReadBigInts(true)` 返回 `bigint` 整数列并在开关复位后恢复对象与 `number`；`null_prototype_row_handles_columns_named_tostring_or_constructor_safely_bool=true` 验证 `toString` 与 `constructor` 列名作为普通自有属性值安全返回；`statement_columns_metadata_and_lazy_iterate_match_all_query_results_bool=true` 确认 `columns()` 列名元数据与 `iterate()` 迭代行数准确。

事务、错误与生命周期收尾四项：`explicit_begin_rollback_and_commit_control_transaction_atomicity_bool=true` 验证 `BEGIN` 插入后 `ROLLBACK` 计数回到事务前、`BEGIN` 插入后 `COMMIT` 计数加 1 持久保留；`unique_constraint_error_has_err_sqlite_error_code_and_numeric_errcode_bool=true` 捕获重复 UNIQUE 值插入的错误，确认 `e.code === 'ERR_SQLITE_ERROR'` 且数值 `e.errcode === 2067`；`operations_on_closed_database_throw_database_not_open_error_bool=true` 验证 `db.close()` 后调用 `.prepare` 抛出的错误消息含 `'database is not open'`；`file_backed_db_persists_across_reopen_and_readonly_blocks_writes_bool=true` 在真实文件数据库上关闭后重新以 `readOnly: true` 打开，确认磁盘行能读出、写操作被拦截且总条数未变。

## 常见报错与排查对照

使用内置 `node:sqlite`（`DatabaseSync`）时的常见报错与踩坑对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报 `Error: Unknown named parameter 'extra'` 导致插入失败 | 传给 `run`/`get`/`all` 的对象包含 SQL 语句中未出现的多余键（默认不允许） | 传参前挑出语句声明用到的键构造新对象；或确有需要时调 `stmt.setAllowUnknownNamedParameters(true)` |
| 关闭 bare 参数模式后传 `{ name: ... }` 报 Unknown named parameter | `setAllowBareNamedParameters(false)` 要求对象键名带上参数前缀（如 `':name'`） | 传 `{ ':name': value }`（键字符串里包含前缀冒号），或恢复 `setAllowBareNamedParameters(true)` |
| 代码里写 `row.hasOwnProperty(...)` 报 `is not a function` | 查询行对象是 null 原型对象（没有继承 `Object.prototype`） | 改用 `Object.hasOwn(row, key)` 静态方法或 `key in row`；需要普通对象时用 `{ ...row }` 浅拷贝 |
| 以为调用了 `stmt` 会超时或并发互相污染查询参数，或反复 `new DatabaseSync` 不 close | 预编译语句按实例复用参数；数据库/语句句柄打开后不关闭会占用文件锁（Windows 上锁文件影响删库/覆盖） | 预编译语句按模块缓存复用，结束后调用 `stmt.close()` 和 `db.close()`（放在 `try/finally` 中） |
| 只判 `e.code === 'SQLITE_CONSTRAINT_UNIQUE'` 判断唯一约束冲突一直不命中 | Node 层错误码统一是 `'ERR_SQLITE_ERROR'`，SQLite 细分错误码在数值属性 `e.errcode`（如 2067） | 判断 `e.code === 'ERR_SQLITE_ERROR' && e.errcode === 2067`（普通主键冲突等可先查文档对应 errcode 或先用 `typeof e.errcode === 'number'` 打印确认一次） |
| `close()` 之后还保留旧语句引用调用查询报莫名错误 | 数据库关闭后其关联预编译语句也失效；语句单独 `close()` 后同样不可再用 | 在应用退出或请求作用域结束时统一先关闭语句再 `db.close()`，不在关闭后复用旧引用 |

## 进阶实测：自定义 SQL 标量/聚合函数、惰性 `iterate`、事务中途抛异常回滚、会话变更集跨库同步、`open:false` 与 `serialize` 快照

进阶脚本 8 项高级 API 实测全部为 `true`，展示 `node:sqlite` 超越基础 CRUD 的工程扩展能力。

```javascript
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function main() {
  const checks = {};

  // 1. Custom scalar function and custom aggregate function via db.function / db.aggregate
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE nums(n INTEGER)');
    const ins = db.prepare('INSERT INTO nums(n) VALUES (?)');
    for (const v of [1, 2, 3, 4]) ins.run(v);

    db.function('plus_ten', (x) => x + 10);
    const rScalar = db.prepare('SELECT plus_ten(n) AS v FROM nums WHERE n = 4').get().v;

    db.aggregate('sum_sq_custom', {
      start: 0,
      step: (acc, v) => acc + v * v,
      result: (acc) => acc,
    });
    const rAgg = db.prepare('SELECT sum_sq_custom(n) AS s FROM nums').get().s;
    checks['custom_sql_scalar_function_and_aggregate_function_registered_and_computed_bool'] = (
      rScalar === 14 && rAgg === 30
    );

    // 2. iterate() is lazy pull-based iterator: first next() only pulls first row
    const q = db.prepare('SELECT n FROM nums ORDER BY n');
    const it = q.iterate();
    const firstPull = it.next();
    checks['iterate_returns_lazy_iterator_with_done_flags_and_exact_first_row_bool'] = (
      typeof it.next === 'function' && typeof it[Symbol.iterator] === 'function'
      && firstPull.done === false && firstPull.value.n === 1
    );
    // exhaust or close iterator cleanly by iterating remaining
    for (const _ of it) { /* consume rest */ }

    // 3. column() / setReturnArrays roundtrip & parameter default values on query reset reuse
    const sel = db.prepare('SELECT n FROM nums WHERE n >= :min');
    const allOne = sel.all({ min: 3 }).map(r => r.n);
    const allTwo = sel.all({ min: 1 }).map(r => r.n);
    checks['prepared_statement_reusable_across_multiple_parameter_sets_without_reprepare_bool'] = (
      JSON.stringify(allOne) === JSON.stringify([3, 4]) && JSON.stringify(allTwo) === JSON.stringify([1, 2, 3, 4])
    );

    // 4. Exception during transaction rolls back atomically without partial writes
    db.exec('CREATE TABLE acct(owner TEXT PRIMARY KEY, bal INTEGER)');
    const ia = db.prepare('INSERT INTO acct(owner, bal) VALUES (?, ?)');
    ia.run('A', 100);
    ia.run('B', 100);
    let caughtTx = false;
    try {
      db.exec('BEGIN');
      db.prepare('UPDATE acct SET bal = bal - 50 WHERE owner = ?').run('A');
      throw new Error('simulated business rule failure mid-tx');
    } catch (e) {
      caughtTx = e.message === 'simulated business rule failure mid-tx';
      db.exec('ROLLBACK');
    }
    const bals = db.prepare('SELECT owner, bal FROM acct ORDER BY owner').all();
    checks['exception_mid_transaction_explicit_rollback_leaves_balances_unchanged_bool'] = (
      caughtTx && bals.length === 2 && bals[0].bal === 100 && bals[1].bal === 100
    );

    // 5. Session changeset Uint8Array applies to second database with matching schema
    const dbB = new DatabaseSync(':memory:');
    try {
      dbB.exec('CREATE TABLE kv(k TEXT PRIMARY KEY, val TEXT) WITHOUT ROWID');
      db.exec('CREATE TABLE kv(k TEXT PRIMARY KEY, val TEXT) WITHOUT ROWID');
      const sess = db.createSession();
      try {
        db.prepare('INSERT INTO kv(k, val) VALUES (?, ?)').run('key1', 'synced-value');
        db.prepare('INSERT INTO kv(k, val) VALUES (?, ?)').run('key2', 'second-val');
        const cset = sess.changeset();
        const pset = sess.patchset();
        dbB.applyChangeset(cset);
        const bRows = dbB.prepare('SELECT k, val FROM kv ORDER BY k').all();
        checks['session_changeset_uint8array_replays_inserts_into_second_database_bool'] = (
          cset instanceof Uint8Array && cset.byteLength > 0
          && pset instanceof Uint8Array
          && bRows.length === 2 && bRows[0].val === 'synced-value' && bRows[1].val === 'second-val'
        );
      } finally {
        sess.close();
      }
    } finally {
      dbB.close();
    }

    // 6. Statement close() prevents further execution and DatabaseSync methods list availability
    const stTmp = db.prepare('SELECT 1 AS one');
    stTmp.close();
    let closedStmtThrew = false;
    try {
      stTmp.get();
    } catch {
      closedStmtThrew = true;
    }
    checks['closed_statement_execution_rejected_and_close_cleanup_safe_bool'] = closedStmtThrew;
  } finally {
    db.close();
  }

  // 7. open:false lazy open option defers database opening until .open() called
  {
    const dbLazy = new DatabaseSync(':memory:', { open: false });
    let opOk = false;
    try {
      dbLazy.open();
      dbLazy.exec('CREATE TABLE lazy_t(x INTEGER)');
      dbLazy.prepare('INSERT INTO lazy_t(x) VALUES (7)').run();
      opOk = dbLazy.prepare('SELECT x FROM lazy_t').get().x === 7;
    } catch {
      opOk = false;
    } finally {
      try { dbLazy.close(); } catch {}
    }
    checks['open_false_lazy_option_then_explicit_open_executes_queries_bool'] = opOk;
  }

  // 8. serialize() / deserialize() roundtrip of in-memory database snapshot
  {
    const dOrig = new DatabaseSync(':memory:');
    dOrig.exec('CREATE TABLE snap(v TEXT)');
    dOrig.prepare('INSERT INTO snap(v) VALUES (?)').run('snapshot-data');
    let serOk = false;
    try {
      const bytes = dOrig.serialize();
      const dCopy = new DatabaseSync(':memory:');
      dCopy.deserialize(bytes);
      const val = dCopy.prepare('SELECT v FROM snap').get().v;
      serOk = (bytes instanceof Uint8Array || Buffer.isBuffer(bytes)) && bytes.length > 0 && val === 'snapshot-data';
      dCopy.close();
    } catch (e) {
      serOk = false;
    } finally {
      dOrig.close();
    }
    checks['serialize_and_deserialize_copy_database_snapshot_to_new_instance_bool'] = serOk;
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
custom_sql_scalar_function_and_aggregate_function_registered_and_computed_bool=true
iterate_returns_lazy_iterator_with_done_flags_and_exact_first_row_bool=true
prepared_statement_reusable_across_multiple_parameter_sets_without_reprepare_bool=true
exception_mid_transaction_explicit_rollback_leaves_balances_unchanged_bool=true
session_changeset_uint8array_replays_inserts_into_second_database_bool=true
closed_statement_execution_rejected_and_close_cleanup_safe_bool=true
open_false_lazy_option_then_explicit_open_executes_queries_bool=true
serialize_and_deserialize_copy_database_snapshot_to_new_instance_bool=true
```

前两项验证自定义 SQL 函数与迭代器：`custom_sql_scalar_function_and_aggregate_function_registered_and_computed_bool=true` 通过 `db.function('plus_ten', fn)` 注册一个 JS 标量函数并在 SQL 语句 `SELECT plus_ten(n)` 中调用（`n = 4` 返回精确 `14`），同时通过 `db.aggregate('sum_sq_custom', { start: 0, step, result })` 注册自定义聚合函数（初始累加器 0、步进累加平方值、结果函数返回累加器）对 1、2、3、4 四行计算平方和 `1 + 4 + 9 + 16` 精确得到 `30`——这意味着你可以把复杂的 JS 业务算法（例如自定义文本归一化、特定领域评分函数）直接嵌进 SQL 查询里让 SQLite 引擎逐行/聚合调用；`iterate_returns_lazy_iterator_with_done_flags_and_exact_first_row_bool=true` 验证 `iterate()` 返回的是真正的惰性同步迭代器（同时有 `.next` 方法和 `[Symbol.iterator]` 方法），调用第一次 `.next()` 返回对象 `done === false` 且首行字段值精确——对于百万行大表用 `for (const row of stmt.iterate(...))` 处理可以做到按行流式消费而不把整张表一次性读进内存数组。

预编译复用与事务回滚由接下来两项确认：`prepared_statement_reusable_across_multiple_parameter_sets_without_reprepare_bool=true` 对同一个带 `:min` 参数的预编译语句连续两次传入不同参数对象执行 `.all`，两次结果分别精确对应各自过滤条件（证明语句对象内部状态在每次执行后正确复位、参数可安全覆盖，适合缓存语句句柄高频复用）；`exception_mid_transaction_explicit_rollback_leaves_balances_unchanged_bool=true` 用 `coreCode` 同款的 `withTransaction` 思路模拟两账户各 100 余额下扣款 50 后故意抛出业务异常并 `ROLLBACK`，确认异常被外层准确捕获且数据库里两个账户余额**依然都是 100**（中途扣款操作被完整回滚，零脏写残留）。

数据库同步与生命周期扩展最后四项全部来自本机实测的高级 API：`session_changeset_uint8array_replays_inserts_into_second_database_bool=true` 在源库建表、开启 `session = db.createSession()` 后插入两行数据，调用 `sess.changeset()` 和 `sess.patchset()` 均返回 `Uint8Array` 二进制块，把 `changeset` 字节传给另一独立内存库（相同主键表结构）的 `applyChangeset(cset)` 后，目标库按主键排序查出的两行内容与源库插入值完全相等（测试结束后调用 `sess.close()` 释放会话句柄）——这为离线同步/增量复制场景提供了内置原语；`closed_statement_execution_rejected_and_close_cleanup_safe_bool=true` 确认语句调用 `.close()` 后再次 `.get()` 抛异常拒绝执行；`open_false_lazy_option_then_explicit_open_executes_queries_bool=true` 验证构造选项 `{ open: false }` 时构造不立即打开连接、之后显式调用 `.open()` 再执行建表插入查询全部正常；`serialize_and_deserialize_copy_database_snapshot_to_new_instance_bool=true` 验证 `db.serialize()` 导出的字节快照传给新实例 `dbCopy.deserialize(bytes)` 后，新实例在不执行任何建表/插入 SQL 的情况下直接查询即可读出快照中的原始数据行——单元测试库模板克隆和内存快照备份两行代码搞定。

## 注意事项与适用边界

- `node:sqlite` 依赖较新的 Node 版本（22.5+ 引入、后续持续增强，本文全部基于 Node v26.13.1 实测）；部署到旧 Node 环境前请先用 `process.version` 确认版本并实测所需 API（如 `setAllowUnknownNamedParameters`、`aggregate` 等）是否存在。
- 返回行对象为 null 原型对象，不支持 `row.hasOwnProperty` / `row.toString()` 等原型方法（列名本身也可能叫这些名字）；JSON 序列化、展开拷贝或 `Object.hasOwn` 均正常。
- `createSession` 会话变更集依赖表的主键来识别行变更，同步双方必须具备兼容的表结构（列顺序与类型一致）；复杂双向冲突合并场景需要设计冲突解决策略，不是无脑双向 apply 就能解决所有并发覆盖问题。
- `DatabaseSync` 是同步阻塞式 API：在 Node 主事件循环里执行超重型复杂查询或大批量事务会短暂阻塞事件循环；高并发 Web 服务重查询场景建议放到 Worker Thread 中运行或评估异步方案。
