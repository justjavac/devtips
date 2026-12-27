---
title: sqlite3 iterdump SQL 回放与 filter 过滤陷阱
slug: python-sqlite3-iterdump-sql-script-roundtrip
summary: iterdump 可无损回放整库，但 filter 按对象名做 LIKE 匹配极易漏索引或带进孤儿触发器。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-05'
publishedAt: '2026-09-05'
tags:
- python
- sqlite
- sql
- database
---

sqlite3.Connection.iterdump 把当前连接中主数据库里的表结构、数据与附属对象导出为惰性 SQL 脚本迭代器，配合 executescript 就能做文本级备份与还原，而 Python 3.13 新增的 filter 关键字参数虽然方便过滤子集，却有着极易踩中的 LIKE 匹配语义。

从签名看 iterdump 只有 filter 一个参数，而且 inspect.signature 在本机精确返回 (*, filter=None)，星号在前说明它只能以关键字方式传参；试图按位置写 conn.iterdump 后紧跟表名会立刻抛 TypeError，报文是 iterdump() takes no positional arguments。返回对象是一个生成器，首行固定是 BEGIN TRANSACTION;，尾行固定是 COMMIT;，所有数据行都被包在一个事务里。导出内容的来源分两类：CREATE TABLE、CREATE INDEX、CREATE VIEW 与 CREATE TRIGGER 直接保留 sqlite_master 里存储的原始 DDL 文本并补上结尾分号，而 INSERT 语句由 iterdump 重新拼装，表名用双引号包住，文本里的单引号按 SQL 标准翻倍成两个单引号，NULL 输出为不带引号的关键字，BLOB 则输出为 X 加单引号包围的大写十六进制字面量。

整库回放本身表现得很稳：本机测试库里含 2 张表、4 条插入、2 个普通索引、1 个视图、1 个触发器和中文、单引号、换行、空 BLOB 等数据时，完整导出共 12 个元素，用换行拼起来交给干净的内存库 executescript 后，查询结果、非内部对象的 type、name、tbl_name、sql 元组列表、视图行数与 PRAGMA integrity_check 全部一致。但有两个细节和直觉不同：一是导出顺序是各表的 CREATE TABLE 与 INSERT 在前、CREATE INDEX 在后，再往后才是视图和触发器，即先灌数据后建索引，而表之间的先后并不按建表时间排列；二是文本值里若含换行符，单个迭代器元素内部会原样保留真实换行，导致元素个数比脚本按换行符切出的物理行数少。

真正容易在生产出事故的是 filter。文档写明它是用于匹配数据库对象的 SQL LIKE 模式，匹配的是 sqlite_master.name 而不是表名外键或建表语句正文：写 filter 等于某张表的精确名字确实能拿到这张表的建表语句和数据，但挂在表上名字不带该前缀的索引不会回来，名字也不匹配的依赖表不会回来；反过来一旦加前后百分号把模式放宽，名字里恰好包含这段子串的视图、触发器会一起被导出，而它们的定义里引用的其它表却可能不在导出范围内。本机实测就出现了导出回放后插入新行触发器报错找不到主库依赖表的连锁反应。再加上 filter 传整数不报错、无匹配时只返回两行事务壳、空字符串反而等于不过滤，导出单表子集时绝不能只看 executescript 没抛异常就当成功。

## 操作与核心参数

下面代码全程使用内存数据库，建一张含三个索引对象名称关系的小表并插入单引号、NULL 与二进制数据，先列出完整导出的元素个数与首尾事务标记，再执行全量回放比对行数据与完整性检查，随后对比精确表名过滤与前后百分号过滤在索引包含情况上的差异，最后展示无匹配过滤只剩两行事务壳的结果。

```python
import sqlite3

src = sqlite3.connect(':memory:')
dst = None
try:
    src.executescript(
        'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, note TEXT, payload BLOB);'
        'CREATE INDEX idx_items_note ON items(note);'
        'CREATE INDEX idx_other ON items(name);'
    )
    src.executemany(
        'INSERT INTO items VALUES (?, ?, ?, ?)',
        [(1, 'alpha', "O'Reilly", b'\x00\xff'), (2, 'beta', None, b''), (3, '中文', '备注', None)],
    )
    src.commit()
    lines = list(src.iterdump())
    script = '\n'.join(lines)
    print('total_elements=', len(lines), 'first=', lines[0], 'last=', lines[len(lines) - 1])

    dst = sqlite3.connect(':memory:')
    dst.executescript(script)
    q = 'SELECT id, name, note, hex(payload) FROM items ORDER BY id'
    print('roundtrip_rows_equal=', src.execute(q).fetchall() == dst.execute(q).fetchall())
    print('integrity=', dst.execute('PRAGMA integrity_check').fetchone()[0])

    ft = list(src.iterdump(filter='items'))
    fw = list(src.iterdump(filter='%items%'))
    jt = '\n'.join(ft)
    jw = '\n'.join(fw)
    print(f"filter_items lines={len(ft)} has_idx_note={'idx_items_note' in jt} has_idx_other={'idx_other' in jt}")
    print(f"filter_pct lines={len(fw)} has_idx_note={'idx_items_note' in jw} has_idx_other={'idx_other' in jw}")
    print('no_match=', list(src.iterdump(filter='no_such_xyz')))
    dst.close()
    dst = None
finally:
    if dst is not None:
        dst.close()
    src.close()
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| Connection.iterdump 方法签名 | 生成器方法，签名固定为仅关键字参数 filter，默认 None 表示导出全部主库对象。 | 实测签名为 (*, filter=None)，位置传参抛 TypeError，报文提示 takes no positional arguments。 |
| filter 的 SQL LIKE 匹配 | 按 sqlite_master 中对象自身的 name 字段做 LIKE 匹配，不是 WHERE 表达式。 | 模式里的百分号匹配任意长度字符、下划线匹配单个字符；本机默认对 ASCII 字母大小写不敏感，传 ITEMS 也能匹配 items。 |
| Connection.iterdump 元素结构 | 产出由 BEGIN TRANSACTION; 开头、COMMIT; 结尾的字符串序列。 | 本机测试 schema 完整导出 12 个元素：2 建表、4 插入、2 建索引、1 建视图、1 触发器加首尾两行事务标记。 |
| 数据行 SQL 字面量转义与原始 DDL 文本来源 | DDL 取 sqlite_master.sql 原文补分号，数据行拼装为带双引号表名的 INSERT。 | 字符串单引号翻倍为两个单引号，双引号原样保留，NULL 不带引号，BLOB 写为 X 包裹的大写十六进制，空 BLOB 是 X 加空引号。 |
| Connection.executescript 回放执行 | 在目标连接上执行整段 SQL 文本，执行前先提交目标连接挂起的事务。 | 目标原有未提交事务会先被提交；脚本自带首尾事务壳，正常结束后目标连接 in_transaction 为 False。 |
| sqlite_sequence 特殊导出 | 对 AUTOINCREMENT 表额外导出序列状态维护语句以保持自增值连续。 | 实测导出含 DELETE FROM 序列清理语句与对应 INSERT 序列值语句，回放后即便删过最大 ID 行下一个自增值仍正确递增。 |
| iterdump 主库导出范围与内部序列对象边界 | iterdump 只导出 main 主库对象，不导出临时表或其它挂载数据库中的表。 | 本机同连接建 TEMP 表与 ATTACH 内存库表后，iterdump 输出里只出现主库表的 CREATE TABLE。 |
| Connection.backup 方法 | SQLite 在线备份 API，产出的是数据库二进制页级一致副本而非 SQL 文本。 | 适合原生二进制整库备份；iterdump 产出可读可 diff 的 SQL 文本，但会看到当前连接未提交改动且只覆盖 main 库。 |

## 按业务表拆库导出时单表过滤丢索引与触发器踩坑复盘

设想团队要把一套多租户共用 SQLite 文件按租户拆成独立小库，某张核心表名叫 items，上面既有按 note 建的索引 idx_items_note，也有一个运维同事之前随手起的、名字里不含 items 的索引 idx_other；同时 items 表上挂着触发器 trg_items_ai，每次插入新行都会往汇总表 extra 里写一条记录。你接到任务后觉得 Python 3.13 的 iterdump 不是正好支持 filter 吗，于是先写 conn.iterdump(filter="items") 导出，用 executescript 灌进新库。表面上看脚本执行零报错，SELECT COUNT(*) 查出来恰好三行种子数据，和源库一致，很容易以为迁移已经完成。

隐患在运行几天后才暴露：源库每一次按 note 查询都在走 idx_items_note 索引，而拆分后的库执行计划悄悄退化成了全表扫描，因为 filter 匹配 items 时只带回了表名本身匹配 items 的对象，索引 idx_items_note 和 idx_other 在 sqlite_master 里的 name 分别是索引名而不是表名，全部被过滤掉了，连触发器 trg_items_ai 也没有被带过来。你在复盘后改用百分号通配写成 filter="%items%" 再导出一次，这次确实把 idx_items_note 带回来了，与此同时却把名字里同样含有 items 的视图 active_items 和触发器 trg_items_ai 也一并打包了进来，而视图或触发器定义里引用的其他对象未必匹配这个模式。

本机进阶脚本完整复现了这个后果：把百分号过滤出的 9 个元素脚本导入干净内存库后，表里有 3 行数据、idx_items_note 索引存在、视图能查、触发器也在，但源库里的 idx_other 索引没有回来，触发器要写入的 extra 表也不存在。此时只要往恢复出来的 items 表执行一条普通 INSERT，就会抛出 sqlite3.OperationalError，报文精确为 no such table: main.extra，业务写入直接中断。这给我们的工程结论是：filter 子集导出只能作为「受控子集脚本的生成器」，绝不能当成自动识别依赖闭包的迁移工具。每次生成子集脚本后必须落盘并人工或用校验脚本审阅其中所有 CREATE 语句，导出端加非空守卫，回放端在独立临时库跑完整业务冒烟插入与查询测试，确认索引数量、触发器依赖和外键目标全部闭环后再替换生产文件。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sqlite3
import inspect
import tempfile
import os

DDL_SQL = """
CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT, payload BLOB);
CREATE INDEX idx_items_note ON items(note);
CREATE INDEX idx_other ON items(name);
CREATE TABLE extra (id INTEGER PRIMARY KEY, label TEXT);
"""

def make_source():
    conn = sqlite3.connect(':memory:')
    conn.executescript(DDL_SQL)
    conn.executemany(
        'INSERT INTO items (id, name, note, payload) VALUES (?, ?, ?, ?)',
        [
            (1, 'alpha', "O'Reilly \"book\"", b'\x00\xff\x01'),
            (2, 'beta', 'line1\nline2', None),
            (3, 'gamma', '中文备注', b''),
        ],
    )
    conn.execute('INSERT INTO extra (id, label) VALUES (1, ?)', ('e1',))
    conn.executescript(
        'CREATE VIEW active_items AS SELECT id, name FROM items WHERE id > 0;'
        'CREATE TRIGGER trg_items_ai AFTER INSERT ON items '
        'BEGIN INSERT INTO extra (label) VALUES (new.name); END;'
    )
    conn.commit()
    return conn


def rows_items(conn):
    return conn.execute(
        'SELECT id, name, note, hex(payload), typeof(payload) FROM items ORDER BY id'
    ).fetchall()


def schema_objs(conn):
    return conn.execute(
        "SELECT type, name, tbl_name, sql FROM sqlite_master "
        "WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
    ).fetchall()


conn = make_source()
lines = list(conn.iterdump())
sql_text = '\n'.join(lines)
ok_01 = ok_02 = ok_03 = ok_04 = ok_05 = False
ok_06 = ok_07 = ok_08 = ok_09 = ok_10 = False

try:
    try:
        g = conn.iterdump()
        has_next = hasattr(g, '__next__') and iter(g) is g
        sig_ok = str(inspect.signature(conn.iterdump)) == '(*, filter=None)'
        params = list(inspect.signature(conn.iterdump).parameters)
        t_pos = None
        m_pos = ''
        try:
            conn.iterdump('items')
        except Exception as e:
            t_pos = type(e)
            m_pos = str(e)
        if hasattr(g, 'close'):
            g.close()
        ok_01 = (
            has_next
            and sig_ok
            and params == ['filter']
            and t_pos is TypeError
            and 'positional' in m_pos
            and 'iterdump()' in m_pos
        )
    except Exception:
        ok_01 = False

    try:
        n_tab = sum(1 for l in lines if l.startswith('CREATE TABLE'))
        n_ins = sum(1 for l in lines if l.startswith('INSERT INTO'))
        n_idx = sum(1 for l in lines if l.startswith('CREATE INDEX'))
        n_vw = sum(1 for l in lines if l.startswith('CREATE VIEW'))
        n_trg = sum(1 for l in lines if l.startswith('CREATE TRIGGER'))
        last_ins = max(i for i, l in enumerate(lines) if l.startswith('INSERT INTO'))
        first_idx = min(i for i, l in enumerate(lines) if l.startswith('CREATE INDEX'))
        ok_02 = (
            len(lines) == 12
            and all(isinstance(l, str) for l in lines)
            and lines[0] == 'BEGIN TRANSACTION;'
            and lines[len(lines) - 1] == 'COMMIT;'
            and (n_tab, n_ins, n_idx, n_vw, n_trg) == (2, 4, 2, 1, 1)
            and last_ins < first_idx
        )
    except Exception:
        ok_02 = False

    try:
        ddl_items = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='items'"
        ).fetchone()[0]
        item_insert_lines = [l for l in lines if l.startswith('INSERT INTO "items"')]
        ok_03 = (
            "'O''Reilly \"book\"'" in sql_text
            and ',NULL);' in sql_text
            and "X'00FF01'" in sql_text
            and "X''" in sql_text
            and len(item_insert_lines) == 3
            and all(l.startswith('INSERT INTO "items" VALUES(') for l in item_insert_lines)
            and not ddl_items.endswith(';')
            and any(l.startswith(ddl_items) and l.endswith(');') for l in lines)
        )
    except Exception:
        ok_03 = False

    try:
        nl_elems = [l for l in lines if '\n' in l]
        phys_lines = sql_text.split('\n')
        dst_nl = sqlite3.connect(':memory:')
        try:
            dst_nl.executescript(sql_text)
            note2 = dst_nl.execute('SELECT note FROM items WHERE id = 2').fetchone()[0]
            ok_04 = (
                len(nl_elems) == 1
                and len(phys_lines) == len(lines) + 1
                and note2 == 'line1\nline2'
            )
        finally:
            dst_nl.close()
    except Exception:
        ok_04 = False

    try:
        g2 = conn.iterdump()
        first = next(g2)
        rest = sum(1 for _ in g2)
        tail_empty = list(g2) == []
        stopped = False
        try:
            next(g2)
        except StopIteration:
            stopped = True
        ok_05 = (
            first == 'BEGIN TRANSACTION;'
            and rest == len(lines) - 1
            and tail_empty
            and stopped
        )
    except Exception:
        ok_05 = False

    try:
        dst = sqlite3.connect(':memory:')
        try:
            dst.executescript(sql_text)
            src_r = rows_items(conn)
            dst_r = rows_items(dst)
            src_o = schema_objs(conn)
            dst_o = schema_objs(dst)
            vw_cnt = dst.execute('SELECT COUNT(*) FROM active_items').fetchone()
            ic = dst.execute('PRAGMA integrity_check').fetchone()
            types_present = {r[0] for r in dst_o}
            dst.execute("INSERT INTO items (id, name) VALUES (100, 'newrow')")
            dst.commit()
            trig_extra = dst.execute(
                "SELECT COUNT(*) FROM extra WHERE label = 'newrow'"
            ).fetchone()[0]
            ok_06 = (
                src_r == dst_r
                and src_o == dst_o
                and vw_cnt == (3,)
                and ic == ('ok',)
                and {'table', 'index', 'view', 'trigger'} <= types_present
                and dst.execute('SELECT COUNT(*) FROM items').fetchone()[0] == 4
                and trig_extra == 1
            )
        finally:
            dst.close()
    except Exception:
        ok_06 = False

    try:
        ft = list(conn.iterdump(filter='items'))
        jt = '\n'.join(ft)
        dstf = sqlite3.connect(':memory:')
        try:
            dstf.executescript('\n'.join(ft))
            r_cnt = dstf.execute('SELECT COUNT(*) FROM items').fetchone()[0]
            idx_cnt = dstf.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='items'"
            ).fetchone()[0]
            ext_cnt = dstf.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='extra'"
            ).fetchone()[0]
            dstf.execute("INSERT INTO items (name) VALUES ('solo')")
            dstf.commit()
            after_ins = dstf.execute('SELECT COUNT(*) FROM items').fetchone()[0]
            ok_07 = (
                len(ft) == 6
                and sum(1 for l in ft if l.startswith('CREATE TABLE')) == 1
                and sum(1 for l in ft if l.startswith('INSERT INTO')) == 3
                and 'idx_items_note' not in jt
                and 'idx_other' not in jt
                and 'active_items' not in jt
                and 'trg_items_ai' not in jt
                and r_cnt == 3
                and idx_cnt == 0
                and ext_cnt == 0
                and after_ins == 4
            )
        finally:
            dstf.close()
    except Exception:
        ok_07 = False

    try:
        fw = list(conn.iterdump(filter='%items%'))
        jw = '\n'.join(fw)
        empty_f = list(conn.iterdump(filter='no_such_table_xyz'))
        int_f = list(conn.iterdump(filter=123))
        shell = ['BEGIN TRANSACTION;', 'COMMIT;']
        ok_08 = (
            len(fw) == 9
            and len(fw) > len(list(conn.iterdump(filter='items')))
            and any('idx_items_note' in l for l in fw)
            and any(l.startswith('CREATE INDEX') and 'idx_items_note' in l for l in fw)
            and any(l.startswith('CREATE VIEW') and 'active_items' in l for l in fw)
            and any(l.startswith('CREATE TRIGGER') and 'trg_items_ai' in l for l in fw)
            and 'idx_other' not in jw
            and 'CREATE TABLE extra' not in jw
            and empty_f == shell
            and int_f == shell
        )
    except Exception:
        ok_08 = False

    try:
        empty_str_n = len(list(conn.iterdump(filter='')))
        pct_n = len(list(conn.iterdump(filter='%')))
        upper = list(conn.iterdump(filter='ITEMS'))
        uscore = list(conn.iterdump(filter='item_'))
        clike = sqlite3.connect(':memory:')
        try:
            clike.executescript(
                'CREATE TABLE a_b (x INT); INSERT INTO a_b VALUES (1);'
                'CREATE TABLE axb (x INT); INSERT INTO axb VALUES (2);'
            )
            ct_n = sum(
                1 for l in clike.iterdump(filter='a_b') if l.startswith('CREATE TABLE')
            )
        finally:
            clike.close()
        ok_09 = (
            empty_str_n == len(lines)
            and pct_n == len(lines)
            and len(upper) == 6
            and any(l.startswith('CREATE TABLE items') for l in upper)
            and len(uscore) == 6
            and any(l.startswith('CREATE TABLE items') for l in uscore)
            and ct_n == 2
        )
    except Exception:
        ok_09 = False

    try:
        cm = sqlite3.connect(':memory:')
        try:
            cm.executescript(
                'CREATE TABLE main_keep (x INT); INSERT INTO main_keep VALUES (1);'
                'CREATE TEMP TABLE temp_only (x INT); INSERT INTO temp_only VALUES (2);'
                "ATTACH DATABASE ':memory:' AS aux;"
                'CREATE TABLE aux.aux_only (x INT); INSERT INTO aux.aux_only VALUES (3);'
            )
            lm = list(cm.iterdump())
            jm = '\n'.join(lm)
            cm_tabs = [l for l in lm if l.startswith('CREATE TABLE')]
            scope_ok = (
                len(cm_tabs) == 1
                and 'main_keep' in cm_tabs[0]
                and 'temp_only' not in jm
                and 'aux_only' not in jm
            )
        finally:
            cm.close()
        with tempfile.TemporaryDirectory() as td:
            fp = os.path.join(td, 'dump.sql')
            written = 0
            with open(fp, 'w', encoding='utf-8', newline='\n') as f:
                for line in conn.iterdump():
                    f.write(line + '\n')
                    written += 1
            with open(fp, 'r', encoding='utf-8', newline='') as f:
                content = f.read()
        dst_s = sqlite3.connect(':memory:')
        try:
            dst_s.executescript(content)
            sr_cnt = dst_s.execute('SELECT COUNT(*) FROM items').fetchone()[0]
            ic_s = dst_s.execute('PRAGMA integrity_check').fetchone()
        finally:
            dst_s.close()
        ok_10 = (
            scope_ok
            and written == len(lines)
            and content == sql_text + '\n'
            and sr_cnt == 3
            and ic_s == ('ok',)
        )
    except Exception:
        ok_10 = False
finally:
    conn.close()

results = [
    ('sig_keyword_only_and_generator', ok_01),
    ('dump_shape_and_transaction_wrapper', ok_02),
    ('literal_escaping_quotes_null_blob', ok_03),
    ('embedded_newline_element_vs_lines', ok_04),
    ('lazy_iterator_consumption', ok_05),
    ('full_roundtrip_rows_schema_integrity', ok_06),
    ('filter_exact_name_loses_index', ok_07),
    ('filter_like_percent_matches_name_not_tbl', ok_08),
    ('filter_empty_case_underscore_semantics', ok_09),
    ('temp_attached_excluded_and_stream_file', ok_10),
]

if len(results) != 10 or not all(v is True for _, v in results):
    bad = ','.join(k for k, v in results if v is not True)
    raise RuntimeError('failed checks: ' + bad)

for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sig_keyword_only_and_generator=true
dump_shape_and_transaction_wrapper=true
literal_escaping_quotes_null_blob=true
embedded_newline_element_vs_lines=true
lazy_iterator_consumption=true
full_roundtrip_rows_schema_integrity=true
filter_exact_name_loses_index=true
filter_like_percent_matches_name_not_tbl=true
filter_empty_case_underscore_semantics=true
temp_attached_excluded_and_stream_file=true
```

![sqlite3 iterdump SQL 回放与 filter 过滤陷阱 终端实测输出截图](/images/python-sqlite3-iterdump-sql-script-roundtrip-output.png)

basic 第一行 `sig_keyword_only_and_generator=true` 确认了 iterdump 的参数契约：inspect.signature 打印出来就是 (*, filter=None)，参数列表里只有 filter，位置传参触发 TypeError 且消息明确写着 iterdump() takes no positional arguments，返回值对象具备 __next__ 且 iter(g) 返回自身。第二行 `dump_shape_and_transaction_wrapper=true` 和第三行 `literal_escaping_quotes_null_blob=true` 给出导出文本的精确骨架：12 个元素全部是 str，首元素严格等于 BEGIN TRANSACTION;，末元素严格等于 COMMIT;，按前缀统计 CREATE TABLE 为 2、INSERT INTO 为 4、CREATE INDEX 为 2、CREATE VIEW 为 1、CREATE TRIGGER 为 1，并且所有 INSERT 元素的下标都排在第一个 CREATE INDEX 之前，也就是建表灌数据在前、建索引在后。字符串里的单引号变成 SQL 标准的双单引号 O 后接两个单引号再接 Reilly，双引号在单引号字符串里原样保留；空值写成不带引号的 NULL；非空 BLOB 实测是 X 加单引号加 00FF01 大写十六进制，空 BLOB 是 X 加一对空引号；INSERT 语句的表名一律双引号包裹，而 CREATE TABLE 保留 sqlite_master 里不带分号的原始 DDL 文本并补上分号。

第 4、5 行 `embedded_newline_element_vs_lines=true` 与 `lazy_iterator_consumption=true` 揭示了迭代器的两个流式细节。第二条数据的备注里故意放了一个换行符，iterdump 不会把它拆成两条元素，也不会转义成反斜杠 n，而是把真实换行原样包在单引号字面量里留在同一个字符串元素中：因此本机测试库含换行的元素恰好 1 个，12 个元素用换行连接后的 SQL 文本按换行切开却有 13 段（len(lines) 加 1），而回放到目标库后查出来的文本依然是原来的两段文本加中间换行，内容分毫不差。这对运维工具的直接启示是：导出文件必须用 for line in conn.iterdump() 逐元素写入并在每个元素后写一个换行符，绝不要用 splitlines 或按文件行数反推 SQL 语句条数。惰性方面，直接对新生成的迭代器调 next 立即拿到 BEGIN TRANSACTION;，再把剩余部分消费完计数等于总长度减 1（即 11），耗尽后再 next 抛 StopIteration 而 list 返回空列表，证明它确实按需产出而不是一次性在内存里拼好整份大脚本。

第 6 行 `full_roundtrip_rows_schema_integrity=true` 验证了完整导出再回放的可靠性。我们把 conn.iterdump() 的所有元素按换行连接交给全新内存库的 executescript，随后在目标库执行与源库相同的查询：items 表的 id、name、note、hex(payload) 与 typeof(payload) 结果列表完全相等，连空 BLOB 的类型仍是 blob、NULL 的类型仍是 null 都一致；排除名字以 sqlite_ 开头的内部对象后，按 type、name、tbl_name、sql 排序取出的元组列表与源库完全相等；视图 active_items 查出的行数是 3；PRAGMA integrity_check 返回元组加 ok；更重要的是回放到新库后再插入一行 id 为 100、name 为 newrow 的数据，恢复出来的触发器正常触发并往 extra 表写入对应行，说明 DDL 层面的触发器逻辑也被完整还原了。

第 7 到第 10 行集中检验 filter 参数的四副面孔。`filter_exact_name_loses_index=true` 显示 filter 精确传表名 items 得到 6 行脚本（BEGIN、一条建 items 表、三条 INSERT、COMMIT），回放后 items 行数为 3、表上索引数为 0、extra 表不存在，往里再插一行成功变成 4 行（因为触发器也没被带过来）。`filter_like_percent_matches_name_not_tbl=true` 显示改成前后带百分号的 filter 模式后得到 9 行，包含了 idx_items_note 索引、active_items 视图与 trg_items_ai 触发器，却不包含名字里没有 items 的 idx_other 索引和 extra 建表语句——铁证如山：filter 匹配的是 sqlite_master 的对象 name 列，不是 tbl_name 列，也不是表与索引之间的挂靠关系；同一行也验证无匹配模式与整数 123 过滤都只返回精确的 BEGIN 和 COMMIT 两行。`filter_empty_case_underscore_semantics=true` 显示空模式字符串与单个百分号模式导出的行数都等于不过滤时的 12，filter 传大写 ITEMS 和 item_ 也都拿到 6 行（下划线通配符替换了最后一个字符 s），而在另有 a_b 与 axb 两张表的测试库里用 a_b 过滤同时捞出了两张表的建表语句。最后一行 `temp_attached_excluded_and_stream_file=true` 同时确认临时表和挂载内存库的表不在 iterdump 范围内，而逐元素流式写入临时 UTF-8 文件再读回执行同样通过完整性与行数校验。

## 常见报错与排查对照

下表汇总 iterdump 与 executescript 在导出过滤、编码转义和回放事务衔接阶段最常见的异常现象。定位时先看异常类型与 SQLite 报文中的对象名，再核对 filter 匹配到的 sqlite_master 行范围。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: iterdump() takes no positional arguments | 把表名或 LIKE 模式当位置参数传给 iterdump，而 filter 是仅限关键字参数。 | 改用关键字参数写法 conn.iterdump(filter=模式串)，不要按位置塞入第一个实参。 |
| 回放后表数据齐全但查询突然变慢、索引不见 | filter 按索引自身的 name 匹配，索引名不含表名子串时被过滤掉了。 | 导出后用 sqlite_master 对比源库与目标库索引清单；必要时显式放宽 LIKE 并人工核对。 |
| 回放子集后插入数据报 OperationalError: no such table | 带进来的触发器或视图引用了未包含在过滤子集里的其它表。 | 回放前检查脚本中所有 CREATE TRIGGER 与 VIEW 依赖；在测试库先做写入冒烟验证。 |
| 按表名过滤无报错但恢复库空空如也 | filter 被传成整数或没有任何对象名匹配的模式，只生成 BEGIN 与 COMMIT 两行壳。 | 导出端封装非空校验：行数小于等于 2 或不含 CREATE TABLE 时直接报错拒绝交付。 |
| 表名含下划线时用 filter 把另一张表也导出来了 | 下划线在 SQL LIKE 里是匹配任意单个字符的通配符，iterdump 不支持 ESCAPE 参数。 | 意识到 filter 无法转义下划线；导出后按 sqlite_master 精确名称二次筛选或改走整库导出。 |
| 按物理行数统计导出条数与实际 INSERT 数对不上 | 文本字段含真实换行符时，单个 INSERT 元素内部跨多行物理文本。 | 以迭代器元素为处理单位逐元素写入文件，用 SQL 解析或回放计数而非按行切分。 |
| executescript 中途报错后目标库仍残留一半表结构 | 脚本自带 BEGIN 但失败打断 COMMIT，连接事务未自动回滚仍处打开状态。 | 捕获异常后显式调用目标连接 rollback；切勿在未回滚状态下继续提交后续业务事务。 |
| 导出内容包含刚插入但未提交的数据行 | iterdump 在当前源连接上查询，能看到本连接尚未提交的改动而非独立快照。 | 导出前明确源库事务边界；需要跨连接一致快照时先提交或使用专门备份机制。 |

## 子集回放副作用、序列自增值与失败事务边界深测

进阶脚本把视角从「能不能导出」推进到「导出脚本放进真实连接生命周期后会发生什么」：目标库已有未提交事务时 executescript 怎么处理、百分号过滤带出的孤儿触发器如何打断后续写入、AUTOINCREMENT 序列状态怎样保留、以及脚本中途失败时事务为什么不自动回滚。

```python
import sqlite3
import inspect


def make_source():
    conn = sqlite3.connect(':memory:')
    conn.executescript(
        'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT, payload BLOB);'
        'CREATE INDEX idx_items_note ON items(note);'
        'CREATE INDEX idx_other ON items(name);'
        'CREATE TABLE extra (id INTEGER PRIMARY KEY, label TEXT);'
    )
    conn.executemany(
        'INSERT INTO items (id, name, note, payload) VALUES (?, ?, ?, ?)',
        [
            (1, 'alpha', "O'Reilly \"book\"", b'\x00\xff\x01'),
            (2, 'beta', 'line1\nline2', None),
            (3, 'gamma', '中文备注', b''),
        ],
    )
    conn.execute('INSERT INTO extra (id, label) VALUES (1, ?)', ('e1',))
    conn.executescript(
        'CREATE VIEW active_items AS SELECT id, name FROM items WHERE id > 0;'
        'CREATE TRIGGER trg_items_ai AFTER INSERT ON items '
        'BEGIN INSERT INTO extra (label) VALUES (new.name); END;'
    )
    conn.commit()
    return conn


def rows_items(conn):
    return conn.execute(
        'SELECT id, name, note, hex(payload), typeof(payload) FROM items ORDER BY id'
    ).fetchall()


conn = make_source()
sql_text = '\n'.join(conn.iterdump())
ok_01 = ok_02 = ok_03 = ok_04 = ok_05 = False
ok_06 = ok_07 = ok_08 = ok_09 = ok_10 = False

try:
    try:
        dst = sqlite3.connect(':memory:')
        try:
            dst.execute('CREATE TABLE pre (y INTEGER)')
            dst.execute('INSERT INTO pre VALUES (99)')
            before_tx = dst.in_transaction
            dst.executescript(sql_text)
            after_tx = dst.in_transaction
            pre_rows = dst.execute('SELECT y FROM pre').fetchall()
            ok_01 = (
                before_tx is True
                and after_tx is False
                and pre_rows == [(99,)]
                and rows_items(dst) == rows_items(conn)
            )
        finally:
            dst.close()
    except Exception:
        ok_01 = False

    try:
        fw = list(conn.iterdump(filter='%items%'))
        dstw = sqlite3.connect(':memory:')
        try:
            dstw.executescript('\n'.join(fw))
            cnt_before = dstw.execute('SELECT COUNT(*) FROM items').fetchone()[0]
            has_idx_in = dstw.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_items_note'"
            ).fetchone()[0]
            has_idx_other = dstw.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='idx_other'"
            ).fetchone()[0]
            has_view = dstw.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='view' AND name='active_items'"
            ).fetchone()[0]
            has_trg = dstw.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='trg_items_ai'"
            ).fetchone()[0]
            has_extra_tbl = dstw.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE name='extra'"
            ).fetchone()[0]
            t_err = None
            m_err = ''
            try:
                dstw.execute("INSERT INTO items (name) VALUES ('z')")
            except Exception as e:
                t_err = type(e)
                m_err = str(e)
            dstw.rollback()
            cnt_after_rb = dstw.execute('SELECT COUNT(*) FROM items').fetchone()[0]
            ok_02 = (
                cnt_before == 3
                and has_idx_in == 1
                and has_idx_other == 0
                and has_view == 1
                and has_trg == 1
                and has_extra_tbl == 0
                and t_err is sqlite3.OperationalError
                and m_err == 'no such table: main.extra'
                and cnt_after_rb == 3
            )
        finally:
            dstw.close()
    except Exception:
        ok_02 = False

    try:
        def export_checked(pattern):
            ls = list(conn.iterdump(filter=pattern))
            if len(ls) <= 2 or not any(l.startswith('CREATE TABLE') for l in ls):
                raise ValueError('empty filtered dump subset')
            return ls

        good_ls = export_checked('items')
        rejected = 0
        for bad_pat in (123, 999, 'no_such_table_xyz'):
            try:
                export_checked(bad_pat)
            except ValueError:
                rejected += 1
        raw_999 = list(conn.iterdump(filter=999))
        ok_03 = (
            len(good_ls) == 6
            and rejected == 3
            and raw_999 == ['BEGIN TRANSACTION;', 'COMMIT;']
        )
    except Exception:
        ok_03 = False

    try:
        ca = sqlite3.connect(':memory:')
        try:
            ca.executescript(
                'CREATE TABLE seq_t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);'
                "INSERT INTO seq_t (v) VALUES ('a');"
                "INSERT INTO seq_t (v) VALUES ('b');"
                'DELETE FROM seq_t WHERE id = 2;'
            )
            da = list(ca.iterdump())
            has_del_seq = 'DELETE FROM "sqlite_sequence";' in da
            has_ins_seq = any(l.startswith('INSERT INTO "sqlite_sequence"') for l in da)
        finally:
            ca.close()
        cb = sqlite3.connect(':memory:')
        try:
            cb.executescript('\n'.join(da))
            cb.execute("INSERT INTO seq_t (v) VALUES ('c')")
            cb.commit()
            max_id = cb.execute('SELECT MAX(id) FROM seq_t').fetchone()[0]
            rows_now = cb.execute('SELECT id, v FROM seq_t ORDER BY id').fetchall()
            ok_04 = (
                has_del_seq
                and has_ins_seq
                and max_id == 3
                and rows_now == [(1, 'a'), (3, 'c')]
            )
        finally:
            cb.close()
    except Exception:
        ok_04 = False

    try:
        cl = sqlite3.connect(':memory:')
        try:
            cl.executescript(
                'CREATE TABLE order_item (x INT); INSERT INTO order_item VALUES (1);'
                'CREATE TABLE "orderXitem" (x INT); INSERT INTO "orderXitem" VALUES (2);'
                'CREATE TABLE order_item_ext (x INT); INSERT INTO order_item_ext VALUES (3);'
            )
            p_exact = list(cl.iterdump(filter='order_item'))
            p_pct = list(cl.iterdump(filter='order_item%'))
            tab_names_exact = sorted(
                l.split('"')[1] for l in p_exact if l.startswith('INSERT INTO')
            )
            tab_cnt_exact = sum(1 for l in p_exact if l.startswith('CREATE TABLE'))
            tab_cnt_pct = sum(1 for l in p_pct if l.startswith('CREATE TABLE'))
            only_filter_param = list(inspect.signature(conn.iterdump).parameters) == ['filter']
            ok_05 = (
                tab_cnt_exact == 2
                and tab_names_exact == ['orderXitem', 'order_item']
                and tab_cnt_pct == 3
                and only_filter_param
            )
        finally:
            cl.close()
    except Exception:
        ok_05 = False

    try:
        ct = sqlite3.connect(':memory:')
        try:
            ct.execute(
                'CREATE TABLE types_t (i INTEGER, r REAL, t TEXT, b BLOB, n TEXT)'
            )
            ct.executemany(
                'INSERT INTO types_t VALUES (?, ?, ?, ?, ?)',
                [
                    (1, 3.14159, '单引号\'与"双"与换行\n尾', b'\x00\x01\xfe\xff', None),
                    (-9223372036854775808, -0.5, 'emoji 😀 text', b'\xff\x00', 'NULL'),
                ],
            )
            ct.commit()
            q = (
                'SELECT typeof(i), i, typeof(r), r, typeof(t), t, typeof(b), hex(b), '
                'typeof(n) FROM types_t ORDER BY i'
            )
            src_t = ct.execute(q).fetchall()
            dt = sqlite3.connect(':memory:')
            try:
                dt.executescript('\n'.join(ct.iterdump()))
                dst_t = dt.execute(q).fetchall()
                ic_t = dt.execute('PRAGMA integrity_check').fetchone()
                ok_06 = src_t == dst_t and ic_t == ('ok',) and len(dst_t) == 2
            finally:
                dt.close()
        finally:
            ct.close()
    except Exception:
        ok_06 = False

    try:
        ft = list(conn.iterdump(filter='items'))
        bad_script = '\n'.join(ft[:-1] + ['INSERT INTO no_such_table_xyz VALUES (1);', 'COMMIT;'])
        dm = sqlite3.connect(':memory:')
        try:
            t_e = None
            try:
                dm.executescript(bad_script)
            except Exception as e:
                t_e = type(e)
            in_tx_after = dm.in_transaction
            cnt_uncommitted = dm.execute('SELECT COUNT(*) FROM items').fetchone()[0]
            dm.rollback()
            tbl_after_rb = dm.execute(
                "SELECT name FROM sqlite_master WHERE name='items'"
            ).fetchone()

            dm2 = sqlite3.connect(':memory:')
            try:
                try:
                    dm2.executescript(bad_script)
                except Exception:
                    pass
                dm2.commit()
                tbl_after_commit = dm2.execute(
                    'SELECT COUNT(*) FROM items'
                ).fetchone()[0]
            finally:
                dm2.close()
            ok_07 = (
                t_e is sqlite3.OperationalError
                and in_tx_after is True
                and cnt_uncommitted == 3
                and tbl_after_rb is None
                and tbl_after_commit == 3
            )
        finally:
            dm.close()
    except Exception:
        ok_07 = False

    try:
        dst2 = sqlite3.connect(':memory:')
        try:
            dst2.executescript(sql_text)
            trg_src = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_items_ai'"
            ).fetchone()[0]
            trg_dst = dst2.execute(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_items_ai'"
            ).fetchone()[0]
            vw_src = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='view' AND name='active_items'"
            ).fetchone()[0]
            vw_dst = dst2.execute(
                "SELECT sql FROM sqlite_master WHERE type='view' AND name='active_items'"
            ).fetchone()[0]
            full_l = list(conn.iterdump())
            last_tab = max(i for i, l in enumerate(full_l) if l.startswith('CREATE TABLE'))
            first_idx = min(i for i, l in enumerate(full_l) if l.startswith('CREATE INDEX'))
            last_idx = max(i for i, l in enumerate(full_l) if l.startswith('CREATE INDEX'))
            vw_pos = next(i for i, l in enumerate(full_l) if l.startswith('CREATE VIEW'))
            trg_pos = next(i for i, l in enumerate(full_l) if l.startswith('CREATE TRIGGER'))
            ok_08 = (
                trg_src == trg_dst
                and vw_src == vw_dst
                and 'id > 0' in vw_dst
                and last_tab < first_idx
                and last_idx < vw_pos < trg_pos < len(full_l) - 1
            )
        finally:
            dst2.close()
    except Exception:
        ok_08 = False

    try:
        cu = sqlite3.connect(':memory:')
        try:
            cu.execute('CREATE TABLE u (x INT)')
            cu.execute('INSERT INTO u VALUES (1)')
            cu.commit()
            cu.execute('INSERT INTO u VALUES (2)')
            open_tx_before = cu.in_transaction
            lu = list(cu.iterdump())
            ins_lu = sum(1 for l in lu if l.startswith('INSERT INTO'))
            cu.rollback()
            cnt_after_rb_u = cu.execute('SELECT COUNT(*) FROM u').fetchone()[0]
            ok_09 = (
                open_tx_before is True
                and ins_lu == 2
                and cnt_after_rb_u == 1
            )
        finally:
            cu.close()
    except Exception:
        ok_09 = False

    try:
        l1 = list(conn.iterdump())
        l2 = list(conn.iterdump())
        g_once = conn.iterdump()
        p1 = list(g_once)
        p2 = list(g_once)
        ok_10 = (
            l1 == l2
            and len(l1) == 12
            and p1 == l1
            and p2 == []
        )
    except Exception:
        ok_10 = False
finally:
    conn.close()

results = [
    ('adv_executescript_commits_prior_tx', ok_01),
    ('adv_subset_percent_replay_trigger_hazard', ok_02),
    ('adv_filter_zero_match_guard_pattern', ok_03),
    ('adv_autoincrement_sequence_preserved', ok_04),
    ('adv_like_underscore_collision_and_params', ok_05),
    ('adv_binary_float_type_roundtrip_exact', ok_06),
    ('adv_failed_script_tx_needs_explicit_rollback', ok_07),
    ('adv_ddl_order_and_view_trigger_sql_kept', ok_08),
    ('adv_uncommitted_source_rows_dumped_too', ok_09),
    ('adv_repeat_calls_deterministic_and_exhausted', ok_10),
]

if len(results) != 10 or not all(v is True for _, v in results):
    bad = ','.join(k for k, v in results if v is not True)
    raise RuntimeError('failed checks: ' + bad)

for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_executescript_commits_prior_tx=true
adv_subset_percent_replay_trigger_hazard=true
adv_filter_zero_match_guard_pattern=true
adv_autoincrement_sequence_preserved=true
adv_like_underscore_collision_and_params=true
adv_binary_float_type_roundtrip_exact=true
adv_failed_script_tx_needs_explicit_rollback=true
adv_ddl_order_and_view_trigger_sql_kept=true
adv_uncommitted_source_rows_dumped_too=true
adv_repeat_calls_deterministic_and_exhausted=true
```

adv 第一行 `adv_executescript_commits_prior_tx=true` 和最后一组里关于事务的观察值得放在一起理解。我们在目标内存库先建一张 pre 表并插入值 99 而不 commit，此时目标连接的 in_transaction 为 True；随后调用 executescript 导入源库脚本，executescript 会先提交目标连接上挂起的事务，再执行脚本自带的 BEGIN TRANSACTION; 到 COMMIT;。执行结束后目标连接 in_transaction 变为 False，pre 表里原有的 99 依然存在（已被隐式提交而不是被覆盖回滚），源库 items 表的数据也完整落地。这就是为什么在包含有未提交业务写入的长生命周期连接上直接 executescript 导入外部 SQL 脚本很危险：它会顺手把你手头尚未决定是否提交的修改提前落库。

第 2、3 行 `adv_subset_percent_replay_trigger_hazard=true` 与 `adv_filter_zero_match_guard_pattern=true` 把简报提示的子集隐患做成了端到端实证。把 filter 为前后百分号包 items 的 9 行脚本导入空内存库后，目标库里 items 表有 3 行数据，idx_items_note 索引数量为 1，active_items 视图数量为 1，trg_items_ai 触发器数量为 1；但名字不含 items 的 idx_other 索引数量为 0，extra 表数量也为 0。接着对恢复出的 items 表执行一条最普通的 INSERT，触发器体里的 INSERT INTO extra 立即触发 sqlite3.OperationalError，str(e) 精确等于 no such table: main.extra。我们在捕获后调用 rollback 再查行数仍是 3，目标库本身没有损坏，但业务写入已经失败。第 3 行给出一个可直接抄走的防护封装 export_checked：先物化成列表，若长度不超过 2 或者没有任何以 CREATE TABLE 开头的元素就抛 ValueError，实测 filter 为 items 的 6 行结果顺利通过，而 123、999 和无匹配字符串三种模式全部被守卫拦下——因为后三种在原始 iterdump 里都安安静静地返回只有 BEGIN 与 COMMIT 的两行壳。

第 4、5、6 行验证了序列、LIKE 通配与数据类型三方面的还原保真度。`adv_autoincrement_sequence_preserved=true` 的构造尤其能说明问题：我们在带 AUTOINCREMENT 的表里先插两行 ID 为 1 和 2，再删掉 ID 为 2 的行，此时表里 MAX(id) 只剩 1，但序列计数器仍是 2。iterdump 专门导出了 DELETE FROM 加双引号 sqlite_sequence 的清理语句以及对应的序列 INSERT 语句；把这份脚本回放到新库后插入一行新数据，新行 ID 精确为 3 而不是 1，表里两行记录是 (1, a) 和 (3, c)。这也提醒我们：做 schema 对比时排除 sqlite_ 开头对象是合理的，但不能因此删掉 iterdump 输出里的 sqlite_sequence 维护语句。第 5 行 `adv_like_underscore_collision_and_params=true` 在独立小库里建 order_item、orderXitem 和 order_item_ext 三张表：filter 传 order_item 时因为中间的 underscore 是 LIKE 单字符通配符，居然同时捞出了 order_item 与 orderXitem 两张表的插入数据，CREATE TABLE 恰好 2 张；而改成 order_item 后加百分号则捞出 3 张表。由于签名只有 filter 一个参数、没有 ESCAPE 入口，对含下划线的蛇形命名表名尤其要警惕这种连带误匹配。第 6 行 `adv_binary_float_type_roundtrip_exact=true` 用含最小 64 位整数、浮点数、中文单双引号与换行文本、emoji、BLOB、NULL 以及字符串字面量 NULL 的表做了 typeof 与 hex 联合比对，回放后每一列的 SQLite 存储类型和值都与源库逐项相等。

最后四行 `adv_failed_script_tx_needs_explicit_rollback=true`、`adv_ddl_order_and_view_trigger_sql_kept=true`、`adv_uncommitted_source_rows_dumped_too=true` 与 `adv_repeat_calls_deterministic_and_exhausted=true` 交代了收尾与异常处理边界。第 7 行在 filter 为 items 的子集脚本 COMMIT 之前故意塞入一条指向不存在表的 INSERT：executescript 抛 OperationalError 后，目标连接的 in_transaction 居然是 True，同一连接上查询 items 还能看到未提交的 3 行数据。此时如果程序员以为报错代表自动回滚而调用 commit，items 表和那 3 行数据就真的会被提交保存；只有显式调用 rollback 才能把 sqlite_master 里这张半途中创建的表彻底清掉（回滚后查不到表，另测误提交分支则能查到 3 行）。第 8 行确认全量回放后视图与触发器的 sql 原文与源库逐字相等、视图定义中的 id 大于 0 条件保留，且完整导出顺序严格满足最大建表下标小于首个建索引下标、末个建索引下标小于建视图下标再小于建触发器下标。第 9 行确认源连接在自身事务未提交时调用 iterdump 不会报事务嵌套错误，而是把本连接可见的未提交第 2 行也一并导出（随后源库 rollback 仍能回到 1 行），再次说明 iterdump 看到的是当前连接的当前视图。最后一行确认两次独立 list 导出结果完全一致，同一个生成器消费完后再 list 得到空列表。

## 注意事项与适用边界

- iterdump 只覆盖 main 主库对象，TEMP 临时表和 ATTACH 挂载库里的表都不会导出；需要整库二进制备份时考虑 Connection.backup 而非 SQL 脚本。
- filter 使用 SQL LIKE 且无法自定义 ESCAPE 子句，蛇形命名表名里的下划线会当单字符通配符误匹配其它表名，导出后务必按精确名称二次核对。
- 在源连接自身事务未提交时执行 iterdump 会包含未提交改动；如果用于迁移交付物，请先明确提交或回滚源库事务，保证导出内容边界清晰可追溯。
- executescript 中途异常不会自动回滚已开启事务，反而会把目标连接先前挂起的事务先提交；导入封装必须在 except 分支显式 rollback 再抛出。

