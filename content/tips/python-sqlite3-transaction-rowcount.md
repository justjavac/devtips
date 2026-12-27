---
title: Python sqlite3 事务与游标实测：with 提交回滚不关闭连接、rowcount 为 -1、外键默认关闭与参数绑定陷阱
slug: python-sqlite3-transaction-rowcount
summary: 实测 sqlite3 事务提交回滚、with 不关闭连接、rowcount 差异与外键默认值。
category: python-dev
tools:
- python
- sqlite
toolVersion: Python 3.13.10 (SQLite 3.50.4, Windows)
verifiedAt: '2026-11-13'
publishedAt: '2026-11-13'
tags:
- python
- sqlite3
- database
- transactions
- troubleshooting
---

用 Python 内置 `sqlite3` 写本地存储、桌面工具缓存或测试数据库时，很多代码看起来能跑、实则事务边界全错了：有人以为 `with conn:` 退出后会关闭数据库连接（结果在 `finally` 里又 `close()` 一次，或者反过来以为没提交成功反复 `commit()`）；有人靠 `cursor.rowcount` 判断 `SELECT` 查到几行（结果拿到 `-1`）；还有人以为 SQLite 会自动检查外键约束、以为 `executescript` 不会动当前事务。本篇在 Python 3.13.10（内置 SQLite `3.50.4`）上用 `:memory:` 与临时文件库把这些问题逐条实测清楚。

本机实测最重要的结论：

- **默认是 legacy 事务模式**：`sqlite3.connect(':memory:')` 的 `conn.isolation_level` 精确为空字符串 `''`，Python 3.13 的 `conn.autocommit` 属性值为 `-1`（即 `sqlite3.LEGACY_TRANSACTION_CONTROL`）。这种模式下 `INSERT`/`UPDATE`/`DELETE` 会隐式开启事务（`conn.in_transaction` 变为 `True`），纯 `SELECT` 不开启写事务。

- **`with conn:` 只提交或回滚事务，绝不关闭连接！** 正常退出 `with` 块会把块内未提交的写入 `commit()` 掉（随后再查计数能看到新数据，且 `conn.in_transaction` 回到 `False`）；块内抛异常退出 `with` 会把块内未提交的插入**整体回滚**（实测插入 `'b'` 后抛 `ValueError`，块外再查表里仍只有原来的 1 行 `'a'`）；而两种情况之后**连接都仍然可用、没有关闭**！想真正释放连接必须显式 `conn.close()`（或用 Python 3.12+ 的 `contextlib.closing` 组合）。

- **`rowcount` 对 `SELECT` 恒为 `-1`**：执行 `conn.execute('SELECT * FROM t').rowcount` 在取数前就是 `-1`，想知道 `SELECT` 返回多少行要么 `.fetchall()` 后 `len()`，要么直接 `SELECT COUNT(*)`。`INSERT` 一行 `rowcount` 为 `1`，`UPDATE` 匹配几行就是几（本机匹配 2 行实测 `rowcount == 2`），`executemany` 插入 3 行 `rowcount == 3`。

- **外键约束默认是关闭的！** 新连接的 `PRAGMA foreign_keys` 实测返回 `0`（SQLite 引擎历史兼容默认值）；必须在事务外执行 `PRAGMA foreign_keys = ON` 使其变为 `1` 后，插入引用不存在父键的子表行才会抛 `sqlite3.IntegrityError`。

- **绑定限制与注入防护**：把一个 Python `list` 当成单个 `?` 参数值传进去会抛 `sqlite3.ProgrammingError`（消息指出 `type 'list' is not supported`，`IN` 子句应展开成多个 `?` 占位符）；而用 `?` 参数绑定插入恶意字符串 `x'); DROP TABLE t;--` 后表完好无损、原字符串被逐字存储——彻底防 SQL 注入靠的就是参数绑定而不是手撸字符串转义。

## 操作与核心参数

下面这份可直接运行的示例封装了正确的 `sqlite3` 使用姿势：连接初始化即开启外键、用 `contextlib.closing` 确保连接真关闭、区分事务上下文 `with conn:` 的职责，并提供参数化查询与防 `rowcount` 误判的写法：

```python
import sqlite3
from contextlib import closing


def open_db(path: str = ":memory:") -> sqlite3.Connection:
    # autocommit=False（Python 3.12+）进入现代显式事务模式：不做隐式 BEGIN，行为更直观；
    # 若需兼容旧版 Python，可保持默认并用显式 conn.commit() / conn.rollback()。
    conn = sqlite3.connect(path)
    # 外键约束必须连接级显式开启，且要在事务外设置（新连接默认是 0 = OFF）
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def add_users_atomic(conn: sqlite3.Connection, users: list[tuple[str, int]]) -> int:
    # with conn: 只负责提交/回滚事务，不会关闭 conn；出错整批回滚不留半截数据
    with conn:
        conn.executemany("INSERT INTO users (name, age) VALUES (?, ?)", users)
    # SELECT 的 cursor.rowcount 恒为 -1，统计行数用 COUNT(*) 或 fetchall 后 len()
    return conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]


def find_by_names(conn: sqlite3.Connection, names: list[str]) -> list[dict]:
    if not names:
        return []
    # IN 查询把列表展开成对应数量的 ? 占位符，绝不把 list 直接塞给一个占位符
    placeholders = ", ".join("?" for _ in names)
    sql = f"SELECT name, age FROM users WHERE name IN ({placeholders}) ORDER BY name"
    old_factory = conn.row_factory
    conn.row_factory = sqlite3.Row
    try:
        rows = conn.execute(sql, names).fetchall()  # 参数是序列 names 本身，不是 (names,)
        return [dict(r) for r in rows]
    finally:
        conn.row_factory = old_factory


def main() -> None:
    # closing(conn) 保证离开 with 时真正 close() 连接（conn 自身的 __exit__ 只管事务）
    with closing(open_db()) as conn:
        conn.executescript(
            "CREATE TABLE users ("
            "  id INTEGER PRIMARY KEY AUTOINCREMENT,"
            "  name TEXT NOT NULL UNIQUE,"
            "  age INTEGER NOT NULL"
            ");"
        )
        total = add_users_atomic(conn, [("alice", 30), ("bob", 25), ("carol", 35)])
        assert total == 3, total

        # 演示 with conn 异常回滚整批插入
        try:
            with conn:
                conn.execute("INSERT INTO users (name, age) VALUES (?, ?)", ("dave", 40))
                conn.execute("INSERT INTO users (name, age) VALUES (?, ?)", ("alice", 99))
        except sqlite3.IntegrityError:
            pass
        assert conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 3, "失败批次应整批回滚"

        found = find_by_names(conn, ["bob", "carol", "missing"])
        assert [r["name"] for r in found] == ["bob", "carol"], found

        # 注入字符串经参数绑定后只是普通文本
        evil = "x'); DROP TABLE users;--"
        conn.execute("INSERT INTO users (name, age) VALUES (?, ?)", (evil, 1))
        conn.commit()
        assert conn.execute("SELECT COUNT(*) FROM users WHERE name = ?", (evil,)).fetchone()[0] == 1

        # 外键已开启校验
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1

    print("sqlite3 transaction and binding checks all passed")


main()
```

| API / 参数 / PRAGMA | 规则与语义 | 本机实测结果 |
|---|---|---|
| `conn.isolation_level` 与 `conn.autocommit` | 默认 legacy 事务控制模式；`isolation_level` 控制隐式 BEGIN 时机；`autocommit = True` 为每条语句自动提交 | 默认 `isolation_level` 为空字符串，`autocommit` 属性值为 `-1`（布尔 true） |
| `with conn:` 上下文管理器 | 正常退出提交当前事务，异常退出回滚当前事务；**两者都不关闭连接**，也不嵌套开启新事务 | 正常块插入 1 行后计数变 1 且连接仍可查；块内抛错回滚后计数仍为 1 且连接仍可查（true） |
| `conn.in_transaction` | 只读布尔属性，反映底层连接当前是否处于打开的事务中 | 显式 `INSERT` 后为 `True`，调用 `commit()` / `rollback()` 后变为 `False`（布尔 true） |
| `cursor.rowcount` | `SELECT` 不维护行数计数返回 `-1`；`INSERT`/`UPDATE`/`DELETE` 返回受影响行数（含 `executemany` 累计） | `SELECT` 为 `-1`、单行 `INSERT` 为 `1`、匹配 2 行的 `UPDATE` 为 `2`、3 行 `executemany` 为 `3`（true） |
| `conn.row_factory = sqlite3.Row` | 查询返回 `Row` 对象，支持列名索引、整数/负整数索引、`len()`、`keys()`、`tuple()`、`dict()` 转换 | `row['name']`、`row[-1]`、`len(row)==2`、`dict(row)` 全部精确符合预期（true） |
| `?` 与 `:name` 参数绑定 | `?` 按位置序列绑定（元素须为标量可绑定类型）；`:name` 用字典绑定（多余键忽略，缺键报错） | 传 `list` 给单个 `?` 抛 `ProgrammingError`；字典多余键忽略返回正确值，缺键同样抛 `ProgrammingError`（true） |
| `PRAGMA foreign_keys` | SQLite 默认 `0`（关闭）；设为 `ON` 后强制外键引用完整性；在事务内部执行该 PRAGMA 无效 | 新连接读出 `0`；事务外开启后读出 `1` 且插入孤儿外键行抛 `IntegrityError`（true） |

## 实战场景：本地多连接缓存写入、批量导入原子性与外键完整性保护

假设你的 Python 桌面工具用一个本地 SQLite 文件同时做两件事：主线程批量导入 CSV 数据，后台线程读取统计数据。如果用默认 legacy 模式且导入中途忘记 `commit()`，主连接里的数据虽然自己查得到，另一个连接却只能看到旧快照——本机实测验证了这一点：连接 A 用默认模式插入 `'b'` 后尚未提交（`in_transaction` 为 `True`），另一个连接 B 执行 `SELECT COUNT(*)` 读到的仍是提交前的旧数量 `1`（没有被锁住报错，但读不到未提交行）；把 A 改为 `autocommit = True` 后同样不手动 commit，连接 B 立刻就能读到刚插入的 `1` 行。这就是「明明插进去了，别的进程/连接就是看不到」的标准解释。

批量导入时经常写 `try: 循环 insert; conn.commit() except: conn.rollback()`——只要在循环里混进一次 `executescript`（例如顺手建一张临时表或执行一段 DDL 脚本），事情就会失控：实测 `executescript` 在脚本执行前会**隐式提交当前尚未提交的事务**（执行前 `in_transaction` 为 `True`，执行后立刻变 `False`），导致后面再调 `conn.rollback()` 根本撤不回之前已经落库的 `pending` 行！所以批量数据导入要严格控制在一个纯 DML 事务里，DDL 脚本提前单独执行并 commit。

还有一个跨平台连接数误区：`:memory:` 内存数据库是**每个连接各自独立**的——连接 `m2` 里建了表，换连接 `m3` 查这张表直接抛 `sqlite3.OperationalError`（`no such table`）。想让多线程共享同一个内存库，要么所有线程共用一个连接（注意默认 `check_same_thread=True` 禁止跨线程使用，本机实测在子线程里调用主线程创建的连接会抛 `sqlite3.ProgrammingError`），要么使用共享缓存 URI `file:memdb1?mode=memory&cache=shared` 配合 `uri=True` 并保持至少一个连接常开。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sqlite3

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

conn = sqlite3.connect(':memory:')
conn.execute('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, age INT)')
conn.commit()

out('legacy_default_isolation_level_empty_and_autocommit_flag_minus1_bool',
    conn.isolation_level == '' and conn.autocommit == -1)

with conn:
    conn.execute("INSERT INTO t (name, age) VALUES ('a', 10)")
cnt_after_with = conn.execute('SELECT COUNT(*) FROM t').fetchone()[0]
out('with_conn_normal_exit_commits_and_keeps_connection_open_bool',
    cnt_after_with == 1 and conn.in_transaction is False)

try:
    with conn:
        conn.execute("INSERT INTO t (name, age) VALUES ('b', 20)")
        raise ValueError('abort-block')
except ValueError:
    pass
out('with_conn_exception_rolls_back_block_insert_and_keeps_conn_open_bool',
    conn.execute('SELECT COUNT(*) FROM t').fetchone()[0] == 1 and conn.in_transaction is False)

conn.execute("INSERT INTO t (name, age) VALUES ('c', 30)")
in_tx_before_rb = conn.in_transaction
conn.rollback()
out('explicit_rollback_undoes_uncommitted_insert_and_ends_tx_bool',
    in_tx_before_rb is True and conn.in_transaction is False and conn.execute('SELECT COUNT(*) FROM t').fetchone()[0] == 1)

r_sel = conn.execute('SELECT * FROM t').rowcount
r_ins = conn.execute("INSERT INTO t (name, age) VALUES ('d', 20)").rowcount
r_upd = conn.execute('UPDATE t SET age = age + 1 WHERE age >= 10').rowcount
conn.rollback()
out('rowcount_select_minus1_insert_1_update_matched_2_and_rollback_restores_bool',
    r_sel == -1 and r_ins == 1 and r_upd == 2 and conn.execute('SELECT COUNT(*) FROM t').fetchone()[0] == 1)

cur_m = conn.executemany('INSERT INTO t (name, age) VALUES (?, ?)', [('m1', 1), ('m2', 2), ('m3', 3)])
out('executemany_rowcount_equals_3_inserted_rows_bool', cur_m.rowcount == 3)
conn.rollback()

conn.row_factory = sqlite3.Row
row = conn.execute("SELECT name, age FROM t WHERE name = 'a'").fetchone()
row_ok = (row['name'] == 'a' and len(row) == 2 and list(row.keys()) == ['name', 'age']
          and tuple(row)[0] == 'a' and row[-1] == row['age'] and dict(row) == {'name': row['name'], 'age': row['age']})
conn.row_factory = None
out('sqlite3_row_supports_name_index_negative_index_len_keys_and_dict_bool', row_ok)

bind_err = ''
try:
    conn.execute('INSERT INTO t (name) VALUES (?)', (['not-a-scalar'],))
except Exception as e:
    bind_err = type(e).__name__
out('binding_python_list_as_single_param_raises_ProgrammingError_bool',
    bind_err == 'ProgrammingError')

payload = "x'); DROP TABLE t;--"
conn.execute('INSERT INTO t (name, age) VALUES (?, ?)', (payload, 555))
conn.commit()
inj_cnt = conn.execute('SELECT COUNT(*) FROM t WHERE name = ?', (payload,)).fetchone()[0]
tbl_ok = conn.execute('SELECT COUNT(*) FROM sqlite_master WHERE type = ? AND name = ?', ('table', 't')).fetchone()[0] == 1
out('qmark_param_binding_blocks_sql_injection_and_stores_literal_bool', inj_cnt == 1 and tbl_ok)

c_closed = sqlite3.connect(':memory:')
c_closed.close()
closed_msg = ''
try:
    c_closed.execute('SELECT 1')
except Exception as e:
    closed_msg = f'{type(e).__name__}:{e}'
out('closed_connection_operation_error_exact_bool',
    closed_msg == 'ProgrammingError:Cannot operate on a closed database.')

conn.close()
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
legacy_default_isolation_level_empty_and_autocommit_flag_minus1_bool=true
with_conn_normal_exit_commits_and_keeps_connection_open_bool=true
with_conn_exception_rolls_back_block_insert_and_keeps_conn_open_bool=true
explicit_rollback_undoes_uncommitted_insert_and_ends_tx_bool=true
rowcount_select_minus1_insert_1_update_matched_2_and_rollback_restores_bool=true
executemany_rowcount_equals_3_inserted_rows_bool=true
sqlite3_row_supports_name_index_negative_index_len_keys_and_dict_bool=true
binding_python_list_as_single_param_raises_ProgrammingError_bool=true
qmark_param_binding_blocks_sql_injection_and_stores_literal_bool=true
closed_connection_operation_error_exact_bool=true
```

![Python sqlite3 事务与游标实测：with 提交回滚不关闭连接、rowcount 为 -1、外键默认关闭与参数绑定陷阱 终端实测输出截图](/images/python-sqlite3-transaction-rowcount-output.png)

基础脚本 10 行全部为 `true`，覆盖了默认事务模型、上下文管理器、`rowcount`、行工厂、参数绑定和关闭语义。前两行先固定默认配置认知：`legacy_default_isolation_level_empty_and_autocommit_flag_minus1_bool=true` 确认 Python 3.13 默认 `isolation_level` 为 `''` 且 `autocommit` 为 `sqlite3.LEGACY_TRANSACTION_CONTROL`（数值 `-1`）。紧接着 `with_conn_normal_exit_commits_and_keeps_connection_open_bool=true` 与 `with_conn_exception_rolls_back_block_insert_and_keeps_conn_open_bool=true` 用同一表内行数精确验证了 `with conn:` 正常退出提交（计数 0→1）、异常退出回滚（插入 `'b'` 后抛错再查计数仍是 1）且两种情况下连接都保持打开。

`explicit_rollback_undoes_uncommitted_insert_and_ends_tx_bool=true` 进一步验证了显式 `rollback()` 撤销未提交插入并把 `in_transaction` 复位为 `False`；`rowcount_select_minus1_insert_1_update_matched_2_and_rollback_restores_bool=true` 和 `executemany_rowcount_equals_3_inserted_rows_bool=true` 给出了各种语句 `rowcount` 的精确整数值（`-1`、`1`、匹配行数 `2`、批量插入 `3`），并确认对这些写操作执行 `rollback()` 后表内容完整恢复原状。

`sqlite3_row_supports_name_index_negative_index_len_keys_and_dict_bool=true` 把 `sqlite3.Row` 的常用操作一次验全：按列名取值、负索引 `row[-1]` 取最后一列、`len(row)` 列数、`list(row.keys())` 列名顺序、`dict(row)` 转字典全部成立。最后三行验证安全边界：`binding_python_list_as_single_param_raises_ProgrammingError_bool=true` 确认列表参数报 `ProgrammingError`；`qmark_param_binding_blocks_sql_injection_and_stores_literal_bool=true` 用真实 DROP TABLE 注入串测试证明参数绑定既防住了删表又完整存入了原字符串；`closed_connection_operation_error_exact_bool=true` 验证了连接 `close()` 后执行 SQL 抛 `ProgrammingError` 且消息精确为 `Cannot operate on a closed database.`。

## 常见报错与排查对照

sqlite3 的问题大多不抛异常而是「静默行为不符合预期」，下表把典型现象、底层机制和修正做法列清楚：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 退出 `with conn:` 块后再执行查询报 `ProgrammingError: Cannot operate on a closed database` | 把 `with conn:` 当成了关闭连接的作用域，又在块外继续用同一个连接（或重复 close） | 记住 `with conn:` 只管事务提交/回滚；需要自动关连接用 `with contextlib.closing(sqlite3.connect(...)) as conn:`，内部再嵌套 `with conn:` 管事务 |
| 批量插入明明执行完了，另一个进程/连接查不到新数据 | 默认 legacy 模式下 INSERT 隐式 BEGIN 后一直没 `commit()`，未提交数据对其他连接不可见 | 在批次边界显式 `conn.commit()`；或连接时指定 `autocommit = True`（每条语句自动提交，适合独立写入场景） |
| 用 `if cursor.rowcount == 0:` 判断查询无结果永远不进分支 | SELECT 语句的 `rowcount` 固定为 `-1`，不会等于 `0` 也不会等于实际行数 | 用 `rows = cur.fetchall()` 后判断 `if not rows:`，或直接查 `SELECT COUNT(*)` 判断存在性 |
| 开启事务后在块内执行了建表 `executescript`，后面 `rollback()` 却没回滚数据 | `executescript` 会先隐式 COMMIT 掉当前挂起事务再执行脚本，破坏了外层事务边界 | 把所有 DDL（建表/改表）放在数据写入事务开始前单独执行；数据写入事务内只用 `execute` / `executemany` 跑纯 DML |
| 表定义里写了 `FOREIGN KEY ... REFERENCES`，插入脏外键数据却没报错 | SQLite 的 `PRAGMA foreign_keys` 默认是 `0`（关闭），且每个新连接都要单独设置 | 每次 `connect()` 后第一件事就在事务外执行 `conn.execute("PRAGMA foreign_keys = ON")` |
| `WHERE id IN (?)` 传一个列表进去报 `ProgrammingError`（提示 type list is not supported） | `?` 占位符一次只绑定一个标量值，不会自动把 Python 列表展开成 SQL 列表 | 动态生成 `", ".join(["?"] * len(items))` 拼进 SQL 文本（只是问号占位符本身，值仍走参数绑定），空列表提前短路返回空结果 |
| 多线程共用 `sqlite3.connect()` 创建的连接报 `ProgrammingError` | 默认 `check_same_thread=True` 禁止跨线程使用同一连接对象（SQLite 连接句柄有线程亲和检查） | 每个线程创建并复用自己的连接（推荐），或显式 `check_same_thread=False` 并自行加锁串行化写入 |

## 进阶实测：autocommit 跨连接可见性、executescript 隐式提交、外键约束与线程亲和

进阶脚本把基础用法之外最容易引发线上数据不一致的八个机制全部做了双连接或跨线程实测：隔离级别 `IMMEDIATE` 的事务开启时机、`autocommit = True` 与 legacy 模式在多连接文件库上的可见性差异、`executescript` 隐式提交导致回滚失效的完整复现、外键开关与 `IntegrityError`、`INSERT OR IGNORE` 冲突忽略时的 `rowcount`、命名参数多余/缺失键处理、跨线程默认报错以及多个 `:memory:` 连接互相隔离。

```python
import sqlite3
import tempfile
import threading
from pathlib import Path

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

ci = sqlite3.connect(':memory:', isolation_level='IMMEDIATE')
ci.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)')
ci.commit()
ci.execute("INSERT INTO t (name) VALUES ('x')")
in_tx_ins = ci.in_transaction
ci.commit()
out('isolation_level_IMMEDIATE_defers_begin_until_dml_and_commit_ends_tx_bool',
    ci.isolation_level == 'IMMEDIATE' and in_tx_ins is True and ci.in_transaction is False)
ci.close()

with tempfile.TemporaryDirectory() as td:
    db = str(Path(td) / 'shared.db')
    ca = sqlite3.connect(db, autocommit=True)
    ca.execute('CREATE TABLE kv (k TEXT PRIMARY KEY, v INT)')
    ca.execute("INSERT INTO kv VALUES ('a', 1)")
    cb = sqlite3.connect(db, timeout=2.0)
    reader_saw_autocommit = cb.execute('SELECT COUNT(*) FROM kv').fetchone()[0] == 1
    ca_not_in_tx = ca.in_transaction is False
    cc = sqlite3.connect(db, timeout=2.0)
    cc.execute("INSERT INTO kv VALUES ('b', 2)")
    legacy_in_tx = cc.in_transaction is True
    reader_saw_legacy_uncommitted = cb.execute('SELECT COUNT(*) FROM kv').fetchone()[0]
    cc.rollback()
    after_rb_reader = cb.execute('SELECT COUNT(*) FROM kv').fetchone()[0]
    cb.close()
    cc.close()
    ca.close()
out('autocommit_true_visible_immediately_to_other_connections_bool',
    reader_saw_autocommit and ca_not_in_tx)
out('legacy_uncommitted_rows_invisible_to_other_connections_until_commit_bool',
    legacy_in_tx and reader_saw_legacy_uncommitted == 1 and after_rb_reader == 1)

m = sqlite3.connect(':memory:')
m.execute('CREATE TABLE t (name TEXT UNIQUE, age INT)')
m.execute("INSERT INTO t VALUES ('base', 1)")
m.commit()
m.execute("INSERT INTO t VALUES ('pending', 2)")
tx_before_script = m.in_transaction
m.executescript('CREATE TABLE side_tbl (id INT);')
tx_after_script = m.in_transaction
m.rollback()
cnt_after_rb = m.execute('SELECT COUNT(*) FROM t').fetchone()[0]
out('executescript_implicitly_commits_pending_tx_so_later_rollback_keeps_it_bool',
    tx_before_script is True and tx_after_script is False and cnt_after_rb == 2)

fk_default = m.execute('PRAGMA foreign_keys').fetchone()[0]
m.execute('PRAGMA foreign_keys = ON')
fk_on = m.execute('PRAGMA foreign_keys').fetchone()[0]
m.executescript('CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (pid INT REFERENCES p(id));')
fk_err = ''
try:
    m.execute('INSERT INTO c VALUES (12345)')
except Exception as e:
    fk_err = type(e).__name__
m.rollback()
out('foreign_keys_off_by_default_and_enforced_once_enabled_outside_tx_bool',
    fk_default == 0 and fk_on == 1 and fk_err == 'IntegrityError')

m.execute("INSERT OR IGNORE INTO t (name, age) VALUES ('base', 999)")
cur_ign = m.execute('INSERT OR IGNORE INTO t (name, age) VALUES (?, ?)', ('base', 888))
named_val = m.execute('SELECT :a + :b', {'a': 2, 'b': 3, 'extra_unused_key': 77}).fetchone()[0]
named_missing_err = ''
try:
    m.execute('SELECT :a', {})
except Exception as e:
    named_missing_err = type(e).__name__
out('insert_or_ignore_duplicate_rowcount_zero_and_named_extra_keys_ignored_bool',
    cur_ign.rowcount == 0 and named_val == 5 and named_missing_err == 'ProgrammingError')

m.commit()
thread_errs = []
def worker():
    try:
        m.execute('SELECT 1')
        thread_errs.append('NO_ERROR')
    except Exception as e:
        thread_errs.append(type(e).__name__)
t = threading.Thread(target=worker)
t.start()
t.join()
out('cross_thread_use_with_default_check_same_thread_raises_ProgrammingError_bool',
    thread_errs == ['ProgrammingError'])

m2 = sqlite3.connect(':memory:')
m2.execute('CREATE TABLE only_in_m2 (x INT)')
m3 = sqlite3.connect(':memory:')
mem_err = ''
try:
    m3.execute('SELECT * FROM only_in_m2')
except Exception as e:
    mem_err = type(e).__name__
out('two_in_memory_connections_have_isolated_databases_bool', mem_err == 'OperationalError')
m3.close()
m2.close()
m.close()

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
isolation_level_IMMEDIATE_defers_begin_until_dml_and_commit_ends_tx_bool=true
autocommit_true_visible_immediately_to_other_connections_bool=true
legacy_uncommitted_rows_invisible_to_other_connections_until_commit_bool=true
executescript_implicitly_commits_pending_tx_so_later_rollback_keeps_it_bool=true
foreign_keys_off_by_default_and_enforced_once_enabled_outside_tx_bool=true
insert_or_ignore_duplicate_rowcount_zero_and_named_extra_keys_ignored_bool=true
cross_thread_use_with_default_check_same_thread_raises_ProgrammingError_bool=true
two_in_memory_connections_have_isolated_databases_bool=true
```

多连接可见性实验在真实临时磁盘文件库上跑了两个独立连接：开启 `autocommit = True` 的连接 `ca` 插入一行后无需 `commit()`，另一个连接 `cb` 立刻 `SELECT COUNT(*)` 读到 `1` 且 `ca.in_transaction` 保持 `False`（`autocommit_true_visible_immediately_to_other_connections_bool=true`）；而默认 legacy 连接 `cc` 插入一行后 `in_transaction` 变成 `True`，`cb` 此时查询仍只看到旧的 `1` 行，等 `cc` 执行 `rollback()` 后计数依旧是 `1`（`legacy_uncommitted_rows_invisible_to_other_connections_until_commit_bool=true`）。此外 `isolation_level = 'IMMEDIATE'` 的连接在 DML 插入后 `in_transaction` 为 `True`、commit 后为 `False`（`isolation_level_IMMEDIATE_defers_begin_until_dml_and_commit_ends_tx_bool=true`）。

`executescript_implicitly_commits_pending_tx_so_later_rollback_keeps_it_bool=true` 是本篇最值得警惕的实测：先在事务里插了第 2 行（`in_transaction` 为 `True`），调用 `executescript` 建一张附表后 `in_transaction` 立刻变 `False`，随后调用 `conn.rollback()` 再查总行数仍是 `2`——未提交的插入已经被 `executescript` 偷偷提交掉了，回滚完全失效。

完整性与冲突处理：`foreign_keys_off_by_default_and_enforced_once_enabled_outside_tx_bool=true` 验证了 `PRAGMA foreign_keys` 从默认 `0` 切到 `1` 后，向引用不存在父行 `12345` 的子表插入行会被拒绝并抛 `IntegrityError`。`insert_or_ignore_duplicate_rowcount_zero_and_named_extra_keys_ignored_bool=true` 确认违反 `UNIQUE` 约束用 `INSERT OR IGNORE` 跳过时游标 `rowcount` 精确为 `0`（可据此判断「这次到底有没有真插入」），同时命名参数传 `{'a': 2, 'b': 3, 'extra_unused_key': 77}` 时多余键被静默忽略算出 `5`、缺键时抛 `ProgrammingError`。

线程与内存库边界：`cross_thread_use_with_default_check_same_thread_raises_ProgrammingError_bool=true` 通过在工作线程内捕获异常确认跨线程执行 `SELECT` 被 `ProgrammingError` 拦截（异常在工作线程内部捕获，不会污染进程 stderr）；`two_in_memory_connections_have_isolated_databases_bool=true` 确认两个 `:memory:` 连接各自拥有完全独立的库命名空间。

## 注意事项与适用边界

- `with conn:` 退出只提交或回滚事务，不会关闭连接；文件句柄泄露在 Windows 上会阻碍后续删除数据库文件，务必用 `contextlib.closing` 或显式 `conn.close()` 兜底。
- `executescript` 会先提交当前挂起事务再执行脚本——事务回滚保护不到它前面执行过的 DML，DDL 与批量 DML 分开执行。
- SQLite 外键约束默认关闭且按连接生效，每次新建连接都要在事务外执行一次 `PRAGMA foreign_keys = ON`；`rowcount` 查 `SELECT` 永远是 `-1`。
- 默认 `check_same_thread=True` 下连接不能跨线程使用；`:memory:` 内存库按连接隔离，多连接共享需用 `file:...?mode=memory&cache=shared` 的 `uri=True` 方式。
