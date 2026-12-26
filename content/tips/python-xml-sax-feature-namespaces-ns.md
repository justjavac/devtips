---
title: xml.sax 命名空间与 feature 实测：元组键与外部实体默认值
slug: python-xml-sax-feature-namespaces-ns
summary: 掌握 xml.sax 命名空间开关、元组属性键、None 语义与外部实体默认行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-22'
publishedAt: '2026-09-22'
tags:
- python
- xml-sax
- xml
- namespaces
- stdlib
---

本篇聚焦 Python 标准库 `xml.sax` 在 Python 3.13.10 默认解析器（底层 expat）上的 `feature_namespaces` 事件模型、`AttributesNSImpl` 属性查找、前缀映射时机与外部实体安全默认值，帮你在解析带命名空间的流式 XML 时避免回调不触发、属性 KeyError 和外部实体配置误判。

`xml.sax` 是推模型解析器：解析器一边读字节流一边调用你提供的 `ContentHandler` 回调，自己不在内存里建完整 DOM 树。用 `make_parser()` 拿到的实例类型是 `xml.sax.expatreader.ExpatParser`，四个常用特性的默认值在本机读回的都是整数 `0`（类型为 `int` 而不是 `bool`），包括命名空间开关 `feature_namespaces`、前缀报告开关 `feature_namespace_prefixes`、外部通用实体 `feature_external_ges` 和外部参数实体 `feature_external_pes`。`setFeature` 不帮你做布尔归一化：传 `True` 读回 `bool` 的 True，传 `1` 就读回 `int` 的 1。文档里列出的 `feature_namespace_prefixes` 更是默认解析器的硬坑——照文档写开启 True 会直接抛 `SAXNotSupportedException` 中断程序。

开关 `feature_namespaces` 直接切换两套互不混用的回调接口。关闭（默认）时只调 `startElement` 与 `endElement`，元素名是带前缀的原始字符串，命名空间声明 `xmlns` 和 `xmlns:p` 直接作为普通属性出现在 `attrs` 里，同时 `startPrefixMapping` 和 `endPrefixMapping` 一次也不会调用。开启后改调 `startElementNS` 与 `endElementNS`，原来的非 NS 回调完全不再触发，`xmlns` 声明从 `attrs` 里移除并改由前缀映射回调报告，且 `startElementNS` 收到的 `qname` 参数全是 `None`——因为 `qname` 的填充受 `feature_namespace_prefixes` 控制，而 expat 不支持打开它。

属性容器的变化是第二个高频报错源。开启命名空间后 `attrs` 是 `AttributesNSImpl`，键是 `(uri, local)` 二元元组，未加前缀的属性其 URI 元素是 `None` 而不是默认命名空间 URI，直接用字符串键查会抛 `KeyError`。不过类内部仍保留了按限定名查询的辅助方法（如 `getValueByQName`），这些方法的参数与异常边界值得逐一实测。最后还要分清「不抛异常」和「实体已展开」：默认关闭外部通用实体时，引用外部 SYSTEM 实体的文档会正常解析完成，但对应文件内容被静默跳过，连 `characters` 回调都不会触发。

## 操作与核心参数

这段代码验证三项核心事实：开启 `feature_namespaces` 后改走 `startElementNS`，元素名是 `(uri, local)` 元组且 `qname` 为 `None`，属性键是元组使字符串查找失败；`feature_namespace_prefixes` 无法开启；外部实体默认静默跳过而开启后读取内容。

```python
import io
import pathlib
import tempfile
import xml.sax
import xml.sax.handler as sax_h
xml_text = '<root xmlns="urn:def" xmlns:p="urn:p" plain="v1" p:pa="v2"><child xmlns="">x</child></root>'

class H(sax_h.ContentHandler):
    def __init__(self):
        super().__init__()
        self.names, self.qnames, self.keys, self.prefixes = [], [], None, []
    def startPrefixMapping(self, prefix, uri):
        self.prefixes.append((prefix, uri))
    def startElementNS(self, name, qname, attrs):
        self.names.append(name)
        self.qnames.append(qname)
        if self.keys is None:
            self.keys = sorted(str(k) for k in attrs.keys())
            print('root_str_plain_in_attrs:', 'plain' in attrs)
            print('root_tuple_and_qname_lookup:', attrs[(None, 'plain')], attrs.getValueByQName('p:pa'))

p = xml.sax.make_parser()
print('default_ns_feature:', repr(p.getFeature(sax_h.feature_namespaces)))
p.setFeature(sax_h.feature_namespaces, True)
h = H()
p.setContentHandler(h)
p.parse(io.StringIO(xml_text))
print('startElementNS_names:', h.names)
print('qname_all_none:', all(q is None for q in h.qnames))
print('root_attr_keys_tuples:', h.keys)
print('prefix_mapping_pushes:', h.prefixes)
try:
    p.setFeature(sax_h.feature_namespace_prefixes, True)
except xml.sax.SAXNotSupportedException as e:
    print('prefixes_feature_err:', type(e).__name__, str(e))
with tempfile.TemporaryDirectory() as td:
    secret = pathlib.Path(td) / 'secret.txt'
    secret.write_text('SECRET_MARK_123', encoding='ascii')
    xml_doc = '<!DOCTYPE r [<!ENTITY ext SYSTEM "' + secret.as_uri() + '">]><r>&ext;</r>'
    for flag in (None, True):
        got = []
        hd = sax_h.ContentHandler()
        hd.characters = lambda s: got.append(s)
        px = xml.sax.make_parser()
        px.setContentHandler(hd)
        if flag is not None:
            px.setFeature(sax_h.feature_external_ges, flag)
        px.parse(io.StringIO(xml_doc))
        label = 'default_external_chars' if flag is None else 'enabled_external_chars'
        print(label + ':', got)
```

| 本机 expat 实测行为与边界 | 默认值与 SAX 规范角色 | 本机 expat 实测行为与边界 |
|---|---|---|
| `feature_namespaces` 命名空间开关 | 默认读回整数 `0`；控制调用非 NS 回调还是 NS 回调接口 | 默认走 `startElement`；设为 True 后只走 `startElementNS`，两套回调互斥不会同时触发 |
| `feature_namespace_prefixes` 前缀开关 | 默认 `0`，规范中控制 NS 回调的 `qname` 是否填充 | 传 True 或 1 抛 `SAXNotSupportedException`；传 False 可设置，`qname` 参数始终为 `None` |
| `feature_external_ges` 外部通用实体 | 默认 `0`，控制是否读取展开外部通用实体 | 默认不展开且静默跳过引用（零文本回调、解析不报错）；显式设 True 后读取本地文件内容 |
| `feature_external_pes` 外部参数实体 | 默认 `0`，控制外部参数实体的读取与展开 | 传 True 抛 `SAXNotSupportedException` 提示不支持外部参数实体；读回保持 `0` |
| `getFeature` 与 `setFeature` 类型规则 | 用于查询与设置特性 URI；`setFeature` 成功返回 `None` | 读回值保留传入时的原始类型（传 1 得整型 1，传 True 得布尔值）；未知 URI 抛 `SAXNotRecognizedException` |
| NS 开关对应的 `attrs` 容器类型 | 关闭命名空间为 `AttributesImpl`；开启后为 `AttributesNSImpl` | 前者键为字符串且含 `xmlns`；后者键为 `(uri, local)` 元组、不含 `xmlns`，`len` 只算普通属性 |
| `startPrefixMapping` 与 `endPrefixMapping` | 报告命名空间声明的作用域起止，仅开启命名空间特性时回调 | 开始声明在元素开始前回调（默认前缀参数为 `None`），撤销默认映射时 URI 参数为 `None` |
| `characters(content)` 文本回调 | 报告元素内文本片段，规范不保证一次回调给全整段文本 | 遇内部实体边界或增量 `feed` 切块会拆成多次回调；业务侧必须累积拼接，不能直接覆盖保存 |

## 按命名空间路由解析多来源业务配置 XML

假设你在写数据集成网关，流式接收两个业务线的 XML 配置：两边都用 `root` 和 `child` 同名标签，靠命名空间 URI（如 `urn:team-a` 与 `urn:team-b`）区分语义，局部片段又把 `xmlns` 置空切回无命名空间。若按默认模式解析，你只能在 `startElement` 里手工维护前缀映射表分辨前缀，还容易误处理 `xmlns` 属性。

开启 `feature_namespaces` 后，路由逻辑直接判断 `startElementNS` 的 `name` 元组：先比 URI 区分业务线，再比本地名分发函数，遇到无命名空间分支时首项是 `None` 而非空串。读属性统一用 `(None, 名称)` 查普通属性、用 `(URI, 名称)` 查带前缀属性。配置来自不可信上传方时保持 `feature_external_ges` 默认关闭即可阻止读取外部实体文件，但默认是静默丢弃实体而非报错——若要求见到外部实体声明就拒绝整份文件，应在处理器里主动抛异常终止解析。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import io
import xml.sax
import xml.sax.handler as sax_h
import xml.sax.xmlreader as sax_r

results = []

XML_SAMPLE = (
    '<root xmlns="urn:def" xmlns:p="urn:p" plain="v1" p:pa="v2">'
    '<p:child id="c1">text1</p:child><child xmlns="">def_ns_child</child></root>'
)


def record(name, fn):
    ok = False
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


class DualHandler(sax_h.ContentHandler):
    def __init__(self):
        super().__init__()
        self.calls = []
        self.counts = {'start': 0, 'end': 0, 'startNS': 0, 'endNS': 0, 'p+': 0, 'p-': 0, 'doc+': 0, 'doc-': 0}
        self.start_names = []
        self.qnames = []
        self.attrs_seen = []
        self.chars = []

    def startDocument(self):
        self.counts['doc+'] += 1
        self.calls.append('doc+')

    def endDocument(self):
        self.counts['doc-'] += 1
        self.calls.append('doc-')

    def startPrefixMapping(self, prefix, uri):
        self.counts['p+'] += 1
        self.calls.append(('p+', prefix, uri))

    def endPrefixMapping(self, prefix):
        self.counts['p-'] += 1
        self.calls.append(('p-', prefix))

    def startElement(self, name, attrs):
        self.counts['start'] += 1
        self.start_names.append(name)
        self.attrs_seen.append(attrs)
        self.calls.append(('start', name))

    def endElement(self, name):
        self.counts['end'] += 1
        self.calls.append(('end', name))

    def startElementNS(self, name, qname, attrs):
        self.counts['startNS'] += 1
        self.start_names.append(name)
        self.qnames.append(qname)
        self.attrs_seen.append(attrs)
        self.calls.append(('startNS', name))

    def endElementNS(self, name, qname):
        self.counts['endNS'] += 1
        self.qnames.append(qname)
        self.calls.append(('endNS', name))

    def characters(self, content):
        self.chars.append(content)


def run_ns0(text):
    p = xml.sax.make_parser()
    hd = DualHandler()
    p.setContentHandler(hd)
    p.parse(io.StringIO(text))
    return p, hd


def run_ns1(text):
    p = xml.sax.make_parser()
    p.setFeature(sax_h.feature_namespaces, True)
    hd = DualHandler()
    p.setContentHandler(hd)
    p.parse(io.StringIO(text))
    return p, hd


def k_default_features_are_int_zero():
    p = xml.sax.make_parser()
    cls_name = type(p).__module__ + '.' + type(p).__name__
    if cls_name != 'xml.sax.expatreader.ExpatParser':
        return False
    if not isinstance(p, sax_r.XMLReader):
        return False
    for feat in (sax_h.feature_namespaces, sax_h.feature_namespace_prefixes, sax_h.feature_external_ges, sax_h.feature_external_pes):
        v = p.getFeature(feat)
        if type(v) is not int or v != 0 or v is False or bool(v) is not False:
            return False
    return True


def k_set_feature_type_passthrough_and_none_ret():
    p = xml.sax.make_parser()
    if p.setFeature(sax_h.feature_namespaces, True) is not None:
        return False
    v1 = p.getFeature(sax_h.feature_namespaces)
    if v1 is not True or type(v1) is not bool:
        return False
    p.setFeature(sax_h.feature_namespaces, False)
    if p.getFeature(sax_h.feature_namespaces) is not False:
        return False
    p.setFeature(sax_h.feature_namespaces, 1)
    v2 = p.getFeature(sax_h.feature_namespaces)
    if type(v2) is not int or v2 != 1:
        return False
    p.setFeature(sax_h.feature_namespaces, 0)
    v3 = p.getFeature(sax_h.feature_namespaces)
    if type(v3) is not int or v3 != 0:
        return False
    p.setFeature(sax_h.feature_external_ges, True)
    ok_ges = p.getFeature(sax_h.feature_external_ges) is True
    p.setFeature(sax_h.feature_external_ges, False)
    return ok_ges and p.getFeature(sax_h.feature_external_ges) is False


def k_unsupported_prefix_and_ext_pes_features():
    p = xml.sax.make_parser()
    try:
        p.setFeature(sax_h.feature_namespace_prefixes, True)
        return False
    except xml.sax.SAXNotSupportedException as e:
        if str(e) != 'expat does not report namespace prefixes' or not isinstance(e, xml.sax.SAXException):
            return False
    if p.getFeature(sax_h.feature_namespace_prefixes) != 0:
        return False
    try:
        p.setFeature(sax_h.feature_namespace_prefixes, 1)
        return False
    except xml.sax.SAXNotSupportedException:
        pass
    p.setFeature(sax_h.feature_namespace_prefixes, False)
    if p.getFeature(sax_h.feature_namespace_prefixes) != 0:
        return False
    try:
        p.setFeature(sax_h.feature_external_pes, True)
        return False
    except xml.sax.SAXNotSupportedException as e:
        if str(e) != 'expat does not read external parameter entities':
            return False
    p.setFeature(sax_h.feature_external_pes, False)
    return p.getFeature(sax_h.feature_external_pes) == 0


def k_unknown_feature_and_property_errors():
    p = xml.sax.make_parser()
    bogus_f = 'http://example.com/bogus-feat'
    bogus_p = 'http://example.com/bogus-prop'
    for op in ('get', 'set'):
        try:
            if op == 'get':
                p.getFeature(bogus_f)
            else:
                p.setFeature(bogus_f, True)
            return False
        except xml.sax.SAXNotRecognizedException as e:
            if str(e) != "Feature 'http://example.com/bogus-feat' not recognized" or not isinstance(e, xml.sax.SAXException):
                return False
    try:
        p.getProperty(bogus_p)
        return False
    except xml.sax.SAXNotRecognizedException as e:
        if str(e) != "Property 'http://example.com/bogus-prop' not recognized":
            return False
    return p.getProperty(sax_h.property_lexical_handler) is None


def k_ns_false_callbacks_and_xmlns_in_attrs():
    p, hd = run_ns0(XML_SAMPLE)
    if hd.counts != {'start': 3, 'end': 3, 'startNS': 0, 'endNS': 0, 'p+': 0, 'p-': 0, 'doc+': 1, 'doc-': 1}:
        return False
    if hd.start_names != ['root', 'p:child', 'child']:
        return False
    if hd.calls[0] != 'doc+' or hd.calls[len(hd.calls) - 1] != 'doc-':
        return False
    root_attrs = hd.attrs_seen[0]
    if type(root_attrs) is not sax_r.AttributesImpl or type(root_attrs).__name__ != 'AttributesImpl':
        return False
    if len(root_attrs) != 4 or len(root_attrs.getNames()) != 4:
        return False
    if set(root_attrs.getNames()) != {'xmlns', 'xmlns:p', 'plain', 'p:pa'}:
        return False
    return (
        root_attrs['xmlns'] == 'urn:def'
        and root_attrs['xmlns:p'] == 'urn:p'
        and root_attrs['p:pa'] == 'v2'
        and root_attrs['plain'] == 'v1'
        and root_attrs.getValueByQName('p:pa') == 'v2'
        and hd.chars == ['text1', 'def_ns_child']
    )


def k_ns_false_xmlns_empty_str_and_scope_locality():
    xml_text = (
        '<root xmlns="urn:def" xmlns:p="urn:p" plain="v1" p:pa="v2">'
        '<p:child id="c1">text1</p:child><child xmlns="">def_ns_child</child></root>'
    )
    p, hd = run_ns0(xml_text)
    child_p_attrs = hd.attrs_seen[1]
    reset_child_attrs = hd.attrs_seen[2]
    return (
        hd.start_names[1] == 'p:child'
        and set(child_p_attrs.getNames()) == {'id'}
        and 'xmlns' not in child_p_attrs
        and 'xmlns:p' not in child_p_attrs
        and child_p_attrs.get('xmlns', 'MISSING') == 'MISSING'
        and set(reset_child_attrs.getNames()) == {'xmlns'}
        and reset_child_attrs['xmlns'] == ''
        and reset_child_attrs['xmlns'] is not None
        and hd.attrs_seen[0].get('pa') is None
        and 'pa' not in hd.attrs_seen[0]
    )


def k_ns_true_callbacks_tuple_name_and_qname_none():
    p, hd = run_ns1(XML_SAMPLE)
    if hd.counts != {'start': 0, 'end': 0, 'startNS': 3, 'endNS': 3, 'p+': 3, 'p-': 3, 'doc+': 1, 'doc-': 1}:
        return False
    if len(hd.qnames) != 6 or not all(q is None for q in hd.qnames):
        return False
    return (
        hd.start_names == [('urn:def', 'root'), ('urn:p', 'child'), (None, 'child')]
        and all(isinstance(n, tuple) and len(n) == 2 for n in hd.start_names)
        and hd.start_names[2][0] is None
        and hd.chars == ['text1', 'def_ns_child']
    )


def k_ns_true_attrs_tuple_keys_and_keyerror():
    p, hd = run_ns1(XML_SAMPLE)
    attrs = hd.attrs_seen[0]
    if type(attrs) is not sax_r.AttributesNSImpl or type(attrs).__name__ != 'AttributesNSImpl':
        return False
    if len(attrs) != 2 or attrs.getLength() != 2:
        return False
    if set(attrs.keys()) != {(None, 'plain'), ('urn:p', 'pa')}:
        return False
    if list(attrs.getNames()) != list(attrs.keys()) or not all(isinstance(k, tuple) and len(k) == 2 for k in attrs.getNames()):
        return False
    if 'plain' in attrs or 'p:pa' in attrs or 'xmlns' in attrs or 'xmlns:p' in attrs:
        return False
    if attrs.get('plain', 'FALLBACK') != 'FALLBACK' or attrs.get('plain') is not None:
        return False
    try:
        _ = attrs['plain']
        return False
    except KeyError as e:
        if e.args != ('plain',):
            return False
    return (
        (None, 'plain') in attrs
        and attrs[(None, 'plain')] == 'v1'
        and ('urn:p', 'pa') in attrs
        and attrs.getValue((None, 'plain')) == 'v1'
        and hd.attrs_seen[1].get((None, 'id')) == 'c1'
    )


def k_qname_helper_methods_and_error_contract():
    p, hd = run_ns1(XML_SAMPLE)
    attrs = hd.attrs_seen[0]
    if set(attrs.getQNames()) != {'plain', 'p:pa'} or len(attrs.getQNames()) != 2:
        return False
    if attrs.getValueByQName('plain') != 'v1' or attrs.getValueByQName('p:pa') != 'v2':
        return False
    if attrs.getNameByQName('p:pa') != ('urn:p', 'pa'):
        return False
    if attrs.getQNameByName((None, 'plain')) != 'plain' or attrs.getQNameByName(('urn:p', 'pa')) != 'p:pa':
        return False
    if hasattr(attrs, 'getAttributeNS'):
        return False
    errs = []
    for fn, expected_args in (
        (lambda: attrs.getValueByQName('missing'), ('missing',)),
        (lambda: attrs.getValueByQName((None, 'plain')), ((None, 'plain'),)),
        (lambda: attrs.getQNameByName('plain'), ('plain',)),
        (lambda: attrs.getQNameByName(('urn:p', 'missing')), (('urn:p', 'missing'),)),
    ):
        try:
            fn()
            errs.append('NO_ERR')
        except KeyError as e:
            errs.append(e.args == expected_args)
        except Exception:
            errs.append('WRONG_EXC')
    return all(x is True for x in errs)


def k_prefix_mapping_order_and_none_semantics():
    calls = []

    class PH(sax_h.ContentHandler):
        def startDocument(self):
            calls.append(('doc+',))

        def endDocument(self):
            calls.append(('doc-',))

        def startPrefixMapping(self, prefix, uri):
            calls.append(('p+', prefix, uri))

        def endPrefixMapping(self, prefix):
            calls.append(('p-', prefix))

        def startElementNS(self, name, qname, attrs):
            calls.append(('sNS', name))

        def endElementNS(self, name, qname):
            calls.append(('eNS', name))

    xml_text = XML_SAMPLE
    p = xml.sax.make_parser()
    p.setFeature(sax_h.feature_namespaces, True)
    p.setContentHandler(PH())
    p.parse(io.StringIO(xml_text))
    expected = [
        ('doc+',),
        ('p+', None, 'urn:def'),
        ('p+', 'p', 'urn:p'),
        ('sNS', ('urn:def', 'root')),
        ('sNS', ('urn:p', 'child')),
        ('eNS', ('urn:p', 'child')),
        ('p+', None, None),
        ('sNS', (None, 'child')),
        ('eNS', (None, 'child')),
        ('p-', None),
        ('eNS', ('urn:def', 'root')),
        ('p-', 'p'),
        ('p-', None),
        ('doc-',),
    ]
    if calls != expected:
        return False
    p_plus = [c for c in calls if c[0] == 'p+']
    p_minus = [c for c in calls if c[0] == 'p-']
    return len(p_plus) == len(p_minus) == 3


record('default_features_int_zero_ok', k_default_features_are_int_zero)
record('set_feature_type_passthrough_ok', k_set_feature_type_passthrough_and_none_ret)
record('unsupported_prefix_ext_pes_features_ok', k_unsupported_prefix_and_ext_pes_features)
record('unknown_feature_property_errors_ok', k_unknown_feature_and_property_errors)
record('ns_false_callbacks_xmlns_attrs_ok', k_ns_false_callbacks_and_xmlns_in_attrs)
record('ns_false_xmlns_empty_str_scope_ok', k_ns_false_xmlns_empty_str_and_scope_locality)
record('ns_true_tuple_name_qname_none_ok', k_ns_true_callbacks_tuple_name_and_qname_none)
record('ns_true_tuple_attr_keys_ok', k_ns_true_attrs_tuple_keys_and_keyerror)
record('qname_helper_methods_keys_ok', k_qname_helper_methods_and_error_contract)
record('prefix_mapping_order_none_ok', k_prefix_mapping_order_and_none_semantics)

all_ok = len(results) == 10 and all(v is True for _, v in results)
if not all_ok:
    import os
    import sys
    if os.environ.get('SANDBOX_DEBUG') == '1':
        for k, v in results:
            if v is not True:
                print('FAILED_KEY=' + k, file=sys.stderr)
    raise SystemExit(1)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_features_int_zero_ok=true
set_feature_type_passthrough_ok=true
unsupported_prefix_ext_pes_features_ok=true
unknown_feature_property_errors_ok=true
ns_false_callbacks_xmlns_attrs_ok=true
ns_false_xmlns_empty_str_scope_ok=true
ns_true_tuple_name_qname_none_ok=true
ns_true_tuple_attr_keys_ok=true
qname_helper_methods_keys_ok=true
prefix_mapping_order_none_ok=true
```

![xml.sax 命名空间与 feature 实测：元组键与外部实体默认值 终端实测输出截图](/images/python-xml-sax-feature-namespaces-ns-output.png)

先看默认特性与读写异常四项结果。`default_features_int_zero_ok=true` 确认解析器类全名是 `xml.sax.expatreader.ExpatParser`，四个特性默认读回值都严格满足类型为 `int` 且值为 0（连 `v is False` 都不成立，因为 Python 里整数 0 与布尔 False 不是同一对象），只是布尔语义上为假。`set_feature_type_passthrough_ok=true` 验证 `setFeature` 原样存储传入对象：True 读回布尔 True，False 读回布尔 False，传整数 1 读回整型的 1，成功调用返回 `None`；所以写断言时推荐用 `bool` 转换判断或在设置时统一传布尔值再断言。`unsupported_prefix_ext_pes_features_ok=true` 抓出两个文档列出但默认解析器拒绝开启的特性：`feature_namespace_prefixes` 传 True 或真值 1 会抛 `SAXNotSupportedException`（消息精确为 expat does not report namespace prefixes，且是 `xml.sax.SAXException` 子类），失败后读回仍是 0，传 False 则允许；`feature_external_pes` 传 True 也抛 `SAXNotSupportedException`（消息为 expat does not read external parameter entities）。`unknown_feature_property_errors_ok=true` 核对未知特性 URI 在 `getFeature` 和 `setFeature` 下都抛 `SAXNotRecognizedException`（消息形如 Feature 加 URI 再加 not recognized），未知属性 URI 在 `getProperty` 下抛 Property 加 URI 加 not recognized，而内置 `property_lexical_handler` 属性默认值为 `None`。

`ns_false_callbacks_xmlns_attrs_ok=true` 与 `ns_false_xmlns_empty_str_scope_ok=true` 完整刻画了默认命名空间关闭模型。在同时实现了两套元素回调、两套前缀回调的处理器上跑默认解析：非 NS 的 `startElement`、`endElement` 各调用 3 次，`startElementNS`、`endElementNS`、`startPrefixMapping`、`endPrefixMapping` 的调用次数全是 0——默认模式下连前缀映射回调都不触发，命名空间信息只能从 `xmlns` 属性里读。传给 `startElement` 的名字是原始限定名字符串列表（root、`p:child`、child，前缀不会被替你解析成 URI）；根元素的 `attrs` 是 `AttributesImpl`，长度为 4 且键集合包含 `xmlns`、`xmlns:p`、`plain`、`p:pa` 全部四个，值分别为命名空间 URI 或属性原文，`getValueByQName` 在这个容器上同样可用。另一个容易误判的细节是属性作用域的局部性：子元素 `<p:child>` 的 `attrs` 里只有 `id` 一个键，`xmlns` 与 `xmlns:p` 不会继承重复出现在后代属性字典里；而把 `xmlns` 显式置空的子元素其 `attrs` 里 `xmlns` 的值是空字符串而非 `None`，带前缀属性只能用完整 `p:pa` 查，单查本地名 `pa` 得到 None。

接下来三项转向开启 `feature_namespaces` 后的事件与容器契约。`ns_true_tuple_name_qname_none_ok=true` 验证回调严格改走 `startElementNS` 与 `endElementNS`（各 3 次），非 NS 回调计数为 0，开始与结束回调拿到的 `qname` 参数共 6 个值全部是 `None`。元素名是长度为 2 的元组：根为 `('urn:def', 'root')`，带前缀子元素为 `('urn:p', 'child')`（第二项是纯本地名，不含前缀），把默认 `xmlns` 置空的子元素则为 `(None, 'child')`（第一项用 `None` 表示无命名空间，与关闭模式下 `xmlns` 属性值为空串形成鲜明对照），文本回调按顺序收到两段正文。`ns_true_tuple_attr_keys_ok=true` 展示最容易引发线上 `KeyError` 的容器差异：根元素源码里明明写了含两个 `xmlns` 在内的 4 个属性，`attrs` 类型变为 `AttributesNSImpl` 后长度只有 2，因为命名空间声明被剥离到前缀映射回调里了；剩余两个键是 `(None, 'plain')` 与 `('urn:p', 'pa')`——注意无前缀属性 `plain` 的 URI 项是 `None` 而不是继承默认命名空间，这是 XML 规范「默认命名空间不作用于无前缀属性」的直接体现。`getNames()` 返回元组键列表；用字符串 `"plain"` 做包含判断返回 False，`get` 返回 None，直接下标访问抛 `KeyError`（参数精确为 `'plain'`）；必须改用元组键访问，或调用单参数的 `getValue` 传元组。子元素上的普通属性 `id` 同样以 `(None, 'id')` 取得值 `c1`。

最后两项把限定名辅助方法与作用域回调时机闭环。`qname_helper_methods_keys_ok=true` 解释看似矛盾但真实好用的现象：虽然回调 `qname` 参数是 None、属性键是元组，`AttributesNSImpl` 内部仍保存限定名映射表，所以 `getQNames()` 能给出 `plain` 和 `p:pa`（共 2 个），`getValueByQName` 传 `plain` 或 `p:pa` 都能正确返回属性值，`getNameByQName` 传 `p:pa` 返回对应元组，反向 `getQNameByName` 传元组也能拿到限定名。但参数类型不能传反：给 ByQName 方法传元组会抛 `KeyError`，给 `getQNameByName` 传字符串也抛 `KeyError`；查不存在的限定名同样抛 `KeyError` 而不是返回 None；该类还没有 Java 风格的 `getAttributeNS` 方法（`hasattr` 为 False）。`prefix_mapping_order_none_ok=true` 把精确事件顺序完整断言：文档开头先触发默认映射（前缀参数 `None` 对应 `urn:def`）和 `p` 对应 `urn:p` 两次压入，然后才进根 `startElementNS`；子元素撤销默认命名空间时在其元素回调之前触发前缀参数与 URI 参数都为 `None` 的压入，子元素结束回调一结束立刻弹出该作用域的 `None`（早于根元素结束），最后根元素结束后按后进先出顺序先弹出 `p` 再弹出默认 `None`，以 `endDocument` 收尾，三次压入与三次弹出严格配对。

## 常见报错与排查对照

下表整理 `xml.sax` 在默认 expat 解析器下常见的特性设置异常、属性查找 KeyError 与实体解析误用现象，便于按报错文本和返回值类型快速排查。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| SAXNotSupportedException: 不支持 namespace prefixes | 照文档给 `feature_namespace_prefixes` 设置 True 或非零整数，默认 expat 解析器拒绝开启 | 不要开启前缀报告特性，改用元素元组参数与属性容器的方法读取命名空间信息 |
| SAXNotSupportedException: 不读 external parameter entities | 尝试把 `feature_external_pes` 设为 True，默认解析器拒绝读取外部参数实体 | 保持该特性为默认 False；注意打开外部通用实体开关同样不会放开参数实体限制 |
| SAXNotRecognizedException: Feature 或 Property 未识别 | 传给 `getFeature`、`setFeature` 或 `getProperty` 的 URI 拼写错误或解析器不支持 | 使用 `xml.sax.handler` 内置的 `feature_` 或 `property_` 常量，先核对特性 URI 字符串 |
| KeyError: 字符串键查不到已有属性 | 在开启命名空间后仍用字符串键查 `AttributesNSImpl`，而它的键是元组 | 无前缀属性改用 `(None, 名称)` 元组查询；带前缀属性用对应 URI 加本地名元组 |
| 实现了 `startElement` 却从未收到回调 | 解析器开启命名空间特性后只派发 `startElementNS`，不再调用旧元素接口 | 核对解析器特性开关状态；处理器按模式实现对应接口或两套接口同时实现 |
| 混淆空串属性值与 `None` 命名空间 URI | 把关闭模式下 `xmlns` 属性的空串值与开启模式下元组首项的 `None` 混为一谈 | 记住属性值里撤销默认命名空间是空字符串，而元素名元组与撤销映射回调给的是 `None` |
| 外部实体内容没读到却没有任何报错 | `feature_external_ges` 默认关闭，解析器对外部 SYSTEM 实体静默跳过而不打开文件 | 不要靠是否报错判断实体是否读取；检查收集文本，或确保默认关闭保持安全边界 |
| `getValueByQName` 参数传错或查不到抛错 | 给 ByQName 方法传了元组键，或以为查不到时会像 `.get` 方法一样返回 None | ByQName 系列只传限定名字符串并捕获 `KeyError`；按元组查时用 `attrs.get(元组键)` |

## 字符缓冲、异常中止边界与实体实验

进阶脚本在临时目录内用纯本地文件完成更深入的事件流实验：`characters` 在内部实体与增量 `feed` 切块下的拆分行为、`SAXParseException` 的行列位置属性、自定义异常中止时哪些收尾回调不会再触发、`AttributesNSImpl` 手工构造单测技巧，以及外部通用实体与外部 DTD 子集在不同 `feature_external_ges` 开关下的真实读取表现。

```python
import io
import pathlib
import tempfile
import xml.sax
import xml.sax.handler as sax_h
import xml.sax.xmlreader as sax_r

results = []


def record(name, fn):
    ok = False
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((name, ok))


class StopParse(Exception):
    pass


def k_manual_attributes_classes_and_copy():
    attrs = sax_r.AttributesNSImpl(
        {(None, 'plain'): 'v1', ('urn:p', 'pa'): 'v2'},
        {(None, 'plain'): 'plain', ('urn:p', 'pa'): 'p:pa'},
    )
    if 'plain' in attrs or (None, 'plain') not in attrs:
        return False
    if attrs.getValueByQName('p:pa') != 'v2' or attrs.getQNameByName(('urn:p', 'pa')) != 'p:pa':
        return False
    if set(attrs.getQNames()) != {'plain', 'p:pa'}:
        return False
    c = attrs.copy()
    if type(c).__name__ != 'AttributesNSImpl' or c[(None, 'plain')] != 'v1' or len(c) != 2:
        return False
    if dict(attrs) != {(None, 'plain'): 'v1', ('urn:p', 'pa'): 'v2'}:
        return False
    if sorted(attrs.values()) != ['v1', 'v2'] or len(list(attrs.items())) != 2:
        return False
    try:
        _ = attrs[('urn:p', 'missing')]
        return False
    except KeyError as e:
        if e.args != (('urn:p', 'missing'),):
            return False
    plain_attrs = sax_r.AttributesImpl({'plain': 'v1'})
    return type(plain_attrs.copy()).__name__ == 'AttributesImpl' and plain_attrs.getValueByQName('plain') == 'v1'


def k_characters_chunking_entity_and_naive_overwrite():
    xml_ent_text = '<!DOCTYPE r [<!ENTITY inner "INLINE_VAL">]><r>a&inner;b</r>'
    chunks_a = []
    chunks_b = []
    hd_a = sax_h.ContentHandler()
    hd_a.characters = lambda s: chunks_a.append(s)
    hd_b = sax_h.ContentHandler()
    hd_b.characters = lambda s: chunks_b.append(s)
    xml.sax.parse(io.StringIO(xml_ent_text), hd_a)
    xml.sax.parseString(xml_ent_text, hd_b)
    if chunks_a != ['a', 'INLINE_VAL', 'b'] or chunks_b != ['a', 'INLINE_VAL', 'b']:
        return False
    naive_overwrite_value = 'init'
    for piece in chunks_a:
        naive_overwrite_value = piece
    return (
        naive_overwrite_value == 'b'
        and ''.join(chunks_a) == 'aINLINE_VALb'
        and len(chunks_a) == 3
    )


def k_incremental_feed_boundaries_and_multi_entity():
    chunks_inc = []
    hd_inc = sax_h.ContentHandler()
    hd_inc.characters = lambda s: chunks_inc.append(s)
    p_inc = xml.sax.make_parser()
    p_inc.setContentHandler(hd_inc)
    for piece in ('<r>hel', 'lo ', 'world</r>'):
        p_inc.feed(piece)
    p_inc.close()
    if chunks_inc != ['hel', 'lo ', 'world'] or ''.join(chunks_inc) != 'hello world':
        return False

    tag_events = []
    chunks_tag = []
    hd_tag = sax_h.ContentHandler()
    hd_tag.startElement = lambda n, a: tag_events.append('s:' + n)
    hd_tag.endElement = lambda n: tag_events.append('e:' + n)
    hd_tag.characters = lambda s: chunks_tag.append(s)
    p_tag = xml.sax.make_parser()
    p_tag.setContentHandler(hd_tag)
    for piece in ('<ro', 'ot><a>hi', '</a></ro', 'ot>'):
        p_tag.feed(piece)
    p_tag.close()
    if tag_events != ['s:root', 's:a', 'e:a', 'e:root'] or ''.join(chunks_tag) != 'hi':
        return False

    multi_chunks = []
    hd_m = sax_h.ContentHandler()
    hd_m.characters = lambda s: multi_chunks.append(s)
    xml.sax.parseString('<!DOCTYPE r [<!ENTITY inner "INLINE_VAL">]><r>x&inner;y&inner;z</r>', hd_m)
    return multi_chunks == ['x', 'INLINE_VAL', 'y', 'INLINE_VAL', 'z'] and ''.join(multi_chunks) == 'xINLINE_VALyINLINE_VALz'


def k_sax_parse_exception_positions_and_hierarchy():
    if not issubclass(xml.sax.SAXParseException, xml.sax.SAXException):
        return False
    try:
        xml.sax.parseString('<r><a></r>', sax_h.ContentHandler())
        return False
    except xml.sax.SAXParseException as e:
        if e.getLineNumber() != 1 or e.getColumnNumber() != 8 or e.getMessage() != 'mismatched tag':
            return False
        if str(e) != '<unknown>:1:8: mismatched tag' or not isinstance(e, xml.sax.SAXException):
            return False
    try:
        xml.sax.parse(io.StringIO('<r>\n  <a>\n</r>'), sax_h.ContentHandler())
        return False
    except xml.sax.SAXParseException as e2:
        if e2.getLineNumber() != 3 or e2.getColumnNumber() != 2 or e2.getMessage() != 'mismatched tag':
            return False
    p = xml.sax.make_parser()
    p.setFeature(sax_h.feature_namespaces, True)
    p.setContentHandler(sax_h.ContentHandler())
    try:
        p.parse(io.StringIO('<r><a></r>'))
        return False
    except xml.sax.SAXParseException as e3:
        return e3.getLineNumber() == 1 and e3.getMessage() == 'mismatched tag'


def k_custom_abort_ns0_skips_end_events():
    ev = []

    class H(sax_h.ContentHandler):
        def startDocument(self):
            ev.append('doc+')

        def endDocument(self):
            ev.append('doc-')

        def startElement(self, name, attrs):
            ev.append('s:' + name)
            if name == 'b':
                raise StopParse('stop_at_b')

        def endElement(self, name):
            ev.append('e:' + name)

    hd = H()
    try:
        xml.sax.parseString('<r><a/><b/><c/></r>', hd)
        return False
    except StopParse as e:
        if type(e) is not StopParse or e.args != ('stop_at_b',):
            return False
    return ev == ['doc+', 's:r', 's:a', 'e:a', 's:b'] and 'doc-' not in ev


def k_custom_abort_ns1_unbalanced_prefix_callbacks():
    ev = []

    class H(sax_h.ContentHandler):
        def startDocument(self):
            ev.append('doc+')

        def endDocument(self):
            ev.append('doc-')

        def startPrefixMapping(self, prefix, uri):
            ev.append(('p+', prefix, uri))

        def endPrefixMapping(self, prefix):
            ev.append(('p-', prefix))

        def startElementNS(self, name, qname, attrs):
            ev.append(('sNS', name))
            if name == ('u', 'b'):
                raise StopParse('ns_stop')

        def endElementNS(self, name, qname):
            ev.append(('eNS', name))

    p = xml.sax.make_parser()
    p.setFeature(sax_h.feature_namespaces, True)
    p.setContentHandler(H())
    try:
        p.parse(io.StringIO('<root xmlns="u"><b xmlns="u"/><c xmlns="u"/></root>'))
        return False
    except StopParse as e:
        if type(e) is not StopParse or e.args != ('ns_stop',):
            return False
    p_count = sum(1 for x in ev if isinstance(x, tuple) and x[0] == 'p+')
    m_count = sum(1 for x in ev if isinstance(x, tuple) and x[0] == 'p-')
    return (
        ev == ['doc+', ('p+', None, 'u'), ('sNS', ('u', 'root')), ('p+', None, 'u'), ('sNS', ('u', 'b'))]
        and p_count == 2 and m_count == 0 and 'doc-' not in ev
    )


def k_internal_entity_expands_with_external_ges_false():
    xml_doc = '<!DOCTYPE r [<!ENTITY inner "INLINE_VAL">]><r>&inner;</r>'
    for explicit_flag in (None, False):
        got = []
        hd = sax_h.ContentHandler()
        hd.characters = lambda s: got.append(s)
        p = xml.sax.make_parser()
        p.setContentHandler(hd)
        if explicit_flag is not None:
            p.setFeature(sax_h.feature_external_ges, explicit_flag)
        p.parse(io.StringIO(xml_doc))
        if got != ['INLINE_VAL']:
            return False
    return True


def k_external_entity_default_silent_skip_local():
    with tempfile.TemporaryDirectory() as td:
        secret = pathlib.Path(td) / 'secret.txt'
        secret.write_text('SECRET_MARK_123', encoding='ascii')
        sysids = [secret.as_uri(), str(secret), secret.as_posix()]
        for sysid in sysids:
            xml_doc = '<!DOCTYPE r [<!ENTITY ext SYSTEM "' + sysid + '">]><r>&ext;</r>'
            for set_explicit in (False, True):
                got = []
                hd = sax_h.ContentHandler()
                hd.characters = lambda s: got.append(s)
                p = xml.sax.make_parser()
                p.setContentHandler(hd)
                if set_explicit:
                    p.setFeature(sax_h.feature_external_ges, False)
                p.parse(io.StringIO(xml_doc))
                if got != []:
                    return False
        xml_missing = '<!DOCTYPE r [<!ENTITY ext SYSTEM "file:///D:/nonexistent_sax_0922_missing_xyz.txt">]><r>&ext;</r>'
        got_m = []
        hd_m = sax_h.ContentHandler()
        hd_m.characters = lambda s: got_m.append(s)
        p_m = xml.sax.make_parser()
        p_m.setContentHandler(hd_m)
        p_m.parse(io.StringIO(xml_missing))
        return got_m == []


def k_external_entity_enabled_reads_and_toggles():
    with tempfile.TemporaryDirectory() as td:
        secret = pathlib.Path(td) / 'secret.txt'
        secret.write_text('SECRET_MARK_123', encoding='ascii')
        sysids = [secret.as_uri(), str(secret), secret.as_posix()]
        for sysid in sysids:
            xml_doc = '<!DOCTYPE r [<!ENTITY ext SYSTEM "' + sysid + '">]><r>&ext;</r>'
            p = xml.sax.make_parser()
            p.setFeature(sax_h.feature_external_ges, True)
            if p.getFeature(sax_h.feature_external_ges) is not True:
                return False
            got_on = []
            hd = sax_h.ContentHandler()
            hd.characters = lambda s: got_on.append(s)
            p.setContentHandler(hd)
            p.parse(io.StringIO(xml_doc))
            if got_on != ['SECRET_MARK_123']:
                return False
            p.setFeature(sax_h.feature_external_ges, False)
            got_off = []
            hd2 = sax_h.ContentHandler()
            hd2.characters = lambda s: got_off.append(s)
            p.setContentHandler(hd2)
            p.parse(io.StringIO(xml_doc))
            if got_off != [] or p.getFeature(sax_h.feature_external_ges) is not False:
                return False
        return True


def k_external_dtd_ges_true_and_parser_reuse():
    with tempfile.TemporaryDirectory() as td:
        dtd_path = pathlib.Path(td) / 'ext.dtd'
        dtd_path.write_text('<!ENTITY fromdtd "DTD_VAL">', encoding='ascii')
        xml_doc = '<!DOCTYPE r SYSTEM "' + dtd_path.as_uri() + '"><r>&fromdtd;</r>'
        got_off = []
        hd_off = sax_h.ContentHandler()
        hd_off.characters = lambda s: got_off.append(s)
        p_off = xml.sax.make_parser()
        p_off.setContentHandler(hd_off)
        p_off.setFeature(sax_h.feature_external_ges, False)
        p_off.parse(io.StringIO(xml_doc))
        if got_off != []:
            return False

        got_on = []
        hd_on = sax_h.ContentHandler()
        hd_on.characters = lambda s: got_on.append(s)
        p_on = xml.sax.make_parser()
        p_on.setContentHandler(hd_on)
        p_on.setFeature(sax_h.feature_external_ges, True)
        p_on.parse(io.StringIO(xml_doc))
        if got_on != ['DTD_VAL']:
            return False
        if p_on.getFeature(sax_h.feature_external_pes) != 0:
            return False
        try:
            p_on.setFeature(sax_h.feature_external_pes, True)
            return False
        except xml.sax.SAXNotSupportedException:
            if p_on.getFeature(sax_h.feature_external_pes) != 0:
                return False

    p = xml.sax.make_parser()
    p.setFeature(sax_h.feature_namespaces, True)
    names_seen = []

    class RH(sax_h.ContentHandler):
        def __init__(self):
            super().__init__()
            self.doc_count = 0

        def startDocument(self):
            self.doc_count += 1

        def startElementNS(self, name, qname, attrs):
            names_seen.append((self.doc_count, name))

    rh = RH()
    p.setContentHandler(rh)
    if p.getContentHandler() is not rh:
        return False
    p.parse(io.StringIO('<r1 xmlns="u1"><x/></r1>'))
    p.parse(io.StringIO('<r2 xmlns="u2"><y/></r2>'))
    if names_seen != [(1, ('u1', 'r1')), (1, ('u1', 'x')), (2, ('u2', 'r2')), (2, ('u2', 'y'))]:
        return False
    if rh.doc_count != 2 or p.getFeature(sax_h.feature_namespaces) is not True:
        return False

    p2 = xml.sax.make_parser()
    local_names = []
    hd2 = sax_h.ContentHandler()
    hd2.startElement = lambda n, a: local_names.append(n)
    p2.setContentHandler(hd2)
    p2.feed('<r1/>')
    p2.close()
    p2.feed('<r2/>')
    p2.close()
    return local_names == ['r1', 'r2']


record('manual_attributes_classes_copy_ok', k_manual_attributes_classes_and_copy)
record('characters_entity_chunking_ok', k_characters_chunking_entity_and_naive_overwrite)
record('incremental_feed_multi_entity_ok', k_incremental_feed_boundaries_and_multi_entity)
record('sax_parse_exception_positions_ok', k_sax_parse_exception_positions_and_hierarchy)
record('custom_abort_ns0_skips_end_ok', k_custom_abort_ns0_skips_end_events)
record('custom_abort_ns1_prefix_imbalance_ok', k_custom_abort_ns1_unbalanced_prefix_callbacks)
record('internal_entity_ges_false_ok', k_internal_entity_expands_with_external_ges_false)
record('external_entity_default_skip_ok', k_external_entity_default_silent_skip_local)
record('external_entity_enabled_toggle_ok', k_external_entity_enabled_reads_and_toggles)
record('external_dtd_ges_true_reuse_ok', k_external_dtd_ges_true_and_parser_reuse)

all_ok = len(results) == 10 and all(v is True for _, v in results)
if not all_ok:
    import os
    import sys
    if os.environ.get('SANDBOX_DEBUG') == '1':
        for k, v in results:
            if v is not True:
                print('FAILED_KEY=' + k, file=sys.stderr)
    raise SystemExit(1)
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
manual_attributes_classes_copy_ok=true
characters_entity_chunking_ok=true
incremental_feed_multi_entity_ok=true
sax_parse_exception_positions_ok=true
custom_abort_ns0_skips_end_ok=true
custom_abort_ns1_prefix_imbalance_ok=true
internal_entity_ges_false_ok=true
external_entity_default_skip_ok=true
external_entity_enabled_toggle_ok=true
external_dtd_ges_true_reuse_ok=true
```

前三项聚焦属性容器手工构造与文本分块机制。`manual_attributes_classes_copy_ok=true` 演示单元测试 SAX 处理器时无需拼 XML 文本就能构造 `AttributesNSImpl`：构造器接收两个字典参数，第一个以 `(uri, local)` 元组为键存属性值，第二个把同一元组键映射到限定名字符串。手工实例同样满足字符串键不存在而元组键存在、`getValueByQName` 与 `getQNameByName` 正常、`copy()` 返回保持元组键类型的 `AttributesNSImpl`、`dict` 转换直接得到元组键字典、`values` 与 `items` 行为正常、查不存在的元组键抛 `KeyError` 且参数里保留整个元组；而 `AttributesImpl` 的 `copy()` 保持普通字符串键。`characters_entity_chunking_ok=true` 构造内部实体声明后解析含实体引用的文本，在 `parse` 传 `StringIO` 和 `parseString` 两种方式下 `characters` 都精确触发 3 次，依次收到普通字符 `a`、实体值 `INLINE_VAL`、字符 `b`：这证明一段连续逻辑文本被解析器按实体边界拆成了多次回调，如果处理器每次直接把新片段覆盖赋给保存文本的属性，循环结束后手里只剩最后一段 `b`（脚本专门模拟了这个反例），正确做法是用列表收集片段再拼接。`incremental_feed_multi_entity_ok=true` 把增量输入的两个维度测清楚：按三个片段连续喂入文本并关闭输入时，`characters` 按喂入边界切成三段返回（拼接后还原完整单词）；而把开始和结束标签名字本身从中间切开分四次喂入时，解析器又能缓冲不完整的标记记号，只按完整元素边界派发 `root` 与 `a` 的事件并得到完整文本。同一文档引用两次内部实体并夹杂普通字符时，`characters` 精确按文本与实体交替收到 5 个片段，再次印证任何指望单次回调拿全文本的写法都不可靠。

第四到第六项围绕解析异常、单测辅助与主动中止展开，其中中止实验的结论对维护内部栈状态的处理器尤其重要。`sax_parse_exception_positions_ok=true` 验证 `SAXParseException` 是 `xml.sax.SAXException` 的子类：解析标签闭合顺序错误的文档时行号为 1、列号为 8、消息为 `mismatched tag`（字符串形式带 `<unknown>` 源标识），多行文档里错位闭合出现在第 3 行时行列号精确为第 3 行第 2 列，开启命名空间特性后格式错误依然抛同一类型。`custom_abort_ns0_skips_end_ok=true` 展示在 `startElement` 里抛出自定义 `StopParse` 异常时，`xml.sax` 不会把它包装成 SAX 异常而是原样向上抛出（`type` 精确相等），事件记录停在开始标签 `b`：连 `b` 自己的结束回调、后续元素、根元素结束回调和 `endDocument` 全都没有执行（`startDocument` 已正常执行过）。`custom_abort_ns1_prefix_imbalance_ok=true` 在命名空间开启模式下从 `startElementNS` 抛同一异常，发现子元素重新声明同一个命名空间 URI 依然会触发一次 `startPrefixMapping`，异常抛出后压入回调共 2 次而弹出回调为 0 次，前缀配对被打破且 `endDocument` 未执行。这意味着一旦用抛异常取消解析，靠 `endPrefixMapping` 弹栈的处理器会留下脏栈——最稳的做法是每个文档用新 Handler 实例，或在 `startDocument` 里重置内部栈与缓冲，清理工作放在 `finally` 中而不是指望 `endDocument`。

第七与第八个键对照内部实体与外部实体在默认配置下的不同命运。`internal_entity_ges_false_ok=true` 说明内部实体完全不受 `feature_external_ges` 管控：无论保持默认还是显式设 False，文档内部声明的纯文本实体都会正常展开并进入文本回调。`external_entity_default_skip_ok=true` 则在临时目录写入内容固定的本地测试文件，SYSTEM 标识分别用 `Path.as_uri()` 生成的 `file` URI、原始 Windows 路径字符串和正斜杠路径三种形式，全程不触网也不启动外部程序。在默认特性值（0）或显式设 False 下，三种形式全部正常解析结束且文本回调列表是空列表——连空字符串片段都没收到，外部实体被彻底静默忽略；即使 SYSTEM 指向一个不存在的本地文件路径，默认关闭时也不会报文件不存在错误，因为解析器根本没有去打开它。

最后两个键验证开启后的真实读取、连带影响与解析器复用。`external_entity_enabled_toggle_ok=true` 在显式 `setFeature(feature_external_ges, True)` 后重新解析上述三种 SYSTEM 形式的文档，三种形式都真实读出了测试文件内容并作为字符事件吐出；随后在同一个解析器实例上把特性改回 False 再解析一次，又恢复为空列表，且读回特性值严格为布尔 False，证明开关实时生效且可逆。`external_dtd_ges_true_reuse_ok=true` 还揭示了一个容易被忽略的安全连带效应：另写一个外部 DTD 文件声明新实体，主文档通过外部 DTD 子集引用它。当 `feature_external_ges` 为 `False` 时外部 DTD 文件根本没被读取，其中声明的实体引用被静默跳过（内容为空且不报未定义实体错误）；当 `feature_external_ges` 设为 `True` 时外部 DTD 文件被加载并从中展开实体——尽管此时 `feature_external_pes` 依然保持 0 且手动设 True 仍抛不支持异常。可见打开外部通用实体开关的影响范围不止文档内部声明的外部实体，还会连带启用外部 DTD 子集读取。该键末尾还验证了同一个解析器实例连续两次 `parse` 会重置内部状态且保留已开启的命名空间特性（第二份子元素的 URI 正确继承父级默认命名空间而非变成 None），增量 `feed` 加 `close` 周期同样能接着解析下一份文档，`getContentHandler` 返回的也是当初设置的同一个处理器对象。

## 注意事项与适用边界

- 默认解析器不支持开启 `feature_namespace_prefixes`，调用即抛 `SAXNotSupportedException`；`qname` 参数会是 `None`，别在业务里依赖它做分支。
- `feature_external_ges` 关闭时对外部实体是静默跳过而非抛安全异常；要拒绝含 DTD 或外部实体声明的不可信文档，应主动检查并终止解析。
- `characters` 回调不保证一次给全整段文本，内部实体和流式分块都会把它拆开；务必缓冲拼接，切勿在回调里直接覆盖保存文本的变量。
- 用抛自定义异常方式中途停止解析时，`endElement`、`endDocument` 和未完成的 `endPrefixMapping` 都不会执行，栈状态需重置或换新处理器实例。

