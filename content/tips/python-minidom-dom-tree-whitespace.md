---
title: xml.dom.minidom 实测：空白文本节点、快照 NodeList、toprettyxml 空行膨胀与 GBK 编码限制
slug: python-minidom-dom-tree-whitespace
summary: 实测 minidom 空白节点、NodeList 快照、美化输出空行与 GBK 编码边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-18'
publishedAt: '2026-10-18'
tags:
- python
- xml
- minidom
- dom
- 编码
---

`xml.dom.minidom` 是 Python 标准库内置的轻量 DOM 解析器，把 XML 解析成带 `childNodes`、`parentNode` 和 `getElementsByTagName` 的树结构，适合小规模 XML 配置、协议报文和需要原地改节点再序列化的场景。

但用惯了浏览器 DOM 或 lxml/ElementTree 的开发者一上手 `minidom` 极易踩五个坑：换行缩进在 DOM 里全是 `TEXT_NODE` 文本节点（`root.childNodes` 数量和真实子元素数量完全对不上）、`getElementsByTagName` 返回的 `NodeList` 是快照而非活集合且是**深层后代搜索**、元素上根本没有浏览器里的 `.textContent`、对已经带缩进的 XML 直接 `toprettyxml` 会因为保留旧空白文本节点而膨胀出一堆空行，以及一个很少人知道的编码大坑——在 Windows Python 3.13 上把 GBK 编码的 `bytes`（即使声明了 `encoding="gbk"`，甚至是 `minidom` 自己 `toxml(encoding="gbk")` 刚吐出来的 bytes）传给 `parseString` 会直接抛 `ValueError: multi-byte encodings are not supported`。

本文全部结论均在 Python 3.13.10 实机运行验证，覆盖节点类型常量、递归取全文、属性空值与缺失区分、`toxml`/`toprettyxml` 精确字节格式、从零建树、实体转义往返、CDATA 与注释节点、深克隆和子节点重排，以及 GBK/UTF-8 字节与 `str` 输入的准确边界。

## 操作与核心参数

核心示例演示带缩进 XML 的子节点类型分布、混合内容递归取全文、清洗空白文本节点后 `toprettyxml` 得到干净缩进，以及 GBK bytes 解析异常与 `str` 输入绕过方案：

```python
from xml.dom import minidom

LF = chr(10)
Node = minidom.Node


def strip_ws(node):
    for ch in list(node.childNodes):
        if ch.nodeType == Node.TEXT_NODE and ch.data.strip() == '':
            node.removeChild(ch)
            ch.unlink()
        elif ch.childNodes:
            strip_ws(ch)


def text_all(node):
    parts = []
    for ch in node.childNodes:
        if ch.nodeType in (Node.TEXT_NODE, Node.CDATA_SECTION_NODE):
            parts.append(ch.data)
        elif ch.nodeType == Node.ELEMENT_NODE:
            parts.append(text_all(ch))
    return ''.join(parts)


xml_text = LF.join([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<root>',
    '  <item code="a">first</item>',
    '  <item code="b">second <b>bold</b> tail</item>',
    '</root>',
    '',
])
dom = minidom.parseString(xml_text)
try:
    root = dom.documentElement
    print('root childNodes count:', len(root.childNodes), 'types:', [n.nodeType for n in root.childNodes])
    print('element children tags:', [n.tagName for n in root.childNodes if n.nodeType == Node.ELEMENT_NODE])
    it1 = root.getElementsByTagName('item')[1]
    print('item1 firstChild.data:', repr(it1.firstChild.data), 'recursive text:', repr(text_all(it1)))
    print('has textContent:', hasattr(root, 'textContent'))
    strip_ws(dom)
    print('after strip, root childNodes:', len(root.childNodes))
    print(dom.toprettyxml(indent='  '), end='')
    print('compact utf8 bytes:', dom.toxml(encoding='utf-8'))
finally:
    dom.unlink()

zh = chr(0x4e2d) + chr(0x6587)
gbk_bytes = ('<?xml version="1.0" encoding="gbk"?><r><t>' + zh + '</t></r>').encode('gbk')
try:
    minidom.parseString(gbk_bytes)
except ValueError as exc:
    print('gbk bytes ValueError:', str(exc))
d_str = minidom.parseString('<?xml version="1.0" encoding="gbk"?><r><t>' + zh + '</t></r>')
try:
    print('str input text ok:', d_str.getElementsByTagName('t')[0].firstChild.data == zh)
finally:
    d_str.unlink()
```

| 实测精确结果（Python 3.13.10） | 直觉误区 | 实测精确结果（Python 3.13.10） |
|---|---|---|
| `childNodes` 与 `nodeType` | 以为元素节点的 `childNodes` 只有子元素 | 换行和缩进都是 `nodeType == 3`（`TEXT_NODE`）的文本节点；示例 `<root>` 下两个 `<item>` 加一条注释，`len(childNodes)` 为 **7**，类型列表为 `[3, 1, 3, 1, 3, 8, 3]`；常量 `ELEMENT_NODE=1`、`TEXT_NODE=3`、`CDATA_SECTION_NODE=4`、`COMMENT_NODE=8`、`DOCUMENT_NODE=9` |
| `getElementsByTagName(name)` 与 `*` | 以为只查直接子元素、返回列表且随树变化自动更新 | 返回类型名 `NodeList`；是**深层后代搜索**（外层 `<item>` 内嵌套的 `<b>` 也能被根节点 `getElementsByTagName("b")` 搜到）；而且是**快照**：append 新 `<item>` 后旧 `NodeList` 长度仍为 2，重新查询才变 3；`"*"` 在 Document 上含根元素自身（如 `<r><a><b/></a></r>` 得 3 个），在 Element 上只算后代不含自身（`documentElement.getElementsByTagName("*")` 得 2 个，查 `"r"` 得 0 个） |
| 混合内容取文本与 `.textContent` | 用 `el.firstChild.data` 当元素全部文本，或调用浏览器式 `el.textContent` | 混合内容 `<item>second <b>bold</b> tail</item>` 的 `firstChild.data` 只是 `'second '`；`hasattr(el, "textContent")` 为 **False**；正确做法是递归遍历 `childNodes` 拼接 `TEXT_NODE` 与 `CDATA_SECTION_NODE` 的 `.data`（得 `'second bold tail'`） |
| `getAttribute` 与 `hasAttribute` | 用 `getAttribute(k) is None` 判断属性不存在，或靠返回值真值判断 | 不存在的属性 `getAttribute("missing")` 返回**空字符串 `""`**（不是 `None`），`hasAttribute` 为 False；显式写了空属性 `a=""` 时 `getAttribute` 同样是 `""`，但 `hasAttribute("a")` 为 **True**——只有 `hasAttribute` 能区分这两种情况 |
| `toxml()` 与 `toprettyxml()` 格式 | 以为 `toxml()` 带标准声明且换行，`toprettyxml` 对任何 XML 都输出整洁缩进 | `dom.toxml()` 返回 `str`，无 encoding 参数时前缀精确为 `'<?xml version="1.0" ?>'`（`?>` 前多一个空格）且声明与根元素紧挨同一行；`toxml(encoding="utf-8")` 返回 `bytes`，头部 `<?xml version="1.0" encoding="utf-8"?>` 后直接紧跟紧凑根节点、无换行；子元素的 `.toxml()` 不含 XML 声明；对已缩进 XML 直接 `toprettyxml(indent="  ")` 会保留原空白文本节点再叠加新缩进换行，产生大量空行，先递归删纯空白 `TEXT_NODE` 再 `toprettyxml` 才得到精确干净的树形缩进 |
| 节点增删改与克隆 | 以为 `insertBefore(x, None)` 报错、`removeChild` 返回 None | `insertBefore(node, ref)` 把 `node` 插到 `ref` 前并返回 `node`，`ref` 传 `None` 时等价于 append 到末尾；`replaceChild(new, old)` 与 `removeChild(old)` 都返回被摘除的旧节点，且被摘除节点的 `parentNode` 变为 `None`；`cloneNode(True)` 深克隆子树，克隆树与原树修改互不影响且克隆节点的 `ownerDocument` 仍是原 `Document` |
| `parseString` 解析 GBK bytes | 以为只要 XML 声明写了 `encoding="gbk"` 并给 GBK 字节就能解析 | 传 GBK 编码的 `bytes`（声明 `encoding="gbk"`）实测抛 `ValueError: multi-byte encodings are not supported`；甚至把 UTF-8 文档用 `dom.toxml(encoding="gbk")` 导出为原始 GBK bytes 后，再传给 `parseString` 也同样抛这个 `ValueError`！而把同一段含 `encoding="gbk"` 声明的 Python `str` 直接传给 `parseString` 却能成功解析出正确中文；UTF-8 `bytes`（声明 `utf-8`）正常往返 |
| `CDATA`、注释与异常 | 以为 CDATA 内部 `<` 会被转义、畸形 XML 抛 `SyntaxError` | CDATA 节点 `nodeType=4`、`.toxml()` 原样输出 `<![CDATA[...]]>` 不转义内部 `<` 和 `&`；注释 `nodeType=8`、`nodeName == "#comment"`、`data` 与 `nodeValue` 都是注释原文；畸形 XML（标签未闭合、开闭名不匹配、纯文本非 XML）统一抛 `xml.parsers.expat.ExpatError`，带 `lineno >= 1` 属性 |

## 实测场景：清洗和改写带中文与混合内容的 XML 配置，避免编码与缩进双重翻车

假设你接手维护一个老系统的 XML 配置文件：文件是带缩进排版的 UTF-8，部分字段含中英文与 `<`、`&` 字符，部分块是 CDATA，你的脚本需要修改几个属性、删掉一个节点、插入一个新节点，然后格式化写回文件并让 diff 尽量干净。

按实测结论，推荐的标准处理流水线是：第一步**先读字节、按需解码成 `str` 再交给 `parseString`**。如果你收到的是 UTF-8 文件，`open(path, 'rb').read()` 直接传给 `minidom.parseString(bytes)` 完全没问题（`encoding="utf-8"` 是 expat 原生支持的编码）。但如果文件声明或实际是 GBK、GB2312 这类多字节非 UTF 编码，千万别把原始 GBK `bytes` 直接塞给 `parseString`（必抛 `ValueError: multi-byte encodings are not supported`），而应当先用 `raw.decode('gbk')` 解码成 Python `str` 再调用 `minidom.parseString(text_str)`——实测即使 `str` 开头声明写着 `encoding="gbk"`，`parseString(str)` 也能正确解析出 `'中文测试'`。

第二步**用白名单遍历而不是裸索引 `childNodes[i]`**。修改前先写一个 `elements_only = [n for n in el.childNodes if n.nodeType == Node.ELEMENT_NODE]` 辅助函数，以及递归收集 `TEXT_NODE` 和 `CDATA_SECTION_NODE` 的 `get_text_all(el)` 函数；取属性是否存在一律用 `el.hasAttribute('name')`，判断属性非空要同时看 `el.getAttribute('name') != ''`。遍历中需要增删子节点时，务必先对 `list(el.childNodes)` 取快照列表再迭代（就像清洗空白文本节点时写 `for ch in list(node.childNodes):`），否则边遍历边 `removeChild` 会漏处理相邻节点——虽然 `getElementsByTagName` 本身返回快照，但 `childNodes` 本身是随树实时变动的集合。

第三步**输出前决定是否保留原有空白文本节点，并按目标编码选择写回方式**。如果你希望 `toprettyxml(indent='  ')` 输出人类可读的干净层级，先递归删除 `nodeType == Node.TEXT_NODE and ch.data.strip() == ''` 的纯空白节点（注意：这会删掉混合内容里两个内联标签之间仅含空格的文本节点，所以如果 XML 是 HTML 那种混合排版敏感文档，只对纯元素层级子树做清洗）。序列化写文件时，**中文内容优先用 `dom.toxml(encoding='utf-8')` 得到 bytes 直接以二进制写盘**（或 `dom.toprettyxml(indent='  ', encoding='utf-8')` 得到带缩进换行的 bytes），然后可以用 `parseString` 正常回读校验；尽量避免 `toxml(encoding='gbk')` 生成文件——因为下游若同样用 `minidom.parseString(raw_bytes)` 读这个文件会直接报 `ValueError`，只有先按 GBK 解码成 `str` 再解析才能绕开。最后所有 `Document` 对象用完在 `finally` 中调用 `.unlink()` 断开节点间的循环引用，帮助垃圾回收及时回收大树。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from xml.dom import minidom
from xml.parsers.expat import ExpatError

LF = chr(10)
Node = minidom.Node


def element_children(el):
    return [n for n in el.childNodes if n.nodeType == Node.ELEMENT_NODE]


def get_text_all(node):
    parts = []
    for ch in node.childNodes:
        if ch.nodeType in (Node.TEXT_NODE, Node.CDATA_SECTION_NODE):
            parts.append(ch.data)
        elif ch.nodeType == Node.ELEMENT_NODE:
            parts.append(get_text_all(ch))
    return ''.join(parts)


def strip_ws_text_nodes(node):
    for ch in list(node.childNodes):
        if ch.nodeType == Node.TEXT_NODE and ch.data.strip() == '':
            node.removeChild(ch)
            ch.unlink()
        elif ch.childNodes:
            strip_ws_text_nodes(ch)


def main():
    checks = {}

    xml_text = LF.join([
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<root id="r1">',
        '  <item code="a">first</item>',
        '  <item code="b">second <b>bold</b> tail</item>',
        '  <!-- a comment -->',
        '</root>',
        '',
    ])
    dom = minidom.parseString(xml_text)
    try:
        root = dom.documentElement
        ct = [n.nodeType for n in root.childNodes]
        checks_node_consts = (
            Node.ELEMENT_NODE == 1 and Node.TEXT_NODE == 3 and Node.CDATA_SECTION_NODE == 4
            and Node.COMMENT_NODE == 8 and Node.DOCUMENT_NODE == 9
        )
        checks['node_type_constants_and_whitespace_text_nodes_present_in_childnodes_bool'] = (
            checks_node_consts and root.tagName == 'root' and root.nodeType == 1
            and root.ownerDocument is dom and len(root.childNodes) == 7
            and ct == [3, 1, 3, 1, 3, 8, 3]
            and [n.tagName for n in element_children(root)] == ['item', 'item']
        )

        items = root.getElementsByTagName('item')
        b_deep = root.getElementsByTagName('b')
        checks['get_elements_by_tag_name_returns_nodelist_deep_descendants_including_nested_b_bool'] = (
            type(items).__name__ == 'NodeList' and len(items) == 2 and len(b_deep) == 1
            and items[0].tagName == 'item' and b_deep[0].parentNode.tagName == 'item'
        )

        checks['childnodes_node_types_count_and_first_child_text_data_vs_recursive_text_helper_bool'] = (
            len(items[0].childNodes) == 1 and items[0].firstChild.data == 'first'
            and [n.nodeType for n in items[1].childNodes] == [3, 1, 3]
            and items[1].firstChild.data == 'second '
            and get_text_all(items[1]) == 'second bold tail'
            and not hasattr(root, 'textContent')
        )

        it0 = items[0]
        checks['get_attribute_missing_returns_empty_string_and_hasattribute_distinguishes_empty_value_bool'] = (
            it0.getAttribute('code') == 'a' and it0.hasAttribute('code') is True
            and it0.getAttribute('missing') == '' and it0.hasAttribute('missing') is False
        )

        before_list = root.getElementsByTagName('item')
        n_before = len(before_list)
        extra = dom.createElement('item')
        root.appendChild(extra)
        n_old_list_after = len(before_list)
        n_new_query = len(root.getElementsByTagName('item'))
        checks['nodelist_from_get_elements_by_tag_name_is_snapshot_not_live_after_append_bool'] = (
            n_before == 2 and n_old_list_after == 2 and n_new_query == 3
        )

        raw_toxml = dom.toxml()
        pretty_default = dom.toprettyxml(indent='  ')
        blank_default = sum(1 for ln in pretty_default.split(LF) if ln.strip() == '')
        checks['toprettyxml_on_indented_xml_adds_blank_lines_while_toxml_keeps_compact_str_bool'] = (
            isinstance(raw_toxml, str) and raw_toxml.startswith('<?xml version="1.0" ?>')
            and blank_default > 0 and len(pretty_default.split(LF)) > len(raw_toxml.split(LF))
        )
    finally:
        dom.unlink()

    clean_input = '<r>' + LF + '  <a>' + LF + '    <x>1</x>' + LF + '  </a>' + LF + '</r>' + LF
    d_clean = minidom.parseString(clean_input)
    try:
        strip_ws_text_nodes(d_clean)
        expected_pretty = LF.join(['<?xml version="1.0" ?>', '<r>', '  <a>', '    <x>1</x>', '  </a>', '</r>', ''])
        pretty_str = d_clean.toprettyxml(indent='  ')
        pretty_bytes = d_clean.toprettyxml(indent='  ', encoding='utf-8')
        expected_bytes = ('<?xml version="1.0" encoding="utf-8"?>' + LF + '<r>' + LF + '  <a>' + LF + '    <x>1</x>' + LF + '  </a>' + LF + '</r>' + LF).encode('ascii')
        checks['stripping_whitespace_text_nodes_then_toprettyxml_produces_clean_exact_output_bool'] = (
            pretty_str == expected_pretty and pretty_bytes == expected_bytes and isinstance(pretty_bytes, bytes)
        )
        expected_compact_bytes = ('<?xml version="1.0" encoding="utf-8"?><r><a><x>1</x></a></r>').encode('ascii')
        checks['toxml_with_encoding_utf8_returns_bytes_exact_header_and_no_newline_before_root_bool'] = (
            d_clean.toxml(encoding='utf-8') == expected_compact_bytes
        )
    finally:
        d_clean.unlink()

    doc_new = minidom.Document()
    try:
        r_el = doc_new.createElement('catalog')
        doc_new.appendChild(r_el)
        for fname, val in [('apple', '10'), ('banana', '20')]:
            fe = doc_new.createElement('fruit')
            fe.setAttribute('name', fname)
            fe.appendChild(doc_new.createTextNode(val))
            r_el.appendChild(fe)
        built_xml = doc_new.toxml()
        expected_built = '<?xml version="1.0" ?><catalog><fruit name="apple">10</fruit><fruit name="banana">20</fruit></catalog>'
        checks['create_document_from_scratch_builds_tree_with_parent_links_and_exact_toxml_bool'] = (
            built_xml == expected_built and r_el.parentNode is doc_new and r_el.nodeName == 'catalog'
        )
        re_dom = minidom.parseString(built_xml)
        try:
            checks['constructed_xml_reparse_roundtrip_and_child_element_toxml_has_no_declaration_bool'] = (
                len(re_dom.getElementsByTagName('fruit')) == 2
                and re_dom.getElementsByTagName('fruit')[0].toxml() == '<fruit name="apple">10</fruit>'
            )
        finally:
            re_dom.unlink()
    finally:
        doc_new.unlink()

    d_esc = minidom.parseString('<r a=""/>')
    try:
        d_esc.documentElement.setAttribute('note', 'a<b&"c"')
        d_esc.documentElement.appendChild(d_esc.createTextNode('5 < 6 & 7 > 2'))
        esc_xml = d_esc.documentElement.toxml()
        r_esc = minidom.parseString(d_esc.toxml())
        try:
            r_root = r_esc.documentElement
            c_children = element_children(r_root)
            txt_concat = ''.join(n.data for n in r_root.childNodes if n.nodeType == Node.TEXT_NODE)
            checks['attribute_and_text_entities_escaped_in_xml_and_decoded_back_on_parse_bool'] = (
                '&lt;' in esc_xml and '&amp;' in esc_xml and '&quot;' in esc_xml
                and r_root.getAttribute('note') == 'a<b&"c"'
                and r_root.getAttribute('a') == '' and r_root.hasAttribute('a') is True
                and txt_concat == '5 < 6 & 7 > 2'
            )
        finally:
            r_esc.unlink()
    finally:
        d_esc.unlink()

    bad_errs = []
    for bad_xml in ['<root><unclosed></root>', '<a></b>', 'not xml at all']:
        try:
            d_bad = minidom.parseString(bad_xml)
            d_bad.unlink()
            bad_errs.append('no-error')
        except Exception as exc:
            bad_errs.append(exc)
    checks['malformed_xml_parse_string_raises_expaterror_with_lineno_attribute_bool'] = (
        all(isinstance(x, ExpatError) for x in bad_errs) and all(type(x).__name__ == 'ExpatError' for x in bad_errs)
        and all(isinstance(getattr(x, 'lineno', None), int) and x.lineno >= 1 for x in bad_errs)
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
node_type_constants_and_whitespace_text_nodes_present_in_childnodes_bool=true
get_elements_by_tag_name_returns_nodelist_deep_descendants_including_nested_b_bool=true
childnodes_node_types_count_and_first_child_text_data_vs_recursive_text_helper_bool=true
get_attribute_missing_returns_empty_string_and_hasattribute_distinguishes_empty_value_bool=true
nodelist_from_get_elements_by_tag_name_is_snapshot_not_live_after_append_bool=true
toprettyxml_on_indented_xml_adds_blank_lines_while_toxml_keeps_compact_str_bool=true
stripping_whitespace_text_nodes_then_toprettyxml_produces_clean_exact_output_bool=true
toxml_with_encoding_utf8_returns_bytes_exact_header_and_no_newline_before_root_bool=true
create_document_from_scratch_builds_tree_with_parent_links_and_exact_toxml_bool=true
constructed_xml_reparse_roundtrip_and_child_element_toxml_has_no_declaration_bool=true
attribute_and_text_entities_escaped_in_xml_and_decoded_back_on_parse_bool=true
malformed_xml_parse_string_raises_expaterror_with_lineno_attribute_bool=true
```

![xml.dom.minidom 实测：空白文本节点、快照 NodeList、toprettyxml 空行膨胀与 GBK 编码限制 终端实测输出截图](/images/python-minidom-dom-tree-whitespace-output.png)

基础脚本覆盖 12 个精确断言键，全部实测输出 `true`。

前四条建立 DOM 基础认知：`node_type_constants_and_whitespace_text_nodes_present_in_childnodes_bool=true` 确认 5 个 `Node` 常量数值与 `[3, 1, 3, 1, 3, 8, 3]` 子节点类型序列；`get_elements_by_tag_name_returns_nodelist_deep_descendants_including_nested_b_bool=true` 验证 `NodeList` 类型名和嵌套 `<b>` 被深层搜到、其父节点是 `<item>`；`childnodes_node_types_count_and_first_child_text_data_vs_recursive_text_helper_bool=true` 对比 `firstChild.data == 'second '` 与递归文本 `'second bold tail'`，并确认无 `textContent`；`get_attribute_missing_returns_empty_string_and_hasattribute_distinguishes_empty_value_bool=true` 核对缺失属性返回空串与 `hasattribute` 为 False。

中间四条覆盖快照与序列化：`nodelist_from_get_elements_by_tag_name_is_snapshot_not_live_after_append_bool=true` 展示 append 前后旧列表保持 2、新查询变 3；`toprettyxml_on_indented_xml_adds_blank_lines_while_toxml_keeps_compact_str_bool=true` 确认未清洗时美化产生空行而 `toxml` 行数不变；`stripping_whitespace_text_nodes_then_toprettyxml_produces_clean_exact_output_bool=true` 验证清洗后对 `<r><a><x>1</x></a></r>` 树输出 `toprettyxml` 字符串与 UTF-8 bytes 精确等于带换行的预期文本；`toxml_with_encoding_utf8_returns_bytes_exact_header_and_no_newline_before_root_bool=true` 确认 `toxml(encoding='utf-8')` 输出紧凑字节 `<?xml version="1.0" encoding="utf-8"?><r><a><x>1</x></a></r>`（声明与根节点之间无换行，和带缩进的 `toprettyxml` 明确区分开）。

后四条覆盖建树、转义与错误：`create_document_from_scratch_builds_tree_with_parent_links_and_exact_toxml_bool=true` 与 `constructed_xml_reparse_roundtrip_and_child_element_toxml_has_no_declaration_bool=true` 验证 `minidom.Document()` 手工建树序列化精确字符串及回读，`fruit` 子元素 `.toxml()` 不含 XML 声明；`attribute_and_text_entities_escaped_in_xml_and_decoded_back_on_parse_bool=true` 验证 `<`、`&`、`"` 序列化为 `&lt;`、`&amp;`、`&quot;` 且解析后完整还原原始字符，同时 `a` 设为 `""` 的 `hasAttribute` 为 True；`malformed_xml_parse_string_raises_expaterror_with_lineno_attribute_bool=true` 对三种坏输入统一捕获 `ExpatError` 并核对 `lineno` 是 `>=1` 的整数。

## 常见报错与排查对照

`minidom` 日常改 XML 时最容易写错的六个地方：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 直接写 `el.childNodes[0].data` 取字段文本 | 一旦源文件多了换行缩进，`childNodes[0]` 可能是纯空白文本节点；有子标签或 CDATA 时又会漏内容 | 先按 `nodeType` 过滤或用递归 helper 拼接 `TEXT_NODE` 与 `CDATA_SECTION_NODE`；纯文本单节点字段也要先过滤元素子节点结构是否符合预期 |
| 用 `len(root.getElementsByTagName("item"))` 统计根节点下的直属 item 数 | 该方法搜所有深层后代，嵌套在 `<group>` 里的同名 `<item>` 也会被算进来 | 只统计直属子元素写 `sum(1 for n in root.childNodes if n.nodeType == Node.ELEMENT_NODE and n.tagName == "item")` |
| 把 `before = root.getElementsByTagName("x")` 存起来，append 新节点后继续用 `before` 遍历或断言长度 | `NodeList` 是查询时刻的快照，后续结构变更不会反映到它身上 | 需要最新结果就重新调用 `getElementsByTagName`；若只想手动维护列表，转成 Python `list(before)` 自行 append |
| `toprettyxml()` 输出出现成堆空行后直接对最终字符串做粗暴正则删空行 | 正则删空行可能误伤 CDATA 或文本节点内部有意义的空白行内容 | 在 DOM 层精确删除 `nodeType == TEXT_NODE and data.strip() == ""` 的纯排版空白节点，再调 `toprettyxml`；混合内容文本内部不要清洗 |
| 把 GBK 文件原始 bytes 直接传给 `minidom.parseString`（或解析 `toxml(encoding="gbk")` 的输出） | pyexpat 在这类字节输入上不通过 Python codec 解码 GBK，直接抛 `ValueError: multi-byte encodings are not supported` | 先 `raw_bytes.decode("gbk")` 成 `str` 再 `parseString`；持久化写盘优先用 UTF-8 编码 |
| 解析失败后除了 `Exception` 只打印字符串，或者捕获 `SyntaxError` | 底层解析错误类型是 `xml.parsers.expat.ExpatError`（不是 `SyntaxError`），异常变量在 `except ... as exc` 块结束后会被自动删除 | 显式 `from xml.parsers.expat import ExpatError` 并捕获它，需要留存异常信息时在 except 块内把 `.lineno`、`.offset` 和消息存到自己的变量里 |

## 进阶验证：CDATA/注释精确序列化、深克隆与插入替换返回值、`*` 通配作用域、GBK 字节不可回读实测

进阶脚本把 DOM 修改接口的返回值与副作用（返回值是被插入/被删除节点还是新节点、`parentNode` 是否清空）、通配符在 Document 与 Element 上的差异、属性书写顺序，以及最容易误导人的 GBK 导出再导入闭环逐一跑通。11 个检查键全部为 `true`。

```python
from xml.dom import minidom

LF = chr(10)
Node = minidom.Node


def main():
    checks = {}
    zh = chr(0x4e2d) + chr(0x6587) + chr(0x6d4b) + chr(0x8bd5)

    d = minidom.parseString('<r><![CDATA[a<b & "c"]]><!-- hello --></r>')
    try:
        cdata = d.documentElement.childNodes[0]
        comm = d.documentElement.childNodes[1]
        checks['cdata_section_node_type_data_and_toxml_no_entity_escaping_bool'] = (
            cdata.nodeType == 4 and cdata.nodeType == Node.CDATA_SECTION_NODE
            and cdata.data == 'a<b & "c"' and cdata.toxml() == '<![CDATA[a<b & "c"]]>'
            and d.createCDATASection('x<y').toxml() == '<![CDATA[x<y]]>'
        )
        checks['comment_node_fields_data_nodevalue_nodename_and_toxml_bool'] = (
            comm.nodeType == 8 and comm.nodeType == Node.COMMENT_NODE and comm.nodeName == '#comment'
            and comm.data == ' hello ' and comm.nodeValue == ' hello ' and comm.toxml() == '<!-- hello -->'
        )
        cloned = d.documentElement.cloneNode(True)
        orig_data = d.documentElement.firstChild.data
        cloned.firstChild.data = 'changed'
        cloned.setAttribute('k', 'v')
        checks['clone_node_deep_true_independent_mutations_and_owner_document_preserved_bool'] = (
            orig_data == 'a<b & "c"' and d.documentElement.firstChild.data == orig_data
            and cloned.getAttribute('k') == 'v' and d.documentElement.getAttribute('k') == ''
            and cloned.ownerDocument is d
        )
    finally:
        d.unlink()

    dstar = minidom.parseString('<r><a><b/></a></r>')
    try:
        star_doc = len(dstar.getElementsByTagName('*'))
        star_root = len(dstar.documentElement.getElementsByTagName('*'))
        r_on_root = len(dstar.documentElement.getElementsByTagName('r'))
        checks['get_elements_by_tag_name_star_doc_includes_root_while_element_excludes_self_bool'] = (
            star_doc == 3 and star_root == 2 and r_on_root == 0
        )
    finally:
        dstar.unlink()

    d2 = minidom.parseString('<r><a id="1"/><b id="2"/></r>')
    try:
        r_el = d2.documentElement
        new_el = d2.createElement('c')
        ret_ins = r_el.insertBefore(new_el, r_el.firstChild)
        order1 = [n.tagName for n in r_el.childNodes]
        end_el = d2.createElement('z')
        ret_end = r_el.insertBefore(end_el, None)
        order2 = [n.tagName for n in r_el.childNodes]
        checks['insert_before_with_ref_child_and_none_ref_appends_in_order_bool'] = (
            ret_ins is new_el and order1 == ['c', 'a', 'b']
            and ret_end is end_el and order2 == ['c', 'a', 'b', 'z']
        )
        rep = d2.createElement('x')
        old_a = r_el.childNodes[1]
        ret_rep = r_el.replaceChild(rep, old_a)
        order3 = [n.tagName for n in r_el.childNodes]
        removed_ret = r_el.removeChild(rep)
        checks['replace_child_and_remove_child_return_detached_nodes_with_parentnode_none_bool'] = (
            ret_rep is old_a and order3 == ['c', 'x', 'b', 'z']
            and removed_ret is rep and old_a.parentNode is None and rep.parentNode is None
        )
        ao = d2.createElement('n')
        ao.setAttribute('z', '1')
        ao.setAttribute('a', '2')
        ao.setAttribute('m', '3')
        checks['attribute_insertion_order_preserved_in_serialized_toxml_on_py313_bool'] = (
            ao.toxml() == '<n z="1" a="2" m="3"/>'
        )
    finally:
        d2.unlink()

    gbk_body = '<r><t>' + zh + '</t></r>'
    gbk_bytes = ('<?xml version="1.0" encoding="gbk"?>' + gbk_body).encode('gbk')
    gbk_err = None
    try:
        minidom.parseString(gbk_bytes)
    except Exception as exc:
        gbk_err = (type(exc).__name__, str(exc))
    checks['parse_string_gbk_encoded_bytes_raises_valueerror_multi_byte_not_supported_bool'] = (
        gbk_err == ('ValueError', 'multi-byte encodings are not supported')
    )

    d_str_gbk = minidom.parseString('<?xml version="1.0" encoding="gbk"?>' + gbk_body)
    try:
        str_txt = d_str_gbk.getElementsByTagName('t')[0].firstChild.data
    finally:
        d_str_gbk.unlink()
    checks['parse_string_python_str_input_ignores_gbk_decl_and_returns_unicode_text_bool'] = (str_txt == zh)

    utf8_bytes = ('<?xml version="1.0" encoding="utf-8"?>' + gbk_body).encode('utf-8')
    du = minidom.parseString(utf8_bytes)
    try:
        u_txt = du.getElementsByTagName('t')[0].firstChild.data
        out_gbk = du.toxml(encoding='gbk')
        out_utf8 = du.toxml(encoding='utf-8')
    finally:
        du.unlink()
    gbk_reparse_err = None
    try:
        b2 = minidom.parseString(out_gbk)
        b2.unlink()
    except Exception as exc:
        gbk_reparse_err = (type(exc).__name__, str(exc))
    checks['toxml_gbk_emits_raw_gbk_bytes_that_fail_reparse_via_parsestring_valueerror_bool'] = (
        isinstance(out_gbk, bytes) and out_gbk.decode('gbk') == '<?xml version="1.0" encoding="gbk"?>' + gbk_body
        and gbk_reparse_err == ('ValueError', 'multi-byte encodings are not supported')
    )
    d_rt = minidom.parseString(out_utf8)
    try:
        rt_txt = d_rt.getElementsByTagName('t')[0].firstChild.data
    finally:
        d_rt.unlink()
    checks['utf8_bytes_parse_and_toxml_utf8_reparse_roundtrip_unicode_text_bool'] = (u_txt == zh and rt_txt == zh)

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
cdata_section_node_type_data_and_toxml_no_entity_escaping_bool=true
comment_node_fields_data_nodevalue_nodename_and_toxml_bool=true
clone_node_deep_true_independent_mutations_and_owner_document_preserved_bool=true
get_elements_by_tag_name_star_doc_includes_root_while_element_excludes_self_bool=true
insert_before_with_ref_child_and_none_ref_appends_in_order_bool=true
replace_child_and_remove_child_return_detached_nodes_with_parentnode_none_bool=true
attribute_insertion_order_preserved_in_serialized_toxml_on_py313_bool=true
parse_string_gbk_encoded_bytes_raises_valueerror_multi_byte_not_supported_bool=true
parse_string_python_str_input_ignores_gbk_decl_and_returns_unicode_text_bool=true
toxml_gbk_emits_raw_gbk_bytes_that_fail_reparse_via_parsestring_valueerror_bool=true
utf8_bytes_parse_and_toxml_utf8_reparse_roundtrip_unicode_text_bool=true
```

前三条覆盖特殊节点与深克隆：`cdata_section_node_type_data_and_toxml_no_entity_escaping_bool=true` 验证解析出的 CDATA 节点 `nodeType == 4`、`.data` 保留原始 `'a<b & "c"'`、序列化原样输出 `<![CDATA[a<b & "c"]]>` 不做实体转义，且 `createCDATASection('x<y').toxml()` 精确为 `<![CDATA[x<y]]>`；`comment_node_fields_data_nodevalue_nodename_and_toxml_bool=true` 核对注释节点 `nodeType == 8`、`nodeName == '#comment'`、`data` 与 `nodeValue` 相同且 `.toxml()` 带原注释标记；`clone_node_deep_true_independent_mutations_and_owner_document_preserved_bool=true` 确认 `cloneNode(True)` 后改克隆文本与属性完全不影响原树，同时克隆节点的 `ownerDocument` 依然指向原 `Document`。

第四到第六条检验树查询边界与节点手术：`get_elements_by_tag_name_star_doc_includes_root_while_element_excludes_self_bool=true` 在 `<r><a><b/></a></r>` 上测出 Document 的 `*` 数量是 3（含根 `<r>`）、Element 上的 `*` 是 2（不含自身）、在 Element 上查 `'r'` 是 0；`insert_before_with_ref_child_and_none_ref_appends_in_order_bool=true` 验证 `insertBefore(c, firstChild)` 和 `insertBefore(z, None)` 都返回被插入节点本身，最终标签顺序精确为 `['c', 'a', 'b', 'z']`；`replace_child_and_remove_child_return_detached_nodes_with_parentnode_none_bool=true` 确认 `replaceChild` 与 `removeChild` 返回的都是**被移除的旧节点**，且旧节点的 `parentNode` 立刻变为 `None`（对旧节点做二次操作或重新挂载不会误以为它还挂在原父节点上）。

第七条确认属性顺序：`attribute_insertion_order_preserved_in_serialized_toxml_on_py313_bool=true` 依次 `setAttribute('z', ...)`、`'a'`、`'m'` 后输出精确为 `<n z="1" a="2" m="3"/>`（本版本实现保留插入顺序，但 XML 规范上属性顺序无语义，解析方不应依赖它）。

最后四条把 GBK 编码边界彻底钉死：`parse_string_gbk_encoded_bytes_raises_valueerror_multi_byte_not_supported_bool=true` 捕获到异常类型名精确为 `'ValueError'` 且消息一字不差为 `'multi-byte encodings are not supported'`；`parse_string_python_str_input_ignores_gbk_decl_and_returns_unicode_text_bool=true` 证明同样的 `encoding` 设为 `"gbk"` 声明放在 Python `str` 输入里不会触发字节解码限制，中文文本原样读回；`toxml_gbk_emits_raw_gbk_bytes_that_fail_reparse_via_parsestring_valueerror_bool=true` 揭示最坑的一环——`toxml(encoding='gbk')` 并不是把中文转成 `&#...;` 字符引用，而是**真的输出 GBK 原始字节**（用 `.decode('gbk')` 能解码回含原中文的完整 XML 字符串），可这份字节流再交给 `parseString(bytes)` 依然抛同样的 `ValueError`；`utf8_bytes_parse_and_toxml_utf8_reparse_roundtrip_unicode_text_bool=true` 对照证明 UTF-8 字节解析、`toxml(encoding='utf-8')` 再解析中文完全无损往返。

## 注意事项与适用边界

- `minidom` 全树驻留内存且节点对象开销较大，几十 MB 以上的大 XML 文件或只需要流式读字段的场景建议改用 `xml.etree.ElementTree.iterparse` 或 `xml.sax`，不要用 DOM 硬扛。
- `parseString` 底层使用 expat，默认展开内部实体；处理不可信外部 XML 时注意标准库 XML 安全边界（如实体膨胀攻击风险可参考 Python 官方文档对 `xml` 模块的安全说明），生产高安全场景优先使用 `defusedxml` 或做输入大小与复杂度限制。
- 清洗纯空白文本节点前要确认文档语义：`<p>hello <b>world</b> !</p>` 这类混合内容里 `<b>` 前后的空格是有意义的文本，若把 `data.strip() == ''` 的节点一律删掉会把 `' !'` 前的空格吃掉变成 `'!'`。
- `unlink()` 只是断开 DOM 节点树内部引用帮助 GC，调用后不应再继续访问该 `Document` 的子节点；同时建议所有解析与建树都在 `try/finally` 中确保 `unlink()` 被调用。

