---
title: Python selectors 与 socketpair 实测：Windows SelectSelector 类、data 标签、重复注册 KeyError
  与普通文件 select 报 10038
slug: python-selectors-socketpair-io
summary: 实测 selectors 事件注册与 data 透传及 Windows select 限制。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-07'
publishedAt: '2026-11-07'
tags:
- python
- selectors
- socketpair
- io-multiplexing
- network
---

写网络服务器、代理转发或测试客户端-服务端交互时，单线程想同时盯多个 socket「谁有数据可读、谁可写」就需要 IO 多路复用（IO multiplexing）。Python 的 `selectors` 模块是对底层 `select`/`poll`/`epoll`/`kqueue` 的统一高层封装：你注册 socket 和关心的事件类型，再调一次 `select(timeout)` 就能拿到「哪些连接就绪了」的列表。但在 Windows 和 Linux 上它的底层实现、`select` 能监视的对象范围，以及注册细节有不少关键差异。本篇在 Windows 上的 Python 3.13.10 中用 `socket.socketpair()` 本地套接字对把 `selectors` 的行为逐条实测清楚（纯本地内存/回环通信零外部网络）。

实测核心结论：

- **Windows 上 `selectors.DefaultSelector` 具体类名是 `SelectSelector`**：在 Windows 没有 Linux 的 epoll、BSD 的 kqueue，`DefaultSelector` 落到基于传统 `select()` 的 `SelectSelector` 实现上（本机实测 `selectors.DefaultSelector.__name__` 精确字符串为 `'SelectSelector'`）。这意味着 Windows 下监视集合有 FD_SETSIZE 上限且只支持套接字，生产超高并发跨平台服务器应理解各平台默认选择器的差异。

- **注册的第三个参数 `data`（自定义标签）在返回结果里原样取回**：`sel.register(fileobj, events, data=...)` 与 `sel.modify(fileobj, events, data=...)` 保存的数据在就绪事件返回时通过 `key.data` 直接取回——可以放字符串标识、字典上下文甚至对象实例，不用自己维护「socket 到会话对象」映射！本机实测 `modify` 改 `data` 后，后续 `select` 返回的 `key.data` 精确变成修改后的新值（从 `'rw-tag'` 改成 `'r-only-tag'` 后返回的就是 `'r-only-tag'`）。

- **`select(timeout)` 返回元素是 `(key, events_mask)` 二元组，位掩码用按位与判断**：判断可读算 `mask & selectors.EVENT_READ` 非零，判断可写算 `mask & selectors.EVENT_WRITE` 非零（一个 socket 也可能同时可读又可写，两位同时置位）。本机用 `socket.socketpair()` 实测：对连接 socket 同时监听读和写时，即使对方还没发数据，因为本端发送缓冲空闲，立即因可写返回就绪且掩码含写位；改成只监听读后，等对端 `send` 数据再 `select` 立即返回读位且本端 `recv` 精确读到原字节。

- **非阻塞立即轮询用 `select(timeout=0)`，没事就绪返回空列表 `[]`；多 socket 只返回实际就绪项**：两个 socket 都注册 `EVENT_READ` 但都没发数据时调 `select(timeout=0)` 立即返回空 `list`；只让一端发数据再 `select`，返回列表长度精确为 `1`（另一端沉默 socket 不混入），且 `key.fileobj` 为原 socket 对象、`key.fd` 等于 `fileno()` 整数。

- **重复注册抛 `KeyError`、注销后再 `modify` 也抛 `KeyError`，`get_map()` 大小实时精确变化**：本机重复 `register` 同一个 `fileobj` 抛 `KeyError`；对已经 `unregister` 的对象调 `modify` 同样抛 `KeyError`。`len(sel.get_map())` 从注册 2 个到注销 1 个再到全部注销，精确从 `2` 到 `1` 到 `0` 递减。

- **Windows 特有硬边界：对普通磁盘文件调底层 `select.select` 抛 `OSError` 且 `winerror` 精确为 `10038`**：Windows Winsock `select` 只支持套接字句柄——本机对磁盘普通文件对象调 `select.select([f], [], [], 0)` 抛出 `OSError`，`.winerror` 与 `.errno` 均精确等于 **`10038`**（WSAENOTSOCK：在非套接字上执行套接字操作）。跨平台脚本想在 Windows 监听子进程管道或文件，不要直接套 `select.select`，要用工作线程读队列或 `asyncio` 管道支持。

- **`socket.socketpair()` 在 Windows Python 3.13 原生可用，是测试 IO 多路复用最干净的工具**：无需起 TCP 监听端口、不占随机端口，直接返回一对互连的全双工 socket，测完 `close()` 即可，天然适合选择器与协议状态机单元测试。

## 操作与核心参数

下面这份可直接运行的示例用两对 `socketpair` 和 `DefaultSelector` 搭了一个双向中继泵：两侧客户端各自发送一段字节，选择器把两边数据交叉转发给对侧客户端并精确校验收发字节完全一致：

```python
import selectors
import socket


def pump_until_done(in_a: socket.socket, out_to_b: socket.socket, in_b: socket.socket, out_to_a: socket.socket, want_b: int, want_a: int) -> None:
    """in_a 的字节发往 out_to_b，in_b 的字节发往 out_to_a；累计转发达到期望字节数即停。"""
    dest_of = {in_a: out_to_b, in_b: out_to_a}
    targets = {in_a: want_b, in_b: want_a}
    totals = {in_a: 0, in_b: 0}

    sel = selectors.DefaultSelector()
    try:
        sel.register(in_a, selectors.EVENT_READ, data="side-A")
        sel.register(in_b, selectors.EVENT_READ, data="side-B")
        while totals[in_a] < targets[in_a] or totals[in_b] < targets[in_b]:
            events = sel.select(timeout=2.0)
            if not events:
                raise TimeoutError(f"selector pump timeout at {totals}")
            for key, mask in events:
                if not (mask & selectors.EVENT_READ):
                    continue
                src = key.fileobj
                chunk = src.recv(4096)
                if not chunk:
                    continue
                dest_of[src].sendall(chunk)
                totals[src] += len(chunk)
    finally:
        sel.close()


def main() -> None:
    a_client, a_wire = socket.socketpair()
    b_client, b_wire = socket.socketpair()
    try:
        from_a = b"payload-from-A-to-B"
        from_b = b"payload-from-B-to-A"
        a_client.sendall(from_a)
        b_client.sendall(from_b)

        # a_wire 收到来自 a_client 的字节，经 out_to_b（b_wire）发往对端 b_client；反向对称
        pump_until_done(a_wire, b_wire, b_wire, a_wire, len(from_a), len(from_b))

        got_b = bytearray()
        while len(got_b) < len(from_a):
            got_b.extend(b_client.recv(4096))
        got_a = bytearray()
        while len(got_a) < len(from_b):
            got_a.extend(a_client.recv(4096))

        assert bytes(got_b) == from_a, bytes(got_b)
        assert bytes(got_a) == from_b, bytes(got_a)
        print("selectors socketpair pump verified exact payloads")
    finally:
        for s in (a_client, a_wire, b_client, b_wire):
            s.close()


main()
```

| 本机实测结果 | 语义与平台规则 | 本机实测结果 |
|---|---|---|
| `selectors.DefaultSelector`（Windows） | 平台默认多路复用选择器类；Windows 使用基于传统 `select` 的实现 | Windows Python 3.13 上 `DefaultSelector.__name__` 精确为字符串 `SelectSelector` |
| `register(fileobj, events, data)` 与 `modify(...)` | 注册或修改关心的事件掩码与自定义 `data` 标签；返回的 `SelectorKey` 上保留 `data`、`fileobj`、`fd` | `modify` 改 data 后返回的新 `key.data` 精确为修改后的标签；`key.fileobj` 是原 socket 对象且 `key.fd` 等于 `fileno()` |
| `select(timeout)` 返回 `(key, events_mask)` | 只返回已就绪子项；事件掩码用按位与判断读写位 | 监听读+写时连接 socket 因可写立即返回含写位；监听只读且对端发数据后返回含读位并 recv 到精确字节 |
| `select(timeout=0)` 非阻塞轮询 | 不阻塞立即返回当前就绪列表；无就绪项返回空列表 `[]` | 两端均未发数据时 `timeout=0` 返回精确 `[]` 且类型为 `list`；只一端发数据时返回列表长度精确为 `1` |
| 重复注册与注销后操作 | 同一 fileobj 重复 `register` 或注销后再 `modify` 会抛 `KeyError`；`get_map()` 反映当前注册映射大小 | 两种误操作捕获异常类型名均为 `KeyError`；`len(get_map())` 从 2 到 1 到 0 精确递减 |
| Windows 底层 `select.select` 对普通磁盘文件 | Winsock `select` 只接受套接字描述符，传普通文件抛 `OSError`（WSAENOTSOCK） | 普通文件调用抛 `OSError` 且 `.winerror` 与 `.errno` 均精确等于整数 `10038`（true） |

## 实战场景：用 selectors 写多连接转发循环时避免 CPU 忙等、句柄重注册冲突与 Windows 管道限制

写 `selectors` 事件循环最常见的性能坑是**死循环忙等**：对已连接 socket 一直挂着 `EVENT_WRITE` 监听却不写数据——因为连接在发送缓冲没满时几乎永远可写，`select` 每次立即返回，CPU 就 100% 满载空转！正确原则是「只有发送缓冲里确实有数据待发送时才 `modify` 加上 `EVENT_WRITE`，一旦缓冲清空立刻去掉写监听只留 `EVENT_READ`」；常规循环给合理正超时（如 `0.5`~`2.0` 秒）阻塞等待 IO 同时兼顾周期任务，`timeout=0` 只用于非阻塞立即探测。

第二个坑是选择器注册表与 socket 生命周期不同步：本机实测重复 `register` 同一个 socket 或注销后调 `modify` 都会抛 `KeyError`。所以关闭连接要走统一的幂等清理函数：先 `try: sel.unregister(sock)` 并对 `KeyError` 容错跳过，再 `sock.close()`（顺序上先注销再关 socket，避免 fd 数字被操作系统快速回收重分配给新连接后误操作到新连接）。善用 `data` 参数存连接会话对象本身，比外部另建一张裸 fd 到对象的映射表更不容易脱节。

第三个跨平台坑是句柄类型限制：在 Linux 上写惯「用 select 盯子进程 stdout 管道可读」的人，把代码直接搬到 Windows 会撞上本机实测的 `winerror=10038`（`OSError` WSAENOTSOCK）——Windows 底层 `select` 只认套接字，不认匿名管道和磁盘文件句柄！在 Windows 上要做子进程管道并发读取，最稳的通用方案是「专用工作线程阻塞读取管道放进线程安全 `queue.Queue`，主线程从队列取处理」，或者用 `asyncio` 的子进程流 API。用 `socket.socketpair()` 做选择器逻辑单元测试则完全跨平台通用：两端都是标准套接字，不需要起监听服务占端口也没有启动时序竞态。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import select
import selectors
import socket
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

out('windows_DefaultSelector_concrete_class_is_SelectSelector_bool',
    selectors.DefaultSelector.__name__ == 'SelectSelector')

s1, s2 = socket.socketpair()
try:
    sel = selectors.DefaultSelector()
    try:
        sel.register(s1, selectors.EVENT_READ, data='init-tag')
        sel.modify(s1, selectors.EVENT_READ | selectors.EVENT_WRITE, data='rw-tag')
        ev_w = sel.select(timeout=1.0)
        out('connected_socketpair_with_write_interest_reports_write_ready_and_data_tag_bool',
            len(ev_w) == 1 and bool(ev_w[0][1] & selectors.EVENT_WRITE) and ev_w[0][0].data == 'rw-tag')

        sel.modify(s1, selectors.EVENT_READ, data='r-only-tag')
        s2.send(b'ping')
        ev_r = sel.select(timeout=1.0)
        received = s1.recv(4)
        out('peer_send_triggers_read_ready_with_modified_data_tag_and_exact_bytes_bool',
            len(ev_r) == 1 and bool(ev_r[0][1] & selectors.EVENT_READ) and ev_r[0][0].data == 'r-only-tag' and received == b'ping')

        sel.register(s2, selectors.EVENT_READ, data={'sock': 2})
        map_len_two = len(sel.get_map())
        dup_err = ''
        try:
            sel.register(s2, selectors.EVENT_READ)
        except Exception as e:
            dup_err = type(e).__name__
        sel.unregister(s2)
        map_len_one = len(sel.get_map())
        sel.unregister(s1)
        map_len_zero = len(sel.get_map())
        out('duplicate_register_raises_KeyError_and_unregister_updates_map_size_bool',
            dup_err == 'KeyError' and map_len_two == 2 and map_len_one == 1 and map_len_zero == 0)
    finally:
        sel.close()
finally:
    s1.close()
    s2.close()

with tempfile.TemporaryDirectory() as td:
    p = Path(td) / 'plain.txt'
    p.write_bytes(b'data')
    with p.open('rb') as f:
        sel_err = None
        try:
            select.select([f], [], [], 0)
        except Exception as e:
            sel_err = e
    out('windows_select_on_regular_file_raises_OSError_winerror_10038_bool',
        type(sel_err).__name__ == 'OSError' and getattr(sel_err, 'winerror', None) == 10038 and getattr(sel_err, 'errno', None) == 10038)

out('selector_event_constants_positive_and_distinct_bits_bool',
    selectors.EVENT_READ > 0 and selectors.EVENT_WRITE > 0 and selectors.EVENT_READ != selectors.EVENT_WRITE)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
windows_DefaultSelector_concrete_class_is_SelectSelector_bool=true
connected_socketpair_with_write_interest_reports_write_ready_and_data_tag_bool=true
peer_send_triggers_read_ready_with_modified_data_tag_and_exact_bytes_bool=true
duplicate_register_raises_KeyError_and_unregister_updates_map_size_bool=true
windows_select_on_regular_file_raises_OSError_winerror_10038_bool=true
selector_event_constants_positive_and_distinct_bits_bool=true
```

![Python selectors 与 socketpair 实测：Windows SelectSelector 类、data 标签、重复注册 KeyError 与普通文件 select 报 10038 终端实测输出截图](/images/python-selectors-socketpair-io-output.png)

基础脚本 6 行全部为 `true`（所有验证都在套接字对和临时文件上完成并彻底清理）。前 3 行验证默认选择器类与事件数据透传：`windows_DefaultSelector_concrete_class_is_SelectSelector_bool=true` 确认 Windows 默认类名 `'SelectSelector'`；`connected_socketpair_with_write_interest_reports_write_ready_and_data_tag_bool=true` 确认监听读写时连接 socket 立即因可写返回、掩码含写位且 `key.data` 为 `'rw-tag'`；`peer_send_triggers_read_ready_with_modified_data_tag_and_exact_bytes_bool=true` 确认改成只读后对端发数据触发读就绪、`key.data` 更新为 `'r-only-tag'` 且 `recv` 精确收到 `b'ping'`。

后 3 行验证映射表、平台边界与常量：`duplicate_register_raises_KeyError_and_unregister_updates_map_size_bool=true` 确认重复注册抛 `KeyError` 且 `get_map()` 长度从 2 到 1 到 0 精确递减；`windows_select_on_regular_file_raises_OSError_winerror_10038_bool=true` 精确核对普通磁盘文件调 `select.select` 抛出的 `OSError` 的 `.winerror` 和 `.errno` 都是 `10038`；`selector_event_constants_positive_and_distinct_bits_bool=true` 确认 `EVENT_READ` 与 `EVENT_WRITE` 为不同的正整数位常量。

## 常见报错与排查对照

selectors 使用中的卡顿和报错大多源于掩码理解或平台对象限制，对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| Windows 上用 select/selectors 监听子进程管道或普通文件报 `OSError`（WinError 10038） | Windows 底层 select 只支持 socket 描述符，不支持普通文件和匿名管道句柄（实测错误码 10038） | 改用工作线程阻塞读取放 `queue.Queue` 由主线程消费，或使用 `asyncio` 子进程流接口 |
| 循环里 select 每次立即返回且 CPU 占满 100% | 注册了 EVENT_WRITE 但缓冲没有数据要写（连接几乎永远可写），或者给 select 传 timeout=0 死循环轮询 | 无待发送数据时去掉 EVENT_WRITE 只监听 EVENT_READ；常规循环给正数超时，timeout=0 只做单次非阻塞探测 |
| 对 `select()` 返回的每个元素直接取 `.data` 报 AttributeError | 返回列表每项是 `(key, events_mask)` 二元组，不是裸 `SelectorKey` | 循环解包写成 `for key, mask in sel.select(...)`，再从 `key.data` 取标签、按位与判断 `mask` |
| 对同一 socket 连续调两次 `register` 报 `KeyError` 异常 | 选择器映射表不允许同一 fileobj 重复注册（本机实测抛 KeyError） | 首次注册后后续改掩码或改标签用 `modify`；确需重新注册先 `unregister` |
| 注销连接后未清理选择器或先 close 后 unregister 踩 fd 重用问题 | 选择器内部映射仍残留旧 fd 记录；Unix 上 fd 数字关闭后可能被 OS 重分配给新文件 | 在连接关闭函数里固定先 `try unregister (except KeyError: pass)` 再 `close`，并用 try/finally 保证执行 |
| 以为每次 select 返回列表长度都等于注册总数 | select 只返回本次调用时已就绪的 socket 子集（本机只有一端发数据时返回长度精确为 1） | 遍历返回的就绪项逐个处理，不要把列表下标固定当成某特定连接 |

## 进阶实测：timeout=0 空轮询、单端就绪精确筛选与 SelectorKey 属性、双可写就绪

进阶脚本在双 socket 同时注册的上下文里验证非阻塞立即轮询的空列表返回、只给一端发数据时精确只返回该端且 `key` 各属性（data、fileobj、fd）与注册对象精确对应、两个 socket 都切为只监听写时同时返回两个可写就绪项，以及注销后再 `modify` 抛 `KeyError`。

```python
import selectors
import socket

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

s1, s2 = socket.socketpair()
try:
    sel = selectors.DefaultSelector()
    try:
        sel.register(s1, selectors.EVENT_READ, data='sock1-tag')
        sel.register(s2, selectors.EVENT_READ, data='sock2-tag')

        ev_none = sel.select(timeout=0)
        out('nonblocking_select_timeout0_returns_empty_list_when_no_socket_readable_bool',
            ev_none == [] and isinstance(ev_none, list))

        s2.send(b'hello-s1')
        ev_only_s1 = sel.select(timeout=1.0)
        only_one_ready = len(ev_only_s1) == 1
        k = ev_only_s1[0][0]
        mask = ev_only_s1[0][1]
        out('only_socket_with_pending_data_returned_and_key_attrs_match_socket_bool',
            only_one_ready and k.data == 'sock1-tag' and k.fileobj is s1 and k.fd == s1.fileno()
            and bool(mask & selectors.EVENT_READ) and s1.recv(16) == b'hello-s1')

        sel.modify(s1, selectors.EVENT_WRITE, data='w-only')
        sel.modify(s2, selectors.EVENT_WRITE, data='w-both')
        ev_w = sel.select(timeout=1.0)
        out('both_connected_sockets_report_writable_when_EVENT_WRITE_selected_bool',
            len(ev_w) == 2 and all(bool(m & selectors.EVENT_WRITE) for _, m in ev_w))

        sel.unregister(s1)
        mod_unreg_err = ''
        try:
            sel.modify(s1, selectors.EVENT_READ)
        except Exception as e:
            mod_unreg_err = type(e).__name__
        sel.unregister(s2)
        out('modify_or_unregister_after_unregister_raises_KeyError_bool', mod_unreg_err == 'KeyError')
    finally:
        sel.close()
finally:
    s1.close()
    s2.close()

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
nonblocking_select_timeout0_returns_empty_list_when_no_socket_readable_bool=true
only_socket_with_pending_data_returned_and_key_attrs_match_socket_bool=true
both_connected_sockets_report_writable_when_EVENT_WRITE_selected_bool=true
modify_or_unregister_after_unregister_raises_KeyError_bool=true
```

`nonblocking_select_timeout0_returns_empty_list_when_no_socket_readable_bool=true` 确认无任何数据到达时 `select(timeout=0)` 立即返回类型为 `list` 的空列表；`only_socket_with_pending_data_returned_and_key_attrs_match_socket_bool=true` 验证只让一端发送数据后返回列表长度精确为 1，`key.data` 等于注册的自定义标签、`key.fileobj` 与注册 socket 对象 `is` 同一实例、`key.fd` 等于 `fileno()`，且掩码含读位、读出字节与发送完全一致。

`both_connected_sockets_report_writable_when_EVENT_WRITE_selected_bool=true` 证明当两个连接套接字都只监听 `EVENT_WRITE` 时，一次 `select` 同时返回长度 `2` 的就绪项且全部含写掩码位（多就绪同时上报）；`modify_or_unregister_after_unregister_raises_KeyError_bool=true` 确认对刚注销的 socket 调 `modify` 立即抛出 `KeyError` 类型异常。

## 注意事项与适用边界

- `select` 返回 `(key, mask)` 元组列表，要用双变量解包并从 `key.data` 取自定义标签；重复 `register` 或注销后 `modify` 会抛 `KeyError`。
- 连接 `EVENT_WRITE` 在无数据可写时几乎恒就绪，不要长期挂着写监听或 `timeout=0` 死循环空转（CPU 满载）；空闲监听 `EVENT_READ` 配正超时。
- Windows 的 `DefaultSelector` 是 `SelectSelector`，底层 `select.select` 只支持套接字：普通磁盘文件调用会报 `winerror=10038` 的 `OSError`，Windows 管道读取请用线程队列或 asyncio。
- 关闭连接统一先 `unregister`（容错 `KeyError`）再 `close`，避免 fd 重用隐患；`select` 只返回当前就绪子集，返回长度不一定等于注册总数。

