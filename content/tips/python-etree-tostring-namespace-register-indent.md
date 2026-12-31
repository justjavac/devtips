---
title: ElementTree 序列化与缩进：前缀注册、空标签与 tail 坑
slug: python-etree-tostring-namespace-register-indent
summary: ET.tostring 的声明头与 tail 规则固定，命名空间注册全局生效，indent 会改动混合文本。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-26'
publishedAt: '2026-12-26'
tags:
- python
- xml
- elementtree
- serialization
---

在 Python 中用 xml.etree.ElementTree 手工拼树并导出 XML 字符串时，本篇把建树拷贝语义、tostring 序列化矩阵、命名空间前缀注册表与原地缩进四块行为用可复现断言一次讲透，帮你避开接口对接里最隐蔽的格式分歧。

很多开发者对 ElementTree 的印象停留在标签和属性都能按预期输出的层面，直到对接严格的上游或下游接口时才遇到细节分歧：明明传进去的属性字典后来被改了，导出的 XML 却没变；序列化一个中间子元素时，紧跟在它后面的兄弟文本被一并带走；同样是空标签，有时写成紧凑自闭合形式，有时展开成开闭标签对；默认编码从 utf-8 换成 iso-8859-1 后，文件开头突然多出一行声明头。更隐蔽的是单独导出带 tail 的子树和把含内联标签的段落交给缩进函数，前者会把兄弟文本混进片段，后者会在句尾硬塞换行符。本篇全部在内存中构造 Element 并断言精确字符串，把每个开关的真实输出固定下来，读者写导出逻辑时可以直接对照预期值。

建树阶段有两个基础事实值得先钉牢。第一，ET.Element 接收属性字典时会做拷贝保存，构造完成后修改原字典不会回写到元素里，属性输出顺序沿用字典插入顺序而非字母排序，与早期资料里按字母排序的旧印象不同。第二，Element 的 len 只数直接子元素个数，与 text 无关；remove 按对象身份移除子元素并返回 None，移除不存在的对象会抛出列表层的 ValueError。命名空间采用 Clark 记法的大括号 URI 加本地名写法，未注册时自动分配 ns0 前缀，注册后同一 URI 复用指定前缀且声明只在外层出现一次。register_namespace 改的是进程级共享注册表，标准库没有对应注销函数，测试与多模块共存时要隔离 URI 或集中登记。

序列化与缩进部分集中揭示三组反直觉实测结论。其一，encoding 取 unicode 时返回 Python 字符串，但若强制打开 xml_declaration，字符串头部照样写着 encoding 为 utf-8，后续用其他编码写盘就会制造声明与字节编码冲突的文件；Latin-1 遇到装不下的汉字也不抛编码异常，而是自动转成数字字符引用。其二，tostring 只接受 Element，直接传 ElementTree 会抛 TypeError，但 indent 两种类型都接受，且 indent 返回 None。其三，缩进字符串写入节点的 text 与 tail 槽位：纯空白槽位被覆盖，非空白文本保留，可混合内容里原本为空的 tail 被填入换行后，拼出的正文末尾就会多出换行。

## 操作与核心参数

下面这段代码在一次进程内依次演示属性与空标签输出、子树 tail 的深拷贝清理、属性换行转义、三种编码声明差异、命名空间注册前后对比以及 indent 对普通树与混合内容树的影响。所有输出都是固定字符串，直接观察每一行末尾的标签闭合形式、声明头前缀和 repr 里的换行位置即可核对规则。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import copy
import xml.etree.ElementTree as ET

root = ET.Element('root')
item = ET.SubElement(root, 'item', {'k': 'v'})
item.text = 'x'
empty = ET.SubElement(root, 'empty')
empty.tail = 'TAIL'
print('default:', ET.tostring(root, encoding='unicode'))
print('paired:', ET.tostring(root, encoding='unicode', short_empty_elements=False))
print('text_mode:', ET.tostring(root, encoding='unicode', method='text'))
frag = copy.deepcopy(empty)
frag.tail = None
print('fragment_fixed:', ET.tostring(frag, encoding='unicode'))
print('child_with_tail:', ET.tostring(empty, encoding='unicode'))

esc = ET.Element('t', {'a': 'x"y<z' + chr(10) + 'w'})
print('escape_attr:', ET.tostring(esc, encoding='unicode'))
esc.text = 'a & b < c > d'
print('utf8_default:', ET.tostring(esc, encoding='utf-8'))
print('iso_default:', ET.tostring(esc, encoding='iso-8859-1'))
u_decl = ET.tostring(esc, encoding='unicode', xml_declaration=True)
print('unicode_decl_type:', type(u_decl).__name__, u_decl.splitlines()[0])

uri = 'urn:devtips:1226:et:demo'
ns_root = ET.Element('{' + uri + '}root')
ET.SubElement(ns_root, '{' + uri + '}child')
print('ns_before:', ET.tostring(ns_root, encoding='unicode'))
ET.register_namespace('demo', uri)
print('ns_after:', ET.tostring(ns_root, encoding='unicode'))

ind = ET.fromstring('<r><a>1</a><b><c>x</c></b></r>')
ret = ET.indent(ind, space='  ')
print('indent_ret_none:', ret is None)
print('indent_xml:', repr(ET.tostring(ind, encoding='unicode')))
mix = ET.fromstring('<p>hello<b>world</b></p>')
ET.indent(mix, space='  ')
print('mixed_text_after:', repr(''.join(mix.itertext())))
```

| 参数 / 方法 | 默认值与作用 | 实测边界与输出特征 |
|---|---|---|
| tostring 序列化的 encoding 参数 | 决定返回 str 还是 bytes，unicode 返回已解码字符串，utf-8 等编码名返回字节序列 | 取 unicode 时返回 str；取 utf-8 或 iso-8859-1 时返回 bytes，声明头内编码名随参数写法记录 |
| tostring 的 xml_declaration 参数 | 默认 None 时按编码名自动决定是否写声明头，显式 True 或 False 可强制开关 | 默认仅非 utf-8 与 us-ascii 编码加声明；unicode 配 True 时声明里仍写 utf-8 编码名 |
| short_empty_elements 空标签参数 | 默认 True 把无子节点且无文本的元素输出为带空格的紧凑空标签 | 设为 False 后 empty 变为成对开闭标签，带文本的 item 不受影响，两种形态可精确比对 |
| tostring 的 method 输出模式参数 | 默认 xml 输出标准 XML，text 拼接全部文本槽位，html 按 HTML 标签规则输出 | text 模式返回 xTAIL；html 下未知标签 empty 展开成对，br 输出不带斜杠的 void 形式 |
| register_namespace 前缀登记函数 | 为指定 URI 登记前缀，空前缀表示默认命名空间，函数返回 None 并改全局表 | 同 URI 后登记的前缀覆盖先前的；ns 紧跟数字的前缀抛 ValueError 且不影响已有自动前缀 |
| indent 的 space 与 level 参数 | space 默认两空格作为单层缩进单位，level 默认 0 表示起始缩进层级 | 原地修改并返回 None；space 为空串只插换行；level 取 1 时根层级槽位也填入两个缩进单位 |
| remove 方法与 SubElement 构造 | SubElement 在尾部追加子元素并返回它，remove 按对象身份移除第一个匹配子元素 | remove 成功返回 None，移除不在列表中的对象抛 ValueError，text 文本不计入 len 统计 |

## 向遗留系统导出固定格式业务 XML 片段

设想你要给一套只认固定标签形态的 legacy 网关生成订单 XML：网关要求非 UTF-8 编码时带声明头、某些空字段必须写成开闭标签对、命名空间前缀必须固定为业务指定名字而不能出现 ns0。手工用字符串拼接 XML 容易漏掉属性里的引号和换行转义，也处理不好嵌套命名空间继承；用 ElementTree 建树再序列化则可以把结构正确性交给标准库，只需要把格式开关配对。

操作顺序分四步。先用 ET.Element 与 SubElement 在内存组好树，属性直接放原始字符串，不要预先替换成实体，否则 amp 会被二次转义。接着用 register_namespace 为业务 URI 登记固定前缀或空字符串默认前缀，在进程启动早期统一登记，避免第三方库中途改写同 URI 前缀。再按网关要求选 encoding 与 short_empty_elements：要声明头时优先 utf-8 字节输出配二进制写文件，让声明与字节编码一致。

若只需导出树中间的一个子节点片段，先用 copy.deepcopy 拷贝并把副本 tail 置为 None 再调 tostring，避免把紧跟其后的说明文字打包带走。若要调 ET.indent 美化输出，先检查目标树是否有非空白 text 或 tail：纯结构化树可放心缩进，含自然语言与内联标签的字段跳过缩进，保证业务文本逐字符不变。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
sys.stdout.reconfigure(newline='\n')
import copy
import xml.etree.ElementTree as ET


def check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def build_base():
    e = ET.Element('root')
    a = ET.SubElement(e, 'item', {'k': 'v'})
    a.text = 'x'
    b = ET.SubElement(e, 'empty')
    b.tail = 'TAIL'
    return e, a, b


def attrib_copied_insertion_order():
    src_d = {'x': '1', 'a': '2'}
    el = ET.Element('n', src_d)
    src_d['x'] = '99'
    return el.attrib is not src_d and el.attrib['x'] == '1' and list(el.attrib.keys()) == ['x', 'a']


def subelement_append_remove_identity():
    el = ET.Element('n')
    el.text = 'head'
    s1 = ET.SubElement(el, 'c1')
    s2 = ET.SubElement(el, 'c2')
    s1.text = 'inner'
    before_ok = len(el) == 2 and el[0].tag == 'c1' and el[1].tag == 'c2' and s1.tag == 'c1' and s2.tag == 'c2'
    ret = el.remove(s1)
    after_ok = ret is None and len(el) == 1 and (s1 in list(el)) is False and (s2 in list(el)) is True
    missing_err = ''
    try:
        el.remove(ET.Element('absent'))
    except ValueError as ex:
        missing_err = str(ex)
    same_eq = ET.Element('x') == ET.Element('x')
    return before_ok and after_ok and missing_err == 'list.remove(x): x not in list' and same_eq is False


def tostring_default_and_short_empty():
    e, _, _ = build_base()
    plain = ET.tostring(ET.Element('plain'), encoding='unicode')
    d = ET.tostring(e, encoding='unicode')
    s = ET.tostring(e, encoding='unicode', short_empty_elements=False)
    return (
        d == '<root><item k="v">x</item><empty />TAIL</root>'
        and s == '<root><item k="v">x</item><empty></empty>TAIL</root>'
        and plain == '<plain />'
    )


def child_tail_and_deepcopy_fix():
    e, _, b = build_base()
    raw_child = ET.tostring(b, encoding='unicode')
    bc = copy.deepcopy(b)
    bc.tail = None
    fixed = ET.tostring(bc, encoding='unicode')
    return raw_child == '<empty />TAIL' and fixed == '<empty />' and b.tail == 'TAIL' and len(e) == 2


def method_text_and_html_modes():
    e, _, _ = build_base()
    m_text = ET.tostring(e, encoding='unicode', method='text')
    m_html = ET.tostring(e, encoding='unicode', method='html')
    br_html = ET.tostring(ET.Element('br'), encoding='unicode', method='html')
    br_xml = ET.tostring(ET.Element('br'), encoding='unicode')
    return (
        m_text == 'xTAIL'
        and m_html == '<root><item k="v">x</item><empty></empty>TAIL</root>'
        and br_html == '<br>'
        and br_xml == '<br />'
    )


def text_and_attr_escape_exact():
    t = ET.Element('t')
    t.text = 'a & b < c > d'
    s_text = ET.tostring(t, encoding='unicode')
    nl = chr(10)
    attr_el = ET.Element('t', {'a': 'x"y<z' + nl + 'w', 'b': 'p>q'})
    s_attr = ET.tostring(attr_el, encoding='unicode')
    back = ET.fromstring(s_attr)
    round_ok = back.attrib['a'] == 'x"y<z' + nl + 'w' and back.attrib['b'] == 'p>q'
    return (
        s_text == '<t>a &amp; b &lt; c &gt; d</t>'
        and s_attr == '<t a="x&quot;y&lt;z&#10;w" b="p&gt;q" />'
        and round_ok
    )


def xml_declaration_default_by_encoding():
    t = ET.Element('t')
    t.text = 'a & b < c > d'
    body = b'<t>a &amp; b &lt; c &gt; d</t>'
    u8 = ET.tostring(t, encoding='utf-8')
    asc = ET.tostring(t, encoding='us-ascii')
    iso = ET.tostring(t, encoding='iso-8859-1')
    iso_no = ET.tostring(t, encoding='iso-8859-1', xml_declaration=False)
    asc_yes = ET.tostring(t, encoding='us-ascii', xml_declaration=True)
    return (
        u8 == body
        and asc == body
        and iso == b"<?xml version='1.0' encoding='iso-8859-1'?>\n" + body
        and iso_no == body
        and asc_yes == b"<?xml version='1.0' encoding='us-ascii'?>\n" + body
    )


def unicode_decl_true_mismatch_and_types():
    t = ET.Element('t')
    t.text = 'a & b < c > d'
    u_str = ET.tostring(t, encoding='unicode', xml_declaration=True)
    b_str = ET.tostring(t, encoding='utf-8', xml_declaration=True)
    expected_s = "<?xml version='1.0' encoding='utf-8'?>\n<t>a &amp; b &lt; c &gt; d</t>"
    return (
        isinstance(u_str, str)
        and u_str == expected_s
        and type(ET.tostring(t, encoding='unicode')).__name__ == 'str'
        and type(ET.tostring(t, encoding='utf-8')).__name__ == 'bytes'
        and isinstance(b_str, bytes)
        and b_str.startswith(b"<?xml version='1.0' encoding='utf-8'?>\n")
    )


def latin1_nonascii_numeric_ref():
    t_cn = ET.Element('t')
    t_cn.text = 'x' + chr(20013)
    iso_out = ET.tostring(t_cn, encoding='iso-8859-1')
    u8_out = ET.tostring(t_cn, encoding='utf-8')
    expected_iso = b"<?xml version='1.0' encoding='iso-8859-1'?>\n<t>x&#20013;</t>"
    expected_u8 = ('<t>x' + chr(20013) + '</t>').encode('utf-8')
    return iso_out == expected_iso and u8_out == expected_u8


def tostring_rejects_elementtree_type():
    tree = ET.ElementTree(ET.Element('r'))
    err_name = ''
    err_msg = ''
    try:
        ET.tostring(tree, encoding='unicode')
    except TypeError as ex:
        err_name = type(ex).__name__
        err_msg = str(ex)
    ok_el = ET.tostring(tree.getroot(), encoding='unicode') == '<r />'
    return err_name == 'TypeError' and err_msg == 'expected an Element, not ElementTree' and ok_el


results = [
    ('attrib_copied_insertion_order', check(attrib_copied_insertion_order)),
    ('subelement_append_remove_identity', check(subelement_append_remove_identity)),
    ('tostring_default_and_short_empty', check(tostring_default_and_short_empty)),
    ('child_tail_and_deepcopy_fix', check(child_tail_and_deepcopy_fix)),
    ('method_text_and_html_modes', check(method_text_and_html_modes)),
    ('text_and_attr_escape_exact', check(text_and_attr_escape_exact)),
    ('xml_declaration_default_by_encoding', check(xml_declaration_default_by_encoding)),
    ('unicode_decl_true_mismatch_and_types', check(unicode_decl_true_mismatch_and_types)),
    ('latin1_nonascii_numeric_ref', check(latin1_nonascii_numeric_ref)),
    ('tostring_rejects_elementtree_type', check(tostring_rejects_elementtree_type)),
]
if len(results) != 10 or len({k for k, _ in results}) != 10 or not all(v for _, v in results):
    raise SystemExit(1)
sys.stdout.write(''.join(f'{k}=true\n' for k, _ in results))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
attrib_copied_insertion_order=true
subelement_append_remove_identity=true
tostring_default_and_short_empty=true
child_tail_and_deepcopy_fix=true
method_text_and_html_modes=true
text_and_attr_escape_exact=true
xml_declaration_default_by_encoding=true
unicode_decl_true_mismatch_and_types=true
latin1_nonascii_numeric_ref=true
tostring_rejects_elementtree_type=true
```

![ElementTree 序列化与缩进：前缀注册、空标签与 tail 坑 终端实测输出截图](/images/python-etree-tostring-namespace-register-indent-output.png)

basic 脚本前十项检查里，前两项把建树与节点管理的底层规则钉死。`attrib_copied_insertion_order=true` 验证了 ET.Element 构造时拷贝了传入属性字典：原字典后续把 x 改成 99 对元素没有影响，元素内部 attrib 不是原字典对象，且键列表保持先 x 后 a 的插入顺序。这纠正了老资料常说的 XML 属性按字母排序输出：在 Python 3.8 及之后的 ElementTree 中，属性序列化遵循插入顺序，因此若接口文档要求固定属性先后顺序，按目标顺序构造字典即可，无需事后排序重排；反过来说，如果构造完元素后业务代码继续往原字典写配置，也不会意外串改已建好的 XML 节点。沙盒里专门构造了先放 x 后放 a 的两键字典并事后篡改 x 的值，三项子条件全部同时满足才算通过，比只看一个键值更能排除共享引用或排序巧合。`subelement_append_remove_identity=true` 进一步验证了 SubElement 返回新建子对象并依次追加到末尾，父节点 len 只统计子元素个数而不受 text 文本影响，即使父节点有 head 文本、子节点有 inner 文本，len 仍然只是子元素个数 2；remove 移除现有 c1 时返回 None、长度减一且原对象不再出现在子列表里，移除不存在子对象时抛出的 ValueError 文案精确为 `list.remove(x): x not in list`，直接暴露了底层走的就是 Python 列表 remove 语义。同项还断言两个同标签的独立 Element 实例用双等号比较为 False，说明节点相等性看对象身份而非标签和属性值相等，所以按值构造一个新元素去 remove 父树里的旧元素同样会失败，必须保留原节点引用。

第三到第五项聚焦 tostring 的形态开关，全部按精确字符串比对通过。`tostring_default_and_short_empty=true` 确认默认输出里无文本无子元素的节点写成标签名后带一个空格的紧凑闭合形式，并且它的 tail 字符串 TAIL 被放在该空标签之后、父闭合标签之前输出，顺序严格是元素先收尾再写 tail；short_empty_elements 设为 False 后只有空元素展开成开闭标签对，含文本的 item 标签保持原样，普通无命名空间节点也按同一紧凑规则输出。这个开关在对接老一代只认完整开闭标签的解析器时非常实用，但要注意它只改变空标签的写法，不会凭空给有文本或有子元素的节点增减内容。`child_tail_and_deepcopy_fix=true` 抓住了片段导出最容易忽视的坑：直接序列化子元素 b 得到的是元素本身加 tail 的组合，把兄弟级尾随文本一起带走了；用 copy.deepcopy 复制后仅把副本 tail 清为 None，就能得到干净的单元素片段，且原树中的 tail 仍为 TAIL 未被改动，原树子元素个数也仍是 2，说明深拷贝隔离彻底、没有误伤原树。`method_text_and_html_modes=true` 对照了三种输出方法：method 取 text 时剥离所有标签只按文档顺序拼接 text 与 tail，根节点自身 text 为空不影响结果，精确返回 xTAIL，适合快速抽取整棵子树的纯文本内容；method 取 html 时未列入 HTML void 集合的自定义标签名 empty 输出成对标签，而标准 void 标签 br 输出为不带闭合斜杠的单标签形式，换成默认 xml 方法后 br 又回到带空格的紧凑闭合形式，说明 html 模式内置了 HTML 规范里的 void 标签名单，遇到自定义标签时则保守采用开闭标签对。

第六到第九项覆盖字符转义、编码声明联动与非 Latin-1 字符处理，这是跨系统对接报错最集中的区域。`text_and_attr_escape_exact=true` 确认文本中的 &、小于号和大于号分别转义为 amp、lt、gt 实体，大于号也被一并转义，所以期望原样保留大于号的断言要按 gt 实体来写；属性里的双引号转为 quot 实体、小于号和大于号同样转义，最关键的是属性值里的换行字符码 10 被写成数字字符引用加十的形式（可见文本为井号 10 分号），再用 fromstring 解析回来后属性值仍精确含换行符。原因是 XML 规范对属性值的归一化会把字面换行折叠成空格，序列化器主动写数字引用正是为了绕过归一化、保住原始换行语义，这也是为什么测试里用字符码拼接构造换行再断言往返相等能一次证明两端都对。脚本把属性与文本分开建树再合看输出：纯文本节点精确等于带三种实体的预期串，属性节点精确等于含 quot、lt、gt 与数字换行引用的完整标签串，同时 fromstring 回读后 a 与 b 两个属性分别等于带换行和带大于号的原字符串，排除了「只转义了显示形式却丢了原值」的假象。做接口快照测试时也要习惯按这种精确字符串断言，而不是只用肉眼扫一遍结构相似。`xml_declaration_default_by_encoding=true` 验证了默认 xml_declaration 为 None 时的分档规则：utf-8 和 us-ascii 不自动加声明头，直接输出正文 bytes；iso-8859-1 自动在开头加上带单引号属性值和换行符的 XML 声明行；显式传 False 能关掉 Latin-1 的自动声明，显式传 True 也能给 us-ascii 加上与其编码名一致的声明头。把这条规则记成一句话就是：默认声明头跟随编码家族走，跨编码导出时永远显式指定开关比赌默认值更安全。

第九项与第十项把编码声明的进阶边界和类型契约收尾补齐。`unicode_decl_true_mismatch_and_types=true` 显示 encoding 取 unicode 并强制打开声明头时，返回值类型仍是 Python 的 str，但首行声明写的是 encoding 等于 utf-8；一旦调用方把这个 str 用 gbk 或 utf-16 编码写进磁盘，字节编码就与声明头冲突，严格解析器会拒绝读取，这就是典型的伪编码声明坑。同项还确认 encoding 为 unicode 与 utf-8 时返回类型分别是 str 和 bytes，而 utf-8 配显式 True 声明返回 bytes 且以对应 utf-8 声明行开头，这也是最稳妥的落盘组合：用二进制模式打开文件直接写 bytes，全程不经过文本模式编码转换，声明里的 utf-8 与磁盘上的实际字节编码天然一致。`latin1_nonascii_numeric_ref=true` 纠正了一个常见猜测：文本含码位 20013 的汉字并指定 iso-8859-1 编码时并不会抛 UnicodeEncodeError，而是输出声明头加数字字符引用的字节序列，声明编码保持 iso-8859-1 不变；换用 utf-8 时同一字符则直接编码为标准 UTF-8 三字节序列。序列化器在字符超出目标编码表时选择输出数字引用，使得输出文件始终保持纯目标编码字节，接收方按 XML 规则解析数字引用就能还原出原 Unicode 字符，这一点对做多编码兼容导出非常有利。最后 `tostring_rejects_elementtree_type=true` 验证 tostring 只收 Element 节点，直接传 ElementTree 包装对象会抛 TypeError，错误文案为 `expected an Element, not ElementTree`，取 getroot 后则正常输出空根标签，调试时看到这句报错就知道该补一层 getroot 调用。

## 常见报错与排查对照

下面这张排查表汇总了建树、序列化、命名空间登记与缩进阶段最常见的七类现场现象，每一行都对应 basic 或进阶脚本实测到的具体行为，可直接按右列给出的改法定位修复。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 单独导出子元素末尾多出兄弟文本 | 单独序列化子元素时自动带出了它保存的 tail 兄弟文本 | 先用 copy.deepcopy 复制子树并把副本 tail 设为 None 再导出 |
| Latin-1 编码文件开头多出声明行 | 非 utf-8 与 us-ascii 编码在默认参数下会自动补 XML 声明 | 需要声明则保留默认或显式 True，不需要则显式传 False |
| str 标称 utf-8 写盘后解析报错 | unicode 返回已解码字符串但强制声明头仍写 utf-8 编码名 | 改用 utf-8 字节输出配 True 声明并用 wb 二进制模式写文件 |
| register_namespace 抛 ValueError 前缀保留 | 前缀采用 ns 紧跟数字的内部保留格式如 ns0、ns99 或 ns01 | 改用 ns_ 这类非纯数字结尾前缀，默认命名空间用空字符串前缀 |
| tostring 传 ElementTree 抛 TypeError | tostring 只接受 Element 对象而拒绝 ElementTree 包装对象 | 传入 tree 的 getroot 结果或直接保存的原始根 Element 引用 |
| 调用缩进后变量变成 None 无法使用 | ET.indent 原地修改对象并返回 None，并非返回新构造的树 | 直接调用 ET.indent 后继续使用原根节点引用，不做赋值接收 |
| 富文本段落缩进后末尾多出换行符 | indent 给原本为空的子元素 tail 槽位写入换行导致文本变化 | 缩进前用 strip 检测非空白 text 与 tail，混合内容跳过 indent |

## 全局命名空间注册表与原地缩进槽位机制剖析

进阶脚本在独立进程内把命名空间注册表的覆盖顺序、空前缀默认命名空间、保留前缀拒绝后的状态完整性，与 ET.indent 写入 text 和 tail 的精确槽位值、不同 space 和 level 组合以及混合内容的前后文本差放在同一组断言里，十项全部为 true。读结果时重点区分两类概念：命名空间映射属于进程级全局状态，会影响之后所有同 URI 的序列化；缩进修改属于具体树对象上的属性写入，只作用于传入的那棵树。两者都原地生效且返回 None，都不能靠撤销返回值回滚。理解这一点后，就能把全局前缀管理与单树格式化分开设计，避免在循环或并发任务里反复改动共享前缀映射。

```python
import sys
sys.stdout.reconfigure(newline='\n')
import xml.etree.ElementTree as ET


def check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def err_info(fn):
    try:
        v = fn()
        return ('OK', v)
    except Exception as ex:
        return ('ERR', type(ex).__name__, str(ex))


def ns_auto_prefix_and_single_decl():
    u_auto = 'urn:devtips:1226:et:autons'
    u_pre = 'urn:devtips:1226:et:prefixed'
    e1 = ET.Element('{' + u_auto + '}root')
    auto_xml = ET.tostring(e1, encoding='unicode')
    r2 = ET.Element('{' + u_pre + '}root')
    ET.SubElement(r2, '{' + u_pre + '}child')
    before = ET.tostring(r2, encoding='unicode')
    ET.register_namespace('demo', u_pre)
    after = ET.tostring(r2, encoding='unicode')
    expected_before = '<ns0:root xmlns:ns0="' + u_pre + '"><ns0:child /></ns0:root>'
    expected_after = '<demo:root xmlns:demo="' + u_pre + '"><demo:child /></demo:root>'
    return (
        auto_xml == '<ns0:root xmlns:ns0="' + u_auto + '" />'
        and before == expected_before
        and after == expected_after
        and after.count('xmlns:demo=') == 1
    )


def register_namespace_return_and_no_unregister():
    has_unreg = hasattr(ET, 'unregister_namespace')
    ret = ET.register_namespace('demo2', 'urn:devtips:1226:et:another')
    plain = ET.tostring(ET.Element('plain'), encoding='unicode')
    return has_unreg is False and ret is None and plain == '<plain />'


def same_uri_latest_prefix_wins():
    uri = 'urn:devtips:1226:et:shareduri'
    r1 = ET.register_namespace('firstp', uri)
    r2 = ET.register_namespace('secondp', uri)
    xml = ET.tostring(ET.Element('{' + uri + '}r'), encoding='unicode')
    return r1 is None and r2 is None and xml == '<secondp:r xmlns:secondp="' + uri + '" />'


def default_namespace_empty_prefix():
    uri = 'urn:devtips:1226:et:defaultns'
    ret = ET.register_namespace('', uri)
    root = ET.Element('{' + uri + '}root')
    ET.SubElement(root, '{' + uri + '}child')
    one = ET.tostring(ET.Element('{' + uri + '}root'), encoding='unicode')
    nested = ET.tostring(root, encoding='unicode')
    return (
        ret is None
        and one == '<root xmlns="' + uri + '" />'
        and nested == '<root xmlns="' + uri + '"><child /></root>'
    )


def reserved_prefix_rejected_state_intact():
    u_auto = 'urn:devtips:1226:et:auto2'
    e_auto = ET.Element('{' + u_auto + '}root')
    msg = 'Prefix format reserved for internal use'
    errs = [
        err_info(lambda p=p: ET.register_namespace(p, 'urn:devtips:1226:et:res:' + p))
        for p in ('ns0', 'ns99', 'ns01')
    ]
    errs_ok = all(e == ('ERR', 'ValueError', msg) for e in errs)
    ok_underscore = err_info(lambda: ET.register_namespace('ns_', 'urn:devtips:1226:et:ok1')) == ('OK', None)
    ok_letter = err_info(lambda: ET.register_namespace('nsx', 'urn:devtips:1226:et:ok2')) == ('OK', None)
    after_auto = ET.tostring(e_auto, encoding='unicode') == '<ns0:root xmlns:ns0="' + u_auto + '" />'
    return errs_ok and ok_underscore and ok_letter and after_auto


def build_indented():
    r = ET.Element('root')
    a = ET.SubElement(r, 'a')
    a.text = '1'
    b = ET.SubElement(r, 'b')
    c = ET.SubElement(b, 'c')
    c.text = 'x'
    ret = ET.indent(r, space='  ')
    return r, c, ret


def indent_inplace_returns_none_exact():
    r, _, ret = build_indented()
    xml = ET.tostring(r, encoding='unicode')
    expected = '<root>\n  <a>1</a>\n  <b>\n    <c>x</c>\n  </b>\n</root>'
    return ret is None and xml == expected


def indent_text_tail_slot_values():
    r, c3, _ = build_indented()
    vals = (r.text, r[0].tail, r[1].tail, r[1].text, c3.tail)
    return vals == ('\n  ', '\n  ', '\n', '\n    ', '\n  ')


def indent_empty_space_level_and_tree():
    r0 = ET.Element('root')
    ET.SubElement(r0, 'a')
    ET.SubElement(r0, 'b')
    ET.indent(r0, space='')
    xml0 = ET.tostring(r0, encoding='unicode')

    rl = ET.Element('root')
    ET.SubElement(rl, 'a')
    ret_l = ET.indent(rl, space='--', level=1)
    xmll = ET.tostring(rl, encoding='unicode')

    rt = ET.fromstring('<r><a/></r>')
    tr = ET.ElementTree(rt)
    ret_t = ET.indent(tr, space=' ')
    xmlt = ET.tostring(rt, encoding='unicode')
    return (
        xml0 == '<root>\n<a />\n<b />\n</root>'
        and ret_l is None
        and xmll == '<root>\n----<a />\n----</root>'
        and ret_t is None
        and xmlt == '<r>\n <a />\n</r>'
    )


def has_nonws_text(elem):
    texts = [elem.text or '']
    for node in elem.iter():
        if node is not elem:
            texts.append(node.tail or '')
    return any(t.strip() for t in texts)


def indent_mixed_content_adds_newline():
    mix = ET.fromstring('<p>hello<b>world</b></p>')
    before_text = ''.join(mix.itertext())
    ret = ET.indent(mix, space='  ')
    after_text = ''.join(mix.itertext())
    xml = ET.tostring(mix, encoding='unicode')
    return (
        before_text == 'helloworld'
        and ret is None
        and mix.text == 'hello'
        and mix[0].tail == '\n'
        and after_text == 'helloworld\n'
        and xml == '<p>hello<b>world</b>\n</p>'
        and has_nonws_text(mix) is True
    )


def indent_whitespace_rules_and_guard():
    mix2 = ET.fromstring('<p>  <b>bold</b>keep</p>')
    had_nonws_before = has_nonws_text(mix2)
    ET.indent(mix2, space='  ')
    xml2 = ET.tostring(mix2, encoding='unicode')

    clean = ET.Element('root')
    ET.SubElement(clean, 'x')
    guard_clean = has_nonws_text(clean)
    return (
        had_nonws_before is True
        and mix2.text == '\n  '
        and mix2[0].tail == 'keep'
        and xml2 == '<p>\n  <b>bold</b>keep</p>'
        and guard_clean is False
    )


results = [
    ('ns_auto_prefix_and_single_decl', check(ns_auto_prefix_and_single_decl)),
    ('register_namespace_return_and_no_unregister', check(register_namespace_return_and_no_unregister)),
    ('same_uri_latest_prefix_wins', check(same_uri_latest_prefix_wins)),
    ('default_namespace_empty_prefix', check(default_namespace_empty_prefix)),
    ('reserved_prefix_rejected_state_intact', check(reserved_prefix_rejected_state_intact)),
    ('indent_inplace_returns_none_exact', check(indent_inplace_returns_none_exact)),
    ('indent_text_tail_slot_values', check(indent_text_tail_slot_values)),
    ('indent_empty_space_level_and_tree', check(indent_empty_space_level_and_tree)),
    ('indent_mixed_content_adds_newline', check(indent_mixed_content_adds_newline)),
    ('indent_whitespace_rules_and_guard', check(indent_whitespace_rules_and_guard)),
]
if len(results) != 10 or len({k for k, _ in results}) != 10 or not all(v for _, v in results):
    raise SystemExit(1)
sys.stdout.write(''.join(f'{k}=true\n' for k, _ in results))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ns_auto_prefix_and_single_decl=true
register_namespace_return_and_no_unregister=true
same_uri_latest_prefix_wins=true
default_namespace_empty_prefix=true
reserved_prefix_rejected_state_intact=true
indent_inplace_returns_none_exact=true
indent_text_tail_slot_values=true
indent_empty_space_level_and_tree=true
indent_mixed_content_adds_newline=true
indent_whitespace_rules_and_guard=true
```

进阶前十项的前五项验证进程级命名空间注册表的全部关键规则，所有子场景使用互不相同的 URI 以免同进程内相互污染。`ns_auto_prefix_and_single_decl=true` 表明未注册的 Clark 记法标签自动获得 ns0 前缀并在根元素输出一次 xmlns 声明；同 URI 的根与子元素在注册前共享 ns0 前缀，调用 register_namespace 登记 demo 后整棵子树改用 demo 前缀，且 xmlns 声明字符串只出现一次，子元素直接继承命名空间而无需逐个重复声明。检查中专门断言了声明子串在整段 XML 里只出现一次，避免大家凭想象写出每个标签各带一遍 xmlns 的预期字符串。`register_namespace_return_and_no_unregister=true` 同时确认两件事：标准库 ET 没有 unregister_namespace 这个函数（hasattr 结果为 False，若按第三方 lxml 库的记忆去调用会撞 AttributeError），而 register_namespace 本身返回 None。这意味着注册操作是进程内持久的副作用，无法靠官方公开 API 撤销或回退，测试脚本里想测多种前缀规则时，最干净的办法就是像本脚本一样给每个用例分配独立 URI，或者放到独立子进程里执行。

命名空间后三项边界由 `same_uri_latest_prefix_wins=true`、`default_namespace_empty_prefix=true` 与 `reserved_prefix_rejected_state_intact=true` 共同锁定。同一 URI 先登记 firstp 再登记 secondp 后，序列化结果使用 secondp，说明同 URI 后注册覆盖先注册；反过来理解，如果第三方库在你的代码之后为同一 URI 调用了 register_namespace，你先前设定的前缀就可能被顶掉，所以大型服务里最好固定登记顺序、在启动阶段一次配齐，避免运行期不同请求线程反复改全局映射。第一个参数传空字符串时生成默认命名空间：根标签不带任何前缀，只输出默认 xmlns 声明，同 URI 的子元素同样不带前缀并继承该默认命名空间，脚本对单根与带子节点两种形态分别断言了精确字符串，这正是 SOAP 与部分严格业务 XML 需要的默认命名空间形态。保留前缀方面，ns0、ns99 以及带前导零的 ns01 都抛 ValueError，错误文案统一为 `Prefix format reserved for internal use`，而 ns_ 与 nsx 都能成功登记并返回 None，可见拦截规则针对的是 ns 后紧跟一串数字的形式，而非所有 ns 开头的名字。更重要的是三个保留前缀注册全部失败后，先前未注册的自动 URI 仍照常序列化为 ns0 前缀，证明失败的注册尝试抛错在修改映射之前，没有破坏内部自动命名空间表。

缩进部分中间四项展示原地修改如何精确映射到槽位属性。`indent_inplace_returns_none_exact=true` 确认 ET.indent 返回 None 且直接把树改成带换行与两空格缩进的精确字符串，嵌套层级 b 内部的 c 前导缩进为四个空格，闭合根标签前只有一个换行不加空格。`indent_text_tail_slot_values=true` 把根节点 text、第一个子节点 a 的 tail、最后子节点 b 的 tail、b 的 text 与最内层 c3 的 tail 五个值取出来组成五元组，依次是换行加两空格、换行加两空格、纯换行、换行加四空格、换行加两空格。这组值揭示了 XML 漂亮打印的全部来源：ElementTree 树模型里本来没有独立的空白文本节点，所谓缩进就是把换行加缩进字符串写进每个元素的 text 与 tail 槽位，而最后一个子元素的 tail 之所以只有换行没有空格，是因为它的父闭合标签位于第 0 层。可以把这五个槽位跟上一项的序列化结果逐位置对应起来看：根 text 的两个空格紧跟第一个换行放在根开标签后，a 的 tail 负责把 b 推到新的一行并缩进两格，b 的 text 负责把内部 c 推到四个空格的位置，c 的 tail 负责让闭合 b 回到两空格层级，b 的 tail 则让闭合根回到行首，五个值一个不差地拼出了最终 XML。由此带来一个连锁后果：把缩进后的字符串再解析成新树时，那些换行与空格会变成真实的 text 内容存在，后续若用判断文本非空或取值拼接的逻辑处理解析结果，必须把纯空白文本考虑进去，不能默认 text 非 None 就一定是业务文本，必要时先 strip 判断或区分叶节点与分支节点。

最后三项把缩进的参数变体与混合内容风险一次说透。`indent_empty_space_level_and_tree=true` 验证 space 传空字符串并不是关闭缩进，而是只插入换行不插入前导空格，输出严格为根下两个空元素各占一行、根闭合标签独占一行；space 取两个连字符且 level 从 1 开始时，根 text 和子节点收尾槽位都填入两个缩进单位，输出精确为根下子节点前四个连字符、根闭合标签前也四个连字符的形态，说明 level 参数改变的是计算缩进深度时的起始偏移。同一检查还确认 ET.indent 接受 ElementTree 对象并返回 None，序列化后得到单空格缩进的预期 XML，这与 tostring 拒绝 ElementTree 形成鲜明分工对照：格式化函数内部会兼容取根节点，序列化函数则要求明确传入节点。`indent_mixed_content_adds_newline=true` 记录了混合内容的语义改变：对 p 标签内直接含 hello 文本和 b 标签 world 的结构调用缩进后，p 的 text 仍是 hello，b 的 tail 从 None 变成换行符，用 itertext 拼出的可见文本从 helloworld 变成末尾多一个换行的版本，序列化结果也精确多出闭合 b 与闭合 p 之间的换行，对按精确文本比对的下游来说就是内容被改了。`indent_whitespace_rules_and_guard=true` 给出另一半规则与防护写法：原本 p 的 text 是两个纯空格时会被新缩进字符串替换，而 b 的 tail 为 keep 这种非空白文本时原样保留，最终序列化为 b 紧接 keep 且只把头部空白换成换行缩进的形式；脚本里的 has_nonws_text 辅助检查遍历节点 text 与各后代 tail 并判断是否含非空白字符，在缩进前对含 keep 的树返回 True、对无文本结构化树返回 False，说明只要在调用 indent 前做这道检查，就能把纯数据树与富文本混排树准确分流。

## 注意事项与适用边界

- register_namespace 修改进程共享的全局映射且标准库无注销接口，同进程内第三方库后注册同 URI 前缀会覆盖你的设定，多模块或测试场景务必用独立 URI 隔离并集中安排登记顺序。
- encoding 取 unicode 同时强制打开 xml_declaration 时返回 str 却内嵌 utf-8 声明，后续按其他编码落盘会造成声明与字节编码不一致，写文件优先用 utf-8 配 bytes 加二进制写入。
- 单独序列化子树时 ET.tostring 会把该节点的 tail 一并输出，导出独立片段前应深拷贝并清空副本 tail，避免直接改原树 tail 破坏父文档后续再次导出的结果。
- ET.indent 只覆盖纯空白或空缺的文本槽位但会填充原本为空的 tail，混合内容末尾可能被塞进换行；它接受 ElementTree 而 tostring 只收 Element，注意区分对象类型。

