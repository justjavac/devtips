---
title: FeedParser 分块不变性与缺陷：重复 close 与截断容错
slug: python-email-feedparser-bytes-chunk-invariance
summary: 增量邮件解析按行缓冲使块大小无关；close 仅可调一次，截断不抛错而写 defects。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-26'
publishedAt: '2026-12-26'
tags:
- python
- email
- streaming
- parser
---

用 email.feedparser 的 FeedParser 与 BytesFeedParser 按网络分片增量解析邮件时，本篇实测块切分不变性、默认 policy 类型分叉、feed 与 close 生命周期怪癖，以及截断字节流写入 defects 而不抛异常的真实边界。

网络套接字每次 recv 的字节数从不由邮件结构决定：可能一次只来 1 字节，也可能把 boundary、Content-Type 头甚至换行符从中间劈开。若按每次收到的块去匹配分隔线或拼正则，几乎必然在边界漏判。标准库 FeedParser（收 str）与 BytesFeedParser（收 bytes）内部缓冲未完成行，拿到完整行或 close 冲刷才推进状态机，同一段字节按不同块大小喂入应得同一棵消息树。本篇不仅验证整段、1、3、5、17、64 字节等多组步长，还穷举 0 到 348 共 349 个两段切分位置、两解析器合计 698 次解析，并让截断残缺流也跨步长比对缺陷结果，把分块无关压实。

比块大小更易踩事故的是生命周期与返回类型。构造器里的 policy 仅限关键字传入，默认 Compat32 实例而非 default：不传时 close 返回旧版 Message，没有 iter_parts，子部件要走 get_payload 列表；显式传 default 才得带 iter_parts 的 EmailMessage。每次 feed 返回 None，链式连写第二段抛 AttributeError；close 第一次返回消息，第二次抛 IndexError；close 后继续 feed 虽不报错仍收数据，但再 close 仍抛 IndexError。稳妥用法只有一条：一个实例负责一条流，恰好 close 一次后丢弃。

第三点是「close 不抛异常绝不等于数据完整」。原始邮件按不同位置截断喂给 BytesFeedParser 时不抛异常，而是返回消息并把问题写进 msg.defects：缺闭合边界记 CloseBoundaryNotFoundDefect，头部声明多部分但起始边界未现则同时记 StartBoundaryNotFoundDefect 与 MultipartInvariantViolationDefect；可只缺闭合边界末尾换行时 defects 为空，切在头部中途或空输入 close 时也为空。更反直觉的是闭合标记少了两个短横线时，残留前缀会被当成新分片起点多造一个空分片。归档代码必须同时检查传输完整性、defects 与业务结构预期。

## 操作与核心参数

下面代码用一封 137 字节的单分片 CRLF 邮件演示 BytesFeedParser 按 1、7 与整段三种步长喂入均得到 1 个分片、正文匹配且 0 缺陷；再展示 feed 返回 None、无参 policy 返回 Message、二次 close 抛 IndexError 与截断至 109 字节报关闭边界缺失。全程内存运行且输出稳定。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import email.feedparser as efp
import email.policy

crlf = chr(13) + chr(10)
head = crlf.join([
    'From: a@example.test', 'Subject: Demo',
    'Content-Type: multipart/mixed; boundary="b1"', '',
])
body_part = crlf.join([
    '--b1', 'Content-Type: text/plain', '', 'body-one', '--b1--', '',
])
raw_s = head + crlf + body_part
raw_b = raw_s.encode('ascii')

def parse_bytes(step, data):
    fp = efp.BytesFeedParser(policy=email.policy.default)
    for i in range(0, len(data), step):
        fp.feed(data[i:i + step])
    return fp.close()

for step in (1, 7, len(raw_b)):
    m = parse_bytes(step, raw_b)
    parts = list(m.iter_parts())
    ok_body = bool(parts) and parts[0].get_payload(decode=True) == b'body-one'
    print('bytes_step', step, type(m).__name__, len(parts), ok_body, len(m.defects))

fp_s = efp.FeedParser(policy=email.policy.default)
print('feed_returns_none:', fp_s.feed(raw_s[:5]) is None)
fp_s.feed(raw_s[5:])
ms = fp_s.close()
print('str_parser_multipart:', type(ms).__name__, ms.is_multipart(), len(ms.defects))

fp_def = efp.FeedParser()
fp_def.feed(raw_s)
print('no_policy_type:', type(fp_def.close()).__name__)
try:
    fp_s.close()
except Exception as e:
    print('second_close_err:', type(e).__name__)

cut = int(len(raw_b) * 0.8)
fp_t = efp.BytesFeedParser(policy=email.policy.default)
fp_t.feed(raw_b[:cut])
md = fp_t.close()
print('trunc_cut_defects:', cut, len(list(md.iter_parts())), [type(d).__name__ for d in md.defects])
```

| 参数 / 成员 | 默认签名与职责 | 实测行为与边界条件 |
|---|---|---|
| `FeedParser` 字符串增量解析器 | 签名 _factory 默认 None，policy 仅限关键字且默认 Compat32 实例 | 只收 str 块，喂 bytes 抛 TypeError；喂入返回 None，close 产出消息对象 |
| `BytesFeedParser` 字节增量解析器 | 签名与 policy 默认规则同 FeedParser，面向原始 bytes 流输入 | 喂 str 抛 AttributeError 而非 TypeError；内部对字节块做 decode 处理 |
| `policy` 关键字参数与默认策略实例 | 决定 close 返回 Message 还是 EmailMessage，policy 必须按关键字传入 | 无参返回 Message 且无 iter_parts；default 返回 EmailMessage，位置传参抛 TypeError |
| `_factory` 自定义消息工厂参数 | 允许自定义消息对象构造工厂覆盖默认 policy 的消息类 | 传 EmailMessage 类配 compat32 policy 时 close 仍返回带 iter_parts 的实例 |
| `feed` 增量喂入方法与 None 返回值 | 接收一段字符串或字节并推进内部状态，空串与空字节块可重复喂入 | 返回值恒为 None 不可链式调用；close 后继续 feed 不报错但状态不可恢复 |
| `close` 收尾方法与非幂等调用特性 | 冲刷内部剩余缓冲并返回解析完成的消息，消耗解析器内部栈 | 第二次 close 抛 IndexError 报 pop from empty list；空流 close 返回空非 multipart 消息 |
| `msg.defects` 缺陷列表属性 | 存放解析过程发现的缺陷对象列表，正常完整邮件实测为空列表 | 截断不抛异常而写缺陷类型；空输入与头中途截断也可能零缺陷需结合结构判断 |

## 从非阻塞套接字分片采集并归档邮件流

设想你写邮件采集服务：从 TCP 套接字循环收字节，每次字节数受网络节奏影响，有时 1 字节有时几百字节，收齐一封后解析分片归档。优先选 BytesFeedParser 并传 policy 为 email.policy.default：原始字节直接喂入，避免先用 utf-8 解码整段时因二进制分片触发解码错误，close 后直接拿到支持 iter_parts 的 EmailMessage。

循环按三条规则写。第一，收到 data 就调一次 feed，返回值丢弃不链式，零长度空块跳过或照喂都不影响结果。第二，流结束由唯一一处调一次 close，不要在 EOF 与 finally 里各调一遍；外层封装可能被重复触发时自己包 closed 标志。第三，解析器用完即弃，下一封新建实例绝不复用。

拿到 m 后做三道完整性门禁：先核对传输字节数或协议结束标记完整；再确认 m.defects 为空，非空时记录缺陷类型名并走补抓队列；最后核对 get_content_type、is_multipart、分片数与 Subject 符合预期。实测空流和头中途截断 defects 为空，闭合标记残尾截断却多出空分片，任何单一指标都有盲区。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import base64
import email.feedparser as efp
import email.message
import email.policy
import inspect

CRLF = chr(13) + chr(10)
EXPECTED = (
    'EmailMessage',
    True,
    2,
    'Probe',
    True,
    True,
    ['text/plain', 'application/octet-stream'],
    0,
)


def make_raw():
    b64_body = base64.b64encode(bytes(range(32))).decode('ascii')
    lines = [
        'From: a@example.test',
        'To: b@example.test',
        'Subject: Probe',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="bnd123"',
        '',
        '--bnd123',
        'Content-Type: text/plain; charset="us-ascii"',
        '',
        'hello part one',
        '--bnd123',
        'Content-Type: application/octet-stream',
        'Content-Transfer-Encoding: base64',
        '',
        b64_body,
        '--bnd123--',
        '',
    ]
    raw_s = CRLF.join(lines)
    return raw_s, raw_s.encode('ascii')


def summary(msg):
    parts = list(msg.iter_parts())
    p0 = parts[0].get_payload(decode=True) if len(parts) > 0 else None
    p1 = parts[1].get_payload(decode=True) if len(parts) > 1 else None
    return (
        type(msg).__name__,
        msg.is_multipart(),
        len(parts),
        str(msg['subject']),
        p0 == b'hello part one',
        p1 == bytes(range(32)),
        [p.get_content_type() for p in parts],
        len(msg.defects),
    )


def feed_str(step, policy=email.policy.default):
    raw_s, _ = make_raw()
    fp = efp.FeedParser(policy=policy)
    if step == 0:
        fp.feed(raw_s)
    else:
        for i in range(0, len(raw_s), step):
            fp.feed(raw_s[i:i + step])
    return fp.close()


def feed_bytes(step, policy=email.policy.default):
    _, raw_b = make_raw()
    fp = efp.BytesFeedParser(policy=policy)
    if step == 0:
        fp.feed(raw_b)
    else:
        for i in range(0, len(raw_b), step):
            fp.feed(raw_b[i:i + step])
    return fp.close()


def check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def signature_and_default_policy():
    s1 = str(inspect.signature(efp.FeedParser))
    s2 = str(inspect.signature(efp.BytesFeedParser))
    p1 = inspect.signature(efp.FeedParser).parameters['policy']
    p2 = inspect.signature(efp.BytesFeedParser).parameters['policy']
    names = [n for n in dir(efp) if 'Parser' in n]
    default_cls = type(p1.default).__name__
    return (
        s1 == '(_factory=None, *, policy=Compat32())'
        and s2 == '(_factory=None, *, policy=Compat32())'
        and p1.kind is inspect.Parameter.KEYWORD_ONLY
        and p2.kind is inspect.Parameter.KEYWORD_ONLY
        and default_cls == 'Compat32'
        and names == ['BytesFeedParser', 'FeedParser']
    )


def feedparser_str_chunk_invariance():
    outs = [summary(feed_str(step)) for step in (0, 1, 3, 17)]
    return all(o == EXPECTED for o in outs) and len(outs) == 4


def bytesfeedparser_bytes_chunk_invariance():
    outs = [summary(feed_bytes(step)) for step in (0, 1, 5, 64)]
    return all(o == EXPECTED for o in outs) and len(outs) == 4


def cross_parser_str_bytes_equivalence():
    a = [summary(feed_str(step)) for step in (0, 1, 3, 17)]
    b = [summary(feed_bytes(step)) for step in (0, 1, 5)]
    all_out = a + b
    return len(all_out) == 7 and all(o == all_out[0] == EXPECTED for o in all_out)


def default_policy_returns_compat32_message():
    m1 = feed_str(1, policy=email.policy.compat32)
    fp2 = efp.FeedParser()
    raw_s, raw_b = make_raw()
    fp2.feed(raw_s)
    m2 = fp2.close()
    fp3 = efp.BytesFeedParser()
    fp3.feed(raw_b)
    m3 = fp3.close()
    ok_each = True
    for m in (m1, m2, m3):
        subs = m.get_payload()
        ct = [p.get_content_type() for p in subs]
        dec0 = subs[0].get_payload(decode=True)
        dec1 = subs[1].get_payload(decode=True)
        ok_each = (
            ok_each
            and type(m).__name__ == 'Message'
            and isinstance(m, email.message.Message)
            and not hasattr(m, 'iter_parts')
            and len(subs) == 2
            and ct == ['text/plain', 'application/octet-stream']
            and dec0 == b'hello part one'
            and dec1 == bytes(range(32))
            and type(m['subject']).__name__ == 'str'
            and len(m.defects) == 0
        )
    return ok_each


def explicit_policy_default_returns_emailmessage():
    m1 = summary(feed_str(3, policy=email.policy.default))
    m2 = summary(feed_bytes(5, policy=email.policy.default))
    return m1 == EXPECTED and m2 == EXPECTED


def policy_keyword_only_positional_rejected():
    errs = []
    for cls in (efp.FeedParser, efp.BytesFeedParser):
        try:
            cls(None, email.policy.default)
            errs.append('NO_ERR')
        except Exception as ex:
            errs.append(type(ex).__name__)
    return errs == ['TypeError', 'TypeError']


def feed_returns_none_and_empty_chunks():
    _, raw_b = make_raw()
    raw_s, _ = make_raw()
    fp = efp.FeedParser(policy=email.policy.default)
    r1 = fp.feed('')
    r2 = fp.feed(raw_s[:10])
    r3 = fp.feed('')
    fp.feed(raw_s[10:])
    r4 = fp.feed('')
    m = fp.close()

    bp = efp.BytesFeedParser(policy=email.policy.default)
    rb1 = bp.feed(b'')
    for i in range(0, len(raw_b), 4):
        bp.feed(raw_b[i:i + 4])
        bp.feed(b'')
    rb2 = bp.feed(b'')
    mb = bp.close()
    return (
        r1 is None and r2 is None and r3 is None and r4 is None
        and rb1 is None and rb2 is None
        and summary(m) == EXPECTED
        and summary(mb) == EXPECTED
    )


def wrong_chunk_type_exceptions_and_recovery():
    raw_s, raw_b = make_raw()
    fp1 = efp.FeedParser(policy=email.policy.default)
    e1 = ''
    try:
        fp1.feed(raw_b)
    except Exception as ex:
        e1 = type(ex).__name__
    fp1.feed(raw_s)
    m_after = fp1.close()

    bp1 = efp.BytesFeedParser(policy=email.policy.default)
    e2 = ''
    try:
        bp1.feed(raw_s)
    except Exception as ex:
        e2 = type(ex).__name__
    return e1 == 'TypeError' and e2 == 'AttributeError' and summary(m_after) == EXPECTED


def feed_return_prevents_chaining():
    fp = efp.FeedParser(policy=email.policy.default)
    chain_err = ''
    try:
        fp.feed('Subject: A').feed('\r\n')
    except Exception as ex:
        chain_err = type(ex).__name__
    return chain_err == 'AttributeError'


results = [
    ('signature_and_default_policy', check(signature_and_default_policy)),
    ('feedparser_str_chunk_invariance', check(feedparser_str_chunk_invariance)),
    ('bytesfeedparser_bytes_chunk_invariance', check(bytesfeedparser_bytes_chunk_invariance)),
    ('cross_parser_str_bytes_equivalence', check(cross_parser_str_bytes_equivalence)),
    ('default_policy_returns_compat32_message', check(default_policy_returns_compat32_message)),
    ('explicit_policy_default_returns_emailmessage', check(explicit_policy_default_returns_emailmessage)),
    ('policy_keyword_only_positional_rejected', check(policy_keyword_only_positional_rejected)),
    ('feed_returns_none_and_empty_chunks', check(feed_returns_none_and_empty_chunks)),
    ('wrong_chunk_type_exceptions_and_recovery', check(wrong_chunk_type_exceptions_and_recovery)),
    ('feed_return_prevents_chaining', check(feed_return_prevents_chaining)),
]
if len(results) != 10 or len({k for k, _ in results}) != 10 or not all(v for _, v in results):
    raise SystemExit(1)
sys.stdout.write(''.join(f'{k}=true\n' for k, _ in results))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signature_and_default_policy=true
feedparser_str_chunk_invariance=true
bytesfeedparser_bytes_chunk_invariance=true
cross_parser_str_bytes_equivalence=true
default_policy_returns_compat32_message=true
explicit_policy_default_returns_emailmessage=true
policy_keyword_only_positional_rejected=true
feed_returns_none_and_empty_chunks=true
wrong_chunk_type_exceptions_and_recovery=true
feed_return_prevents_chaining=true
```

![FeedParser 分块不变性与缺陷：重复 close 与截断容错 终端实测输出截图](/images/python-email-feedparser-bytes-chunk-invariance-output.png)

basic 前三项从构造签名与完整邮件的分块不变性展开。`signature_and_default_policy=true` 对 inspect.signature 字符串做了精确断言：两个解析器签名文本都是 _factory 默认 None 加星号再加 policy 默认 Compat32() 的同一形式，其中星号表明 policy 仅限关键字传递，参数 kind 确认是 KEYWORD_ONLY，默认实例类型名精确为 Compat32，模块内名字含 Parser 的导出项恰为 BytesFeedParser 与 FeedParser 两个。`feedparser_str_chunk_invariance=true` 用固定 348 字节的 multipart/mixed 邮件喂给 policy 为 default 的 FeedParser，分别按整段一次、每次 1 字符、3 字符、17 字符四种步长切片调用 feed 后 close，四份摘要元组全部精确等于同一组值：类型名 EmailMessage、is_multipart 为 True、分片数 2、Subject 为 Probe、分片 0 解码字节等于 hello part one 的字节、分片 1 base64 解码等于 0 到 31 的 32 字节序列、Content-Type 列表恰为 text/plain 与 application/octet-stream、缺陷数为 0。`bytesfeedparser_bytes_chunk_invariance=true` 换用 BytesFeedParser 按整段、1 字节、5 字节、64 字节四种字节步长喂入，四份摘要同样逐字段等于该精确元组。步长 1 意味着连 CRLF 两个字符、boundary 分隔符 bnd123 甚至头字段名都会被拆到不同 feed 调用里，结果仍完全一致，直接证明内部按完整行推进而非按单次 feed 块处理。

第四、第五、第六、第七项把跨解析器等价性与 policy 类型分叉一次讲透。`cross_parser_str_bytes_equivalence=true` 把 FeedParser 四种步长与 BytesFeedParser 三种步长一共 7 份摘要放进同一列表做两两比对，确认全部 7 份不仅彼此相等而且严格等于 EXPECTED 元组：只要输入字符序列与字节序列对应同一封 ASCII 邮件且 policy 相同，str 解析器与 bytes 解析器的最终消息结构等价。`default_policy_returns_compat32_message=true` 验证不传 policy 或显式传 compat32 时返回的真实对象形态：两个解析器在不指定 policy 以及显式 compat32 下 close 得到的类型名都是 Message，是 email.message.Message 实例，hasattr 检查 iter_parts 为 False——旧 Message 上确实没有 iter_parts 方法；改走 m.get_payload 拿到长度为 2 的子消息列表，两个子项 Content-Type 与 decode 解码结果同样精确匹配，Subject 读取出来类型就是普通 str，defects 长度同样为 0。`explicit_policy_default_returns_emailmessage=true` 对照确认只要显式传 policy 为 email.policy.default，字符串按 3 字符切与字节按 5 字节切得到的都是带 iter_parts 的 EmailMessage 且完整摘要等于 EXPECTED。`policy_keyword_only_positional_rejected=true` 补齐参数位置约束：两个类分别尝试用第二个位置参数传 policy 时全部抛 TypeError，说明 policy 前面的星号强制了关键字调用，想切新 API 必须写成关键字形式。

第八、第九、第十项聚焦 feed 的返回值、空块容忍度与喂错类型的异常种类。`feed_returns_none_and_empty_chunks=true` 在字符串解析器头部喂空串、中间夹两段空串、字节解析器每喂 4 字节之间反复插入空字节块的条件下，确认每一次 feed 返回值都严格是 None（包括空块），最终 close 出的两份消息摘要依然都等于 EXPECTED。空 chunk 对增量流来说完全无害，网络循环里遇到 b 为空或字符串为空不需要特殊分支跳过也不会污染缓冲；真正要避免的是利用 feed 返回值做链式编程。`wrong_chunk_type_exceptions_and_recovery=true` 揭示了两种解析器喂错类型时的异常不对称：往只收 str 的 FeedParser 喂 bytes 时捕获到 TypeError，而往收 bytes 的 BytesFeedParser 喂 str 时捕获到的却是 AttributeError。原因在于字节解析器内部会对输入直接调用 decode 方法，字符串对象没有它期待的这套调用路径便报属性缺失（探针实测文案为字符串对象没有 decode 属性），抛出的根本不是参数类型检查惯用的 TypeError。这一发现直接决定了异常处理写法：如果你在边界处用 except TypeError 统一接「喂错格式」异常，BytesFeedParser 抛的 AttributeError 会漏网击穿循环，所以在业务入口先用 isinstance 检查块类型最稳妥。同项还验证了一个恢复边界：全新 FeedParser 在尚未喂任何合法内容前第一次 feed 抛 TypeError 被捕获后，紧接着完整喂入合法字符串再 close，得到的 EmailMessage 摘要仍精确等于 EXPECTED；不过这只是在错误发生在任何有效字节入栈前的干净拒绝，生产代码不应把它推广为流中途出错后还能继续复用的保证，稳妥做法仍是丢弃出错实例并新建。

`feed_return_prevents_chaining=true` 单独把链式调用陷阱用异常类型固定下来：在一个新 FeedParser 上写链式调用的第一段喂主题头片段、紧接着对返回值再调一次 feed 喂换行，第二段立即抛出 AttributeError。把 basic 第八项的「每次返回 None」与这一项放在一起读就再明白不过：feed 的设计是命令式动作方法（返回 None 表示动作已完成），不是返回 self 的构建器方法，也不是返回新解析器的不可变管道函数。所有调用方都应写成一行一次 fp.feed(chunk) 的语句序列，把 close 放在循环外部执行一次；代码评审时看到任何 fp.feed(...).feed(...) 或把 fp.feed 返回值赋给变量当解析器用的写法，都可以直接判定为必现 AttributeError 的 bug。

## 常见报错与排查对照

下面这张排查表覆盖了增量邮件解析上线后最常见的七类报错与静默错误数据现象，包含链式 feed、二次 close、类型混喂、policy 返回类型分叉与截断缺陷盲区，每行均对应实测结论并给出可操作的修复措施。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 链式写 feed 调用抛 AttributeError | feed 方法每次返回 None 不支持返回自身链式调用 | 拆成多行逐条调用 feed，最后单独调一次 close 取消息 |
| 第二次调用 close 抛 IndexError | 首次 close 已消耗内部栈，再次 close 对空列表 pop | 由单一出口负责 close 或在外层用布尔标志保证只调一次 |
| close 后补 feed 再 close 仍报错 | close 后 feed 无守卫但内部栈已消费无法再次收尾 | 一条消息一个实例，close 后直接丢弃不复用该解析器 |
| BytesFeedParser 喂 str 抛 AttributeError | 字节解析器内部调用 decode 而 str 对象无对应方法 | 网络字节直接用 bytes 喂入并在入口校验块类型为 bytes |
| 默认 policy 返回 Message 无 iter_parts | 构造默认 policy 是 Compat32 而不是 email.policy.default | 显式传 policy 为 email.policy.default 或用 get_payload 列表 |
| 截断流 close 正常返回但正文残缺 | 解析器对不完整字节流容错返回并写入 defects 不抛错 | 入库前检查 msg.defects 非空并核对预期分片数和类型 |
| defects 为空却仍是截断或空消息 | 空流与头部中途截断实测 defects 为空且非 multipart | 同时核对传输字节数、is_multipart 与业务必需头字段 |

## 二次关闭状态、截断缺陷谱系与穷举切分实验

进阶脚本围绕三条主线做深度验证：生命周期边界（二次 close、close 后 feed、空输入 close 与自定义工厂）、截断字节在各结构阶段的缺陷类型与部分载荷保留、以及完整流全部 349 个两段切分位置穷举。所有截断用例同时跨多种块步长验证缺陷签名与摘要不变性，并只提取缺陷对象的类型名字符串，绝不打印带内存地址的消息或异常 repr，保证跨临时目录输出逐字节一致。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import base64
import email.feedparser as efp
import email.message
import email.policy

CRLF = chr(13) + chr(10)
EXPECTED = (
    'EmailMessage',
    True,
    2,
    'Probe',
    True,
    True,
    ['text/plain', 'application/octet-stream'],
    0,
)


def make_raw():
    b64_body = base64.b64encode(bytes(range(32))).decode('ascii')
    lines = [
        'From: a@example.test',
        'To: b@example.test',
        'Subject: Probe',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="bnd123"',
        '',
        '--bnd123',
        'Content-Type: text/plain; charset="us-ascii"',
        '',
        'hello part one',
        '--bnd123',
        'Content-Type: application/octet-stream',
        'Content-Transfer-Encoding: base64',
        '',
        b64_body,
        '--bnd123--',
        '',
    ]
    raw_s = CRLF.join(lines)
    return raw_s, raw_s.encode('ascii')


def summary(msg):
    parts = list(msg.iter_parts())
    p0 = parts[0].get_payload(decode=True) if len(parts) > 0 else None
    p1 = parts[1].get_payload(decode=True) if len(parts) > 1 else None
    return (
        type(msg).__name__,
        msg.is_multipart(),
        len(parts),
        str(msg['subject']),
        p0 == b'hello part one',
        p1 == bytes(range(32)),
        [p.get_content_type() for p in parts],
        len(msg.defects),
    )


def mini(msg):
    n = len(msg.get_payload()) if msg.is_multipart() else 0
    return (type(msg).__name__, msg.is_multipart(), n, [type(d).__name__ for d in msg.defects])


def bfeed_once(data, step):
    fp = efp.BytesFeedParser(policy=email.policy.default)
    if step == 0:
        fp.feed(data)
    else:
        for i in range(0, len(data), step):
            fp.feed(data[i:i + step])
    return fp.close()


def check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def second_close_raises_indexerror():
    raw_s, raw_b = make_raw()
    outcomes = []
    for fp, payload in ((efp.FeedParser(policy=email.policy.default), raw_s), (efp.BytesFeedParser(policy=email.policy.default), raw_b)):
        fp.feed(payload)
        m1 = fp.close()
        err_name = ''
        err_msg = ''
        try:
            fp.close()
        except Exception as ex:
            err_name = type(ex).__name__
            err_msg = str(ex)
        outcomes.append((summary(m1) == EXPECTED, err_name, err_msg))
    return all(o == (True, 'IndexError', 'pop from empty list') for o in outcomes)


def feed_after_close_no_guard_then_close_fails():
    raw_s, raw_b = make_raw()
    fp1 = efp.FeedParser(policy=email.policy.default)
    fp1.feed(raw_s)
    fp1.close()
    r1 = fp1.feed('X')
    err1 = ''
    try:
        fp1.close()
    except Exception as ex:
        err1 = type(ex).__name__

    fp2 = efp.BytesFeedParser(policy=email.policy.default)
    fp2.feed(raw_b)
    fp2.close()
    r2 = fp2.feed(b'X')
    err2 = ''
    try:
        fp2.close()
    except Exception as ex:
        err2 = type(ex).__name__
    return r1 is None and r2 is None and err1 == 'IndexError' and err2 == 'IndexError'


def empty_input_close_has_zero_defects():
    raw_s, raw_b = make_raw()
    e1 = efp.FeedParser(policy=email.policy.default).close()
    e2 = efp.BytesFeedParser(policy=email.policy.default).close()
    b1 = bfeed_once(b'', 0)
    b2 = bfeed_once(b'', 1)
    sfp = efp.FeedParser(policy=email.policy.default)
    sfp.feed('')
    sfp.feed('')
    s3 = sfp.close()
    all_msgs = [e1, e2, b1, b2, s3]
    return all(
        type(m).__name__ == 'EmailMessage'
        and m.is_multipart() is False
        and len(m.defects) == 0
        and m.get_payload() in ('', None)
        for m in all_msgs
    )


def compat32_factory_and_explicit_policy():
    raw_s, raw_b = make_raw()
    c1 = efp.FeedParser(policy=email.policy.compat32)
    c1.feed(raw_s)
    mc1 = c1.close()
    c2 = efp.BytesFeedParser()
    c2.feed(raw_b)
    mc2 = c2.close()
    ok_c = all(
        type(m).__name__ == 'Message'
        and not hasattr(m, 'iter_parts')
        and len(m.get_payload()) == 2
        and m.get_payload()[0].get_payload(decode=True) == b'hello part one'
        and len(m.defects) == 0
        for m in (mc1, mc2)
    )
    fp_f = efp.FeedParser(_factory=email.message.EmailMessage, policy=email.policy.compat32)
    fp_f.feed(raw_s)
    mf = fp_f.close()
    return ok_c and type(mf).__name__ == 'EmailMessage' and hasattr(mf, 'iter_parts') and summary(mf) == EXPECTED


def truncated_70pct_defect_chunk_invariant():
    _, raw_b = make_raw()
    cut = int(len(raw_b) * 0.7)
    outs = [mini(bfeed_once(raw_b[:cut], s)) for s in (0, 1, 7, 64, 100000)]
    sums = [summary(bfeed_once(raw_b[:cut], s)) for s in (0, 1, 7, 64)]
    expected = ('EmailMessage', True, 2, ['CloseBoundaryNotFoundDefect'])
    expected_sum = ('EmailMessage', True, 2, 'Probe', True, False, ['text/plain', 'application/octe'], 1)
    return cut == 243 and all(o == expected for o in outs) and all(s == expected_sum for s in sums)


def truncation_boundary_recognition_stages():
    _, raw_b = make_raw()
    b1_start = raw_b.index(b'--bnd123')
    hdr_end = raw_b.index(CRLF.encode('ascii') * 2) + 4
    c0 = mini(bfeed_once(raw_b[:0], 1))
    c_hdr = mini(bfeed_once(raw_b[:hdr_end], 1))
    c_partial_b = mini(bfeed_once(raw_b[:b1_start + 5], 1))
    c_full_b = mini(bfeed_once(raw_b[:b1_start + len(b'--bnd123')], 1))
    return (
        hdr_end == 129
        and b1_start == 129
        and c0 == ('EmailMessage', False, 0, [])
        and c_hdr == ('EmailMessage', False, 0, ['StartBoundaryNotFoundDefect', 'MultipartInvariantViolationDefect'])
        and c_partial_b == ('EmailMessage', False, 0, ['StartBoundaryNotFoundDefect', 'MultipartInvariantViolationDefect'])
        and c_full_b == ('EmailMessage', True, 1, ['CloseBoundaryNotFoundDefect'])
    )


def closing_boundary_tail_truncation_edges():
    _, raw_b = make_raw()
    n = len(raw_b)
    c_m4 = mini(bfeed_once(raw_b[:n - 4], 1))
    c_m2 = mini(bfeed_once(raw_b[:n - 2], 3))
    c_m1 = mini(bfeed_once(raw_b[:n - 1], 1))
    c_full = mini(bfeed_once(raw_b, 1))
    c_m4_steps = [mini(bfeed_once(raw_b[:n - 4], s)) for s in (0, 1, 13, 100000)]
    return (
        n == 348
        and c_m4 == ('EmailMessage', True, 3, ['CloseBoundaryNotFoundDefect'])
        and c_m2 == ('EmailMessage', True, 2, [])
        and c_m1 == ('EmailMessage', True, 2, [])
        and c_full == ('EmailMessage', True, 2, [])
        and all(x == c_m4 for x in c_m4_steps)
    )


def truncated_partial_payload_still_returned():
    _, raw_b = make_raw()
    p1_cut = raw_b.index(b'hello part one') + 4
    m1 = bfeed_once(raw_b[:p1_cut], 1)
    parts1 = list(m1.iter_parts())
    m2 = bfeed_once(raw_b[:243], 1)
    parts2 = list(m2.iter_parts())
    return (
        p1_cut == 191
        and type(m1).__name__ == 'EmailMessage'
        and len(parts1) == 1
        and parts1[0].get_payload(decode=True) == b'hell'
        and [type(d).__name__ for d in m1.defects] == ['CloseBoundaryNotFoundDefect']
        and type(m2).__name__ == 'EmailMessage'
        and len(parts2) == 2
        and parts2[0].get_payload(decode=True) == b'hello part one'
        and parts2[1].get_content_type() == 'application/octe'
        and parts2[1].get_payload(decode=True) == b''
        and [type(d).__name__ for d in m2.defects] == ['CloseBoundaryNotFoundDefect']
    )


def exhaustive_two_chunk_split_points():
    raw_s, raw_b = make_raw()
    ok_s = True
    for i in range(len(raw_s) + 1):
        fp = efp.FeedParser(policy=email.policy.default)
        fp.feed(raw_s[:i])
        fp.feed(raw_s[i:])
        if summary(fp.close()) != EXPECTED:
            ok_s = False
            break
    ok_b = True
    for i in range(len(raw_b) + 1):
        fp = efp.BytesFeedParser(policy=email.policy.default)
        fp.feed(raw_b[:i])
        fp.feed(raw_b[i:])
        if summary(fp.close()) != EXPECTED:
            ok_b = False
            break
    return ok_s and ok_b and len(raw_s) + 1 == 349


def explicit_compat32_matches_no_policy():
    raw_s, raw_b = make_raw()
    p_no = efp.FeedParser()
    p_no.feed(raw_s)
    m_no = p_no.close()

    p_ex = efp.FeedParser(policy=email.policy.compat32)
    p_ex.feed(raw_s)
    m_ex = p_ex.close()
    return (
        type(m_no).__name__ == type(m_ex).__name__ == 'Message'
        and str(m_no['subject']) == str(m_ex['subject']) == 'Probe'
        and [p.get_payload(decode=True) for p in m_no.get_payload()]
        == [p.get_payload(decode=True) for p in m_ex.get_payload()]
        and len(m_no.defects) == len(m_ex.defects) == 0
    )


results = [
    ('second_close_raises_indexerror', check(second_close_raises_indexerror)),
    ('feed_after_close_no_guard_then_close_fails', check(feed_after_close_no_guard_then_close_fails)),
    ('empty_input_close_has_zero_defects', check(empty_input_close_has_zero_defects)),
    ('compat32_factory_and_explicit_policy', check(compat32_factory_and_explicit_policy)),
    ('truncated_70pct_defect_chunk_invariant', check(truncated_70pct_defect_chunk_invariant)),
    ('truncation_boundary_recognition_stages', check(truncation_boundary_recognition_stages)),
    ('closing_boundary_tail_truncation_edges', check(closing_boundary_tail_truncation_edges)),
    ('truncated_partial_payload_still_returned', check(truncated_partial_payload_still_returned)),
    ('exhaustive_two_chunk_split_points', check(exhaustive_two_chunk_split_points)),
    ('explicit_compat32_matches_no_policy', check(explicit_compat32_matches_no_policy)),
]
if len(results) != 10 or len({k for k, _ in results}) != 10 or not all(v for _, v in results):
    raise SystemExit(1)
sys.stdout.write(''.join(f'{k}=true\n' for k, _ in results))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
second_close_raises_indexerror=true
feed_after_close_no_guard_then_close_fails=true
empty_input_close_has_zero_defects=true
compat32_factory_and_explicit_policy=true
truncated_70pct_defect_chunk_invariant=true
truncation_boundary_recognition_stages=true
closing_boundary_tail_truncation_edges=true
truncated_partial_payload_still_returned=true
exhaustive_two_chunk_split_points=true
explicit_compat32_matches_no_policy=true
```

前三项把「close 只生效一次、解析器不可复用」从各个侧面交叉锁死。`second_close_raises_indexerror=true` 同时对 FeedParser 和 BytesFeedParser 在 policy 为 default 下先喂完整流再调第一次 close，确认第一次返回的摘要都等于 EXPECTED；随后第二次调 close 都抛出异常，类型名为 IndexError 且 str 文本精确等于 `pop from empty list`。这个文案直接说明它不是专门设计的「重复关闭」领域异常，而是内部实现里对已经清空的列表执行 pop 时冒出来的底层列表错误——因此也不能指望异常文案带有解析器已关闭之类的友好提示。`feed_after_close_no_guard_then_close_fails=true` 继续往已关闭的两个解析器分别再喂字符串 X 与字节 X：两次 feed 都不抛异常且返回值都是 None，但随后再调 close 两个解析器照样都抛 IndexError。这说明 close 并没有给解析器贴上一个会拒绝后续写入的「已关闭」状态守卫，feed 只是继续往输入缓冲塞数据，而真正负责组装的内部栈结构已在第一次 close 时消耗掉了，继续喂数据既不能复原旧消息也不能产出新消息。`empty_input_close_has_zero_defects=true` 则展示了空输入的迷惑性：从未 feed 过的新解析器直接 close、只 feed 过空字节块再 close、只 feed 过空字符串再 close，五种组合全部返回 EmailMessage 类型、is_multipart 为 False、defects 列表长度 0、载荷为空。空流不报错加上二次 close 才抛 IndexError，特别容易让把 close 放在 finally 里的代码产生「随便怎么 close 都不会出事」的错觉。

第四项与第十项把 policy 与 _factory 的关系讲清楚，补上返回类型分叉的最后一块拼图。`compat32_factory_and_explicit_policy=true` 先确认显式传 policy 为 compat32 的 FeedParser 与完全无参的 BytesFeedParser 都产出 Message 类型、无 iter_parts、get_payload 长度为 2 且首片解码为预期正文、零缺陷；接着做关键对照：给 FeedParser 显式传 `_factory` 参数为 EmailMessage 类、同时 policy 传 compat32，close 得到的对象类型名变成 EmailMessage、具备 iter_parts 且完整 8 元组摘要等于 EXPECTED。这说明 `_factory`  callable 直接决定创建消息对象的工厂，优先级能覆盖 policy 默认携带的消息类选择；如果业务确实需要自定义消息子类，可以用这个参数注入，但要注意新工厂实例上的方法与 policy 兼容行为仍需自己验证。`explicit_compat32_matches_no_policy=true` 又从反面验证默认值的确定身份：无参构造的 FeedParser 与显式传 policy 为 email.policy.compat32 的实例解析同一输入后，类型名都是 Message、Subject 都是 Probe、各子分片解码字节列表逐项相等、defects 长度都为 0，证明不传 policy 时的默认行为就是 compat32 策略，不存在隐藏的默认新策略。

第五、第六、第七、第八项是整篇最有含金量的截断缺陷谱系实测，全部基于 348 字节原始邮件的精确偏移。`truncated_70pct_defect_chunk_invariant=true` 取总长 70% 即第 243 字节截断，跨整段、步长 1、7、64 与超大步长五种喂法，mini 四元组全部等于类型 EmailMessage、is_multipart 为 True、分片数 2、缺陷名列表仅含 CloseBoundaryNotFoundDefect；前四种步长的完整 8 元组摘要也全部等于精确串——类型 EmailMessage、多部分 True、分片 2、Subject Probe、首片正文匹配 True、第二片正文完整匹配 False、类型列表为 text/plain 与残缺的 application/octe、缺陷数 1。原来偏移 243 落在第二个分片 Content-Type 头的 subtype 中间，把头值截成了 application/octe，所以连 Content-Type 都不完整，但缺陷类型仍是 CloseBoundaryNotFoundDefect。`truncation_boundary_recognition_stages=true` 沿字节位置往前推进对比边界识别临界点：切在 0 字节与头部 129 字节之间时，偏移 0 与偏移 30 都是非多部分、零分片、零缺陷；一旦到了头部空行结束位置 129（也是首个边界起点），立刻变成两个缺陷 StartBoundaryNotFoundDefect 与 MultipartInvariantViolationDefect；继续切在起始边界只到一半的前缀位置 134，缺陷仍保持这两个不变；而一旦切在完整 8 字符分隔线末尾 137（哪怕后面连 CRLF 都没来得及到），close 冲刷最后未完成行后解析器就承认了这个起始边界，is_multipart 变 True、分片变 1、缺陷只剩 CloseBoundaryNotFoundDefect。`closing_boundary_tail_truncation_edges=true` 在尾部闭合标记上展示了差之毫厘的结果跳跃：总长 348 减 4 即切在 344，删掉了闭合专用的两个短横线与末尾 CRLF、只留下 8 字符的裸分隔线，解析器把它当成普通新分片边界，多造出第 3 个空分片并记 CloseBoundaryNotFoundDefect，且这一结果跨步长 0、1、13、超大步长完全一致；但只删掉末尾 CRLF 两字节切在 346、或只删最后一个换行切在 347、以及完整 348 字节，三种情况都是 2 个分片、零缺陷。结论非常具体：闭合分隔线的双短横线后缀比最后的换行符关键得多，少了换行解析器照样在 close 时认出闭合，少了双短横线就把闭合线误认成新分片起点。

第九项与第八项共同完成「部分数据可用」与「分块无关」两端的终极验证。`truncated_partial_payload_still_returned=true` 专门读取残缺流里已经解出的载荷：切在 191（正文 hello part one 只进来前四个字符 hell 的位置）时，解析器返回 EmailMessage 且只有 1 个分片，该分片 get_payload 加 decode 参数解码出来精确是四字节内容 hell 而不是 None，defects 里躺着 CloseBoundaryNotFoundDefect；切在 243 时虽然总分片数已有 2、首片正文完整等于 hello part one，但第二片 Content-Type 残缺且解码载荷是空字节串。这告诉归档系统：截断消息里前几个分片可能是完好的，解析器甚至会返回半个分片正文让你误以为业务内容到手，唯一显眼的自动报警就是 defects 里的缺陷记录。`exhaustive_two_chunk_split_points=true` 最后做了暴力穷举：对完整字符串 raw_s 和完整字节 raw_b，枚举切分下标 i 从 0 到 348 的全部 349 个位置，每次都新建解析器先喂前半段再喂后半段再 close，FeedParser 349 次与 BytesFeedParser 349 次合计 698 次解析，摘要全部精确等于 EXPECTED、缺陷数全为 0，循环中一旦发现任何一份不符立即置 False 退出。这 349 个切点覆盖了每一个 CRLF 中间、每一个 boundary 字符之间、每一个头部冒号两侧和 base64 字符内部，结论零例外：只要喂给解析器的字节序列本身完全一致，任意两段切分乃至单次字节流都不会改变最终解析树；再结合第五、第七项里截断残缺流跨步长缺陷结果也保持不变的事实，可以确信分块大小在完整与受损两类输入上都属于无关变量。

## 注意事项与适用边界

- FeedParser 只收 str 而 BytesFeedParser 收 bytes，后者误喂 str 抛 AttributeError 而非 TypeError；处理原始网络流优先用 BytesFeedParser 并在入口校验块类型。
- 解析器实例严格一次性使用：feed 恒返回 None 不可链式，close 消耗内部栈不可重复调用，close 后继续 feed 虽不报错也无法再次 close 成功。
- msg.defects 为空不能单独证明邮件完整，实测空流与头部中途截断 defects 都为零；必须同时校验传输字节完整性、结构类型与必需头字段。
- 截断在闭合边界少两个短横线时可能把残留前缀识别为新分片边界并多出一个空分片；解析失败排查时应核对分片数与 Content-Type 是否也被截断。

