---
title: Python GNUTranslations 内存解析 .mo：复数表达式沙盒、NUL 分隔与异常边界
slug: python-gettext-gnutranslations-mo-binary-plural
summary: 实测 GNUTranslations 内存 mo 解析与复数边界。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-28'
publishedAt: '2026-09-28'
tags:
- python
- gettext
- i18n
- mo
- plural
---

直接实例化 `gettext.GNUTranslations` 并传入内存字节流，就能在不调用 `gettext.install` 污染全局 `builtins` 的前提下，完整测试 `.mo` 目录解析、复数规则求值与异常回退边界。

GNU `.mo` 二进制文件以魔数 `0x950412de`（小端字节序存储）开头，固定 28 字节头部之后是原串与译文两张偏移表。`GNUTranslations` 在解析头部时只读取版本、条目数和两个表偏移，哈希表大小与偏移字段即使填非零值也会被忽略；所有字符串按表里的长度切片而不是扫描 NUL 终止符，因此原串末尾必须留有至少一个字节，否则因严格小于缓冲长度的判断抛 `OSError`。

复数条目在二进制里的 `msgid` 必须用 NUL 把单数与复数形式隔开，内部目录 `_catalog` 用 `(msgid1, 分支下标)` 元组作为键存放所有译文片段；单数条目的键则是普通字符串。`ngettext` 命中时按 `plural(n)` 返回的下标查字典，未命中时的回退判断却写死为 n == 1，这与三复数语言里 21 走第 0 分支的逻辑并不一致。

另外实测版本 3.13.10 的 `GNUTranslations` 实例上有 `gettext`、`ngettext`、`pgettext`、`npgettext`、`info`、`charset` 等方法，但没有 `find`，也没有旧版 `ugettext`。`Plural-Forms` 的表达式由标准库自带的受限词法解析器处理，函数名、属性点号和下划线开头名称都在初始化阶段被直接拒绝。

## 操作与核心参数

下面这段核心代码用 `struct.pack` 在内存里按 GNU `.mo` 格式手工拼装目录二进制（含小端魔数、偏移表和 NUL 结尾字符串），然后用 `io.BytesIO` 包装交给 `GNUTranslations`，依次打印英德式复数选择、斯拉夫三复数规则在 7 个关键 n 值下的分支命中、metadata 字典、ISO-8859-1 非 UTF-8 解码、损坏文件异常类型与危险表达式拒绝结果。

全程零磁盘读写、不触碰 `gettext.install`，直接保存为 `gettext_core.py` 运行即可，所有打印值都经 `ascii` 转义或本身就是 ASCII：

```python
import builtins
import gettext
import io
import struct

def make_mo(pairs, metadata=None, endian='<'):
    items = []
    if metadata is not None:
        items.append((b'', metadata if isinstance(metadata, bytes) else metadata.encode('utf-8')))
    for k, v in pairs:
        kb = k.encode('utf-8') if isinstance(k, str) else k
        vb = v.encode('utf-8') if isinstance(v, str) else v
        items.append((kb, vb))
    items.sort(key=lambda kv: kv[0])
    n = len(items)
    data_off = 28 + 16 * n
    orig, trans, blob = [], [], bytearray()
    for kb, vb in items:
        orig.append((len(kb), data_off + len(blob)))
        blob += kb + b'\x00'
        trans.append((len(vb), data_off + len(blob)))
        blob += vb + b'\x00'
    out = bytearray(struct.pack(endian + '7I', 0x950412de, 0, n, 28, 28 + 8 * n, 0, 0))
    for ln, off in orig:
        out += struct.pack(endian + '2I', ln, off)
    for ln, off in trans:
        out += struct.pack(endian + '2I', ln, off)
    out += blob
    return bytes(out)

def load(pairs, meta):
    return gettext.GNUTranslations(io.BytesIO(make_mo(pairs, meta)))

def err_str(fn):
    try:
        fn()
        return 'NO ERROR'
    except Exception as e:
        return f'{type(e).__module__}.{type(e).__name__}: {e}'

had_builtin_under = hasattr(builtins, '_')
hdr_en = b'Content-Type: text/plain; charset=UTF-8\nMIME-Version: 1.0\nPlural-Forms: nplurals=2; plural=(n != 1);\n'
t_en = load([('hello', 'world'), (b'item\x00items', b'ITEM_SG\x00ITEM_PL')], hdr_en)
print('gettext hello =', t_en.gettext('hello'))
print('gettext missing fallback =', t_en.gettext('missing-key'))
print('ngettext n=0,1,2 =', [t_en.ngettext('item', 'items', n) for n in (0, 1, 2)])
print('gettext item on plural entry =', t_en.gettext('item'))
print('ngettext missing n=1,2 =', [t_en.ngettext('none', 'nones', n) for n in (1, 2)])

slav = 'nplurals=3; plural=(n%10==1 && n%100!=11 ? 0 : n%10>=2 && n%10<=4 && (n%100<10 || n%100>=20) ? 1 : 2);'
hdr_s = f'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: {slav}\n'.encode('ascii')
t_s = load([(b'file\x00files', b'FORM_A\x00FORM_B\x00FORM_C')], hdr_s)
ns = [1, 2, 5, 11, 21, 22, 25]
print('slavic n values =', ns)
print('slavic chosen translations =', [t_s.ngettext('file', 'files', n) for n in ns])
print('slavic missing n=1 vs 21 =', t_s.ngettext('absent', 'absents', 1), '/', t_s.ngettext('absent', 'absents', 21))

print('info dict =', t_en.info())
print('charset =', t_en.charset())
hdr_l1 = b'Content-Type: text/plain; charset=iso-8859-1\nPlural-Forms: nplurals=2; plural=(n != 1);\n'
t_l1 = load([(b'caf\xe9-key', b'caf\xe9-val')], hdr_l1)
print('latin1 decoded =', ascii(t_l1.gettext('caf\xe9-key')), 'charset =', t_l1.charset())

print('bad magic =', err_str(lambda: gettext.GNUTranslations(io.BytesIO(b'\x78\x56\x34\x12' + b'\x00' * 32))))
print('truncated 4 bytes =', err_str(lambda: gettext.GNUTranslations(io.BytesIO(b'\xde\x12\x04\x95'))))
for expr in ('abs(n)', 'n.__class__', '__import__("os")'):
    hdr_bad = f'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2; plural={expr};\n'.encode('ascii')
    print(f'plural expr {expr} ->', err_str(lambda h=hdr_bad: load([(b'x', b'y')], h)))
print('builtins underscore polluted =', (hasattr(builtins, '_') != had_builtin_under))
```

| 构造与使用要点 | 本机实测行为与返回值 | 构造与使用要点 |
|---|---|---|
| GNUTranslations 构造 | 签名为 (self, fp=None)，读取整个文件类对象到内存按魔数自动识别大小端 | 传 io.BytesIO(mo_bytes) 即可；无需调用 install 全局注入下划线函数 |
| msgid 与 _catalog 键 | 无 NUL 存字符串键；含一个 NUL 的复数原串按 NUL 前文本生成 (msgid, i) 元组键 | 复数原串二进制必须含一个 NUL 分隔单复数；多一个 NUL 会抛 ValueError |
| ngettext 与 gettext | ngettext 按 plural(n) 查元组键；未命中回退按 n == 1 判断返回第 1 或第 2 参数 | n=21 在斯拉夫规则下命中第 0 分支，但缺译文时回退参数 2 而非参数 1 |
| info 与 charset 方法 | info 返回小写键字典并合并折行；charset 返回头部 charset= 后原始子串 | charset= 必须小写且无额外分号参数；头部行本身必须按 UTF-8 可解码 |
| Plural-Forms 头部 | 按分号切分后用下标取第二段，再找子串 plural=；缺省规则为 int(n != 1) | 分号与等号写法要紧凑；plural 等号两侧加空格会触发 IndexError |
| c2py 受限复数表达式编译器 | 仅允许 n、整数、算术与布尔比较和三元运算；限制长度 1000 与括号深度 20 | 函数名、点号、方括号、字符串及双下划线名称一律抛 ValueError 拒绝 |

## 在无 msgfmt 工具的 CI 环境中离线测试多语言复数与回退

设想你要为一个跨语言命令行工具写离线集成测试：CI 环境里没有 `.po` 编译工具，也不允许往系统目录写 `.mo` 文件，你希望测试代码自己在内存里构造带多种语言规则的 `.mo` 二进制，验证翻译类在多复数分支、非 UTF-8 字符集、上下文消歧以及恶意或损坏资源下的表现。用 `gettext.GNUTranslations(io.BytesIO(blob))` 直接实例化是最干净的路径，因为它只依赖传入的文件类对象，既不扫描 `LOCALE` 目录也不修改全局 `_`。

真正容易卡住的地方首先是二进制格式细节。用 `struct.pack('<7I', ...)` 写头部时，第 1 个 32 位字是魔数 `0x950412de`，第 2 个是版本号（主版本号为 `version >> 16`，合法主版本是 `VERSIONS` 里的 0 和 1，实测版本字 `1` 或 `0x10000` 都能通过，而 `0xdeadbeef` 主版本算出 57005 会报 `Bad version number 57005`），第 3 个是字符串条数 N，接着是原串表偏移和译文表偏移（通常分别为 28 和 `28 + 8*N`）。两张表每项是 `<2I` 的长度与偏移对，字符串本体按偏移顺序紧凑存放并在末尾各补一个 NUL。实测原串或译文最后一个字节紧贴文件末尾、连补位的 NUL 都没有时，解析器因 `tend < buflen` 判断不通过抛 `OSError: File is corrupt`，而偏移超出文件可切出 8 字节表项时抛的是 `struct.error`。

第二个大坑是复数条目的键构造。只在 Python 字典里写 `{'item': ...}` 再拼进 `.mo` 会得到没有 NUL 的普通 `msgid`，解析后存进 `_catalog` 的是字符串键 `'item'`，结果调用 `ngettext('item', ...)` 时查元组键 `('item', 下标)` 永远未命中，全部静默走回退分支！必须把二进制 `msgid` 写成单数加 NUL 再加复数的形式；如果误放两个 NUL，`msg.split` 解包会直接抛 `ValueError` 提示解包值过多。

第三个坑在头部文本解析。`Content-Type` 的值是用 .split('charset=')[1] 提取编码名的：写成 charset=UTF-8; format=flowed 会把后面的分号参数一起拼进编码名，导致解码时报 `unknown encoding`；写成大写 Charset= 则直接因找不到下标抛 `IndexError`。`Plural-Forms` 里 plural= 两侧也不能加空格（写成 plural = ... 会报 `IndexError`）。不过 `c2py` 对表达式的安全限制非常严格，连 `abs(n)` 这样的内置函数调用都会在词法阶段被当作非法标识符拒绝，不会执行任何外部代码。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import builtins
import gettext
import inspect
import io
import struct
import warnings

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def err_info(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e), str(e))


def build_mo(entries, metadata=None, endian='<', version=0):
    pairs = []
    if metadata is not None:
        pairs.append((b'', metadata if isinstance(metadata, bytes) else metadata.encode('utf-8')))
    for k, v in entries:
        kb = k if isinstance(k, bytes) else k.encode('utf-8')
        vb = v if isinstance(v, bytes) else v.encode('utf-8')
        pairs.append((kb, vb))
    pairs.sort(key=lambda kv: kv[0])
    n = len(pairs)
    data_off = 28 + 16 * n
    orig_t, trans_t, blob = [], [], bytearray()
    for kb, vb in pairs:
        orig_t.append((len(kb), data_off + len(blob)))
        blob += kb + b'\x00'
        trans_t.append((len(vb), data_off + len(blob)))
        blob += vb + b'\x00'
    out = bytearray(struct.pack(endian + '7I', 0x950412de, version, n, 28, 28 + 8 * n, 0, 0))
    for ln, off in orig_t:
        out += struct.pack(endian + '2I', ln, off)
    for ln, off in trans_t:
        out += struct.pack(endian + '2I', ln, off)
    out += blob
    return bytes(out)


HDR_EN = b'Content-Type: text/plain; charset=UTF-8\nMIME-Version: 1.0\nPlural-Forms: nplurals=2; plural=(n != 1);\n'
SLAV_RULE = 'nplurals=3; plural=(n%10==1 && n%100!=11 ? 0 : n%10>=2 && n%10<=4 && (n%100<10 || n%100>=20) ? 1 : 2);'
HDR_SLAV = ('Content-Type: text/plain; charset=UTF-8\nMIME-Version: 1.0\nPlural-Forms: ' + SLAV_RULE + '\n').encode('ascii')


def make_en():
    return gettext.GNUTranslations(io.BytesIO(build_mo([
        (b'hello', b'world'), (b'item\x00items', b'ITEM_SG\x00ITEM_PL'),
    ], HDR_EN)))


def make_slav():
    return gettext.GNUTranslations(io.BytesIO(build_mo([
        (b'file\x00files', b'FORM_A\x00FORM_B\x00FORM_C'),
    ], HDR_SLAV)))


def c_singular_and_no_builtins():
    had_before = hasattr(builtins, '_')
    t = make_en()
    r = (
        str(inspect.signature(gettext.GNUTranslations.__init__)) == '(self, fp=None)'
        and str(inspect.signature(t.gettext)) == '(message)'
        and str(inspect.signature(t.ngettext)) == '(msgid1, msgid2, n)'
        and t.gettext('hello') == 'world'
        and t.gettext('missing-key') == 'missing-key'
        and type(t.gettext('hello')) is str
        and hasattr(builtins, '_') == had_before
    )
    return r
add('gnu_translations_memory_mo_singular_fallback_and_no_builtins_pollution', c_singular_and_no_builtins)


def c_ngettext_en():
    t = make_en()
    return (
        t.ngettext('item', 'items', 1) == 'ITEM_SG'
        and t.ngettext('item', 'items', 0) == 'ITEM_PL'
        and t.ngettext('item', 'items', 2) == 'ITEM_PL'
        and t.ngettext('item', 'items', -1) == 'ITEM_PL'
        and t.plural(1) == 0 and t.plural(0) == 1 and t.plural(2) == 1
        and type(t.plural).__name__ == 'function'
        and t.gettext('item') == 'ITEM_SG'
        and t.ngettext('none', 'nones', 1) == 'none'
        and t.ngettext('none', 'nones', 0) == 'nones'
    )
add('ngettext_english_rule_n0_n1_n2_and_missing_fallback', c_ngettext_en)


def c_plural_catalog_keys():
    t = make_slav()
    return (
        ('file', 0) in t._catalog and ('file', 1) in t._catalog and ('file', 2) in t._catalog
        and 'file' not in t._catalog
        and t._catalog[('file', 0)] == 'FORM_A'
        and t._catalog[('file', 1)] == 'FORM_B'
        and t._catalog[('file', 2)] == 'FORM_C'
        and t.gettext('file') == 'FORM_A'
        and t.gettext('files') == 'files'
    )
add('plural_msgid_nul_separator_tuple_catalog_keys_and_gettext_fallback_index', c_plural_catalog_keys)


def c_slavic_selection():
    t = make_slav()
    cases = {1: ('FORM_A', 0), 2: ('FORM_B', 1), 5: ('FORM_C', 2), 11: ('FORM_C', 2),
             21: ('FORM_A', 0), 22: ('FORM_B', 1), 25: ('FORM_C', 2)}
    direct_ok = all(t.ngettext('file', 'files', n) == s and t.plural(n) == idx for n, (s, idx) in cases.items())

    def ref_idx(n):
        if n % 10 == 1 and n % 100 != 11:
            return 0
        if n % 10 >= 2 and n % 10 <= 4 and (n % 100 < 10 or n % 100 >= 20):
            return 1
        return 2
    sweep_ok = all(t.plural(n) == ref_idx(n) for n in range(0, 201))
    missing_ok = (
        t.ngettext('absent', 'absents', 1) == 'absent'
        and t.ngettext('absent', 'absents', 21) == 'absents'
        and t.ngettext('absent', 'absents', 2) == 'absents'
        and t.ngettext('absent', 'absents', 5) == 'absents'
    )
    return direct_ok and sweep_ok and missing_ok
add('slavic_three_plural_branches_exact_for_1_2_5_11_21_22_25_and_sweep', c_slavic_selection)


def c_info_metadata():
    hdr = (
        b'Content-Type: text/plain; charset=UTF-8\n'
        b'MIME-Version: 1.0\n'
        b'Plural-Forms: nplurals=2; plural=(n != 1);\n'
        b'X-Custom: one\n two\n'
        b'#-#-#-#-# skip me #-#-#-#-#\n'
    )
    t = gettext.GNUTranslations(io.BytesIO(build_mo([(b'a', b'b')], hdr)))
    expected = {
        'content-type': 'text/plain; charset=UTF-8',
        'mime-version': '1.0',
        'plural-forms': 'nplurals=2; plural=(n != 1);',
        'x-custom': 'one\ntwo',
    }
    return (
        t.info() == expected
        and all(k == k.lower() for k in t.info().keys())
        and t.charset() == 'UTF-8'
        and t._catalog[''] == hdr.decode('utf-8')
        and t.gettext('') == hdr.decode('utf-8')
    )
add('info_metadata_lowercase_keys_folding_comment_skip_and_charset', c_info_metadata)


def c_latin1():
    hdr = b'Content-Type: text/plain; charset=iso-8859-1\nMIME-Version: 1.0\nPlural-Forms: nplurals=2; plural=(n != 1);\n'
    mo = build_mo([
        (b'caf\xe9-key', b'caf\xe9-val'),
        (b'r\xe9sum\xe9', b'R\xe9SUM\xe9'),
    ], hdr)
    t = gettext.GNUTranslations(io.BytesIO(mo))
    return (
        t.charset() == 'iso-8859-1'
        and t.info()['content-type'] == 'text/plain; charset=iso-8859-1'
        and t.gettext('caf\xe9-key') == 'caf\xe9-val'
        and t.gettext('r\xe9sum\xe9') == 'R\xe9SUM\xe9'
        and t.gettext('absent') == 'absent'
    )
add('iso_8859_1_charset_decodes_latin1_bytes_msgid_and_msgstr', c_latin1)


def c_corrupt_binary():
    e_magic = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo([(b'a', b'b')], HDR_EN)[:0] + struct.pack('<I', 0x12345678) + b'\x00' * 40)))
    e_empty = err_info(lambda: gettext.GNUTranslations(io.BytesIO(b'')))
    e_short4 = err_info(lambda: gettext.GNUTranslations(io.BytesIO(b'\xde\x12\x04\x95')))
    bad_off = struct.pack('<7I', 0x950412de, 0, 1, 99999, 100001, 0, 0) + b'\x00' * 64
    e_off = err_info(lambda: gettext.GNUTranslations(io.BytesIO(bad_off)))
    past_eof = struct.pack('<7I', 0x950412de, 0, 1, 28, 36, 0, 0) + struct.pack('<2I', 999, 50) + struct.pack('<2I', 1, 50) + b'a\x00b\x00'
    e_eof = err_info(lambda: gettext.GNUTranslations(io.BytesIO(past_eof)))
    return (
        e_magic is not None and e_magic[0] is OSError and 'Bad magic number' in e_magic[1]
        and e_empty == (struct.error, 'unpack requires a buffer of 4 bytes')
        and e_short4 == (struct.error, 'unpack requires a buffer of 16 bytes')
        and e_off == (struct.error, 'unpack requires a buffer of 8 bytes')
        and e_eof is not None and e_eof[0] is OSError and 'File is corrupt' in e_eof[1]
    )
add('corrupted_magic_short_header_bad_offsets_exact_exception_types', c_corrupt_binary)


def c_version_and_be():
    e_ver = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo([(b'a', b'b')], HDR_EN, version=0xdeadbeef))))
    e_ver2 = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo([(b'a', b'b')], HDR_EN, version=0x00020000))))
    t_v1 = gettext.GNUTranslations(io.BytesIO(build_mo([(b'a', b'b')], HDR_EN, version=1)))
    t_v1_1 = gettext.GNUTranslations(io.BytesIO(build_mo([(b'a', b'b')], HDR_EN, version=0x00010001)))
    t_be = gettext.GNUTranslations(io.BytesIO(build_mo([(b'hello', b'welt')], HDR_EN, endian='>')))
    return (
        gettext.GNUTranslations.VERSIONS == (0, 1)
        and e_ver is not None and e_ver[0] is OSError and 'Bad version number 57005' in e_ver[1]
        and e_ver2 is not None and e_ver2[0] is OSError and 'Bad version number 2' in e_ver2[1]
        and t_v1.gettext('a') == 'b' and t_v1_1.gettext('a') == 'b'
        and t_be.gettext('hello') == 'welt' and t_be.charset() == 'UTF-8'
        and t_be.ngettext('missing', 'missings', 2) == 'missings'
    )
add('revision_major_version_masking_and_big_endian_mo_support', c_version_and_be)


def c_plural_security():
    cases = [
        ('abs(n)', 'invalid token in plural form: abs'),
        ('__import__("os")', 'invalid token in plural form: __import__'),
        ('n.__class__', 'invalid token in plural form: .'),
        ('n.real', 'invalid token in plural form: .'),
        ('[1,2][n]', 'invalid token in plural form: ['),
        ('(lambda: 1)()', 'invalid token in plural form: lambda'),
        ('m', 'invalid token in plural form: m'),
        ('"x"', 'invalid token in plural form: "'),
    ]
    for expr, msg in cases:
        hdr = f'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2; plural={expr};\n'.encode('ascii')
        e = err_info(lambda h=hdr: gettext.GNUTranslations(io.BytesIO(build_mo([(b'x', b'y')], h))))
        if e != (ValueError, msg):
            return False
    return True
add('plural_forms_unsafe_calls_attrs_and_names_rejected_valueerror_at_init', c_plural_security)


def c_plural_default_and_syntax():
    t_def = gettext.GNUTranslations(io.BytesIO(build_mo([
        (b'item\x00items', b'P0\x00P1'),
    ], b'Content-Type: text/plain; charset=UTF-8\n')))
    h_nosemi = b'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2 plural=(n != 1);\n'
    h_space_eq = b'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2; plural = (n != 1);\n'
    h_tight = b'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2;plural=(n != 1);\n'
    e1 = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo([(b'x', b'y')], h_nosemi))))
    e2 = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo([(b'x', b'y')], h_space_eq))))
    t_tight = gettext.GNUTranslations(io.BytesIO(build_mo([(b'x\x00y', b'A\x00B')], h_tight)))
    return (
        t_def.plural(0) == 1 and t_def.plural(1) == 0 and t_def.plural(2) == 1
        and t_def.ngettext('item', 'items', 1) == 'P0' and t_def.ngettext('item', 'items', 0) == 'P1'
        and e1 is not None and e1[0] is IndexError and e1[1] == 'list index out of range'
        and e2 is not None and e2[0] is IndexError and e2[1] == 'list index out of range'
        and t_tight.ngettext('x', 'y', 2) == 'B'
    )
add('plural_forms_default_germanic_and_semicolon_equals_spacing_pitfalls', c_plural_default_and_syntax)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
gnu_translations_memory_mo_singular_fallback_and_no_builtins_pollution=true
ngettext_english_rule_n0_n1_n2_and_missing_fallback=true
plural_msgid_nul_separator_tuple_catalog_keys_and_gettext_fallback_index=true
slavic_three_plural_branches_exact_for_1_2_5_11_21_22_25_and_sweep=true
info_metadata_lowercase_keys_folding_comment_skip_and_charset=true
iso_8859_1_charset_decodes_latin1_bytes_msgid_and_msgstr=true
corrupted_magic_short_header_bad_offsets_exact_exception_types=true
revision_major_version_masking_and_big_endian_mo_support=true
plural_forms_unsafe_calls_attrs_and_names_rejected_valueerror_at_init=true
plural_forms_default_germanic_and_semicolon_equals_spacing_pitfalls=true
```

![Python GNUTranslations 内存解析 .mo：复数表达式沙盒、NUL 分隔与异常边界 终端实测输出截图](/images/python-gettext-gnutranslations-mo-binary-plural-output.png)

基础脚本的 10 项断言全部在纯内存中完成并以全 true 通过，下面解释每个输出键验证到的精确机制：

- 实例化与英德式复数回退：`gnu_translations_memory_mo_singular_fallback_and_no_builtins_pollution` 核对构造函数签名 (self, fp=None) 与实例方法签名 `(message)`、`(msgid1, msgid2, n)`，确认单数命中 `hello` 得到 `world`、未命中返回原 `msgid`，并对比实例化前后 `builtins` 中 `_` 属性是否存在完全不变。`ngettext_english_rule_n0_n1_n2_and_missing_fallback` 验证在规则为 n != 1 时，n=1 选第 0 项 `ITEM_SG`，而 n=0、n=2、甚至 n=-1 都因表达式非零而选第 1 项 `ITEM_PL`；`t.plural` 是一个函数对象，`t.gettext('item')` 对复数条目还会二次回退查 `(item, plural(1))` 从而返回第 0 分支译文。
- 复数目录键与斯拉夫三分支：`plural_msgid_nul_separator_tuple_catalog_keys_and_gettext_fallback_index` 确认带 NUL 的复数 `msgid` 在 `_catalog` 中只产生 `('file', 0)`、`('file', 1)`、`('file', 2)` 元组键而不产生纯字符串键 `'file'`，同时 `gettext('file')` 借二次查找拿到 `FORM_A`，而 `gettext('files')` 因无对应条目回退原文。`slavic_three_plural_branches_exact_for_1_2_5_11_21_22_25_and_sweep` 对题目指定的 n 序列 1、2、5、11、21、22、25 逐一核对选中译文依次为 `FORM_A`、`FORM_B`、`FORM_C`、`FORM_C`、`FORM_A`、`FORM_B`、`FORM_C`（分支下标 0、1、2、2、0、1、2），并对 0 到 200 全部整数与独立 Python 条件表达式交叉验证一致；同时确认未命中翻译时 n=21 回退到第二个参数 `absents` 而不是 `absent`，因为回退逻辑写死了 n == 1。
- metadata 与非 UTF-8 字符集：`info_metadata_lowercase_keys_folding_comment_skip_and_charset` 验证 `info()` 返回键全小写的字典，带前导空格的无冒号续行会合并进上一键的值（中间保留换行符），特殊五段 `#-#-#-#-#` 注释行被跳过，而 `t.charset()` 返回 `UTF-8`。`iso_8859_1_charset_decodes_latin1_bytes_msgid_and_msgstr` 用头部声明 `iso-8859-1` 配合真实 latin-1 高位字节 `0xe9` 的 `msgid` 与 `msgstr`，证明 `gettext` 会把它们都正确解码成 Unicode 字符串 `café` 相关文本。
- 损坏二进制与版本字节序：`corrupted_magic_short_header_bad_offsets_exact_exception_types` 区分了三类底层错误：坏魔数抛 `OSError`（消息含 `Bad magic number`），空字节串或只有 4 字节魔数抛 `struct.error`（消息分别为需要 4 字节和 16 字节缓冲），表偏移指向文件外导致切不出 8 字节表项也抛 `struct.error`，而字符串长度延伸到文件尾之外抛 `OSError`（含 `File is corrupt`）。`revision_major_version_masking_and_big_endian_mo_support` 验证版本号取高 16 位作主版本并与 `(0, 1)` 比对，同时大端 `.mo`（首四字节 `95 04 12 de`）被自动识别为 `BE_MAGIC` 并按大端解出完全相同的翻译。
- 表达式安全与头部语法坑：`plural_forms_unsafe_calls_attrs_and_names_rejected_valueerror_at_init` 对 `abs(n)`、`__import__("os")`、`n.__class__`、`n.real`、下标、lambda、变量名 `m` 和字符串常量共 8 个危险或非白名单表达式逐一验证：全部在构造实例时抛精确消息 `invalid token in plural form: ...` 的 `ValueError`，连解析阶段都不会放行，自然不存在执行副作用。`plural_forms_default_germanic_and_semicolon_equals_spacing_pitfalls` 则确认缺省没有 `Plural-Forms` 头时默认复数函数是 int(n != 1)，而头部漏分号或写成 plural =（等号两侧带空格）都会因 `.split` 取下标越界抛 `IndexError`，紧凑写法 plural= 前后不留空格则可正常解析。

## 常见报错与排查对照

`GNUTranslations` 的错误大量集中在构造阶段，且异常类型横跨 `OSError`、`struct.error`、`ValueError` 和 `IndexError`，并没有统一的自定义异常基类。排错时按下表对照精确消息与抛错时机，能快速定位是二进制表偏移、头部字符串格式还是复数表达式词法的问题。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `OSError` 消息含 `Bad magic number` | 文件前 4 字节既不是小端魔数 `0x950412de` 对应字节也不是大端魔数字节 | 核对二进制是否真是 `.mo` 而非 `.po` 文本；小端文件头 4 字节应为 `de 12 04 95` |
| `struct.error` 提示 `unpack requires a buffer of ...` | 文件不足 4 字节或不足 20 字节头部，或原串/译文表偏移指向超出文件末尾的位置 | 按 28 字节头、N×8 字节两张表、字符串区顺序检查偏移表里的长度和 offset 字段 |
| `OSError` 消息含 `File is corrupt` | 表项声明的字符串结束位置不小于整个缓冲区长度（例如末尾 NUL 被截掉） | 确保每个字符串后都保留 NUL 终止字节，且字符串区间严格落在文件范围内 |
| `ngettext` 返回的是原文而不是译文 | 构造 `.mo` 时复数 `msgid` 漏写中间 NUL，导致目录里只有字符串键没有元组键 | 复数 `msgid` 按 `单数字节 + b"\x00" + 复数字节` 拼接；译文各分支同样用 NUL 分隔 |
| `IndexError: list index out of range` 在初始化时 | `Plural-Forms` 缺分号或写 plural = 带空格，或 `Content-Type` 写成大写 `Charset` | 头部规范写 nplurals=2; plural=(n != 1); 与 charset=UTF-8，保持紧凑无多余空格 |
| `ValueError: invalid token in plural form: ...` | 复数表达式含函数调用、属性点号、其他变量名、字符串或非白名单符号 | 把复数规则改写成只含 `n`、整数、取余、比较运算、逻辑与或及三元表达式的标准 C 形式 |

## 进阶拆解：上下文键格式、回退陷阱与复数表达式编译器限制

进阶脚本继续只用内存字节构造 `.mo`，把视线转向底层目录键的精确形态、`ngettext` 在分支下标越界时的非直觉回退、`pgettext` 与 `npgettext` 的上下文分隔符、复数表达式编译器的运算符白名单与复杂度上限，以及 `add_fallback` 纯实例级翻译回退链。

这里有几个在常规 `gettext` 封装下几乎不会暴露、只有直接读取 `_catalog` 和 `plural` 才能看到的真实细节：例如缺失翻译时回退判断看的是原始 `n` 是否等于 1，而不是复数函数算出的分支下标是否为 0。

```python
import builtins
import gettext
import inspect
import io
import struct
import warnings

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def err_info(fn):
    try:
        fn()
        return None
    except Exception as e:
        return (type(e), str(e))


def build_mo_raw(pairs, endian='<', version=0, hash_fields=(0, 0)):
    pairs = sorted(pairs, key=lambda kv: kv[0])
    n = len(pairs)
    data_off = 28 + 16 * n
    orig_t, trans_t, blob = [], [], bytearray()
    for kb, vb in pairs:
        orig_t.append((len(kb), data_off + len(blob)))
        blob += kb + b'\x00'
        trans_t.append((len(vb), data_off + len(blob)))
        blob += vb + b'\x00'
    hs, ho = hash_fields
    out = bytearray(struct.pack(endian + '7I', 0x950412de, version, n, 28, 28 + 8 * n, hs, ho))
    for ln, off in orig_t:
        out += struct.pack(endian + '2I', ln, off)
    for ln, off in trans_t:
        out += struct.pack(endian + '2I', ln, off)
    out += blob
    return bytes(out)


def build_mo(d, metadata=None, **kw):
    pairs = []
    if metadata is not None:
        pairs.append((b'', metadata if isinstance(metadata, bytes) else metadata.encode('utf-8')))
    for k, v in d.items():
        kb = k if isinstance(k, bytes) else k.encode('utf-8')
        vb = v if isinstance(v, bytes) else v.encode('utf-8')
        pairs.append((kb, vb))
    return build_mo_raw(pairs, **kw)


META_EN = b'Content-Type: text/plain; charset=UTF-8\nMIME-Version: 1.0\nPlural-Forms: nplurals=2; plural=(n != 1);\n'


def c_binary_layout_hash_and_strict_buflen():
    mo = build_mo_raw([(b'', META_EN), (b'a', b'b'), (b'x\x00y', b'X0\x00X1')], hash_fields=(777, 888))
    magic, ver, n, moff, toff, hs, ho = struct.unpack('<7I', mo[:28])
    t = gettext.GNUTranslations(io.BytesIO(mo))
    e_strip = err_info(lambda: gettext.GNUTranslations(io.BytesIO(mo[:-1])))
    return (
        magic == 0x950412de and ver == 0 and n == 3
        and moff == 28 and toff == 28 + 24 and hs == 777 and ho == 888
        and t.gettext('a') == 'b' and t.gettext('x') == 'X0' and t.ngettext('x', 'y', 2) == 'X1'
        and e_strip is not None and e_strip[0] is OSError and 'File is corrupt' in e_strip[1]
    )
add('binary_layout_28_byte_header_ignored_hash_fields_and_strict_buflen_check', c_binary_layout_hash_and_strict_buflen)


def c_context_methods():
    t = gettext.GNUTranslations(io.BytesIO(build_mo_raw([
        (b'', META_EN),
        (b'c\x04one\x00c_many', b'C1\x00CN'),
        ('ctx2\x04apple'.encode('utf-8'), b'AP'),
    ])))
    return (
        gettext.GNUTranslations.CONTEXT == '%s\x04%s'
        and str(inspect.signature(t.pgettext)) == '(context, message)'
        and str(inspect.signature(t.npgettext)) == '(context, msgid1, msgid2, n)'
        and t.pgettext('ctx2', 'apple') == 'AP'
        and t.pgettext('ctx2', 'pear') == 'pear'
        and t.npgettext('c', 'one', 'many', 1) == 'C1'
        and t.npgettext('c', 'one', 'many', 2) == 'CN'
        and t.npgettext('other', 'one', 'many', 1) == 'one'
        and t.npgettext('other', 'one', 'many', 2) == 'many'
        and t._catalog.get('ctx2\x04apple') == 'AP'
        and t.gettext('ctx2\x04apple') == 'AP'
    )
add('context_pgettext_npgettext_separator_and_fallback_semantics', c_context_methods)


def c_ngettext_index_and_fallback():
    def make_t(expr, mstr):
        hdr = f'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2; plural={expr};\n'.encode('ascii')
        return gettext.GNUTranslations(io.BytesIO(build_mo_raw([(b'', hdr), (b'm\x00ms', mstr)])))
    t_mod = make_t('n % 3', b'P0\x00P1')
    t_mul = make_t('n * 10', b'P0\x00P1')
    t_sub = make_t('n - 1', b'P0\x00P1')
    return (
        [t_mod.ngettext('m', 'M', n) for n in (0, 1, 2)] == ['P0', 'P1', 'M']
        and t_mod.plural(2) == 2
        and [t_mul.ngettext('m', 'M', n) for n in (0, 1, 2)] == ['P0', 'm', 'M']
        and t_sub.plural(0) == -1
        and [t_sub.ngettext('m', 'M', n) for n in (0, 1, 2)] == ['M', 'P0', 'P1']
    )
add('ngettext_index_miss_returns_n_eq_1_fallback_not_plural_index_branch', c_ngettext_index_and_fallback)


def c_msgid_nul_and_msgstr_parts():
    e_multi = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo_raw([
        (b'', META_EN), (b'a\x00b\x00c', b'x\x00y'),
    ]))))
    t3 = gettext.GNUTranslations(io.BytesIO(build_mo_raw([
        (b'', META_EN), (b'x\x00y', b'A\x00B\x00EXTRA'),
    ])))
    tsing = gettext.GNUTranslations(io.BytesIO(build_mo_raw([
        (b'', META_EN), (b'solo', b'SOLO_STR'),
    ])))
    return (
        e_multi is not None and e_multi[0] is ValueError and e_multi[1] == 'too many values to unpack (expected 2)'
        and t3._catalog.get(('x', 2)) == 'EXTRA' and t3._catalog.get(('x', 3)) is None
        and [t3.ngettext('x', 'Y', n) for n in (0, 1, 2)] == ['B', 'A', 'B']
        and tsing.ngettext('solo', 'SOLO_PL', 1) == 'solo'
        and tsing.ngettext('solo', 'SOLO_PL', 0) == 'SOLO_PL'
        and tsing.gettext('solo') == 'SOLO_STR'
    )
add('msgid_multi_nul_valueerror_extra_msgstr_parts_stored_singular_ngettext_misses', c_msgid_nul_and_msgstr_parts)


def c_charset_pitfalls():
    e_tail = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo({'x': 'y'}, b'Content-Type: text/plain; charset=UTF-8; format=flowed\n'))))
    e_case = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo({'x': 'y'}, b'Content-Type: text/plain; Charset=UTF-8\n'))))
    t_q = gettext.GNUTranslations(io.BytesIO(build_mo({'x': 'y'}, b'Content-Type: text/plain; charset="UTF-8"\n')))
    e_l1_hdr = err_info(lambda: gettext.GNUTranslations(io.BytesIO(build_mo_raw([
        (b'', b'Content-Type: text/plain; charset=UTF-8\nX-Note: caf\xe9\n'), (b'a', b'b'),
    ]))))
    return (
        e_tail is not None and e_tail[0] is LookupError and 'UTF-8; format=flowed' in e_tail[1]
        and e_case is not None and e_case[0] is IndexError
        and t_q.charset() == '"UTF-8"' and t_q.gettext('x') == 'y'
        and e_l1_hdr is not None and e_l1_hdr[0] is UnicodeDecodeError
    )
add('content_type_charset_split_pitfalls_trailing_params_case_and_quotes', c_charset_pitfalls)


def c_c2py_operators():
    t_ops = gettext.GNUTranslations(io.BytesIO(build_mo({'x': 'y'},
        b'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=3; plural=(n == 1 ? 0 : n == 2 ? 1 : 2);\n')))
    t_arith = gettext.GNUTranslations(io.BytesIO(build_mo({'x': 'y'},
        b'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=3; plural=(n * 2 + 3) % 4;\n')))
    t_not = gettext.GNUTranslations(io.BytesIO(build_mo({'x': 'y'},
        b'Content-Type: text/plain; charset=UTF-8\nPlural-Forms: nplurals=2; plural=!(n == 1) && (n % 2 == 0);\n')))
    e_div2 = err_info(lambda: gettext.c2py('n // 2'))
    e_pow = err_info(lambda: gettext.c2py('n ** 2'))
    e_band = err_info(lambda: gettext.c2py('n & 1'))
    e_neg = err_info(lambda: gettext.c2py('-n'))
    return (
        [t_ops.plural(n) for n in (0, 1, 2, 3, 4)] == [2, 0, 1, 2, 2]
        and all(t_arith.plural(n) == (n * 2 + 3) % 4 for n in range(20))
        and all(t_not.plural(n) == int((not (n == 1)) and (n % 2 == 0)) for n in range(10))
        and [gettext.c2py('n / 2')(n) for n in (1, 2, 5, 7)] == [0, 1, 2, 3]
        and e_div2 == (ValueError, 'unexpected token in plural form: /')
        and e_pow == (ValueError, 'unexpected token in plural form: *')
        and e_band == (ValueError, 'invalid token in plural form: &')
        and e_neg == (ValueError, 'unexpected token in plural form: -')
    )
add('c2py_supported_arithmetic_bool_ternary_and_rejected_operators', c_c2py_operators)


def c_c2py_limits_and_types():
    long_expr = 'n' + ' + 0' * 251
    ok_expr = 'n' + ' + 0' * 249
    t = gettext.GNUTranslations(io.BytesIO(build_mo({'x': 'y'}, META_EN)))
    e_long = err_info(lambda: gettext.c2py(long_expr))
    e_deep = err_info(lambda: gettext.c2py('(' * 21 + 'n' + ')' * 21))
    d20 = gettext.c2py('(' * 20 + 'n' + ')' * 20)(1)
    e_str_n = err_info(lambda: t.plural('2'))
    return (
        len(long_expr) == 1005 and len(ok_expr) < 1000
        and e_long == (ValueError, 'plural form expression is too long')
        and e_deep == (ValueError, 'plural form expression is too complex')
        and d20 == 1 and gettext.c2py(ok_expr)(1) == 1
        and e_str_n == (TypeError, 'Plural value must be an integer, got str')
        and t.plural(True) == 0
    )
add('c2py_1000_char_20_paren_depth_limits_and_plural_arg_type_check', c_c2py_limits_and_types)


def c_methods_surface_and_fallback_chain():
    t1 = gettext.GNUTranslations(io.BytesIO(build_mo({'a': 'b'}, META_EN)))
    t2 = gettext.GNUTranslations(io.BytesIO(build_mo_raw([
        (b'', META_EN), (b'c', b'C-from-fb'), (b'm\x00ms', b'F0\x00F1'),
    ])))
    had_b = hasattr(builtins, '_')
    t1.add_fallback(t2)
    missing_methods = not hasattr(t1, 'find') and not hasattr(t1, 'ugettext') and not hasattr(t1, 'ungettext')
    present = all(hasattr(t1, m) for m in ('gettext', 'ngettext', 'pgettext', 'npgettext', 'info', 'charset', 'add_fallback'))
    return (
        missing_methods and present
        and str(inspect.signature(t1.add_fallback)) == '(fallback)'
        and t1.gettext('a') == 'b' and t1.gettext('c') == 'C-from-fb'
        and t1.ngettext('m', 'ms', 1) == 'F0' and t1.ngettext('m', 'ms', 2) == 'F1'
        and t1.gettext('zz') == 'zz'
        and hasattr(builtins, '_') == had_b
    )
add('instance_method_surface_no_find_and_add_fallback_chain_pure_memory', c_methods_surface_and_fallback_chain)


def c_magic_endianness():
    pairs = [(b'', META_EN), (b'hello', b'welt'), (b'x\x00y', b'X0\x00X1')]
    mo_le = build_mo_raw(pairs, endian='<')
    mo_be = build_mo_raw(pairs, endian='>')
    t_le = gettext.GNUTranslations(io.BytesIO(mo_le))
    t_be = gettext.GNUTranslations(io.BytesIO(mo_be))
    e_zero = err_info(lambda: gettext.GNUTranslations(io.BytesIO(b'\x00' * 40)))
    return (
        gettext.GNUTranslations.LE_MAGIC == 0x950412de
        and gettext.GNUTranslations.BE_MAGIC == 0xde120495
        and mo_le[:4] == b'\xde\x12\x04\x95'
        and mo_be[:4] == b'\x95\x04\x12\xde'
        and t_le.gettext('hello') == t_be.gettext('hello') == 'welt'
        and t_le.ngettext('x', 'y', 1) == t_be.ngettext('x', 'y', 1) == 'X0'
        and t_le.info() == t_be.info()
        and e_zero is not None and e_zero[0] is OSError and 'Bad magic number' in e_zero[1]
    )
add('le_and_be_magic_constants_bytes_and_identical_catalog_results', c_magic_endianness)


def c_empty_msgid_metadata_and_short20():
    mo_nometa = build_mo_raw([(b'a', b'b')])
    t_nometa = gettext.GNUTranslations(io.BytesIO(mo_nometa))
    short20 = b'\xde\x12\x04\x95' + b'\x00' * 16
    t_s20 = gettext.GNUTranslations(io.BytesIO(short20))
    return (
        t_nometa.gettext('') == ''
        and '' not in t_nometa._catalog
        and t_s20.gettext('anything') == 'anything'
        and t_s20.info() == {}
        and t_nometa.info() == {}
    )
add('empty_msgid_absent_catalog_returns_empty_and_zero_count_header_parse', c_empty_msgid_metadata_and_short20)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
binary_layout_28_byte_header_ignored_hash_fields_and_strict_buflen_check=true
context_pgettext_npgettext_separator_and_fallback_semantics=true
ngettext_index_miss_returns_n_eq_1_fallback_not_plural_index_branch=true
msgid_multi_nul_valueerror_extra_msgstr_parts_stored_singular_ngettext_misses=true
content_type_charset_split_pitfalls_trailing_params_case_and_quotes=true
c2py_supported_arithmetic_bool_ternary_and_rejected_operators=true
c2py_1000_char_20_paren_depth_limits_and_plural_arg_type_check=true
instance_method_surface_no_find_and_add_fallback_chain_pure_memory=true
le_and_be_magic_constants_bytes_and_identical_catalog_results=true
empty_msgid_absent_catalog_returns_empty_and_zero_count_header_parse=true
```

进阶脚本 10 项断言全部为 true，以下是逐项的实测结论与原因分析：

- 头部哈希字段忽略与文件尾严格判断：`binary_layout_28_byte_header_ignored_hash_fields_and_strict_buflen_check` 把 28 字节头里的哈希大小和哈希偏移故意填成 777 和 888，实例仍能正常翻译，因为 `_parse` 只用 `<4I` 读取偏移 4 到 20 的版本、条数和两张表位置，哈希字段完全不读。同时把合法 `.mo` 末尾的最后一个 NUL 字节去掉后立即抛 `OSError`（含 `File is corrupt`），印证了源码里的 `mend < buflen and tend < buflen` 是严格小于。
- 上下文消歧方法：`context_pgettext_npgettext_separator_and_fallback_semantics` 验证类常量 `CONTEXT` 就是 `'%s\x04%s'`（用 ASCII 码 0x04 分隔）。单数上下文条目在 `_catalog` 中以字符串 `'ctx2\x04apple'` 为键，`npgettext` 复数上下文条目则以 `('c\x04one', 0)` 这类元组为键（二进制 `msgid` 为上下文加 `\x04` 加单数形式，再接 NUL 与第二复数标识）。`pgettext` 未命中时返回原始 `message` 参数而不拼接上下文，`npgettext` 未命中同样按 n == 1 返回 `msgid1` 或 `msgid2`。
- 越界下标与 n == 1 回退陷阱：`ngettext_index_miss_returns_n_eq_1_fallback_not_plural_index_branch` 设计了三组规则对照：规则为 `n % 3` 时 n=2 算出分支 2 但目录只有分支 0 和 1，结果返回回退值 `M` 而不是抛 `IndexError`（因为底层是字典 `KeyError` 被捕获）；规则为 `n * 10` 时 n=1 分支是 10 未命中，回退返回 `msgid1` 即小写 `m`；规则为 `n - 1` 时 `plural(0)` 返回负数 `-1`，字典查找照样未命中返回 `M`，而 n=1 时分支恰好为 0 所以直接命中 `P0`——这证明命中路径完全看 `plural(n)`，回退路径完全看 n == 1。
- 多余 NUL 与多余译文片段：`msgid_multi_nul_valueerror_extra_msgstr_parts_stored_singular_ngettext_misses` 验证原串含两个 NUL 时 `msg.split(b'\x00')` 返回 3 个元素，解包成两个变量直接抛 `ValueError`（消息 `too many values to unpack (expected 2)`）；译文片段多于 `nplurals` 声明数时并不会被截断，第 3 段仍以 `('x', 2)` 存进目录，只是常用规则下标到不了它。反过来，普通无 NUL 的单数条目只存字符串键，对它调 `ngettext` 会全部走原文回退（n=1 返回第一个参数，n=0 返回第二个参数），永远不会返回该条目的单数译文。
- 编码声明与头部字节编码陷阱：`content_type_charset_split_pitfalls_trailing_params_case_and_quotes` 确认四件事：charset=UTF-8; format=flowed 因编码名被截成 UTF-8; format=flowed 抛 `LookupError`；大写 Charset=UTF-8 因找不到小写子串抛 `IndexError`；写成 charset="UTF-8" 时 `charset()` 返回带双引号的 `'"UTF-8"'`，但 Python 编码查找会规范化引号所以仍能解码；而头部行里若混入 latin-1 单字节 `0xe9`（不在 `charset` 解码阶段而在头部 `.decode()` 默认 UTF-8 阶段），构造时直接抛 `UnicodeDecodeError`。
- 表达式运算符白名单与复杂度护栏：`c2py_supported_arithmetic_bool_ternary_and_rejected_operators` 验证三元嵌套、`+`、`*`、`%`、一元 `!`、`&&` 与比较符都能正确编译求值；单斜杠 `/` 是真除法再经 `int()` 截断（`n / 2` 对 1、2、5、7 得到 0、1、2、3），而双斜杠 `//`、乘方 `**`、按位与 `&`、一元负号 `-n` 分别抛精确消息的 `ValueError`。`c2py_1000_char_20_paren_depth_limits_and_plural_arg_type_check` 验证表达式字符数达 1005 时抛 `plural form expression is too long`，括号嵌套深度 20 可通过而 21 抛 `plural form expression is too complex`；调用 `t.plural('2')` 传字符串因无法取整抛 `TypeError`，传布尔 `True` 则按整数 1 处理。
- 实例回退链与接口边界：`instance_method_surface_no_find_and_add_fallback_chain_pure_memory` 确认实例上确实没有 `find` 与 `ugettext` 系列方法，`add_fallback(fallback)` 签名仅为 `(fallback)`；挂上第二个实例后，主实例缺失的单数与复数键都会转发给后备实例翻译（未命中仍回退原文），全程不调用 `install` 所以不污染 `builtins`。`le_and_be_magic_constants_bytes_and_identical_catalog_results` 与 `empty_msgid_absent_catalog_returns_empty_and_zero_count_header_parse` 则补齐验证大小端常量与逐字节等价解析，以及无 metadata 时 `gettext('')` 返回空串、仅 20 字节零计数头可成功初始化空目录。

## 注意事项与适用边界

- 不要把 `gettext.install` 当作测试前置步骤——它会往 `builtins` 注入 `_` 并修改全局翻译状态；用 `gettext.GNUTranslations(io.BytesIO(mo_bytes))` 创建独立实例并只调实例方法，既能并行测试多套语言规则，也不会影响同进程其他代码的国际化查找。
- `ngettext` 的未命中回退写死为 n == 1 而非复数表达式分支是否为 0，在俄语等三复数语言里 n=21 命中第 0 分支译文但缺译时会回退到 `msgid2`；因此测试多语言复数时一定要同时断言「目录有译文」和「目录故意缺译文」两条路径的输出。
- `Plural-Forms` 表达式由 `c2py` 白名单解析器处理而非直接 `eval` 原始字符串，函数名、属性、字符串和下标都在初始化阶段被拒绝，可放心用危险字符串测试拒绝行为；但不要据此认为 `.mo` 文件整体不可信——头部字符集声明错误仍会触发 `IndexError` 或 `LookupError` 导致构造失败。
- 本文所有 `.mo` 结构偏移与错误消息均在 Python 3.13.10（CPython 标准库 `gettext.py` 纯 Python 实现）实测得出；跨小版本升级 Python 时建议重跑同样的内存构造断言，尤其是 `struct.error` 的具体消息文本、`VERSIONS` 支持范围以及 `c2py` 的长度和深度上限。

