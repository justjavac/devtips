---
title: Python sqlite3 在线一致性备份：Connection.backup() 行为与坑位实测
slug: python-sqlite3-backup-api-consistent-snapshot
summary: Connection.backup 覆盖整库并读取已提交快照，目标忙时立即报错，源连接带未提交写事务则会死等。
category: python-dev
tools:
- sqlite
- python
toolVersion: Python 3.13.10 / SQLite 3.50.4 (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- sqlite
- python
- backup
- database
- wal
---

给正在读写的 SQLite 数据库做备份，最偷懒的办法是直接复制 `.db` 文件——但只要库处于 WAL 模式、写前日志还没 checkpoint 回主文件，你拷出来的就可能是缺了最新数据、甚至损坏的中间状态。Python 内置 `sqlite3` 模块自带 `Connection.backup()`（对应 SQLite 官方的 Online Backup API），走数据库内核的页面读取路径做在线一致性备份，不需要装任何第三方工具，也不用外部 `sqlite3` CLI。

本文全部实测基于本机 **Python 3.13.10** 内置 `sqlite3`（SQLite 版本 **3.50.4**，Windows）。运行方式统一为 `python -X utf8 demo_backup.py`。为了避免把实验进程锁死在死等状态，本文对涉及「可能挂起」或「目标连接状态异常」的 `backup` 调用都放进独立子进程执行并设 `subprocess.run(..., timeout=...)` 超时强杀保护；所有源连接和目标连接的 `connect` 都显式传了 `timeout` 参数，所有正常连接在脚本结束删临时目录前逐一关闭。下文输出全部是真实运行结果，临时根目录不打印具体绝对路径。

## backup 的参数签名与整库覆盖语义

先看函数签名（用 `inspect.signature` 直接读取）和目标库已有旧数据时的覆盖行为：

```text
0_signature: {"backup_signature": "(self, /, target, *, pages=-1, progress=None, name='main', sleep=0.25)"}
1_backup_overwrites_whole_main_db: {"fresh_dst_conn": {"count": 100, "integrity_check": [["ok"]], "journal_mode_from_delete_src": "delete"}, "memory_target": {"count": 100, "integrity_check": [["ok"]]}, "same_dst_conn_after_backup": {"idx_stale_exists": false, "integrity_check_same_conn": [["ok"]], "items_count_after": 100, "min_max_id": [1, 100], "pre_count_on_d": 1, "row_999_exists": false, "schema_objects": [["index", "idx_items_name"], ["table", "items"], ["view", "v_items"]], "stale_only_table_exists": false}}
```


### 参数含义与调用约定

`backup` 的完整签名为 `(self, /, target, *, pages=-1, progress=None, name='main', sleep=0.25)`：

- `self` 是**源数据库连接**（调用方），参数是位置参数；`target` 是**目标数据库连接对象**，不是文件路径字符串——标准写法是先 `src = sqlite3.connect(...)`、`dst = sqlite3.connect(...)`，再 `src.backup(dst)`。
- `pages=-1` 默认一次步进尝试拷贝所有剩余页面（小库直接一步完成）；设成正整数（例如 `pages=4`）则每次步进最多拷这么多页，便于分批推进和观察进度。
- `progress` 是可选回调函数 `progress(status, remaining, total)`；`name='main'` 指定备份源库的哪个附加数据库名（默认 `'main'`）；`sleep=0.25` 是步进过程中遇到 busy/locked 时两次重试之间休眠的秒数（默认 250 毫秒）。`sleep` 的存在也直接关联到后面要讲的死循环风险。

### 整库覆盖，而不是增量合并或按表 merge

第 1 组实验里，源库 `items` 表有 100 行（id 1 到 100），带一个索引 `idx_items_name` 和一个视图 `v_items`；目标库事先故意造了脏状态：`items` 里有一行源库没有的 `id=999`，还多出一张源库根本没有的 `stale_only` 表（里面有 2 行）以及它上面的索引 `idx_stale`。然后执行 `src.backup(dst)`，结果非常干净：

- **目标库被整库镜像替换**：目标里多出来的 `stale_only` 表不见了（`stale_only_table_exists: false`），它上面的 `idx_stale` 索引也消失了（`idx_stale_exists: false`）；`items` 表里的脏行 `id=999` 没了（`row_999_exists: false`），行数正好 100，`min_max_id` 是 `[1, 100]`（`min_id: 1, max_id: 100`）。最终目标库的 schema 对象（`schema_objects`）只有源库带来的 `index/idx_items_name`、`table/items`、`view/v_items`（查询条件里排除了 `sqlite_%` 系统内部对象，只展示用户定义的表、索引和视图）。索引和视图定义都会随库一并复制，不需要手动在目标库重建。
- **所以在恢复备份前一定要想清楚**：`backup` 不是把源数据往目标已有表里「合并」，而是把目标 `main` 数据库内容整体替换成源库的快照。如果你在生产目标库上有源库没有的新写入，直接 `src.backup(dst)` 会把目标库这些新增数据全部覆盖掉。它适合做的是「制作一份源库当前状态的完整副本」，而不是双向同步。
- **同一个已打开的目标连接立刻就能读到新数据**：我们在 `backup` 前先对目标 `d` 执行了一次 `SELECT count(*)` 预热 schema 缓存（备份前读出 `pre_count_on_d: 1`），备份返回后**不关闭、不重开 `d`**，直接在 `d` 上查行数就是 100，`PRAGMA integrity_check` 返回 `[["ok"]]`（`integrity_check_same_conn`）。换成全新连接打开目标文件（`fresh_dst_conn`）复核，行数也是 100、完整性检查同样是 `ok`。平时 `backup` 后直接在同一目标连接上接着用没问题。
- **目标也可以直接是 `:memory:` 内存连接**：`memory_target` 一组把文件源库备份进新建的内存库连接，读出来 100 行、`integrity_check` 为 `ok`。做测试或临时校验「备份是否完整可读」时，备份到一个内存库做断言特别方便，不占磁盘也不用清理文件。
- **`PRAGMA integrity_check` 怎么用**：在 Python 里执行 `conn.execute("PRAGMA integrity_check").fetchall()`，正常库返回的只有一行 `('ok',)`（转成列表就是 `[["ok"]]` 或打印为 `['ok']`）。如果有任何非 `ok` 的行，每行都是一条具体的损坏描述，应立即报警而不是忽略返回列表。备份完成后对目标库跑一次它，是确认备份文件未损坏的最快办法。

## pages 步进、progress 回调与 page_size 缓存假象

把 `pages` 设小一些并传入 `progress` 回调，可以观察分页拷贝过程；同时这组实验还顺手揭示了一个 `PRAGMA page_size` 读取上的缓存现象：

```text
2_progress_and_page_size_cache: {"SQLITE_DONE": 101, "SQLITE_OK": 0, "callback_call_count": 8, "distinct_status_codes": [0, 101], "dst_page_size_before": 1024, "dst_page_size_fresh_conn_after": 4096, "dst_page_size_same_conn_after": 1024, "first_3_callbacks": [[0, 25, 29], [0, 21, 29], [0, 17, 29]], "integrity_check_same_conn": [["ok"]], "last_callback": [101, 0, 29], "src_page_count": 29}
```


- **`progress` 回调的状态码与参数含义**：源库总页数 `src_page_count` 是 29 页，设 `pages=4` 时回调一共被调用了 8 次（`callback_call_count: 8`，前 7 次每次拷 4 页，最后一次拷剩余 1 页）。前三次回调的 `(status, remaining, total)` 依次是 `[0, 25, 29]`、`[0, 21, 29]`、`[0, 17, 29]`：`total` 是总页数（29），`remaining` 是本次步进后还剩多少页没拷（25、21、17……递减 4），`status` 是 `0`（即常量 `sqlite3.SQLITE_OK`，表示步进成功但还没全部拷完）。最后一次回调是 `[101, 0, 29]`：`remaining` 归零，`status` 变成 `101`（常量 `sqlite3.SQLITE_DONE`，表示整个备份完成）。写进度条或进度日志时，可以用 `remaining / total` 算比例、用 `status == sqlite3.SQLITE_DONE`（或 `remaining == 0` 配合检查）判断完成，别只等 `status == 1` 之类的猜测值。补充：默认 `pages=-1`（或像前面 `pages=10` 拷贝只有 3 页的小库）一步就拷完时，回调只会触发 **1 次**，且状态直接就是 `101`（探针阶段实测收到 `[(101, 0, 3)]`），所以写回调逻辑时不要假设一定会收到若干次中间状态 `0`。
- **`page_size` 在同一连接上的读数是旧缓存值**：这组把目标库事先设成 `page_size=1024`（`PRAGMA page_size=1024` 后 `VACUUM` 落盘，备份前 `dst_page_size_before: 1024`），源库 `page_size` 是默认的 4096。备份完成后，**在原来那个已经打开的 `dst` 连接上**执行 `PRAGMA page_size` 读出来的仍然是 **1024**（`dst_page_size_same_conn_after: 1024`），但**关掉重开一个新连接**去读，得到的却是源库的 **4096**（`dst_page_size_fresh_conn_after: 4096`）。两边查数据、`PRAGMA integrity_check` 都是正常且正确的（`integrity_check_same_conn` 为 `ok`）。原因是目标文件在磁盘上的数据库头已经被备份改写为源库的页大小，而旧连接缓存了旧的页大小值没有重读头信息。结论：**校验备份后的数据行数和完整性用同一连接没问题；但如果要核对页大小这类文件头级别的 PRAGMA 指标，请新开一个连接再查**，免得被旧连接的缓存值误导。

## WAL 源库备份与目标 journal_mode 走向矩阵

很多人关心「源库开着 WAL 能不能直接 `backup` 到普通库」以及「备份后目标库会变成什么日志模式」。下面先用 WAL 源库验证未 checkpoint 的数据会不会丢，再给出 6 组 `journal_mode` 组合矩阵：

```text
3_wal_uncheckpointed_committed_rows: {"src_journal_mode": "wal", "wal_file_exists_before_backup": true, "wal_file_size_positive_before_backup": true}
3b_wal_backup_result: {"dst_integrity_check": [["ok"]], "dst_max_id": 11, "row11_name": "committed-only-in-wal"}
4_journal_mode_matrix: [["delete", "new-default", "delete", "ok"], ["delete", "preset-delete", "delete", "ok"], ["delete", "preset-wal", "wal", "ok"], ["wal", "new-default", "wal", "ok"], ["wal", "preset-delete", "wal", "ok"], ["wal", "preset-wal", "wal", "ok"]]
```


### 未 checkpoint 的 WAL 数据完整进入备份

我们在源库上设置 `PRAGMA journal_mode=WAL`（返回 `wal`）并关闭自动 checkpoint（`PRAGMA wal_autocheckpoint=0`），先提交 id 1 到 10 共 10 行，再提交第 11 行（`committed-only-in-wal`）。备份前检查磁盘：`-wal` 文件存在且字节大小大于 0（`wal_file_exists_before_backup: true`、`wal_file_size_positive_before_backup: true`），说明这 11 行里最新的提交还留在 WAL 日志文件中、尚未回写进主 `.db` 文件。执行 `ws2.backup(wal_dst)` 后，目标库 `max_id` 是 **11**，第 11 行的内容完整读出（`row11_name: "committed-only-in-wal"`），目标库 `PRAGMA integrity_check` 为 `["ok"]`。

这直观证明了 `backup()` 与直接 `shutil.copy('xxx.db', ...)` 的本质区别：如果只复制主 `.db` 文件，`-wal` 里尚未 checkpoint 的第 11 行就丢了；而 `backup()` 通过 SQLite 存储引擎（pager）读取源库的一致快照视图，会把主文件和 WAL 里已提交的内容合并成完整镜像写到目标库。并且这个镜像是一份确定的时间点快照——后续源库继续写入不会影响已完成的备份。

### 目标 journal_mode 矩阵：谁决定备份后的模式

我们把源库日志模式（`delete` 与 `wal`）和目标备份前状态（新建默认文件 `new-default`、事先设为 `delete`、事先设为 `wal`）交叉组合跑了一遍矩阵，每格第三列是新连接读到的 `PRAGMA journal_mode`，第四列是 `integrity_check`：

| 源库 journal_mode | 目标备份前状态 | 备份后目标 journal_mode（新连接） | integrity_check |
| --- | --- | --- | --- |
| `delete` | 新建默认文件 `new-default` | `delete` | `ok` |
| `delete` | 预设 `DELETE` | `delete` | `ok` |
| `delete` | 预设 `WAL` | `wal` | `ok` |
| `wal` | 新建默认文件 `new-default` | `wal` | `ok` |
| `wal` | 预设 `DELETE` | `wal` | `ok` |
| `wal` | 预设 `WAL` | `wal` | `ok` |


对照上面的 JSON `matrix` 行，规则非常整齐，没有任何随机性：

- **源是 `delete` 时**：目标是新建默认库（本来就是 `delete`）或预设 `delete` 时，备份后目标仍是 `delete`；但如果目标在备份前**已经处于 `wal` 模式**，备份后目标**保持 `wal`**，不会降级回 `delete`。
- **源是 `wal` 时**：无论目标原来是新建默认库、预设 `delete` 还是预设 `wal`，备份后目标都变成 **`wal`**（同一连接和新连接读取都是 `wal`，落盘持久生效）。

也就是说：目标已在 WAL 时保持 WAL，否则跟随源库的日志模式。所有 6 格的 `integrity_check` 都是 `ok`，数据 100% 可读。实操上最容易忽略的是「源 WAL → 目标原来 DELETE」这一行：备份完成后目标文件的持久日志模式已被改成 `wal`，下次往目标库写入时旁边会生成 `-wal` 和 `-shm` 伴随文件。如果你的部署流程是「备份成单个 `.db` 文件再拷到只读介质或直接单文件分发」，分发前记得在目标库上显式执行 `PRAGMA journal_mode=DELETE;`（或在备份完成后确认该模式并 checkpoint 干净再拷单文件），不要默认它一直是单文件模式。顺带一提，我们实测源库为 `DELETE` 且目标为新默认库时，目标备份后 `journal_mode` 就是 `delete`（见第 1 组 `journal_mode_from_delete_src`）。

## 未提交写事务下的安全路径：另一个连接写，另一个源连接备份

「库里现在还有事务没提交完，能不能在线备份？」要分是谁的事务、用哪个连接去备份。先看安全且常用的场景：**`writer` 连接写入一行但未提交，换一个独立的源连接 `reader_src` 去执行备份**（两者指向同一个源文件，源库处于默认 DELETE 日志模式，`connect` 超时参数都给了 2 秒）：

```text
5_other_conn_uncommitted_snapshot: {"dst_count": 100, "dst_has_id_901": false, "dst_integrity_check": ["ok"], "dst_max_id": 100, "writer_in_transaction": true}
```


结果是备份顺利返回、没有任何阻塞或报错：

- 备份期间 `writer` 的未提交写事务仍然开着（`writer_in_transaction: true`）。
- 备份出来的目标库里 `max_id` 是 **100**（备份前最后提交的基线数据最后一行 id），根本没有 id 901（`dst_has_id_901: false`），总行数 `dst_count` 为 100，`integrity_check` 为 `["ok"]`。

为什么不会卡住也不会把脏数据带进去？在默认回滚日志（`delete`）模式下，写事务在 `commit` 之前持有的是 RESERVED（保留）锁，它允许其他连接读取当前已提交的最后一个版本，只阻止其他写者同时写入或自己升级到排他提交。`reader_src` 是一个**没有持有写事务**的干净连接，它通过备份 API 读到的是「截至备份开始时所有已提交数据」的一致快照；`writer` 那笔未提交的 id=901 自然不在快照里（测试结束后我们对 `writer` 做了 `rollback()` 并关闭）。在 WAL 模式下读连接和写连接更是互不阻塞，读到的同样是某一时点已提交的快照。

所以生产环境最稳妥的在线备份模式是：**为备份专门新建一个只用于读/备份的源连接 `sqlite3.connect(src_path, timeout=...)`，不要在业务写入那个带着未提交事务的连接上直接调 `backup`**。至于「为什么非要在业务写入连接上直接调会出事」，下一节用子进程实测给你看真实现象。

## 目标库有写事务或未读完游标：立即报错与恢复方法

备份失败还有一种常见来源不是源库，而是**目标连接（`dst`）不干净**。我们在子进程里分别构造「目标连接有未提交写事务」和「目标连接有只读了 1 行还没取完的 `SELECT` 游标」两种状态，调用 `src.backup(dst)`：

```text
6_dst_busy_write_txn_error_and_recovery: {"child_result": {"after_rollback_retry_rows": 100, "dst_in_transaction_before": true, "first_backup_error": "OperationalError: destination database is in use", "keepme_gone_after_retry": true}, "exit_code": 0, "timed_out": false}
7_dst_open_read_cursor_error_and_recovery: {"child_result": {"after_cur_close_retry_rows": 100, "dst_in_transaction": false, "first_backup_error": "OperationalError: destination database is in use", "first_row": [1]}, "exit_code": 0, "timed_out": false}
```


这两组实验的结论可以直接当排错手册用：

1. **失败方式是「立即报错」，不是卡住等待**：两组 `timed_out` 都是 `false`，子进程正常以退出码 0 结束（异常在子进程内部被捕获并转成 JSON 打印）。报错信息一字不差都是 **`OperationalError: destination database is in use`**。
2. **目标有写事务时**：`dst` 里刚 `INSERT` 一行到 `keepme` 表未提交（`dst_in_transaction_before: true`），备份立刻抛 `OperationalError`。原因是 `backup` 写入目标页时要求目标库没有活跃写事务，它不会在目标已有事务之上叠加自己的写。
3. **目标只有未读完的 `SELECT` 游标时也会拒绝，哪怕 `in_transaction` 是 `False`**：看第 7 组（`7_dst_open_read_cursor_error_and_recovery`），目标连接只是执行了 `SELECT` 并 `cur.fetchone()` 取了第一行 `first_row: [1]`，剩下两行还在游标里没取。Python 层显示 `dst_in_transaction` 为 **`false`**（前面第 4 篇讲过，legacy 模式下 `SELECT` 不触发 Python 的 `in_transaction` 标志置真），但 `src.backup(dst)` **照样抛 `OperationalError: destination database is in use`**！原因是底层未取尽的 SQLite 读语句（statement）仍在目标库上持有读快照/读锁，备份往目标写页同样不允许目标存在活动读游标。所以 **`dst.in_transaction == False` 并不代表目标连接一定能直接拿来 backup**——如果你在同一个目标连接上刚查过数据还没 `fetchall()`，先取完或关掉游标。
4. **失败后目标连接没有报废，释放占用后原地重试即可成功**：看两组里的恢复字段——写事务失败后调用 `dst.rollback()`（`in_transaction` 释放），然后在**同一个 `dst` 连接**上重新 `src.backup(dst)`，立刻成功（`after_rollback_retry_rows: 100`，目标原有的 `keepme` 表也被覆盖清掉了 `keepme_gone_after_retry: true`）；游标场景在捕获异常后执行 **`cur.close()`**，再重试 `src.backup(dst)`，同样一次成功（`after_cur_close_retry_rows: 100`）。失败的 `backup` 没有留下半覆盖的脏文件——第一次失败时目标原有数据也未被改写（探针阶段实测失败后 `keepme` 原有行数保持不变），所以你完全可以 `rollback()` 或关闭游标后安心重试。

## 死锁红线实测：源连接自身带未提交写事务调用 backup

最后是最危险、也是网上老代码里最常见的写法：直接拿源连接 `src` 自己插入几行数据，还没 `commit`，紧接着就写 `src.backup(dst)`。为了安全验证它到底会不会卡死，我们只在子进程里运行这段代码，给子进程设死 `timeout=3.0` 秒——超过 3 秒不退出就由操作系统强制结束子进程。子进程连接时还特意设了 `timeout=1`（1 秒 SQLite 锁等待超时），结果如下：

```text
8_same_src_conn_uncommitted_hang_delete_journal: {"before_backup_line": "BEFORE_BACKUP in_transaction=True", "printed_unexpected_return": false, "timed_out": true, "timeout_seconds": 3.0}
8_same_src_conn_uncommitted_hang_wal_journal: {"before_backup_line": "BEFORE_BACKUP in_transaction=True", "printed_unexpected_return": false, "timed_out": true, "timeout_seconds": 3.0}
```


两个结果把风险钉死了：

- 子进程在调用 `backup` 前成功打印并 flush 了 `BEFORE_BACKUP in_transaction=True`，证明它明确是在源连接有未提交写事务的状态下进入 `src.backup(dst)` 的。
- 随后在**默认 `delete` 日志模式**和 **`wal` 日志模式**下，`backup` 都**没有在 3.0 秒内返回**：`timed_out: true`，`printed_unexpected_return: false`（后面的成功返回标记始终没有机会打印），子进程被 `subprocess.TimeoutExpired` 超时强杀。如果你不加外层超时保护直接在业务进程主线程里跑这段代码，线程就会一直挂在这里。
- **为什么 `sqlite3.connect(..., timeout=1)` 没有救它**：连接上的 `timeout` 参数控制的是 SQLite C 层 busy handler 在拿不到锁时最多等多久，而 Python 的 `Connection.backup()` 在 C 备份接口返回 busy/locked 时，是按它自己的循环（配合参数 `sleep=0.25` 秒休眠后重试）不断重试直到备份完成。同一个源连接上自己有一笔未提交写事务，备份读快照和自身写状态互相卡住，备份接口反复拿不到可推进状态，于是进入了不消耗 `connect(timeout=...)` 预算的无限重试等待——1 秒的锁超时管不住它。这也是为什么给 `src` 或 `dst` 设置再小的 `timeout=` 都不足以保证 `backup` 一定能按时返回的原因。
- **正确的改法**：把备份源连接换成**新开的、干净的另一个源连接**（上一节的 `reader_src` 模式），它不带未提交写事务，不管别的写事务开没开都能读到已提交快照；如果你的业务代码结构就是「刚写完要马上备份」，先在那个写连接上显式 `conn.commit()` 或 `conn.rollback()`，确认 `src.in_transaction == False` 之后**再调用 `src.backup(dst)`**。给外层调用加进程级或任务级超时兜底（像 CI 任务超时或子进程 `timeout`），是防止未知锁组合拖垮整个调度器的最后一道保险。

备份与超时类问题的常见状态和处理方式汇总如下：

| 场景 | 实测表现 | 处理方法 |
| --- | --- | --- |
| 另一个写连接有未提交写事务，用独立源连接 `backup` | 正常返回，目标只含已提交快照 | 在线备份推荐的标准方式 |
| 目标连接有未提交写事务 | 立即抛 `OperationalError: destination database is in use` | `dst.rollback()` 或 `commit()` 后重试 |
| 目标连接有未取尽的 `SELECT` 游标 | `in_transaction` 虽为 `False` 仍抛同样的错 | 先 `fetchall()` 取尽或 `cur.close()` 后重试 |
| 源连接自身有未提交写事务再 `backup` | 卡死不返回（实测超过 3 秒） | 禁止此写法；改用独立源连接或先结束源事务 |


## 完整可复现脚本

下面脚本完整覆盖上面所有小节（整库覆盖校验、内存目标备份、`progress` 回调序列与 `page_size` 缓存、WAL 未 checkpoint 读取与 6 格 journal_mode 矩阵、跨连接未提交写快照、目标忙两种状态的原地恢复，以及两种日志模式下源连接未提交写导致挂起的 3 秒子进程超时验证）。其中包含两段故意等待 3 秒超时的测试，所以完整跑一遍正常在十秒级结束，结束后会打印临时目录已删除和断言全部通过。保存为 `demo_backup.py` 后执行：

```bash
python -X utf8 demo_backup.py
```


```python
import inspect
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

open_conns = []


def open_db(path, **kw):
    kw.setdefault("timeout", 2.0)
    c = sqlite3.connect(path, **kw)
    open_conns.append(c)
    return c


def close_db(c):
    try:
        c.close()
    finally:
        if c in open_conns:
            open_conns.remove(c)


def emit(label, obj):
    print(f"{label}: " + json.dumps(obj, ensure_ascii=False, sort_keys=True))


CHILD_SRC = r'''
import json
import sqlite3
import sys

case = sys.argv[1]
src_path = sys.argv[2]
dst_path = sys.argv[3]
conns = []

def oc(p):
    c = sqlite3.connect(p, timeout=1)
    conns.append(c)
    return c

try:
    if case == "same_conn_uncommitted":
        src = oc(src_path)
        dst = oc(dst_path)
        src.execute("INSERT INTO items VALUES (900, 'uncommitted-same-conn')")
        print("BEFORE_BACKUP in_transaction=" + str(src.in_transaction), flush=True)
        src.backup(dst)  # 预期卡在此处不返回，由父进程 timeout 强杀
        print("UNEXPECTED_BACKUP_RETURNED", flush=True)
    elif case == "dst_write_txn":
        dst = oc(dst_path)
        dst.execute("INSERT INTO keepme VALUES (777)")
        src = oc(src_path)
        info = {"dst_in_transaction_before": dst.in_transaction}
        try:
            src.backup(dst)
            info["first_backup_error"] = None
        except Exception as e:
            info["first_backup_error"] = f"{type(e).__name__}: {e}"
        dst.rollback()
        src.backup(dst)
        info["after_rollback_retry_rows"] = dst.execute("SELECT count(*) FROM items").fetchone()[0]
        info["keepme_gone_after_retry"] = dst.execute(
            "SELECT count(*) FROM sqlite_master WHERE name='keepme'"
        ).fetchone()[0] == 0
        print("CHILD_JSON=" + json.dumps(info, sort_keys=True), flush=True)
    elif case == "dst_open_read_cursor":
        dst = oc(dst_path)
        src = oc(src_path)
        cur = dst.execute("SELECT id FROM items ORDER BY id")
        first_row = cur.fetchone()
        info = {"first_row": list(first_row), "dst_in_transaction": dst.in_transaction}
        try:
            src.backup(dst)
            info["first_backup_error"] = None
        except Exception as e:
            info["first_backup_error"] = f"{type(e).__name__}: {e}"
        cur.close()
        src.backup(dst)
        info["after_cur_close_retry_rows"] = dst.execute("SELECT count(*) FROM items").fetchone()[0]
        print("CHILD_JSON=" + json.dumps(info, sort_keys=True), flush=True)
finally:
    for c in conns:
        try:
            c.close()
        except Exception:
            pass
'''


def run_child(child_py, case, src_path, dst_path, timeout_s):
    try:
        p = subprocess.run(
            [sys.executable, "-X", "utf8", str(child_py), case, str(src_path), str(dst_path)],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=timeout_s,
        )
        child_json = None
        for line in p.stdout.splitlines():
            if line.startswith("CHILD_JSON="):
                child_json = json.loads(line[len("CHILD_JSON="):])
        res = {
            "timed_out": False,
            "exit_code": p.returncode,
            "child_result": child_json,
        }
        before_line = next((l for l in p.stdout.splitlines() if l.startswith("BEFORE_BACKUP")), None)
        if before_line is not None:
            res["before_backup_line"] = before_line
        return res
    except subprocess.TimeoutExpired as e:
        raw = e.stdout or ""
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        return {
            "timed_out": True,
            "timeout_seconds": timeout_s,
            "before_backup_line": next((l for l in raw.splitlines() if l.startswith("BEFORE_BACKUP")), None),
            "printed_unexpected_return": "UNEXPECTED_BACKUP_RETURNED" in raw,
        }


try:
    tmp = Path(tempfile.mkdtemp(prefix="tip5_backup_"))
    try:
        emit("0_signature", {"backup_signature": str(inspect.signature(sqlite3.Connection.backup))})
        child_py = tmp / "child_backup.py"
        child_py.write_bytes(CHILD_SRC.replace("\r\n", "\n").encode("utf-8"))

        # 1. 目标库已存在同名表多余行和源库没有的旧表：backup 整库覆盖而非合并
        src_db = tmp / "src.db"
        s = open_db(str(src_db))
        s.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)")
        s.executemany("INSERT INTO items VALUES (?, ?)", [(i, f"name-{i}") for i in range(1, 101)])
        s.execute("CREATE INDEX idx_items_name ON items(name)")
        s.execute("CREATE VIEW v_items AS SELECT id FROM items")
        s.commit()

        dst_db = tmp / "dst.db"
        d = open_db(str(dst_db))
        d.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)")
        d.execute("INSERT INTO items VALUES (999, 'stale-row-in-dst')")
        d.execute("CREATE TABLE stale_only(x INTEGER)")
        d.execute("INSERT INTO stale_only VALUES (1), (2)")
        d.execute("CREATE INDEX idx_stale ON stale_only(x)")
        d.commit()
        # 先在 dst 连接上做一次查询，预热 schema 缓存，再验证 backup 后同连接立即可见新数据
        pre_count_on_d = d.execute("SELECT count(*) FROM items").fetchone()[0]

        s.backup(d, pages=10)
        same_conn_state = {
            "pre_count_on_d": pre_count_on_d,
            "items_count_after": d.execute("SELECT count(*) FROM items").fetchone()[0],
            "min_max_id": list(d.execute("SELECT min(id), max(id) FROM items").fetchone()),
            "row_999_exists": d.execute("SELECT count(*) FROM items WHERE id=999").fetchone()[0] == 1,
            "stale_only_table_exists": d.execute("SELECT count(*) FROM sqlite_master WHERE name='stale_only'").fetchone()[0] == 1,
            "idx_stale_exists": d.execute("SELECT count(*) FROM sqlite_master WHERE name='idx_stale'").fetchone()[0] == 1,
            "integrity_check_same_conn": [list(r) for r in d.execute("PRAGMA integrity_check").fetchall()],
            "schema_objects": [list(r) for r in d.execute(
                "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
            ).fetchall()],
        }
        close_db(d)
        d_fresh = open_db(str(dst_db))
        fresh_state = {
            "count": d_fresh.execute("SELECT count(*) FROM items").fetchone()[0],
            "integrity_check": [list(r) for r in d_fresh.execute("PRAGMA integrity_check").fetchall()],
            "journal_mode_from_delete_src": d_fresh.execute("PRAGMA journal_mode").fetchone()[0],
        }
        close_db(d_fresh)

        mem_dst = open_db(":memory:")
        s.backup(mem_dst)
        mem_info = {
            "count": mem_dst.execute("SELECT count(*) FROM items").fetchone()[0],
            "integrity_check": [list(r) for r in mem_dst.execute("PRAGMA integrity_check").fetchall()],
        }
        close_db(mem_dst)
        emit("1_backup_overwrites_whole_main_db", {"same_dst_conn_after_backup": same_conn_state, "fresh_dst_conn": fresh_state, "memory_target": mem_info})
        assert same_conn_state["items_count_after"] == 100 and not same_conn_state["stale_only_table_exists"]
        assert not same_conn_state["idx_stale_exists"] and same_conn_state["integrity_check_same_conn"] == [["ok"]]

        # 2. pages 与 progress 回调、目标 page_size 缓存差异
        big_src_db = tmp / "big_src.db"
        bs = open_db(str(big_src_db))
        bs.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, payload TEXT)")
        bs.executemany("INSERT INTO items(payload) VALUES (?)", [("x" * 200,) for _ in range(500)])
        bs.commit()
        big_pages_src = bs.execute("PRAGMA page_count").fetchone()[0]

        big_dst_db = tmp / "big_dst.db"
        bd = open_db(str(big_dst_db))
        bd.execute("PRAGMA page_size=1024")
        bd.execute("VACUUM")
        dst_page_size_before = bd.execute("PRAGMA page_size").fetchone()[0]
        callbacks = []
        bs.backup(bd, pages=4, progress=lambda status, remaining, total: callbacks.append((status, remaining, total)))
        dst_ps_same_conn = bd.execute("PRAGMA page_size").fetchone()[0]
        dst_int_same = [list(r) for r in bd.execute("PRAGMA integrity_check").fetchall()]
        close_db(bd)
        bd_fresh = open_db(str(big_dst_db))
        dst_ps_fresh = bd_fresh.execute("PRAGMA page_size").fetchone()[0]
        close_db(bd_fresh)
        close_db(bs)
        emit("2_progress_and_page_size_cache", {
            "src_page_count": big_pages_src,
            "dst_page_size_before": dst_page_size_before,
            "callback_call_count": len(callbacks),
            "first_3_callbacks": [list(x) for x in callbacks[:3]],
            "last_callback": list(callbacks[-1]),
            "distinct_status_codes": sorted({c[0] for c in callbacks}),
            "SQLITE_OK": sqlite3.SQLITE_OK,
            "SQLITE_DONE": sqlite3.SQLITE_DONE,
            "dst_page_size_same_conn_after": dst_ps_same_conn,
            "dst_page_size_fresh_conn_after": dst_ps_fresh,
            "integrity_check_same_conn": dst_int_same,
        })
        assert callbacks[0][0] == sqlite3.SQLITE_OK and callbacks[-1][0] == sqlite3.SQLITE_DONE and callbacks[-1][1] == 0

        # 3. WAL 源库保留未 checkpoint 的已提交数据：backup 走 pager 读取而非裸拷文件
        wal_src_db2 = tmp / "wal_live.db"
        ws2 = open_db(str(wal_src_db2))
        ws2.execute("PRAGMA journal_mode=WAL")
        ws2.execute("PRAGMA wal_autocheckpoint=0")
        ws2.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)")
        ws2.executemany("INSERT INTO items VALUES (?, ?)", [(i, f"wal-{i}") for i in range(1, 11)])
        ws2.commit()
        ws2.execute("INSERT INTO items VALUES (11, 'committed-only-in-wal')")
        ws2.commit()
        wal_file2 = Path(str(wal_src_db2) + "-wal")
        emit("3_wal_uncheckpointed_committed_rows", {
            "wal_file_exists_before_backup": wal_file2.exists(),
            "wal_file_size_positive_before_backup": wal_file2.stat().st_size > 0,
            "src_journal_mode": ws2.execute("PRAGMA journal_mode").fetchone()[0],
        })
        wal_dst = open_db(str(tmp / "wal_live_dst.db"))
        ws2.backup(wal_dst)
        emit("3b_wal_backup_result", {
            "dst_max_id": wal_dst.execute("SELECT max(id) FROM items").fetchone()[0],
            "row11_name": wal_dst.execute("SELECT name FROM items WHERE id=11").fetchone()[0],
            "dst_integrity_check": [list(r) for r in wal_dst.execute("PRAGMA integrity_check").fetchall()],
        })
        close_db(wal_dst)
        close_db(ws2)  # 关闭前完成验证

        matrix = []
        src_paths = {"delete": str(src_db), "wal": str(wal_src_db2)}
        for smode in ("delete", "wal"):
            # 确保源库每次打开到干净已提交状态
            sc = open_db(src_paths[smode])
            for dmode in ("new-default", "preset-delete", "preset-wal"):
                dp = tmp / f"matrix_{smode}_{dmode}.db"
                if dmode == "new-default":
                    dc = open_db(str(dp))
                else:
                    d0 = open_db(str(dp))
                    d0.execute(f"PRAGMA journal_mode={ {'preset-delete': 'DELETE', 'preset-wal': 'WAL'}[dmode] }")
                    close_db(d0)
                    dc = open_db(str(dp))
                sc.backup(dc)
                close_db(dc)
                chk = open_db(str(dp))
                matrix.append([
                    smode, dmode,
                    chk.execute("PRAGMA journal_mode").fetchone()[0],
                    chk.execute("PRAGMA integrity_check").fetchone()[0],
                ])
                close_db(chk)
            close_db(sc)
        emit("4_journal_mode_matrix", matrix)
        assert matrix == [
            ["delete", "new-default", "delete", "ok"],
            ["delete", "preset-delete", "delete", "ok"],
            ["delete", "preset-wal", "wal", "ok"],
            ["wal", "new-default", "wal", "ok"],
            ["wal", "preset-delete", "wal", "ok"],
            ["wal", "preset-wal", "wal", "ok"],
        ]

        # 5. 另一个连接持有未提交写事务：从独立源连接备份只拿到已提交快照且不阻塞
        writer = open_db(str(src_db), timeout=2.0)
        writer.execute("INSERT INTO items VALUES (901, 'uncommitted-by-writer')")
        reader_src = open_db(str(src_db), timeout=2.0)
        snap_dst = open_db(str(tmp / "snap_dst.db"))
        reader_src.backup(snap_dst)
        snap_stats = {
            "writer_in_transaction": writer.in_transaction,
            "dst_max_id": snap_dst.execute("SELECT max(id) FROM items").fetchone()[0],
            "dst_has_id_901": snap_dst.execute("SELECT count(*) FROM items WHERE id=901").fetchone()[0] == 1,
            "dst_count": snap_dst.execute("SELECT count(*) FROM items").fetchone()[0],
            "dst_integrity_check": [r[0] for r in snap_dst.execute("PRAGMA integrity_check").fetchall()],
        }
        emit("5_other_conn_uncommitted_snapshot", snap_stats)
        close_db(snap_dst)
        close_db(reader_src)
        writer.rollback()
        close_db(writer)
        assert snap_stats["dst_max_id"] == 100 and snap_stats["dst_has_id_901"] is False

        # 6. 目标库有写事务 / 未读完游标：子进程带 timeout 保护实测报错与恢复
        pre_dst_1 = tmp / "dst_busy_txn.db"
        c0 = open_db(str(pre_dst_1))
        c0.execute("CREATE TABLE keepme(x INTEGER)")
        c0.commit()
        close_db(c0)
        r_txn = run_child(child_py, "dst_write_txn", src_db, pre_dst_1, 10.0)
        emit("6_dst_busy_write_txn_error_and_recovery", r_txn)
        assert not r_txn["timed_out"] and r_txn["exit_code"] == 0
        assert r_txn["child_result"]["first_backup_error"] == "OperationalError: destination database is in use"
        assert r_txn["child_result"]["after_rollback_retry_rows"] == 100

        # 注意：pre_dst_2 的 items 表结构需与源库列一致，否则读取游标后由 backup 覆盖也无需列一致，但建表存在即可
        pre_dst_2 = tmp / "dst_open_cursor.db"
        c1 = open_db(str(pre_dst_2))
        c1.execute("CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)")
        c1.executemany("INSERT INTO items VALUES (?, 'local')", [(1,), (2,), (3,)])
        c1.commit()
        close_db(c1)
        r_cur = run_child(child_py, "dst_open_read_cursor", src_db, pre_dst_2, 10.0)
        emit("7_dst_open_read_cursor_error_and_recovery", r_cur)
        assert not r_cur["timed_out"] and r_cur["exit_code"] == 0
        assert r_cur["child_result"]["dst_in_transaction"] is False
        assert r_cur["child_result"]["first_backup_error"] == "OperationalError: destination database is in use"
        assert r_cur["child_result"]["after_cur_close_retry_rows"] == 100

        # 8. 高危死锁场景：源连接自身持有未提交写事务再调 backup —— 仅在受超时强杀的子进程里验证
        for label, spath in (("delete_journal", src_db), ("wal_journal", wal_src_db2)):
            dtarget = tmp / f"hang_dst_{label}.db"
            res = run_child(child_py, "same_conn_uncommitted", spath, dtarget, 3.0)
            emit(f"8_same_src_conn_uncommitted_hang_{label}", res)
            assert res["timed_out"] is True and res["before_backup_line"] == "BEFORE_BACKUP in_transaction=True"
            assert res["printed_unexpected_return"] is False
    finally:
        for c in list(open_conns):
            try:
                c.close()
            except Exception:
                pass
        open_conns.clear()
        shutil.rmtree(tmp, ignore_errors=True)
        print("temp_dir_cleaned:", not Path(tmp).exists())

    print("ALL_ASSERTIONS_PASSED")
finally:
    for c in open_conns:
        try:
            c.close()
        except Exception:
            pass
```


脚本末尾固定两行输出：

```text
temp_dir_cleaned: True
ALL_ASSERTIONS_PASSED
```


## 注意事项

- **严禁在带未提交写事务的源连接自身上调用 `backup`**：本机在 `delete` 和 `wal` 两种模式下实测均超过 3 秒死等不返回，连接 `timeout` 参数拦不住 `backup` 内部的 busy 重试循环；请换用独立的新源连接，或先 `commit()`/`rollback()` 让 `src.in_transaction` 变为 `False` 再备份。
- **`backup` 是整库覆盖不是合并**：目标库里原有的、源库没有的表和索引会被直接抹掉；恢复备份前确认目标库没有需要保留的独立数据，并养成备份到临时新文件、校验通过后再原子替换正式库文件的习惯（替换前关闭所有打开旧文件的连接，尤其是 Windows）。
- **检查目标连接无活跃语句再备份**：`dst.in_transaction` 为 `False` 时若还有没 `fetchall()` 取完的 `SELECT` 游标，同样会报 `OperationalError: destination database is in use`；报错后 `rollback()` 或 `cur.close()` 释放掉即可重试，不必丢弃目标连接。
- **留意目标 `journal_mode` 变化与分发单文件场景**：源为 WAL 且目标原本非 WAL 时备份后目标会变成 WAL 模式（后续写入产生 `-wal`/`-shm`）；用新连接复核 `PRAGMA integrity_check` 和数据条数最可靠，涉及 `page_size` 等文件头参数也应在新连接上读取。
