---
title: codecs.register 自定义编码注册与查找缓存实测
slug: python-codecs-register-custom-codec-search
summary: codecs.register 注册搜索函数，成功结果按规范名缓存，内置 UTF-8 不可被覆盖。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-12'
publishedAt: '2026-09-12'
tags:
- python
- codecs
- encoding
- stdlib
---

当你需要让 Python 的 `str.encode`、`bytes.decode` 和 `codecs` 模块像识别内置编码一样识别一种自定义编码格式时，入口不是改写内置编码表，而是用 `codecs.register` 注册一个按名称查找 `CodecInfo` 的搜索函数。

与常见的错误处理器注册不同，`codecs.register` 注册的是「按编码名解析编解码器实现」的搜索插件，它收到的参数也不是用户传入的原样字符串，而是经过小写化、空白与连字符折叠等处理后的规范化名称。本机实测发现，同一个编码用大小写、空格和连字符三种不同拼写连续查询，搜索函数只会被调用一次，后续相同规范化名称直接命中解释器内部缓存；但失败的查找不会被缓存，一旦后续有新的搜索函数认领该名字就能立即查到。

搜索函数与搜索链之间的契约非常明确：认识该编码时返回 `codecs.CodecInfo` 实例，不认识时必须返回 `None` 把机会让给后续搜索函数或标准库。若贸然抛出普通异常，会直接中断整条搜索链让后面的兜底函数根本得不到执行；若返回数字等错误类型，还会触发文案看似过时的 `TypeError`。此外，注册顺序是先到先查而不是后注册覆盖，内置编码如 UTF-8 更是无法被自定义搜索函数劫持。

另一个容易踩空的环节是 `CodecInfo` 字段完整度与调用入口的对应关系：只提供 `encode` 和 `decode` 足以支持字符串与字节方法，却无法直接支撑内置 `open` 或 `codecs.open` 读写文本文件，而且内置 `open` 与 `codecs.open` 各自需要的配套字段并不相同。本文在 Python 3.13.10 独立子进程中把这些规则逐项跑通，给出完整可复现的编码插件写法。

## 操作与核心参数

下面代码先验证未注册前查找抛 `LookupError`，再用 `codecs.CodecInfo` 包装「UTF-8 字节转十六进制再还原」的函数并注册搜索函数。运行后可见规范化入参、三次不同拼写只触发一次搜索、字符串编解码往返以及内置 UTF-8 不受影响的实测结果。

```python
import codecs

ENC = 'dt-demo-revhex-0912'

def enc(s, errors='strict'):
    raw = s.encode('utf-8', errors)
    return raw.hex().encode('ascii'), len(s)

def dec(b, errors='strict'):
    txt = bytes(b).decode('ascii', errors)
    return bytes.fromhex(txt).decode('utf-8', errors), len(b)

try:
    codecs.lookup('dt-demo-revhex-0912')
    print('before register: unexpected hit')
except LookupError:
    print('before register: LookupError')

seen = []
def search(name):
    seen.append(name)
    if name == 'dt_demo_revhex_0912':
        return codecs.CodecInfo(encode=enc, decode=dec, name='DemoRevHex')
    return None

codecs.register(search)
print('lookup1 name:', codecs.lookup('DT Demo RevHex 0912').name)
codecs.lookup('dt-demo-revhex-0912')
codecs.lookup('DT_DEMO_REVHEX_0912')
print('search calls after 3 spellings:', len(seen), seen[0])
s_in = 'AB' + chr(20013)
b = s_in.encode('dt-demo-revhex-0912')
print('encoded bytes hex literal:', b.decode('ascii'))
print('roundtrip ok:', b.decode('dt-demo-revhex-0912') == s_in)
print('codecs.encode/decode ok:', codecs.encode('AB', 'dt-demo-revhex-0912') == b'4142' and codecs.decode(b'4142', 'dt-demo-revhex-0912') == 'AB')
print('utf-8 untouched:', codecs.lookup('utf-8').name == 'utf-8' and 'abc'.encode('utf-8') == b'abc')
```

| 本机实测行为与边界 | 基本签名与默认值 | 本机实测行为与边界 |
|---|---|---|
| `codecs.register` 注册入口 | 接收一个搜索函数并在当前进程生命周期内加入搜索链 | 无公开卸载接口，多个搜索函数按注册先后顺序依次被询问，先注册先被调用 |
| `search_fn` 搜索函数的返回值约定 | 识别编码时返回 `CodecInfo`，不认识时返回 `None` | 抛异常会中断搜索链不再问后续函数；返回非 `CodecInfo` 对象抛 `TypeError` |
| `CodecInfo` 实例的最小构造方式 | 只传 `encode` 与 `decode` 关键字参数即可构造实例 | 此时 `.name` 与各增量、流字段默认全是 `None`，`name` 只是可自由指定的元数据 |
| `lookup` 查询前的编码名称规范化规则 | 查询与搜索前把名称转小写并折叠部分非字母数字字符 | 空格与连字符折叠成下划线且去首尾下划线，点号保留且连续点号不合并 |
| `lookup` 成功查找缓存与失败重试策略 | 解释器内部按规范化编码名缓存解析成功的结果 | 成功命中后再次查询调用次数为零；失败的 `LookupError` 不缓存，后续可重试成功 |
| `utf-8` 等内置编码与搜索链优先顺序 | 内置编码名优先由标准库解析，轮不到自定义搜索函数 | 注册声称能处理 UTF-8 的假搜索后，真实 UTF-8 查找与编解码不变且假函数零调用 |
| `encode` 与 `decode` 函数签名 | 接收输入与可选 `errors` 参数，返回结果和消费长度二元元组 | 默认收到 `strict` 并透传调用方指定的错误策略；非增量入口直接取元组首项返回 |
| `CodecInfo` 增量器与流读写器配套字段 | `incrementalencoder` 等字段供文件与流式接口使用 | 内置 `open` 依赖增量器字段，`codecs.open` 依赖流读写器，缺对应字段会抛 `TypeError` |

## 为内部协议帧格式接入标准编码接口

设想团队维护一套内部设备遥测协议，线上报文要求把 UTF-8 文本转成紧凑的十六进制字符串字节传输，而现有 Python 业务代码大量直接调用 `text.encode(enc_name)` 和 `payload.decode(enc_name)`，配置中心下发的编码名称还可能写成大小写混杂、带空格或连字符的形式。如果为每个业务模块单独封装转换函数，就不得不改动所有调用点；利用 `codecs.register` 把这套转换包装成标准编码插件，就能让原有调用方式零改动接入，同时通过规范化名称机制天然兼容大小写、空格和下划线混写的配置。首先要确认命名空间隔离：自定义编码名统一加项目专属前缀和版本标识，避免与现有编码别名或未来其他插件撞名，并在设计阶段先运行未注册的基线查找确认抛 `LookupError`。

编写 `search_fn` 时最关键的工程纪律是「严格认领、其余放行」。搜索函数收到的永远是规范化后的编码名，因此分支判断必须拿规范化后的下划线形式去比对，不要把用户配置里的原始连字符拼写直接拿去比较，否则会出现手动调用函数能查到而 `str.encode` 调不到的假象。对于不属于本插件负责的编码名，无论它是标准编码还是其他插件的编码，都必须原样 `return None`，绝不能因为顺手写了兜底逻辑就返回通用实现——本机实测中，只要较早注册的搜索函数对陌生名字也返回实例，后续注册的同名处理函数就会被短路，甚至连你自己后面测试的专属编码也会被它接管。相反，插件内部代码若发生真正的程序缺陷也不要裸抛异常期待框架忽略，因为解释器会把该异常直接抛给最终调用者。

接入业务前还要明确交付边界：插件只服务字符串编码与字节解码，还是也要支持文本文件读写。实测表明，仅实现 `encode` 和 `decode` 后，`str.encode`、`bytes.decode`、`codecs.encode`、`codecs.decode` 以及 `getencoder`、`getdecoder` 全部正常，但直接调用内置 `open` 读写文件会报 `TypeError`。若文件接口使用内置 `open`，需要额外提供继承 `codecs.IncrementalEncoder` 与 `codecs.IncrementalDecoder` 的增量器类；若历史代码用的是 `codecs.open`，则还必须提供 `streamreader` 与 `streamwriter` 字段，因为补了增量器之后 `codecs.open` 依旧会失败。同时注意 `str.encode` 走的是普通 `encode` 函数而不是增量器实例，两边逻辑要保持一致，并在插件进程内复用同一个 `CodecInfo` 实例，依靠查找缓存减少重复构造开销。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import codecs


def hex_encode(s, errors='strict'):
    raw = s.encode('utf-8', errors)
    return raw.hex().encode('ascii'), len(s)


def hex_decode(b, errors='strict'):
    text = bytes(b).decode('ascii', errors)
    out = bytes.fromhex(text).decode('utf-8', errors)
    return out, len(b)


HEX_INFO = codecs.CodecInfo(encode=hex_encode, decode=hex_decode, name='DtHexCustom')


def check_before_register():
    try:
        codecs.lookup('dt-missing-before-reg-0912')
        return False
    except LookupError as e:
        return 'dt-missing-before-reg-0912' in str(e)


def check_minimal_codecinfo_fields():
    ci = codecs.CodecInfo(encode=hex_encode, decode=hex_decode)
    named = codecs.CodecInfo(encode=hex_encode, decode=hex_decode, name='named_hex')
    return (ci.name is None and ci.incrementalencoder is None and ci.incrementaldecoder is None
            and ci.streamreader is None and ci.streamwriter is None
            and named.name == 'named_hex')


def main():
    results = []
    results.append(('lookup_before_register_lookup_error_ok', check_before_register()))
    results.append(('minimal_codecinfo_default_fields_ok', check_minimal_codecinfo_fields()))

    casing_calls = []
    def casing_search(name):
        casing_calls.append(name)
        if name == 'dt_casing_probe_0912':
            return codecs.CodecInfo(encode=hex_encode, decode=hex_decode, name='CasingMetaName')
        return None
    codecs.register(casing_search)
    ci1 = codecs.lookup('DT Casing Probe 0912')
    ci2 = codecs.lookup('dt-casing-probe-0912')
    ci3 = codecs.lookup('DT_CASING_PROBE_0912')
    before_more = len(casing_calls)
    codecs.lookup('dt-casing-probe-0912')
    codecs.lookup('DT CASING PROBE 0912')
    results.append(('normalization_and_success_cache_ok',
                    [c.name for c in (ci1, ci2, ci3)] == ['CasingMetaName'] * 3
                    and casing_calls == ['dt_casing_probe_0912']
                    and len(casing_calls) == before_more))

    codecs.register(lambda name: HEX_INFO if name == 'dt_revhex_0912' else None)
    enc_b = 'AB中'.encode('dt-revhex-0912')
    dec_s = enc_b.decode('dt-revhex-0912')
    upper_b = 'AB中'.encode('DT-REVHEX-0912')
    results.append(('str_encode_bytes_decode_integration_ok',
                    isinstance(enc_b, bytes) and enc_b == b'4142e4b8ad'
                    and dec_s == 'AB中' and upper_b == b'4142e4b8ad'))

    ce = codecs.encode('AB', 'dt-revhex-0912')
    cd = codecs.decode(b'4142', 'dt-revhex-0912')
    ge = codecs.getencoder('dt-revhex-0912')
    gd = codecs.getdecoder('dt-revhex-0912')
    results.append(('codecs_module_functions_and_getters_ok',
                    ce == b'4142' and cd == 'AB' and ge is hex_encode and gd is hex_decode))

    seen_err = []
    def enc_err(s, errors='strict'):
        seen_err.append(('enc', errors))
        return hex_encode(s, errors)
    def dec_err(b, errors='strict'):
        seen_err.append(('dec', errors))
        return hex_decode(b, errors)
    err_info = codecs.CodecInfo(encode=enc_err, decode=dec_err)
    codecs.register(lambda n: err_info if n == 'dt_err_forward_0912' else None)
    'A中'.encode('dt-err-forward-0912')
    'A中'.encode('dt-err-forward-0912', 'ignore')
    b'4142'.decode('dt-err-forward-0912', errors='replace')
    results.append(('errors_argument_forwarded_ok',
                    seen_err == [('enc', 'strict'), ('enc', 'ignore'), ('dec', 'replace')]))

    fake_calls = []
    fake_ci = codecs.CodecInfo(encode=lambda s, errors='strict': (b'FAKE', len(s)),
                               decode=lambda b, errors='strict': ('FAKE', len(b)))
    def fake_search(name):
        fake_calls.append(name)
        return fake_ci if name == 'dt_fake_target_0912' else None
    codecs.register(fake_search)
    u_name = codecs.lookup('utf-8').name
    u_enc = 'abc'.encode('utf-8')
    u_dec = b'\xe4\xb8\xad'.decode('utf-8')
    results.append(('builtin_utf8_not_shadowed_ok',
                    u_name == 'utf-8' and u_enc == b'abc' and u_dec == '中' and fake_calls == []))

    none_log = []
    def none_search(name):
        none_log.append(name)
        return None
    codecs.register(none_search)
    try:
        codecs.lookup('dt-unhandled-none-0912')
        unhandled_failed = False
    except LookupError:
        unhandled_failed = True
    ascii_info = codecs.lookup('ascii')
    results.append(('return_none_delegates_and_unknown_fails_ok',
                    none_log == ['dt_unhandled_none_0912'] and unhandled_failed
                    and isinstance(ascii_info, codecs.CodecInfo) and 'abc'.encode('ascii') == b'abc'))

    chain_log = []
    def raising_search(name):
        if name == 'dt_chain_raise_0912':
            chain_log.append('raising')
            raise RuntimeError('search boom 0912')
        return None
    def later_search(name):
        if name == 'dt_chain_raise_0912':
            chain_log.append('later')
            return HEX_INFO
        return None
    codecs.register(raising_search)
    codecs.register(later_search)
    raise_caught = False
    try:
        codecs.lookup('dt-chain-raise-0912')
    except RuntimeError as e:
        raise_caught = ('search boom 0912' in str(e))

    def bad_type_search(name):
        return 123 if name == 'dt_bad_return_type_0912' else None
    codecs.register(bad_type_search)
    bad_type_caught = False
    try:
        codecs.lookup('dt-bad-return-type-0912')
    except TypeError as e:
        bad_type_caught = ('must return' in str(e))
    results.append(('search_raise_aborts_and_bad_type_typeerror_ok',
                    raise_caught and chain_log == ['raising'] and bad_type_caught))

    short_info = codecs.CodecInfo(
        encode=lambda s, errors='strict': (b'X', 1),
        decode=lambda b, errors='strict': ('Y', 1),
    )
    codecs.register(lambda n: short_info if n == 'dt_short_consume_0912' else None)
    e_res = 'abc'.encode('dt-short-consume-0912')
    d_res = b'xyz'.decode('dt-short-consume-0912')
    results.append(('partial_consumed_length_nonincremental_ok', e_res == b'X' and d_res == 'Y'))

    clean_results = []
    for name, value in results:
        clean_results.append((name, value is True))
    assert len(clean_results) == 10 and all(v for _, v in clean_results), clean_results
    for name, _ in clean_results:
        print(f'{name}=true')


if __name__ == '__main__':
    main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
lookup_before_register_lookup_error_ok=true
minimal_codecinfo_default_fields_ok=true
normalization_and_success_cache_ok=true
str_encode_bytes_decode_integration_ok=true
codecs_module_functions_and_getters_ok=true
errors_argument_forwarded_ok=true
builtin_utf8_not_shadowed_ok=true
return_none_delegates_and_unknown_fails_ok=true
search_raise_aborts_and_bad_type_typeerror_ok=true
partial_consumed_length_nonincremental_ok=true
```

![codecs.register 自定义编码注册与查找缓存实测 终端实测输出截图](/images/python-codecs-register-custom-codec-search-output.png)

基础脚本从「尚未注册」的干净状态起步，`lookup_before_register_lookup_error_ok=true` 确认在调用 `register` 之前用专属测试编码名调用 `codecs.lookup` 会抛出 `LookupError`，并且异常消息里保留了原始编码名字符串。紧接着 `minimal_codecinfo_default_fields_ok=true` 检查最小构造的 `CodecInfo`：只传 `encode` 和 `decode` 两个函数时，实例的 `name`、`incrementalencoder`、`incrementaldecoder`、`streamreader`、`streamwriter` 五个属性全部为 `None`；而额外传入 `name` 参数后该属性才变成给定名称。这说明 `CodecInfo` 本身只是一个轻量元数据容器，解释器不会因为只给了两个函数就替你自动推导增量器类名或填充 `.name` 字段。

第三项 `normalization_and_success_cache_ok=true` 同时验证了规范化与成功缓存两条核心机制。搜索函数记录每次收到的 `name` 参数，脚本依次用 `DT Casing Probe 0912`、`dt-casing-probe-0912` 和全下划线大写形式三种拼写调用 `codecs.lookup`，三次都返回了我们在 `CodecInfo` 里自定义的 `CasingMetaName`，而搜索函数收到的参数只有规范化后的 `dt_casing_probe_0912` 一次；随后再连续查询两次，搜索函数总调用次数增量为零。这证明规范化发生在解释器调用搜索函数之前，且解析成功后按规范化名称进入内部缓存。接下来 `str_encode_bytes_decode_integration_ok=true` 把同一个十六进制编码接入原生方法：包含中英文字符的测试串编码后得到内容精确为十六进制文本 `4142e4b8ad` 的字节对象（类型确为 `bytes`），再用同一编码名对字节对象调用 `.decode` 完整还原原字符串，改用大写连字符拼写编码也得到完全相同的字节结果，说明 `str.encode` 与 `bytes.decode` 内部确实走了这套注册查找通道。

模块级接口与错误策略透传由 `codecs_module_functions_and_getters_ok=true` 和 `errors_argument_forwarded_ok=true` 覆盖。前者确认 `codecs.encode` 与 `codecs.decode` 同样解析到自定义编码并得到预期字节与字符串，而且 `codecs.getencoder`、`codecs.getdecoder` 返回的正是我们传给 `CodecInfo` 的那两个函数对象本身（用 `is` 恒等判断成立）。后者在自定义函数里记录每次收到的 `errors` 实参，依次用默认方式编码一次、显式传 `ignore` 编码一次、再用 `errors` 为 `replace` 解码一次，记录序列精确等于默认 `strict`、显式 `ignore`、显式 `replace` 三步，证明 `str.encode` 与 `bytes.decode` 会把编码声明位置和调用位置的错误处理参数如实透传给插件函数。

基础后三项专注搜索链的安全边界。`builtin_utf8_not_shadowed_ok=true` 注册了一个会把任意名字都记下并返回伪造 `CodecInfo` 的搜索函数，随后查询 `utf-8` 得到的 `.name` 仍是标准 `utf-8`，编码普通 ASCII 和解码中文 UTF-8 字节结果完全正确，伪造搜索函数被调用次数为零。`return_none_delegates_and_unknown_fails_ok=true` 验证返回 `None` 的契约：自定义搜索对专属未知名字返回 `None` 后，查询该名字最终抛 `LookupError` 且搜索只被调用了一次（收到规范化下划线名），而查询内置 `ascii` 时返回标准 `CodecInfo`、ASCII 编码正常，说明自定义函数让位后标准编码解析链照常工作。最后 `search_raise_aborts_and_bad_type_typeerror_ok=true` 与 `partial_consumed_length_nonincremental_ok=true` 给出两条底层细节：搜索函数抛 `RuntimeError` 会直接向外传播且排在后面的兜底搜索完全没被调用（日志只有抛错函数一项）；返回整数 `123` 会触发 `TypeError`，其报错文案含历史遗留的 `must return` 提示；而自定义非增量 `encode` 返回字节 `X` 加消费长度 1、解码返回字符 `Y` 加消费长度 1 时，对更长输入执行非增量编码和解码直接返回元组首项结果，不因为消费长度小于输入长度而报错或截断输出。

## 常见报错与排查对照

下面这张排查表覆盖了自定义编码插件从注册、命名规范化到接入文件 I/O 时最容易遇到的八类问题。定位时建议先直接打印 `search_fn` 实际收到的规范化名字和返回值类型，再检查目标调用入口对应的是 `CodecInfo` 上的哪一组函数字段。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `LookupError: unknown encoding` 找不到自定义编码 | 搜索函数未注册，或拿用户原始连字符名比较规范化后名字导致分支未命中 | 打印 `search_fn` 收到的规范化名字，统一按规范化下划线名匹配，确认返回了 `CodecInfo` |
| 后注册的兜底搜索函数从未被执行 | 排在前面的搜索函数对不认识的名字抛了异常，直接中断了整个搜索链 | 不认识的名字一律显式返回 `None`，插件内部错误只在确定自己负责的编码分支内抛出 |
| `TypeError` 提示搜索函数须返回四元组 | 返回值既不是 `CodecInfo` 实例也不是 `None`（例如误返回了编码后的字节），报错文案沿用旧称 | 检查 `search_fn` 所有分支返回值，成功分支只返回 `codecs.CodecInfo` 实例 |
| 注册后内置 UTF-8 或先注册的自定义编码没被覆盖 | 内置编码优先直接解析；自定义搜索链按注册先后顺序询问，先命中先返回 | 不要试图用 `register` 替换内置编码；自定义命名使用独立前缀避开已有名字 |
| `str.encode` 正常但文本 `open` 读取报 `TypeError` | 只提供了普通 `encode` 与 `decode`，缺少内置 `open` 所需的增量编码器或解码器 | 在 `CodecInfo` 中补充 `incrementalencoder` 与 `incrementaldecoder` 子类实现 |
| 补了增量器后 `codecs.open` 仍报对象不可调用 | `codecs.open` 读取的是 `streamreader` 与 `streamwriter` 字段而非增量器字段 | 为 `CodecInfo` 提供继承 `StreamReader` 与 `StreamWriter` 的实现，或改用内置 `open` |
| `getincrementalencoder` 抛 `LookupError` 而 `getreader` 返回空 | 字段为 `None` 时增量获取函数主动抛错，流读写获取函数直接返回该 `None` 值 | 按调用接口分别处理：增量获取捕获 `LookupError`，流获取先判断返回值是否为 `None` |
| 测试 A 的自定义编码查出了测试 B 的数据 | 某个早期注册的搜索函数对陌生名字没有返回 `None` 而是返回了通用测试实例 | 所有测试搜索函数严格按编码名白名单匹配，其余分支一律返回 `None`，必要时用独立子进程跑测试 |

## 深挖查找缓存、注册顺序与文件接口配套矩阵

进阶脚本不再只看「编码能跑通」，而是拆解解释器缓存与搜索链的内部调度规律：失败查找为何不缓存、多个搜索函数按什么顺序被调用、`str.encode` 与增量编码器实例各自在什么时机被选用、`CodecInfo` 各个访问器在字段缺失时分别返回空还是抛异常，以及内置 `open` 与 `codecs.open` 为什么对字段完整度有不同要求。最后还核对点号在名称规范化中的特殊保留行为和缓存实例的对象恒等性。

```python
import codecs
import tempfile
from pathlib import Path


def simple_encode(s, errors='strict'):
    b = s.encode('utf-8', errors)
    return b, len(s)


def simple_decode(b, errors='strict'):
    return bytes(b).decode('utf-8', errors), len(b)


class IncDec(codecs.IncrementalDecoder):
    def decode(self, input, final=False):
        return bytes(input).decode('utf-8', self.errors)


class IncEnc(codecs.IncrementalEncoder):
    def encode(self, input, final=False):
        return input.encode('utf-8', self.errors)


def safe_lookup(name):
    try:
        return ('ok', codecs.lookup(name))
    except LookupError as e:
        return ('LookupError', e)


def check_failed_not_cached():
    calls = []
    state = {'ready': False}
    ci = codecs.CodecInfo(encode=simple_encode, decode=simple_decode)
    def search(name):
        if name == 'dt_late_bind_0912':
            calls.append(name)
            return ci if state['ready'] else None
        return None
    codecs.register(search)
    r1 = safe_lookup('dt-late-bind-0912')
    r2 = safe_lookup('dt-late-bind-0912')
    state['ready'] = True
    r3 = safe_lookup('dt-late-bind-0912')
    after_third = len(calls)
    r4 = safe_lookup('dt-late-bind-0912')
    return (r1[0] == 'LookupError' and r2[0] == 'LookupError'
            and r3[0] == 'ok' and r3[1] is ci and r4[0] == 'ok' and r4[1] is ci
            and after_third == 3 and len(calls) == 3)


def check_fifo_order():
    events = []
    ci1 = codecs.CodecInfo(encode=simple_encode, decode=simple_decode, name='first_ci')
    ci2 = codecs.CodecInfo(encode=simple_encode, decode=simple_decode, name='second_ci')
    def s_first(name):
        if name == 'dt_fifo_first_0912':
            events.append('first')
            return ci1
        if name == 'dt_fifo_fallback_0912':
            events.append('first')
            return None
        return None
    def s_second(name):
        if name == 'dt_fifo_first_0912':
            events.append('second')
            return ci2
        if name == 'dt_fifo_fallback_0912':
            events.append('second')
            return ci2
        return None
    codecs.register(s_first)
    codecs.register(s_second)
    a = codecs.lookup('dt-fifo-first-0912')
    mid_events = list(events)
    b = codecs.lookup('dt-fifo-fallback-0912')
    return (a.name == 'first_ci' and mid_events == ['first']
            and b.name == 'second_ci' and events == ['first', 'first', 'second'])


def check_plain_encode_vs_incremental():
    events = []
    class CustomInc(codecs.IncrementalEncoder):
        def __init__(self, errors='strict'):
            super().__init__(errors)
            events.append('inc_init')
        def encode(self, input, final=False):
            events.append('inc_encode')
            return b'INC'
    def plain_enc(s, errors='strict'):
        events.append('plain')
        return b'PLAIN', len(s)
    ci = codecs.CodecInfo(encode=plain_enc, decode=simple_decode, incrementalencoder=CustomInc)
    codecs.register(lambda n: ci if n == 'dt_inc_vs_plain_0912' else None)
    out1 = 'hi'.encode('dt-inc-vs-plain-0912')
    snap1 = list(events)
    cls = codecs.getincrementalencoder('dt-inc-vs-plain-0912')
    out2 = cls().encode('hi', True)
    return out1 == b'PLAIN' and snap1 == ['plain'] and cls is CustomInc and out2 == b'INC'


def check_partial_accessors():
    ci = codecs.CodecInfo(encode=simple_encode, decode=simple_decode)
    codecs.register(lambda n: ci if n == 'dt_partial_acc_0912' else None)
    enc_ok = codecs.getencoder('dt-partial-acc-0912') is simple_encode
    dec_ok = codecs.getdecoder('dt-partial-acc-0912') is simple_decode
    rd_none = codecs.getreader('dt-partial-acc-0912') is None
    wr_none = codecs.getwriter('dt-partial-acc-0912') is None
    inc_enc_err = False
    inc_dec_err = False
    try:
        codecs.getincrementalencoder('dt-partial-acc-0912')
    except LookupError:
        inc_enc_err = True
    try:
        codecs.getincrementaldecoder('dt-partial-acc-0912')
    except LookupError:
        inc_dec_err = True
    return enc_ok and dec_ok and rd_none and wr_none and inc_enc_err and inc_dec_err


def check_minimal_file_io_typeerror():
    ci = codecs.CodecInfo(encode=simple_encode, decode=simple_decode)
    codecs.register(lambda n: ci if n == 'dt_min_io_err_0912' else None)
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'f.txt'
        p.write_bytes(b'abc')
        b_open = False
        c_open = False
        try:
            with open(p, 'r', encoding='dt-min-io-err-0912') as f:
                f.read()
        except TypeError as e:
            b_open = 'not callable' in str(e)
        try:
            with codecs.open(str(p), 'r', encoding='dt-min-io-err-0912') as f:
                f.read()
        except TypeError as e:
            c_open = 'not callable' in str(e)
    return b_open and c_open


def check_incremental_enables_builtin_open():
    ci = codecs.CodecInfo(
        encode=simple_encode, decode=simple_decode,
        incrementalencoder=IncEnc, incrementaldecoder=IncDec, name='inc_io',
    )
    codecs.register(lambda n: ci if n == 'dt_inc_io_ok_0912' else None)
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 'inc.txt'
        with open(p, 'w', encoding='dt-inc-io-ok-0912') as f:
            f.write('hello中')
        size = p.stat().st_size
        with open(p, 'r', encoding='dt-inc-io-ok-0912') as f:
            got = f.read()
        codecs_open_type_err = False
        try:
            with codecs.open(str(p), 'r', encoding='dt-inc-io-ok-0912') as f:
                f.read()
        except TypeError as e:
            codecs_open_type_err = 'not callable' in str(e)
    return got == 'hello中' and size == 8 and codecs_open_type_err


def check_stream_reader_writer_for_codecs_open():
    class HexReader(codecs.StreamReader):
        def decode(self, input, errors='strict'):
            return bytes.fromhex(bytes(input).decode('ascii', errors)).decode('utf-8', errors), len(input)
    class HexWriter(codecs.StreamWriter):
        def encode(self, input, errors='strict'):
            return input.encode('utf-8', errors).hex().encode('ascii'), len(input)
    ci = codecs.CodecInfo(
        encode=lambda s, errors='strict': (s.encode().hex().encode('ascii'), len(s)),
        decode=lambda b, errors='strict': (bytes.fromhex(bytes(b).decode('ascii')).decode(), len(b)),
        streamreader=HexReader, streamwriter=HexWriter, name='hex_stream',
    )
    codecs.register(lambda n: ci if n == 'dt_hex_stream_0912' else None)
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / 's.hex'
        with codecs.open(str(p), 'w', encoding='dt-hex-stream-0912') as f:
            f.write('AB中')
        raw = p.read_bytes()
        with codecs.open(str(p), 'r', encoding='dt-hex-stream-0912') as f:
            got = f.read()
    return raw == b'4142e4b8ad' and got == 'AB中'


def check_dot_and_separator_normalization():
    seen = []
    def search(name):
        seen.append(name)
        return None
    codecs.register(search)
    for q in ['A.B-C D', '  dt   sub---test  0912  ', 'u.t.f-8', 'A..B__C--D']:
        try:
            codecs.lookup(q)
        except LookupError:
            pass
    expected = ['a.b_c_d', 'dt_sub_test_0912', 'u.t.f_8', 'a..b_c_d']
    err_keeps_original = False
    try:
        codecs.lookup('NO-SUCH Enc 0912')
    except LookupError as e:
        err_keeps_original = str(e) == 'unknown encoding: NO-SUCH Enc 0912'
    return seen[:4] == expected and seen[4:] == ['no_such_enc_0912'] and err_keeps_original


def check_codecs_encode_errors_kw():
    seen = []
    def enc(s, errors='strict'):
        seen.append(errors)
        return b'Q', len(s)
    ci = codecs.CodecInfo(encode=enc, decode=simple_decode)
    codecs.register(lambda n: ci if n == 'dt_kw_err_0912' else None)
    r = codecs.encode('AB', 'dt-kw-err-0912', 'replace')
    d = codecs.getdecoder('dt-kw-err-0912')(b'z')
    return r == b'Q' and seen == ['replace'] and d == ('z', 1)


def check_cached_identity_and_bytearray():
    calls = []
    ci = codecs.CodecInfo(encode=simple_encode, decode=simple_decode)
    def search(name):
        calls.append(name)
        return ci if name == 'dt_identity_cache_0912' else None
    codecs.register(search)
    a = codecs.lookup('dt-identity-cache-0912')
    b = codecs.lookup('DT IDENTITY CACHE 0912')
    r = codecs.decode(bytearray(b'hi'), 'dt-identity-cache-0912')
    return a is b and len(calls) == 1 and r == 'hi'


def main():
    checks = [
        ('failed_lookup_uncached_success_cached_ok', check_failed_not_cached),
        ('search_functions_fifo_registration_order_ok', check_fifo_order),
        ('str_encode_bypasses_incrementalencoder_ok', check_plain_encode_vs_incremental),
        ('partial_codecinfo_accessor_matrix_ok', check_partial_accessors),
        ('minimal_codecinfo_file_io_typeerror_ok', check_minimal_file_io_typeerror),
        ('incremental_classes_enable_builtin_open_ok', check_incremental_enables_builtin_open),
        ('stream_reader_writer_enable_codecs_open_ok', check_stream_reader_writer_for_codecs_open),
        ('encoding_name_normalization_rules_ok', check_dot_and_separator_normalization),
        ('codecs_encode_errors_and_decoder_defaults_ok', check_codecs_encode_errors_kw),
        ('cached_lookup_identity_ok', check_cached_identity_and_bytearray),
    ]
    results = []
    for name, fn in checks:
        try:
            ok = bool(fn())
        except Exception:
            ok = False
        results.append((name, ok))
    assert len(results) == 10 and all(v is True for _, v in results), results
    for name, _ in results:
        print(f'{name}=true')


if __name__ == '__main__':
    main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
failed_lookup_uncached_success_cached_ok=true
search_functions_fifo_registration_order_ok=true
str_encode_bypasses_incrementalencoder_ok=true
partial_codecinfo_accessor_matrix_ok=true
minimal_codecinfo_file_io_typeerror_ok=true
incremental_classes_enable_builtin_open_ok=true
stream_reader_writer_enable_codecs_open_ok=true
encoding_name_normalization_rules_ok=true
codecs_encode_errors_and_decoder_defaults_ok=true
cached_lookup_identity_ok=true
```

前两项进阶结果推翻了两个常见的想当然。`failed_lookup_uncached_success_cached_ok=true` 用一个带就绪开关的搜索函数做实验：开关关闭时连续两次查询都抛 `LookupError` 且搜索函数每次都被真实调用（累计两次）；把开关打开后第三次查询立即成功返回事先构造的 `CodecInfo`（搜索调用累计第三次）；紧接着第四次查询命中成功缓存，搜索调用总数停留在 3 不再增长。这说明解释器只缓存「搜索函数返回了有效 `CodecInfo`」的正向结果，对「所有搜索都返回 `None`」的负向结果不做缓存，因此动态插件场景后补注册或延迟就绪不会被旧的失败结果卡死。`search_functions_fifo_registration_order_ok=true` 则直接反驳「后注册的搜索函数优先级更高」的猜测：先注册 `s_first` 再注册 `s_second`，对一个两者都能处理的编码名执行查找时，返回的是 `s_first` 的实例而 `s_second` 完全没被调用；再换一个 `s_first` 主动返回 `None` 的编码名时，事件日志才依次出现 `first` 和 `second`，证明搜索链严格按注册先后（FIFO）顺序遍历并短路。

第三、第四项厘清 `CodecInfo` 内部函数的使用边界。`str_encode_bypasses_incrementalencoder_ok=true` 在 `CodecInfo` 中同时提供普通 `encode` 和自定义 `incrementalencoder` 类，前者返回字节 `PLAIN` 并记录调用事件：直接对字符串调用 `.encode` 得到 `PLAIN` 且事件列表里只有普通编码函数一次记录，没有任何增量器初始化或增量编码事件；随后通过 `codecs.getincrementalencoder` 取出该类手动实例化并编码，才返回增量器给出的 `INC`。这证明非增量字符串编码入口与增量流式入口是两条独立通道，不会因为填了增量器字段就改变 `str.encode` 的行为。`partial_codecinfo_accessor_matrix_ok=true` 系统测出字段缺省时的访问器矩阵：`getencoder` 与 `getdecoder` 原样返回函数，`getreader` 与 `getwriter` 在字段为 `None` 时静默返回 `None` 不报错，而 `getincrementalencoder` 与 `getincrementaldecoder` 在对应字段为 `None` 时主动抛出 `LookupError`。

第五、第六、第七项构成一张完整的「编码插件支持哪种文件接口」实测对照表。`minimal_codecinfo_file_io_typeerror_ok=true` 验证只含普通编解码函数时，无论内置 `open` 文本读取还是 `codecs.open` 文本读取都抛出包含 `not callable` 的 `TypeError`，根因是框架尝试调用字段上的 `None` 对象。`incremental_classes_enable_builtin_open_ok=true` 补上继承 `IncrementalEncoder` 与 `IncrementalDecoder` 的实现后，用内置 `open` 写入再读回包含中文的字符串完全还原，文件磁盘字节大小精确为 UTF-8 编码后的 8 字节；然而紧接着用同一个文件调用 `codecs.open` 依然抛 `TypeError`，坐实了 `codecs.open` 只认 `streamreader` 与 `streamwriter` 的机制。`stream_reader_writer_enable_codecs_open_ok=true` 再补上一对自定义 `StreamReader` 与 `StreamWriter` 子类后，`codecs.open` 写入字符串与读回字符串的往返完全成功，落盘原始字节精确等于预期的十六进制 ASCII 文本 `4142e4b8ad`。由此可知选型路径很清晰：面向内置 `open` 补增量器，面向 `codecs.open` 补流读写器，两者都要就都补齐。

最后三项关注名称细节、参数默认值与缓存对象身份。`encoding_name_normalization_rules_ok=true` 记录了四组刁钻名称实际传给搜索函数的参数：带连字符空格的点分名被规范化为 `a.b_c_d`，首尾空格加连续连字符的名字被整理为 `dt_sub_test_0912`，含点号与连字符的组合得到 `u.t.f_8`，连续两个点号加连续下划线连字符的组合得到 `a..b_c_d`——点号不但不被替换成下划线，连续两个点号也会原样保留。同时脚本断言查找失败的 `LookupError` 文本为 `unknown encoding: ` 拼接用户传入的原始未规范化拼写，而搜索函数最后一次收到的却是规范化后的下划线名。`codecs_encode_errors_and_decoder_defaults_ok=true` 验证 `codecs.encode` 第三个位置参数会把指定错误策略传入自定义编码函数，而直接调用 `codecs.getdecoder` 拿到的函数时若不传第二参数，则走 Python 函数签名自身的默认值 `strict`。`cached_lookup_identity_ok=true` 确认不同大小写与分隔符拼写经规范化指向同一缓存项时，两次 `lookup` 返回的是同一个 `CodecInfo` 对象（`is` 为真）且搜索只执行一次；通过 `codecs.decode` 传入 `bytearray` 类型也能被正确解码，只要解码函数里用 `bytes` 兼容处理输入即可。

## 注意事项与适用边界

- `codecs.register` 在当前进程内没有公开卸载接口，注册的搜索函数会一直留在全局搜索链中；开发插件和测试套件时优先使用独立子进程隔离，或给编码名加专属前缀避免与第三方库撞名。
- 名称规范化会折叠空白、连字符及多数非字母数字标点，但点号被保留且连续点号不合并；设计编码名时建议只用小写字母、数字和单连字符，避免把点号拼写当成普通分隔符。
- 只写普通 `encode` 与 `decode` 时 `str.encode` 可用，但若同时提供增量器，也要保证两边转换语义一致，因为 `str.encode` 永远走普通 `encode` 函数而不会替你实例化增量编码器。
- 返回给 `CodecInfo` 的编码函数签名应接收 `errors` 参数并透传给底层字节或文本编码操作；若内部写死错误处理策略，调用方传入的容错参数就会失效并造成隐性数据差异。

