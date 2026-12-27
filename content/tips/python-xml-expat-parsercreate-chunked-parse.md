---
title: ParserCreate 分块解析与命名空间分隔符实测避坑指南
slug: python-xml-expat-parsercreate-chunked-parse
summary: ParserCreate 第 2 参数是单字符分隔符而非命名空间 URI，文本回调默认按实体切分碎片。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-01'
publishedAt: '2026-09-01'
tags:
- python
- xml
- expat
- streaming
---

当你需要用 Python 标准库底层 C 解析器 `xml.parsers.expat` 对网络流或超大 XML 做边读边解析时，`expat.ParserCreate` 的第二个参数含义、`Parse` 增量喂入规则、文本回调切分方式与命名空间展开格式，只要凭直觉理解错一处就会写出静默丢字或误拦合法文档的代码。

先从最容易传错的入口参数说起。`expat.ParserCreate` 的签名文本里能看到默认参数 `encoding`（默认为 `None`）与 `namespace_separator`（同样默认为 `None`）：第 1 个位置参数指定源文档编码名称或留空让解析器按 XML 声明与字节自动识别，第 2 个参数名字叫 `namespace_separator`，它要的是「分隔符字符」而不是「命名空间 URI」。很多人按其他语言库的习惯把类似 `urn:dtns` 这样的命名空间 URI 塞进第 2 个位置参数想开启命名空间，结果本机实测直接抛 `ValueError`，因为它的长度超过了 1 个字符；改传关键字 `namespace` 也不是合法参数名，抛的是 `TypeError`。真正开启命名空间展开的写法是把 `namespace_separator` 设为一个不会出现在 XML 名字里的单字符（例如竖线字符），之后回调收到的元素名才会变成「命名空间 URI 加分隔符加本地名」。

其次是事件驱动解析与高层树模型的根本差别：`xml.etree.ElementTree` 替你建树，而 `expat.ParserCreate()` 只把开始标签、结束标签、文本片段等事件通过回调推给你，内存占用和状态机完全由你自己掌控。回调函数不是构造函数关键字参数，也不是调 `.setHandler` 方法注册，而是直接赋值给解析器实例属性（例如 `p.StartElementHandler = fn`、`p.EndElementHandler = fn`、`p.CharacterDataHandler = fn`）。实例方法 `p.Parse(data, isfinal)` 成功时返回的是整数 `1`（`type(r) is int`，既不是 `True` 布尔也不是 `None`），第 2 个参数 `isfinal` 用来告诉 C Expat 当前这批字节是不是文档末尾，中间分块传 `False`、最后收尾传 `True`。

最后两个反直觉细节直接决定解析结果的稳定性。第一，默认 `p.buffer_text` 为 `False`，含实体引用的文本会被拆成多段碎片回调（实测 `a&amp;b&#65;c` 触发了 5 次 `CharacterDataHandler`，合并前分别是 `a`、`&`、`b`、`A`、`c`），把 `p.buffer_text` 设为 `True` 后同一段变成 1 次回调，但缓冲区满时仍会分段。第二，默认不注册 `ExternalEntityRefHandler` 时外部 SYSTEM 实体不会被展开读取，不会自动把外部文件内容混进文本回调。本篇所有结论都在 Windows Python 3.13.10 实机跑过并写成可重复断言。

## 操作与核心参数

下面这段核心代码在内存里直接运行，不需要准备任何外部文件：先演示整段解析与每 3 字节硬切分块解析的事件流和文本是否完全一致，再对比 `buffer_text` 关闭与开启时的文本回调次数，随后验证竖线分隔符下的命名空间展开名、超长分隔符报错类型，以及标签不闭合时 `ExpatError` 的行号与 `ErrorCode` 字段。

```python
import xml.parsers.expat as expat

def run_parse(chunks):
    p = expat.ParserCreate()
    tags, text, rcs = [], [], []
    p.StartElementHandler = lambda n, a: tags.append('S:' + n)
    p.EndElementHandler = lambda n: tags.append('E:' + n)
    p.CharacterDataHandler = lambda t: text.append(t)
    for i, ch in enumerate(chunks):
        rcs.append(p.Parse(ch, i == len(chunks) - 1))
    return tags, ''.join(text), rcs

xml_bytes = b'<root a="1"><item>hi</item><item>yo</item></root>'
tags_full, text_full, rcs_full = run_parse([xml_bytes])
chunks = [xml_bytes[i:i + 3] for i in range(0, len(xml_bytes), 3)]
tags_part, text_part, rcs_part = run_parse(chunks)
print('tags=' + ','.join(tags_full))
print('chunked_equals_whole=' + str(tags_full == tags_part and text_full == text_part == 'hiyo' and all(r == 1 and type(r) is int for r in rcs_part)))

p_off, off = expat.ParserCreate(), []
p_off.CharacterDataHandler = off.append
p_off.Parse(b'<r>a&amp;b&#65;c</r>', True)
p_on = expat.ParserCreate()
p_on.buffer_text = True
on = []
p_on.CharacterDataHandler = on.append
p_on.Parse(b'<r>a&amp;b&#65;c</r>', True)
print(f'text_callbacks off={len(off)} on={len(on)} joined={"".join(on)}')

p_ns = expat.ParserCreate(None, '|')
ns_names = []
p_ns.StartElementHandler = lambda n, a: ns_names.append(n)
p_ns.Parse(b'<t:r xmlns:t="urn:dtns"><t:c/><plain/></t:r>', True)
print('ns_names=' + ','.join(ns_names))

try:
    expat.ParserCreate(None, 'urn:dtns')
except ValueError:
    print('long_second_arg=ValueError')

pm = expat.ParserCreate()
try:
    pm.Parse(b'<a>\n  <b></a>', True)
except expat.ExpatError as e:
    ok = e.lineno == 2 and e.code != 0 and pm.ErrorCode == e.code
    print(f'error_fields ok={ok} lineno={e.lineno} phrase={expat.ErrorString(e.code)}')
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `ParserCreate(encoding, namespace_separator)` | 第 1 参指定编码或留空自动识别，第 2 参为命名空间分隔符且默认 `None` | 第 2 参传多字符 URI 抛 `ValueError`；关键字 `namespace` 不存在会抛 `TypeError`，开启后需传至多 1 字符 |
| `p.StartElementHandler` 与 `p.EndElementHandler` | 实例属性挂接开始与结束标签回调，开始回调收到标签名与属性字典 | 直接给实例属性赋函数；未开 `ordered_attributes` 时 `attrs` 是 dict，默认不含布尔排序保证 |
| `p.CharacterDataHandler` 与 `p.buffer_text` | 字符数据回调；`buffer_text` 控制是否合并相邻文本缓冲，默认 `False`（布尔） | 默认关闭时实体边界会切出碎片；设 `True` 后短文本合成一段，长文本超缓冲容量仍会分段回调 |
| `p.Parse(data, isfinal)` | 喂入一段数据并指明是否为最后一块，成功返回整数 `1` | 中间块传 `False` 可跨标签名和引号硬切；最后传 `True` 才校验文档是否完整闭合 |
| `namespace_separator` 展开规则 | 启用后元素名变成命名空间 URI、分隔符与本地名拼接形式 | 有前缀属性键同样展开，无前缀属性不继承默认命名空间，`xmlns` 声明不再出现在属性字典里 |
| `p.CurrentLineNumber` 与 `e.lineno`、`e.code` | 解析位置与 `ExpatError` 异常携带的错误码、行号字段 | 行号从 1 开始计数；出错时 `e.code` 为非零整数且与解析器 `p.ErrorCode` 相等，`expat.ErrorString` 可取短语 |
| `ExternalEntityRefHandler` 与 `buffer_size` | 外部实体可选回调；`buffer_size` 是内部文本缓冲容量整数（默认大于 0） | 不挂外部回调时 SYSTEM 实体被跳过；`buffer_size` 设成 0 抛 `ValueError`，挂外部回调后由你自行读源并返回 `1` |

## 边收网络分块边解析配置 XML 的流式落地方案

设想你在写一个设备管理脚本：远端设备通过长连接持续推来一份 XML 配置清单，单次 `recv` 可能只返回几字节，也可能正好把 `<item` 或属性值的引号从中间切断，配置清单可能有几百兆字节，绝不能等全部收齐再一次性建树。你希望做到三件事：原始字节一到就喂给解析器而不手工拼接字符串；维护当前打开的标签栈与业务计数，不保留整棵 DOM 树；一旦 XML 畸形能立刻拿到出错行号并中止这次会话。这正是底层 Expat 增量解析的典型使用场景。

具体落地时按四步组织代码。第一步调用 `p = expat.ParserCreate(namespace_separator)`：如果业务标签带命名空间，第 2 个参数传一个业务标签名里不可能出现的单字符分隔符；同时设置 `p.buffer_text = True` 减少连续文本和实体被拆成多段回调的频率。第二步注册三类回调：`StartElementHandler` 里把标签名压入自己维护的栈并顺手累加深度计数，栈的最大长度就是文档最大深度；`CharacterDataHandler` 里把文本追加到当前节点的临时小列表；`EndElementHandler` 里校验弹栈标签名与闭合名一致、把累计好的文本写进你的业务结构后立即释放该列表。第三步在读取循环里对每次收到的非空字节 `chunk` 调用 `p.Parse(chunk, False)`，连接正常结束或读完整文件后再调用一次 `p.Parse(b"", True)` 做最终闭合校验。

这样写有两个收益立竿见影。一是即便某个多字节 UTF-8 汉字被拆到两次 `recv` 里（进阶脚本实测把 19 字节的 UTF-8 文档按 1 字节逐字节喂入也全部成功、文本完全还原），也不要先用 `chunk.decode()` 把字节转成字符串，直接喂 `bytes` 给 `Parse` 就能让 C 层状态机替你拼齐残缺的多字节字符；二是中间任何一步返回 `ExpatError` 时，`e.lineno` 和 `p.ErrorCode` 都已经就位，直接记日志丢弃这个连接会话即可。需要特别记住的是：抛过致命错误的同一个解析器实例不能接着解析下一份文档，重试时必须重新调用 `expat.ParserCreate` 新建实例。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import xml.parsers.expat as expat

XML_SAMPLE = b'<root a="1"><item>hello</item><item x="y">world</item></root>'
NS_SAMPLE = b'<t:r xmlns:t="urn:dtns"><t:c/><plain/></t:r>'


def parse_chunks(chunks):
    p = expat.ParserCreate()
    events = []
    texts = []

    def on_start(name, attrs):
        events.append(('S', name, sorted(attrs.items())))

    def on_end(name):
        events.append(('E', name, ()))

    p.StartElementHandler = on_start
    p.EndElementHandler = on_end
    p.CharacterDataHandler = lambda t: texts.append(t)

    rets = []
    n = len(chunks)
    for i in range(n):
        rets.append(p.Parse(chunks[i], i == n - 1))
    return p, events, texts, rets


def c_sig_defaults_and_handlers():
    tsig = ' '.join((expat.ParserCreate.__text_signature__ or '').split())
    p = expat.ParserCreate()
    return (
        'encoding=None' in tsig
        and 'namespace_separator=None' in tsig
        and type(p.buffer_text) is bool
        and p.buffer_text is False
        and type(p.buffer_size) is int
        and p.buffer_size > 0
        and p.ErrorCode == 0
        and issubclass(expat.ExpatError, Exception)
    )


def c_pos2_long_uri_valueerror():
    ok_long = False
    try:
        expat.ParserCreate(None, 'urn:dtns')
    except ValueError as e:
        ok_long = 'namespace_separator' in str(e)
    ok_two = False
    try:
        expat.ParserCreate(None, 'ab')
    except ValueError:
        ok_two = True
    return ok_long and ok_two


def c_kw_namespace_typeerror():
    try:
        expat.ParserCreate(namespace='urn:dtns')
        return False
    except TypeError as e:
        return 'namespace' in str(e)


def c_element_event_stream_exact():
    p, ev, tx, rets = parse_chunks([XML_SAMPLE])
    expected = [
        ('S', 'root', [('a', '1')]),
        ('S', 'item', []),
        ('E', 'item', ()),
        ('S', 'item', [('x', 'y')]),
        ('E', 'item', ()),
        ('E', 'root', ()),
    ]
    return (
        len(rets) == 1
        and type(rets[0]) is int
        and rets[0] == 1
        and ev == expected
        and ''.join(tx) == 'helloworld'
        and type(p.CurrentLineNumber) is int
        and p.CurrentLineNumber >= 1
        and type(p.CurrentColumnNumber) is int
        and p.ErrorCode == 0
    )


def c_chunked_3byte_equals_full():
    _, ev_full, _, _ = parse_chunks([XML_SAMPLE])
    chunks = [XML_SAMPLE[i:i + 3] for i in range(0, len(XML_SAMPLE), 3)]
    _, ev_ch, tx_ch, rets = parse_chunks(chunks)
    p0 = expat.ParserCreate()
    r_empty = p0.Parse(b'', False)
    return (
        len(chunks) > 10
        and all(type(r) is int and r == 1 for r in rets)
        and ev_ch == ev_full
        and ''.join(tx_ch) == 'helloworld'
        and type(r_empty) is int
        and r_empty == 1
    )


def c_isfinal_false_defers_end_check():
    doc = b'<root><item>hi'
    p_a = expat.ParserCreate()
    ends_a = []
    p_a.EndElementHandler = lambda n: ends_a.append(n)
    r_a1 = p_a.Parse(doc, False)
    ok_a_first = type(r_a1) is int and r_a1 == 1 and ends_a == []
    r_a2 = p_a.Parse(b'</item></root>', True)
    ok_a_rest = type(r_a2) is int and r_a2 == 1 and ends_a == ['item', 'root']

    p_b = expat.ParserCreate()
    r_b1 = p_b.Parse(doc, False)
    ok_b_final_err = False
    try:
        p_b.Parse(b'', True)
    except expat.ExpatError as e:
        ok_b_final_err = type(e) is expat.ExpatError and type(e.code) is int and e.code != 0
    return ok_a_first and ok_a_rest and r_b1 == 1 and ok_b_final_err


def c_buffer_text_five_to_one():
    p_off = expat.ParserCreate()
    off = []
    p_off.CharacterDataHandler = lambda t: off.append(t)
    rc1 = p_off.Parse(b'<root>a&amp;b&#65;c</root>', True)

    p_on = expat.ParserCreate()
    p_on.buffer_text = True
    on = []
    p_on.CharacterDataHandler = lambda t: on.append(t)
    rc2 = p_on.Parse(b'<root>a&amp;b&#65;c</root>', True)

    return (
        rc1 == 1
        and rc2 == 1
        and p_off.buffer_text is False
        and p_on.buffer_text is True
        and off == ['a', '&', 'b', 'A', 'c']
        and on == ['a&bAc']
    )


def c_namespace_pipe_names_exact():
    p_raw = expat.ParserCreate()
    raw_names = []
    p_raw.StartElementHandler = lambda n, a: raw_names.append(n)
    rc1 = p_raw.Parse(NS_SAMPLE, True)

    p_kw = expat.ParserCreate(namespace_separator='|')
    kw_names = []
    p_kw.StartElementHandler = lambda n, a: kw_names.append(n)
    rc2 = p_kw.Parse(NS_SAMPLE, True)

    p_pos = expat.ParserCreate(None, '|')
    pos_names = []
    p_pos.StartElementHandler = lambda n, a: pos_names.append(n)
    rc3 = p_pos.Parse(NS_SAMPLE, True)

    return (
        rc1 == 1
        and rc2 == 1
        and rc3 == 1
        and raw_names == ['t:r', 't:c', 'plain']
        and kw_names == ['urn:dtns|r', 'urn:dtns|c', 'plain']
        and pos_names == ['urn:dtns|r', 'urn:dtns|c', 'plain']
    )


def c_expat_error_lineno_code_fields():
    pm = expat.ParserCreate()
    try:
        pm.Parse(b'<a>\n  <b></a>', True)
        return False
    except expat.ExpatError as e:
        phrase = expat.ErrorString(e.code)
        return (
            type(e) is expat.ExpatError
            and type(e.code) is int
            and e.code != 0
            and e.lineno == 2
            and type(e.offset) is int
            and e.offset >= 0
            and pm.ErrorCode == e.code
            and len(str(e)) > 0
            and phrase == 'mismatched tag'
            and expat.errors.codes.get(phrase) == e.code
        )


def c_external_entity_default_skipped():
    base = '<!DOCTYPE r [<!ENTITY ext SYSTEM "file:///dt_nonexistent_zz_99999.txt">]><r>%s</r>'
    p1 = expat.ParserCreate()
    t1 = []
    p1.CharacterDataHandler = lambda t: t1.append(t)
    r1 = p1.Parse((base % 'pre&ext;post').encode('ascii'), True)

    p2 = expat.ParserCreate()
    t2 = []
    p2.CharacterDataHandler = lambda t: t2.append(t)
    r2 = p2.Parse((base % '&ext;').encode('ascii'), True)

    return r1 == 1 and type(r1) is int and ''.join(t1) == 'prepost' and r2 == 1 and ''.join(t2) == ''


results = [
    ('sig_defaults_and_handlers', c_sig_defaults_and_handlers()),
    ('pos2_long_uri_valueerror', c_pos2_long_uri_valueerror()),
    ('kw_namespace_typeerror', c_kw_namespace_typeerror()),
    ('element_event_stream_exact', c_element_event_stream_exact()),
    ('chunked_3byte_equals_full', c_chunked_3byte_equals_full()),
    ('isfinal_false_defers_end_check', c_isfinal_false_defers_end_check()),
    ('buffer_text_five_to_one', c_buffer_text_five_to_one()),
    ('namespace_pipe_names_exact', c_namespace_pipe_names_exact()),
    ('expat_error_lineno_code_fields', c_expat_error_lineno_code_fields()),
    ('external_entity_default_skipped', c_external_entity_default_skipped()),
]

assert len(results) == 10
assert len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sig_defaults_and_handlers=true
pos2_long_uri_valueerror=true
kw_namespace_typeerror=true
element_event_stream_exact=true
chunked_3byte_equals_full=true
isfinal_false_defers_end_check=true
buffer_text_five_to_one=true
namespace_pipe_names_exact=true
expat_error_lineno_code_fields=true
external_entity_default_skipped=true
```

![ParserCreate 分块解析与命名空间分隔符实测避坑指南 终端实测输出截图](/images/python-xml-expat-parsercreate-chunked-parse-output.png)

基础脚本在干净沙盒里把 10 组断言全部跑成 `true`，输出首行是 `sig_defaults_and_handlers=true`，随后 `pos2_long_uri_valueerror=true` 与 `kw_namespace_typeerror=true` 对应入口参数最容易传错的两种方式。先看签名与默认值：本机 `expat.ParserCreate.__text_signature__` 规范化空白后同时包含 `encoding` 参数默认 `None` 与 `namespace_separator` 默认 `None` 两个关键片段，新建实例 `p` 上 `p.buffer_text` 是布尔值 `False`，`p.buffer_size` 是正整数（本机实测默认 8192），`p.ErrorCode` 初始为 `0`，并且 `expat.ExpatError` 确实是内置 `Exception` 的子类。这些属性都在解析器实例身上，说明配置开关和回调挂载走的是对象属性赋值路线，而不是给 `ParserCreate` 传一堆回调关键字参数。

参数报错两组对照非常清晰：把长度为 8 的命名空间 URI `urn:dtns` 传给 `expat.ParserCreate(None, "urn:dtns")` 第 2 个位置参数时抛 `ValueError`，异常消息里明确包含 `namespace_separator`；再传两个字符的 `"ab"` 同样抛 `ValueError`，证明限制的是分隔符长度而非 URI 格式。而把参数名写成 `namespace` 传给 `ParserCreate` 时（写成 `namespace` 加等号再加值的形式）抛 `TypeError`，消息指出 `ParserCreate` 收到非预期关键字参数 `namespace`。记住这两条报错类型，以后在异常监控里看到 `ValueError` 还是 `TypeError`，一眼就能区分是「分隔符长度超限」还是「把参数名记错了」。核心标签与事件流方面，`element_event_stream_exact=true` 验证了示例 XML 的开始标签顺序、属性字典内容与闭合标签严格按深度优先产生，且 `Parse` 返回的 `r` 满足 `type(r) is int and r == 1`，解析后 `CurrentLineNumber` 是大于等于 1 的整数、`ErrorCode` 归零。

增量流式与结束标志是第 5、第 6 行验证的重点。`chunked_3byte_equals_full=true` 把同一段 XML 按每 3 字节硬切成二十多个小块（切点落在标签名、属性名和引号中间），除最后一块外全部调用 `Parse(chunk, False)`、最后一块传 `True`，结果每一次 `Parse` 返回类型都是精确的 `int` 值 `1`，收集到的事件列表与一次性整段解析逐元素完全相等，文本拼接结果也一样，另外对空字节 `b""` 传 `False` 同样返回整数 `1`。`isfinal_false_defers_end_check=true` 则用未闭合文档 `<root><item>hi` 证明 `isfinal` 的真实职责：传 `False` 时 `Parse` 正常返回 `1` 不报错，且 `<item>` 尚未闭合所以结束标签回调还没触发（列表仍为空）；这时补喂 `</item></root>` 并传 `True` 能顺利闭合收尾，但如果直接喂空块并传 `True` 让解析器校验文档完整性，就会抛非零错误码的 `ExpatError`。所以 `isfinal` 传 `True` 是触发「文档末尾完整性校验」的开关，业务流结束标志必须准确映射到它。

文本碎片、命名空间、错误定位与外部实体各占一行铁证。`buffer_text_five_to_one=true` 显示含两个实体引用的短文本在默认 `buffer_text` 为 `False` 下 `CharacterDataHandler` 被精确调用了 5 次（依次收到 `a`、`&`、`b`、`A`、`c` 五段），开启 `buffer_text` 为 `True` 后变成 1 次收到完整的 `a&bAc`。`namespace_pipe_names_exact=true` 验证不传分隔符时收到原始带前缀名列表 `t:r`、`t:c`、`plain`，而把 `namespace_separator` 设成竖线字符（无论关键字还是第 2 位置参数）后，前两个标签名精确变成 `urn:dtns` 加分隔符加 `r` 和 `c` 的形式，不带前缀且无默认命名空间的 `plain` 保持 `plain`。`expat_error_lineno_code_fields=true` 对第 2 行标签不匹配的畸形 XML 断言：`e.lineno` 精确为 `2`，`e.code` 是非零整数，`pm.ErrorCode` 与 `e.code` 相等，`expat.ErrorString(e.code)` 返回短语 `mismatched tag`，并且在 `expat.errors.codes` 这个「错误短语到数值码」映射表里能反查回同一个数值。`external_entity_default_skipped=true` 验证默认配置下外部 SYSTEM 实体解析返回 `1` 且文件内容未被读取：周围文本 `pre` 与 `post` 照常拼成 `prepost`，单独引用外部实体时文本为空。

## 常见报错与排查对照

下表汇总了在本机 Windows Python 3.13.10 实测验证过的 `ParserCreate` 与 `Parse` 高频报错和异常现象。定位时优先看异常大类、错误短语和触发时的 `isfinal` 取值，不要把报错字符串里的临时文件路径当成固定内容写死断言。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `ValueError` 提示分隔符超长 | 把命名空间 URI 或两个以上字符传给了第 2 位置参数 `namespace_separator` | 第 2 参数改传至多 1 字符的分隔符（如竖线），命名空间 URI 本身由 XML 的 `xmlns` 声明提供 |
| `TypeError` 非预期关键字 `namespace` | 凭其他库记忆给 `ParserCreate` 传名为 `namespace` 的关键字参数 | 改用合法参数名 `namespace_separator`（或位置参数第 2 位）传入分隔符字符 |
| 文本回调只拿到零散字符碎片（非整段） | 默认 `buffer_text` 为 `False`，实体引用 `&amp;` 或数字字符引用把文本切成多段 | 开启 `buffer_text` 减少碎片，并在开始与结束标签之间用列表累积文本再 `join` |
| 流末尾未报错但标签其实未闭合完整 | 最后一块仍把 `isfinal` 传为 `False`，解析器认为后面还有数据继续缓冲 | 所有数据喂完后必须显式调用一次 `p.Parse(b"", True)` 触发文档结束完整性校验 |
| 解析失败后继续喂新文档仍抛异常 | C Expat 致命错误后解析器内部 `ErrorCode` 保持非零，实例不可复用 | 捕获 `ExpatError` 记录 `lineno` 与 `ErrorString` 后丢弃旧实例，新建 `ParserCreate` 重新解析 |
| 开启命名空间后找不到 `xmlns` 键 | 命名空间模式开启时命名空间声明被消费成展开名，不再作为普通属性放进字典 | 需要监听命名空间声明时改挂 `StartNamespaceDeclHandler` 回调获取前缀与 URI |
| 外部 SYSTEM 实体内容没有出现在正文里 | 默认未注册 `ExternalEntityRefHandler`，外部实体被跳过不展开 | 可信场景确需展开时自行挂外部实体回调并用子解析器解析，且务必白名单校验来源 |

## 命名空间展开、属性形态与外部实体回调深测

进阶脚本把视角推向生产级流式解析器真正会碰到的细节：默认命名空间与前缀属性的不同展开规则、空分隔符拼接隐患、`namespace_prefixes` 三元组与命名空间声明回调时机、`ordered_attributes` 下的属性列表形态、处理指令与 CDATA 回调、长文本在 `buffer_size` 限制下的切分、出错后的粘性错误码，以及如何通过 `ExternalEntityParserCreate` 在完全受控的自有临时文件上实现可控外部实体展开。

```python
import tempfile
from pathlib import Path
import xml.parsers.expat as expat

NS_SAMPLE = b'<t:r xmlns:t="urn:dtns"><t:c/><plain/></t:r>'


def c_prefixed_attr_and_default_ns():
    xml = b'<t:r xmlns:t="urn:dtns" t:a="1" b="2" xmlns="urn:def"><plain/></t:r>'
    p_on = expat.ParserCreate(None, '|')
    names_on, attrs_on = [], []
    p_on.StartElementHandler = lambda n, a: (names_on.append(n), attrs_on.append(dict(a)))
    r1 = p_on.Parse(xml, True)

    p_off = expat.ParserCreate()
    names_off, attrs_off = [], []
    p_off.StartElementHandler = lambda n, a: (names_off.append(n), attrs_off.append(dict(a)))
    r2 = p_off.Parse(xml, True)

    return (
        r1 == 1
        and r2 == 1
        and names_on == ['urn:dtns|r', 'urn:def|plain']
        and sorted(attrs_on[0].items()) == [('b', '2'), ('urn:dtns|a', '1')]
        and len(attrs_on[0]) == 2
        and names_off == ['t:r', 'plain']
        and attrs_off[0].get('xmlns:t') == 'urn:dtns'
        and attrs_off[0].get('t:a') == '1'
    )


def c_empty_separator_concat_names():
    p = expat.ParserCreate(None, '')
    names = []
    p.StartElementHandler = lambda n, a: names.append(n)
    rc = p.Parse(NS_SAMPLE, True)
    return rc == 1 and names == ['urn:dtnsr', 'urn:dtnsc', 'plain']


def c_namespace_prefixes_triple_names():
    p = expat.ParserCreate(None, '|')
    p.namespace_prefixes = True
    names = []
    p.StartElementHandler = lambda n, a: names.append(n)
    rc = p.Parse(b'<t:r xmlns:t="urn:dtns"><t:c/></t:r>', True)
    return rc == 1 and names == ['urn:dtns|r|t', 'urn:dtns|c|t']


def c_namespace_decl_callbacks_order():
    p = expat.ParserCreate(None, '|')
    ev = []
    p.StartNamespaceDeclHandler = lambda prefix, uri: ev.append(('start_ns', prefix, uri))
    p.EndNamespaceDeclHandler = lambda prefix: ev.append(('end_ns', prefix))
    p.StartElementHandler = lambda n, a: ev.append(('elem', n))
    rc = p.Parse(b'<t:r xmlns:t="urn:dtns"/>', True)
    expected = [('start_ns', 't', 'urn:dtns'), ('elem', 'urn:dtns|r'), ('end_ns', 't')]
    return rc == 1 and ev == expected


def c_ordered_attributes_flat_list():
    p = expat.ParserCreate()
    default_flag = p.ordered_attributes is False
    p.ordered_attributes = True
    got = []
    p.StartElementHandler = lambda n, a: got.append((n, a))
    rc = p.Parse(b'<r z="1" a="2"><c x="y"/></r>', True)
    expected = [('r', ['z', '1', 'a', '2']), ('c', ['x', 'y'])]
    return default_flag and rc == 1 and got == expected and isinstance(got[0][1], list)


def c_pi_comment_cdata_callbacks():
    p = expat.ParserCreate()
    ev = []
    p.ProcessingInstructionHandler = lambda target, data: ev.append(('pi', target, data))
    p.CommentHandler = lambda d: ev.append(('comment', d))
    p.StartCdataSectionHandler = lambda: ev.append(('cdata_start',))
    p.EndCdataSectionHandler = lambda: ev.append(('cdata_end',))
    p.CharacterDataHandler = lambda t: ev.append(('text', t))
    rc = p.Parse(b'<?xml version="1.0"?><?pi hello?><r><!--c1--><![CDATA[x<y&z]]></r>', True)
    expected = [
        ('pi', 'pi', 'hello'),
        ('comment', 'c1'),
        ('cdata_start',),
        ('text', 'x<y&z'),
        ('cdata_end',),
    ]
    return rc == 1 and ev == expected


def c_buffer_size_long_segments_and_zero_invalid():
    p = expat.ParserCreate()
    p.buffer_size = 1024
    p.buffer_text = True
    calls = []
    p.CharacterDataHandler = lambda t: calls.append(t)
    rc = p.Parse(b'<r>' + b'a' * 3000 + b'&amp;' + b'b' * 500 + b'</r>', True)
    expected_text = 'a' * 3000 + '&' + 'b' * 500
    ok_seg = (
        rc == 1
        and p.buffer_size == 1024
        and [len(c) for c in calls] == [3000, 501]
        and ''.join(calls) == expected_text
    )
    ok_zero = False
    try:
        p.buffer_size = 0
    except ValueError:
        ok_zero = True
    return ok_seg and ok_zero


def c_error_parser_reuse_and_sticky_code():
    pe = expat.ParserCreate()
    first_code = None
    try:
        pe.Parse(b'<a><b></a>', True)
        return False
    except expat.ExpatError as e:
        first_code = e.code
    ok_first = type(first_code) is int and first_code != 0 and pe.ErrorCode == first_code

    ok_second = False
    try:
        pe.Parse(b'<ok/>', True)
    except expat.ExpatError as e2:
        ok_second = type(e2) is expat.ExpatError and e2.code == first_code and pe.ErrorCode == first_code

    p_fresh = expat.ParserCreate()
    return ok_first and ok_second and p_fresh.Parse(b'<ok/>', True) == 1 and p_fresh.ErrorCode == 0


def c_utf8_multibyte_split_chunks():
    data = '<r>中文字符</r>'.encode('utf-8')
    p = expat.ParserCreate()
    names, texts, rets = [], [], []
    p.StartElementHandler = lambda n, a: names.append(n)
    p.CharacterDataHandler = lambda t: texts.append(t)
    n = len(data)
    for i in range(n):
        rets.append(p.Parse(data[i:i + 1], i == n - 1))
    return (
        n == 19
        and all(type(r) is int and r == 1 for r in rets)
        and names == ['r']
        and ''.join(texts) == '中文字符'
    )


def c_external_entity_optin_child_parser():
    with tempfile.TemporaryDirectory() as td:
        ext_file = Path(td) / 'sub.xml'
        ext_file.write_bytes(b'<sub>EXT</sub>')
        xe = ('<!DOCTYPE r [<!ENTITY ext SYSTEM "%s">]><r>pre&ext;post</r>' % ext_file.as_uri()).encode('ascii')
        px = expat.ParserCreate()
        texts = []
        args_ok = []
        px.CharacterDataHandler = lambda t: texts.append(t)

        def on_ext(context, base, systemId, publicId):
            args_ok.append(isinstance(context, str) and (base is None or isinstance(base, str)) and isinstance(systemId, str) and publicId is None)
            ep = px.ExternalEntityParserCreate(context)
            ep.CharacterDataHandler = lambda t: texts.append(t)
            ep.Parse(ext_file.read_bytes(), True)
            return 1

        px.ExternalEntityRefHandler = on_ext
        rc = px.Parse(xe, True)
        return rc == 1 and ''.join(texts) == 'preEXTpost' and args_ok == [True]


results = [
    ('prefixed_attr_and_default_ns', c_prefixed_attr_and_default_ns()),
    ('empty_separator_concat_names', c_empty_separator_concat_names()),
    ('namespace_prefixes_triple_names', c_namespace_prefixes_triple_names()),
    ('namespace_decl_callbacks_order', c_namespace_decl_callbacks_order()),
    ('ordered_attributes_flat_list', c_ordered_attributes_flat_list()),
    ('pi_comment_cdata_callbacks', c_pi_comment_cdata_callbacks()),
    ('buffer_size_long_segments_and_zero_invalid', c_buffer_size_long_segments_and_zero_invalid()),
    ('error_parser_reuse_and_sticky_code', c_error_parser_reuse_and_sticky_code()),
    ('utf8_multibyte_split_chunks', c_utf8_multibyte_split_chunks()),
    ('external_entity_optin_child_parser', c_external_entity_optin_child_parser()),
]

assert len(results) == 10
assert len(set(k for k, _ in results)) == 10
assert all(v is True for _, v in results), [k for k, v in results if v is not True]
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
prefixed_attr_and_default_ns=true
empty_separator_concat_names=true
namespace_prefixes_triple_names=true
namespace_decl_callbacks_order=true
ordered_attributes_flat_list=true
pi_comment_cdata_callbacks=true
buffer_size_long_segments_and_zero_invalid=true
error_parser_reuse_and_sticky_code=true
utf8_multibyte_split_chunks=true
external_entity_optin_child_parser=true
```

第一组结论关于命名空间展开的三个进阶开关。`prefixed_attr_and_default_ns=true` 用带前缀 `t` 指向 `urn:dtns`、同时默认命名空间为 `urn:def` 的文档实测：开启竖线分隔符后，前缀标签 `t:r` 展开为 `urn:dtns` 加竖线与 `r`，而 `<plain/>` 因为继承了默认命名空间 `urn:def`，回调名变成了 `urn:def` 加竖线与 `plain`（基础脚本里 `<plain/>` 保持原样只是因为没有默认命名空间）；属性方面 `t:a` 展开为带 `urn:dtns` 的键，无前缀属性 `b` 仍是 `b` 不继承默认命名空间，且属性字典里不再包含 `xmlns:t` 和 `xmlns`。未开分隔符时名字保留 `t:r` 原始写法，属性字典里则能看到 `xmlns:t` 对应值 `urn:dtns`。`empty_separator_concat_names=true` 验证第 2 参数传空字符串 `""` 合法但会把 URI 和本地名直接首尾拼接（例如 `urn:dtns` 直接接 `r` 变成 `urn:dtnsr`），不同 URI 与本地名组合可能撞出同一个字符串，生产环境千万别选空分隔符。`namespace_prefixes_triple_names=true` 显示在竖线分隔符基础上把 `p.namespace_prefixes` 设为 `True` 后，回调收到的是「URI、本地名、原前缀」三段式名字（例如前缀 `t` 也被拼在末尾），适合还需要保留原前缀做展示的场景。

事件时机与回调参数形态由接下来三行钉死。`namespace_decl_callbacks_order=true` 在自闭合的前缀标签上（前缀 `t` 声明为 `urn:dtns`）记录了 `[start_ns, elem, end_ns]` 的精确事件顺序：带前缀和 URI 的 `StartNamespaceDeclHandler` 在开始标签事件之前触发，而 `EndNamespaceDeclHandler` 在元素结束之后触发，所以维护命名空间前缀作用域映射时要用栈式压入与弹出。`ordered_attributes_flat_list=true` 验证默认 `p.ordered_attributes` 为 `False`，一旦设为 `True`，`StartElementHandler(name, attrs)` 收到的第 2 个参数不再是字典，而是保留源码顺序的扁平列表（示例精确为 `z`、`1`、`a`、`2` 交替排列），此时再调用 `attrs.items()` 就会报 `AttributeError`。`pi_comment_cdata_callbacks=true` 验证 `ProcessingInstructionHandler` 收到目标名 `pi` 与数据 `hello`、`CommentHandler` 收到 `c1`，并且 `<![CDATA[x<y&z]]>` 内部文本以未转义的原始字符 `x<y&z` 完整传给 `CharacterDataHandler`，前后由 `StartCdataSectionHandler` 和 `EndCdataSectionHandler` 包裹，CDATA 里的 `<` 不会被当成子标签。

缓冲区、错误状态与编码边界三项实测回答了流式代码最常见的追问。`buffer_size_long_segments_and_zero_invalid=true` 把 `p.buffer_size` 设为 `1024` 并开启 `buffer_text` 为 `True` 去解析 3000 个 `a` 加 `&amp;` 再加 500 个 `b`：最终文本拼接完全正确，但 `CharacterDataHandler` 调用了 2 次，片段长度精确为 3000 和 501——原因是内部缓冲在容量边界和实体边界处仍会刷新，证明即使开了 `buffer_text` 也不能写死「一次回调拿全一整段文本」的逻辑；另外把 `buffer_size` 设成 `0` 会抛 `ValueError`。`error_parser_reuse_and_sticky_code=true` 先让解析器在 `<a><b></a>` 上抛 `ExpatError`（错误码非零且 `pe.ErrorCode` 同步变成该值），随后再对同一个实例调用 `pe.Parse(b"<ok/>", True)`，依然抛 `ExpatError` 且错误码与第一次完全相同；而新建的解析器实例解析 `<ok/>` 返回 `1` 且 `ErrorCode` 为 `0`。`utf8_multibyte_split_chunks=true` 把 `<r>中文字符</r>` 的 19 个 UTF-8 字节逐字节（每次 1 字节）调用 `Parse`，19 次返回值全为整数 `1`，文本拼接精确等于 `中文字符`——这从实机层面证明底层 C Expat 自己在跨 `Parse` 调用保存未齐的多字节序列，业务代码只要把原始 `bytes` 原样喂入即可。

最后一行 `external_entity_optin_child_parser=true` 完整走通了「安全可控地展开外部实体」的官方机制。脚本先在系统临时目录创建一个只含 `<sub>EXT</sub>` 的自有测试文件 `sub.xml`，XML 里用 `SYSTEM` 指向它的本地 URI；默认不挂回调时该实体被跳过，而一旦显式给 `p.ExternalEntityRefHandler` 赋函数，解析器在碰到 `&ext;` 时会调用你的函数，传入四个参数 `context`、`base`、`systemId`、`publicId`（实测 `context` 是字符串、`systemId` 是字符串、本例 `publicId` 为 `None`）。回调里通过 `p.ExternalEntityParserCreate(context)` 创建子解析器（子解析器继承必要的解析状态），把受信任的外部实体字节喂给子解析器 `Parse` 并在成功后返回整数 `1`：父解析器 `Parse` 返回 `1`，字符回调最终拼出 `preEXTpost`（外部内容 `EXT` 恰好插在 `pre` 和 `post` 之间）。这也从反面解释了 XXE 风险是怎么被开发者亲手打开的：风险不在 `ParserCreate` 默认配置，而在于你自己写了按不可信 `systemId` 任意打开本地路径或网络 URL 的外部实体回调。

## 注意事项与适用边界

- `ParserCreate` 第 2 参数是命名空间分隔符字符而非命名空间 URI，至多 1 个字符，传多字符 URI 会抛 `ValueError`；建议用关键字参数 `namespace_separator` 显式传参避免位置歧义。
- 无论 `buffer_text` 开关设成什么值，`CharacterDataHandler` 都可能收到不完整的文本片段，业务层最稳的做法始终是在开始标签时建缓冲区、结束标签时拼接，而不是假设一次回调就是完整文本节点。
- 流式字节不要对每一块单独调用 `decode` 再喂给解析器：多字节 UTF-8 汉字跨块切开时先解码会抛 `UnicodeDecodeError`，直接把原始 `bytes` 交给 `Parse` 由底层状态机拼接即可。
- 默认不展开外部 SYSTEM 实体不等于可以随意处理不可信 XML：一旦自行实现 `ExternalEntityRefHandler` 去拉取本地文件或网络地址，就会重新引入文件泄露风险。

