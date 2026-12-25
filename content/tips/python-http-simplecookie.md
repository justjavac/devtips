---
title: Python http.cookies.SimpleCookie 与 Morsel 实测：load 静默容错、属性保留、八进制转义与 output 前缀规则
slug: python-http-simplecookie
summary: 实测 SimpleCookie 解析属性归属、序列化与异常边界。
category: network-security
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-01'
publishedAt: '2026-11-01'
tags:
- python
- http-cookies
- simplecookie
- set-cookie
- http
---

在 Python 里写 HTTP 服务端（`http.server`、WSGI 小框架、内部代理）或解析测试 Cookie 头时，标准库 `http.cookies` 的 `SimpleCookie` 和 `Morsel` 是最直接的内置工具。但很多人第一次用就会撞上几个反直觉设计：`SimpleCookie().load(...)` 链式赋值拿到的是 `None` 而不是 cookie 对象；把 `sc.output()` 生成的带 `Set-Cookie:` 前缀的字符串原样喂回 `sc.load()` 居然解析出 0 个 Cookie；Morsel 属性表里连现在很常见的 `Partitioned` 属性都不在列表里；未识别的分号属性还会被当成「新 Cookie」……本篇在 Windows 上的 Python 3.13.10 中把解析、读取属性、修改值、序列化与异常边界的真实行为全部实测清楚。

实测核心结论：

- **`SimpleCookie.load(rawdata)` 返回值是 `None`（原地修改自身字典内容），绝不能写成 `cookies = SimpleCookie().load(s)`（拿到的是 `None`）**：本机对 `'session=abc123; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600'` 调 `load` 的返回值精确为 `None`（`ret_load is None`），调用后字典 `len(sc)` 变为 `1`、键列表为 `['session']`，每个值对象都是 **`Morsel` 实例**（`isinstance(m, Morsel)` 为 `True`）。`m.value` 与 `m.coded_value` 在未含特殊字符的普通值上相等，均为 `'abc123'`。正确用法永远是先实例化 `c = SimpleCookie()` 再单独一行 `c.load(header_string)`（构造函数也接受参数 `SimpleCookie(input)` 内部同样走 load，分开两步最清晰）。

- **`Morsel` 属性读取的三个类型细节：无值布尔标志（`Secure`、`HttpOnly`）解析后是 Python 布尔值 `True`（不是字符串 `'True'`）；`max-age` 是字符串 `'3600'` 不是整数；未设置的属性返回空字符串 `''` 而不是 `None`**：本机解析带 `Secure; HttpOnly; SameSite=Lax; Max-Age=3600` 的 Morsel：`m['secure'] is True` 和 `m['httponly'] is True` 均为 `True`（布尔值），`m['samesite']` 为 `'Lax'`、`m['path']` 为 `'/'`、`m['max-age']` 精确为字符串 `'3600'`，而没写的 `m['domain']` 和 `m['expires']` 都精确等于空字符串 `''`（`bool(m['domain'])` 为 `False`）——用真值判断某属性是否设置最方便（`if m['secure']:` 对 `True` 成立，对未设置的 `''` 为 False），但设置布尔标志时请看后面真值陷阱。

- **`Morsel` 支持的属性键固定为 9 个保留键（不含 `Partitioned`）：访问未知键抛 `KeyError`，设置非法属性名抛 `CookieError`**：本机 `sorted(m.keys())` 和 `sorted(m._reserved.keys())` 均精确等于 `['comment', 'domain', 'expires', 'httponly', 'max-age', 'path', 'samesite', 'secure', 'version']`（按字母序共 9 项——**没有 `partitioned`**，Python 3.13.10 的 `Morsel` 尚未把 CHIPS 的 `Partitioned` 属性加入保留属性表）！因此读取 `m['partitioned']` 抛出 **`KeyError`**；给 Morsel 设置非法属性 `m['unknownattr'] = 'x'` 抛出 **`CookieError`**（`http.cookies.CookieError`）。如果业务确需 `Partitioned` 属性，`m['partitioned'] = True` 也会因非法属性名抛 `CookieError`——不能硬塞给 `Morsel` 下标，得用其他库或在序列化后手动追加扩展属性。

- **分号分隔属性解析时属性挂在「当前 Cookie」上；把多个 Cookie 用逗号 `,` 拼到一行喂 `load` 时会把逗号粘进前一个 Cookie 的值里！而 `Expires` 日期里的逗号又不会被当分隔符**：本机三组解析对比：① `'a=1; b=2; Path=/'`：解析出键 `['a', 'b']`，其中 `a['path']` 是空字符串 `''`，而 `Path=/` 归属到紧邻的前一个 Cookie **`b`**（`b['path'] == '/'`）。② `'a=1, b=2'`（例如某些代理把多个 `Set-Cookie` 响应头用逗号合并成一行）：`load` 解析出两个键 `['a', 'b']`，但 **`c_comma['a'].value` 精确是 `'1,'`（逗号粘在了第一个 Cookie 的值后面）**，`b` 的值为 `'2'`——预期取 `'1'` 就会翻车！③ `'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/'`（Expires 属性值里自带逗号）：`SimpleCookie` 正确把逗号识别为 Expires 日期内容，只解析出 **`1`** 个键 `a`，`a['expires']` 完整保留 `'Wed, 21 Oct 2026 07:28:00 GMT'`、`a['path']` 为 `'/'`——所以**绝不能用 `header.split(',')` 手工拆合并的多个 Set-Cookie 头**（逗号既在 Expires 日期里出现又会污染 value），应该通过 HTTP 客户端的多值接口（如 `response.headers.get_all('Set-Cookie')` 或 `http.client` 的 `getheaders('Set-Cookie')`）按头字段原样分行获取后逐个字符串分别 `load`！

- **畸形/不合法的 Cookie 头文本 `load` 默认静默容错不抛异常（留下空字典）；分号后带等号的未知属性名会被当成新的 Cookie 键值对解析出来**：本机对 `'bad key=val'`（键名含空格）、`'=nokey'`（空键名）、`'foo'`（无等号）、`'a="unterminated'`（引号未闭合）四个畸形字符串分别新建 `SimpleCookie` 调 `load`：全部**没有抛出异常**，`load` 均返回 `None` 且解析后 `len(c) == 0`（字典为空）。但若传 `'k=v; unknown-attr=1'`（合法 `k=v` 后带分号和带等号的未知属性）：字典里会出现 **`['k', 'unknown-attr']` 两个键**，对应值 `['v', '1']`——`unknown-attr=1` 被当成第二个 Cookie 解析进来了！另外通过赋值语法设置非法 **Cookie 键名**时会抛 `CookieError`：`c['bad key'] = 'v'`（键含空格）抛出 `CookieError`，而带连字符的 `'good-key'` 合法赋值成功。所以解析外部不可信 `Cookie` 请求头时不能「以为 load 不抛错就代表解析一定成功」——应检查 `len(c)` 和预期键是否存在，并只读取你预期的白名单 Cookie 键名，别遍历处理不认识的意外键。

**`output()` 输出带 `Set-Cookie: ` 前缀的完整响应头行（属性按固定字母序、布尔真属性输出裸名字、多 Cookie 之间用 CRLF 连接）；而单个 `Morsel` 的 `OutputString()` 不带前缀最适合回放解析或传给 `send_header`**：本机配置 `sid=xyz` 并设置 `path='/app'`、`max-age=60`、`secure=True`、`httponly=True`、`samesite='Strict'` 后，`sc.output()` 精确返回字符串 `'Set-Cookie: sid=xyz; HttpOnly; Max-Age=60; Path=/app; SameSite=Strict; Secure'`——属性按保留键字母序排列而非赋值先后，布尔属性 `HttpOnly`/`Secure` 输出为不带 `=True` 的裸标志名，空字符串属性自动省略。`Morsel` 的 `m.output()` 带前缀，而 **`m.OutputString()` 不带前缀**返回纯 `'v=...; HttpOnly; Path=...'`——本机精确验证 `m.output() == 'Set-Cookie: ' + m.OutputString()` 恒成立！

区分 `output()` 和 `OutputString()` 非常关键：本机实测把无前缀的 `m.OutputString()` 喂回另一个 `SimpleCookie().load(...)` 能完美还原 Cookie 键和原始特殊值；而把带 `'Set-Cookie: '` 前缀的 `sc.output()` 原样丢进 `load()` 解析出的键列表是空列表 `[]`（`load` 只解析 Cookie 内容本身，不会剥离 HTTP 头名称 `'Set-Cookie:'`）。另外 `sc.output()` 的签名（`inspect.signature` 实测）是 `attrs=None`、`header='Set-Cookie:'`、`sep` 为 CRLF 分隔符三个可选参数——函数内部会在 `header` 参数后再补一个空格拼接内容：默认 `header='Set-Cookie:'` 补空格后刚好单空格；若传 `header=''` 得到内容开头多一个前导空格，传自带尾空格的 `'X-Custom: '` 会出现两个连续空格——自定义前缀请传不带尾空格的 `'X-Custom:'`。多个 Cookie 时 `output()` 默认以 CRLF（回车换行符）分隔每条 `Set-Cookie` 行。

另外提一个历史遗留接口 `js_output()`：本机实测 `sc.js_output()` 返回的是一段内嵌 `<script type="text/javascript">` 和 `document.cookie = "..."` 语句的多行 HTML 字符串——这是早期网页用 JavaScript 写 Cookie 的老接口，现代应用**不要在响应里用 `js_output()` 写会话 Cookie**：一是内联 `<script>` 会被严格的 Content-Security-Policy（`script-src 'self'` 禁内联脚本）直接拦截导致 Cookie 写不进去；二是用 JS `document.cookie` 写 Cookie 与 `HttpOnly` 标志自相矛盾（HttpOnly 的目的就是禁止 JavaScript 读写该 Cookie！），而且拼接进 HTML `<script>` 块本身还可能引入 XSS 注入面。服务端设置 Cookie 一律通过 HTTP 响应头 `Set-Cookie`（用 `sc.output()` 得到的标准头行）发送，不要用 `js_output()`。

## 操作与核心参数

下面这份完整脚本实现两个直接可用于 `http.server`/WSGI 的辅助函数：构造标准 `Set-Cookie` 响应头字符串（自动转义特殊值）与按白名单键解析 Cookie 请求头字符串（忽略多余/异常键），并在临时内存中全部实跑断言：

```python
from http.cookies import CookieError, Morsel, SimpleCookie

ALLOWED_COOKIE_NAMES = {"session_id", "theme", "pref"}


def make_set_cookie_header(name, value, *, path="/", max_age=None, secure=True, http_only=True, same_site="Lax"):
    sc = SimpleCookie()
    sc[name] = value
    m = sc[name]
    m["path"] = path
    if max_age is not None:
        m["max-age"] = str(max_age)
    m["secure"] = bool(secure)
    m["httponly"] = bool(http_only)
    m["samesite"] = same_site
    return sc.output()


def parse_cookie_header_for_allowlist(cookie_header_text, allowed_names):
    sc = SimpleCookie()
    try:
        sc.load(cookie_header_text)
    except CookieError:
        return {}
    result = {}
    for name in allowed_names:
        if name in sc and isinstance(sc[name], Morsel):
            result[name] = sc[name].value
    return result


def main():
    header = make_set_cookie_header("session_id", "abc;123,xyz", max_age=3600)
    assert header.startswith("Set-Cookie: "), header
    assert "HttpOnly" in header and "Secure" in header and "SameSite=Lax" in header and "Max-Age=3600" in header, header

    # Parse via Set-Cookie value (strip header name prefix before load, or use Morsel OutputString):
    raw_set_cookie = header.split(": ", 1)[1]
    parsed_back = SimpleCookie()
    parsed_back.load(raw_set_cookie)
    assert list(parsed_back.keys()) == ["session_id"], parsed_back
    assert parsed_back["session_id"].value == "abc;123,xyz", repr(parsed_back["session_id"].value)
    assert parsed_back["session_id"]["secure"] is True and parsed_back["session_id"]["httponly"] is True

    # Single Morsel OutputString has no Set-Cookie prefix and roundtrips via load cleanly:
    single_raw = parsed_back["session_id"].OutputString()
    assert not single_raw.startswith("Set-Cookie")
    again = SimpleCookie()
    again.load(single_raw)
    assert again["session_id"].value == "abc;123,xyz"

    # Request Cookie header parsing with allowlist (Cookie header uses '; ' pairs, no Path etc.):
    req_val = parse_cookie_header_for_allowlist("theme=dark; session_id=user-42; unexpected=ignore-me", ALLOWED_COOKIE_NAMES)
    assert req_val == {"session_id": "user-42", "theme": "dark"}, req_val

    # Malformed cookie header text does not raise and returns empty selection:
    assert parse_cookie_header_for_allowlist('session_id="unclosed', ALLOWED_COOKIE_NAMES) == {}

    # Reserved keys exclude partitioned in Python 3.13; unknown read raises KeyError:
    probe = SimpleCookie()
    probe["x"] = "1"
    assert "partitioned" not in probe["x"].keys()
    raised_keyerror = False
    try:
        _ = probe["x"]["partitioned"]
    except KeyError:
        raised_keyerror = True
    assert raised_keyerror

    print("SimpleCookie Set-Cookie build and safe request parsing checks passed")


main()
```

| 本机实测结果 | 语义与规则 | 本机实测结果 |
|---|---|---|
| `SimpleCookie().load(s)` 返回值与字典内容 | 返回 `None`（原地填充字典），值元素为 `Morsel` 实例 | `ret_load is None`、`len` 为 `1`、值为 `Morsel` 实例；普通值下 `m.value == m.coded_value` |
| `Morsel` 属性读取与 9 个保留键 | 布尔标志解析为 `True`（布尔值），数值类属性如 `max-age` 为字符串，未设属性为 `''`；仅 9 个保留键，无 `partitioned` | `secure is True`、`max-age == '3600'`、`domain == ''`；9 键精确列表匹配；`m['partitioned']` 抛 `KeyError`，设 `unknownattr` 抛 `CookieError` |
| 分号属性归属、逗号合并与 Expires 日期 | `;` 属性挂在紧邻前一个 Cookie 上；`,` 拼接两个 cookie 会把逗号粘进前者的 value；`Expires` 日期内逗号不当分隔符 | `a=1; b=2; Path=/` 只有 b 有 path；`a=1, b=2` 解析出 a 的 value 为 `'1,'`；Expires 日期串完整保留为单 Cookie 属性 |
| 畸形输入与未知属性容错 | 非法整体输入不抛错返回空字典（`len==0`）；`k=v; unknown-attr=1` 把未知项解析成额外 Cookie 键；赋值非法 Cookie 键名抛 `CookieError` | 4 种畸形字符串 `load` 后 `len` 均为 `0` 不抛异常；未知属性行产生 `['k', 'unknown-attr']` 两键；`'bad key'` 赋值抛 `CookieError` |
| `output()` / `OutputString()` / `output(attrs, header, sep)` | `output()` 带 `Set-Cookie:` 前缀、属性按字母序、多 Cookie 用 `\r\n` 连接；`Morsel.OutputString()` 无前缀且 `m.output() == 'Set-Cookie: ' + m.OutputString()`；header 参数后内部再补一空格 | `output()` 精确输出字母序实体串；`OutputString()` 无前缀可喂回 `load` 还原，而带 `Set-Cookie:` 的 `output()` 直接喂 `load` 得 `[]`；`header='X-Custom: '` 出双空格 |
| 布尔标志真值序列化、`attrs` 过滤与特殊值转义 | 输出标志看 Python 真值（字符串 `'False'` 为真仍输出标志），False/空串只省略标志不省略 Cookie 行；特殊值在 `coded_value` 用八进制转义 | `True`、`False`、`'False'` 三者输出精确为 `a=1; Secure`、`b=2`（无 Secure 但有 b 行）、`c=3; Secure`；`'a, b;c="d"'` coded 含 `\054` 与 `\073` |

## 实战场景：在 Python HTTP 服务端正确下发和读取 Cookie（避免安全标志被字符串坑、多 Cookie 头合并与输出前缀回放错误）

在标准库 `http.server` 或自写 WSGI 应用里给用户设置会话 Cookie，正确流程是：先用 `sc = SimpleCookie(); sc['sid'] = token` 赋值，再设 `sc['sid']['path'] = '/'`、`sc['sid']['httponly'] = True`、`sc['sid']['samesite'] = 'Lax'`，按需设 `sc['sid']['max-age'] = '3600'` 或 `'secure'`（HTTPS 站点务必设 `True`），最后调用 `self.send_header('Set-Cookie', sc['sid'].OutputString())`——注意这里有个非常实用的细节：很多 `http.server` 教程写 `self.send_header('Set-Cookie', sc.output())`，结果 `send_header` 本身就会再拼一个 `'Set-Cookie: '` 头名，传进去 `sc.output()`（已经带 `Set-Cookie:` 前缀）会拼出 `'Set-Cookie: Set-Cookie: sid=...'` 这种畸形响应头！用 **`sc['sid'].OutputString()`（单个 Morsel 不带前缀的方法）** 传给 `send_header('Set-Cookie', ...)` 刚好匹配（本机验证 `m.output() == 'Set-Cookie: ' + m.OutputString()`，而 `sc.output()` 是给直接写原始 HTTP 响应头文本流用的整行格式）。如果一次响应要种多个 Cookie（如同时种会话 Cookie 和偏好 Cookie），对每个 Morsel 分别调用一次 `send_header('Set-Cookie', m.OutputString())` 发**多个独立的 `Set-Cookie` 响应头**——千万不要把它们用逗号合并成一个头字段发送（本机实测逗号合并会让解析端把逗号粘进前一个 Cookie 的值 `'1,'` 里，除非走引号包裹且属性无逗号，规范也要求 `Set-Cookie` 不要折叠合并）。

第二个安全与正确性大坑是**从配置或环境变量里读布尔标志赋给 Morsel**：很多服务通过环境变量配置 `COOKIE_SECURE=false`，Python 读进来 `os.environ.get('COOKIE_SECURE', 'true')` 是**字符串 `'false'`**。你写 `m['secure'] = os.environ.get(...)`——本机实测非空字符串 `'False'` 在 `output()` 时按 Python 真值判断**照样输出 `Secure`**（虽然这里方向恰好反过来，但若你反过来把标志判断写进代码或读 `'False'` 赋值给 `samesite`/其他非布尔键就更乱）。正确做法是用显式字符串比较转换布尔（如 `os.environ.get('COOKIE_SECURE', 'true').strip().lower() == 'true'` 转成真正的 `True`/`False` 布尔值再赋给 `m['secure']`）。读取解析 Cookie 时同理注意类型不一致：`m['httponly']` 是布尔 `True`（无值时才是 `''`），`m['max-age']` 是字符串 `'3600'`（要用 `int(m['max-age'])` 转整数并处理空字符串和异常），未设属性统一是 `''`（空字符串）而不是 `None`——所以写 `if m['domain'] is None:` 永远为假（应该用 `if not m['domain']:` 或 `m['domain'] == ''`）。

第三个服务端读请求 `Cookie` 头的最佳实践是**按白名单读取需要的键名，绝不遍历信任所有键**。浏览器发来的请求 `Cookie` 头格式是 `name=value; name2=value2`（只有键值对和分号，没有 Path/Expires 等属性）。用 `SimpleCookie` 解析时最稳的封装模式就是核心代码里的 `parse_cookie_header_for_allowlist`：1）创建 `SimpleCookie()` 并 `load`（可以包一层 `try...except CookieError` 兜底属性校验异常，虽然本机实测大部分畸形整体文本是不抛错而是给空字典，但显式赋值或特殊编码序列仍可能触发 `CookieError`）；2）解析后**只按你业务预先定义的白名单键名集合去 `if name in sc:` 取值**（用 `sc[name].value`），这样即便对方构造 `session_id=abc; Path=/` 或 `k=v; admin=true` 这种想混淆属性归属或塞额外键的输入，未列入白名单的键（包括 `Path`、`admin` 等被解析成「额外 Cookie」的名字）一律被忽略，不会污染你的业务字典！读取结果判断「未登录/无此 Cookie」时也简单清晰（白名单键不在结果字典里就是没带该 Cookie）。

最后聊聊跨语言/跨框架 Cookie 特殊值编码差异：`SimpleCookie` 对值里逗号、分号、双引号使用的是**老式 Netscape 风格反斜杠八进制转义**（如 `,` 变成 `\054`、`;` 变成 `\073`，外面包双引号——本机精确验证 `coded_value` 内含 `\054`、`\073` 且 `.value` 读回还原原文），这是 RFC 2109 时代的老规则，**现代 RFC 6265 标准 Cookie 规范并不推荐用反斜杠八进制转义值**——很多现代前端框架、JavaScript `document.cookie` 库（如 js-cookie）或非 Python 微服务解析这种 `\054` 值时只会看到原始反斜杠文本而不会像 Python 那样反转义成逗号！所以跨语言系统种 Cookie 时最稳妥的做法是：**值只放安全字符集（字母数字、`-_.~`、URL 安全 base64 或 JWT 字符集），如果业务值含中文/逗号/JSON 等特殊内容，先在应用层做一次 `urllib.parse.quote(value, safe='')` 或 base64url 编码再存进 Cookie**（取值时对应 `unquote` / base64 解码），这样 `coded_value` 和 `value` 完全相同、任何语言任何 HTTP 库都能干净解析，不依赖各家对老式八进制转义的兼容差异。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from http.cookies import SimpleCookie, CookieError, Morsel

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

sc = SimpleCookie()
ret_load = sc.load('session=abc123; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600')
m = sc['session']
out('load_returns_None_and_values_are_Morsel_instances_with_value_and_coded_value_bool',
    ret_load is None and len(sc) == 1 and isinstance(m, Morsel)
    and m.value == 'abc123' and m.coded_value == 'abc123')

out('Morsel_flags_parse_to_boolean_True_maxage_string_unset_attrs_empty_string_bool',
    m['secure'] is True and m['httponly'] is True
    and m['samesite'] == 'Lax' and m['path'] == '/' and m['max-age'] == '3600'
    and m['domain'] == '' and m['expires'] == '' and not bool(m['domain']))

expected_reserved = sorted(['comment', 'domain', 'expires', 'httponly', 'max-age', 'path', 'samesite', 'secure', 'version'])
key_part_err = ''
try:
    _ = m['partitioned']
except Exception as e:
    key_part_err = type(e).__name__
set_attr_err = ''
try:
    m['unknownattr'] = 'x'
except Exception as e:
    set_attr_err = type(e).__name__
out('Morsel_reserved_nine_keys_no_partitioned_unknown_read_KeyError_set_CookieError_bool',
    sorted(m.keys()) == expected_reserved and sorted(m._reserved.keys()) == expected_reserved
    and key_part_err == 'KeyError' and set_attr_err == 'CookieError')

c_multi = SimpleCookie()
c_multi.load('a=1; b=2; Path=/')
out('semicolon_separated_cookies_and_trailing_attr_attaches_to_last_cookie_b_only_bool',
    list(c_multi.keys()) == ['a', 'b'] and c_multi['a']['path'] == '' and c_multi['b']['path'] == '/')

c_comma = SimpleCookie()
c_comma.load('a=1, b=2')
c_exp = SimpleCookie()
c_exp.load('a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/')
out('comma_joined_cookies_glues_comma_into_first_value_while_Expires_comma_not_split_bool',
    list(c_comma.keys()) == ['a', 'b'] and c_comma['a'].value == '1,' and c_comma['b'].value == '2'
    and list(c_exp.keys()) == ['a'] and c_exp['a']['expires'] == 'Wed, 21 Oct 2026 07:28:00 GMT' and c_exp['a']['path'] == '/')

bad_headers = ['bad key=val', '=nokey', 'foo', 'a="unterminated']
no_throw_all = True
for h in bad_headers:
    cb = SimpleCookie()
    try:
        r = cb.load(h)
        if r is not None or len(cb) != 0:
            no_throw_all = False
    except Exception:
        no_throw_all = False
c_unk = SimpleCookie()
c_unk.load('k=v; unknown-attr=1')
out('malformed_headers_silently_produce_empty_cookie_and_unknown_attr_becomes_cookie_key_bool',
    no_throw_all and list(c_unk.keys()) == ['k', 'unknown-attr'] and [c_unk[k].value for k in c_unk.keys()] == ['v', '1'])

sc_out = SimpleCookie()
sc_out['sid'] = 'xyz'
sc_out['sid']['path'] = '/app'
sc_out['sid']['max-age'] = 60
sc_out['sid']['secure'] = True
sc_out['sid']['httponly'] = True
sc_out['sid']['samesite'] = 'Strict'
out('output_canonical_attribute_order_and_boolean_flags_bare_names_exact_string_bool',
    sc_out.output() == 'Set-Cookie: sid=xyz; HttpOnly; Max-Age=60; Path=/app; SameSite=Strict; Secure')

sc_b = SimpleCookie()
sc_b['a'] = '1'; sc_b['a']['secure'] = True
sc_b['b'] = '2'; sc_b['b']['secure'] = False
sc_b['c'] = '3'; sc_b['c']['secure'] = 'False'
out('boolean_attrs_truthy_values_including_string_False_emit_flag_falsy_omits_and_sep_is_CRLF_bool',
    sc_b.output() == 'Set-Cookie: a=1; Secure\r\nSet-Cookie: b=2\r\nSet-Cookie: c=3; Secure')

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
load_returns_None_and_values_are_Morsel_instances_with_value_and_coded_value_bool=true
Morsel_flags_parse_to_boolean_True_maxage_string_unset_attrs_empty_string_bool=true
Morsel_reserved_nine_keys_no_partitioned_unknown_read_KeyError_set_CookieError_bool=true
semicolon_separated_cookies_and_trailing_attr_attaches_to_last_cookie_b_only_bool=true
comma_joined_cookies_glues_comma_into_first_value_while_Expires_comma_not_split_bool=true
malformed_headers_silently_produce_empty_cookie_and_unknown_attr_becomes_cookie_key_bool=true
output_canonical_attribute_order_and_boolean_flags_bare_names_exact_string_bool=true
boolean_attrs_truthy_values_including_string_False_emit_flag_falsy_omits_and_sep_is_CRLF_bool=true
```

![Python http.cookies.SimpleCookie 与 Morsel 实测：load 静默容错、属性保留、八进制转义与 output 前缀规则 终端实测输出截图](/images/python-http-simplecookie-output.png)

基础脚本 8 行全部为 `true`（纯内存字符串解析与序列化）。第 1 行验证 `load` 返回 `None` 且值为 `Morsel` 实例、普通值 `value` 与 `coded_value` 相同；第 2 行核对 `secure`/`httponly` 为布尔 `True`、`max-age` 为字符串 `'3600'`、未设属性为空字符串 `''`；第 3 行精确核对 9 个保留键列表、无 `partitioned` 键读抛 `KeyError`、设未知属性抛 `CookieError`；第 4 行验证分号属性 `Path = /` 只归属紧邻 Cookie `b`；第 5 行同时验证逗号合并头把逗号粘进 `a.value`（`'1,'`）而 `Expires` 日期内逗号完整保留且只产生 1 个 Cookie；第 6 行确认 4 种畸形输入不抛错返回空字典而未知等号属性被解析为额外键；第 7 行核对 `output()` 字母序属性与裸布尔标志精确字符串；第 8 行验证布尔 `True`/False 和字符串 `'False'` 三种情况下精确输出（`b` 行仍在但无 `Secure` 属性、行间 CRLF 分隔）。

## 常见报错与排查对照

使用 `SimpleCookie` 和 `Morsel` 时的常见 Bug，对照下表修复：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `cookies = SimpleCookie().load(s)` 后访问 `cookies['sid']` 报 `'NoneType' object is not subscriptable` | `load()` 返回 `None` 原地修改对象，不返回字典或自身 | 分两行写 `cookies = SimpleCookie(); cookies.load(s)` |
| `sc.output()` 交给 `send_header('Set-Cookie', ...)` 后 HTTP 头变成 `Set-Cookie: Set-Cookie: ...` | `output()` 自带 `'Set-Cookie: '` 头名前缀，而 `send_header` 会再加一次头名 | 传给 `send_header` 用单 Morsel 的 `sc[name].OutputString()`（无前缀） |
| 把 `sc.output()` 字符串直接喂给 `load()` 做回放解析结果得到空字典 | `load()` 不剥离 `'Set-Cookie:'` 前缀，只解析 Cookie 文本内容 | 回放解析用无前缀的 `m.OutputString()`（或去掉 `output()` 的前缀部分） |
| 从环境变量读 `'False'` 赋给 `m['secure']` 结果响应头里照样有 `Secure` 标志 | 布尔属性序列化按 Python 真值判断，非空字符串 `'False'` 为真值 | 赋值前显式转布尔（如 `val.strip().lower() == 'true'`），传真正的 `True`/`False` |
| 给 Cookie 设置 `'partitioned'` 属性抛 `CookieError: Invalid attribute 'partitioned'` | Python 3.13 的 Morsel 保留属性键固定 9 个不含 `partitioned` | 需要 `Partitioned` 时用支持该属性的现代 Cookie 库或在序列化后受控追加该标志 |
| 客户端多个 `Set-Cookie` 合并成一行后用 `split(',')` 拆开解析导致 Expires 截断或 value 多逗号 | Expires 日期内含逗号，直接按逗号拆不可靠；而 SimpleCookie 对合并行会把逗号粘进 value | 用 HTTP 库的 `get_all('Set-Cookie')`/`getheaders('Set-Cookie')` 按独立响应头逐条加载 |

## 进阶实测：八进制转义回放、`Morsel.set` 三参独立赋值、覆盖值保留属性与 `attrs` 过滤输出

进阶脚本 7 项检查全部为 `true`，覆盖序列化转义细节、属性保留语义和底层 `Morsel` 方法行为。

```python
from http.cookies import SimpleCookie, CookieError, Morsel

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

orig_special = 'a, b;c="d"'
sc_q = SimpleCookie()
sc_q['v'] = orig_special
cv = sc_q['v'].coded_value
out('special_value_coded_value_quotes_and_octal_escapes_comma_semicolon_bool',
    sc_q['v'].value == orig_special and cv.startswith('"') and cv.endswith('"')
    and '\\054' in cv and '\\073' in cv and cv != orig_special)

raw_single = sc_q['v'].OutputString()
m_out = sc_q['v'].output()
sc_back = SimpleCookie()
ret_back = sc_back.load(raw_single)
out('Morsel_OutputString_has_no_SetCookie_prefix_and_load_restores_value_and_roundtrip_bool',
    not raw_single.startswith('Set-Cookie') and m_out == 'Set-Cookie: ' + raw_single
    and ret_back is None and list(sc_back.keys()) == ['v'] and sc_back['v'].value == orig_special)

sc_k = SimpleCookie()
illegal_key_err = ''
try:
    sc_k['bad key'] = 'v'
except Exception as e:
    illegal_key_err = type(e).__name__
sc_k['good-key'] = 'ok'
out('assigning_key_with_space_raises_CookieError_while_hyphen_key_valid_bool',
    illegal_key_err == 'CookieError' and sc_k['good-key'].value == 'ok')

sc_ov = SimpleCookie()
sc_ov['k'] = 'first'
sc_ov['k']['path'] = '/keep'
sc_ov['k'] = 'second'
out('reassigning_cookie_value_preserves_existing_Morsel_attributes_in_place_bool',
    sc_ov['k']['path'] == '/keep' and sc_ov['k'].value == 'second' and sc_ov['k'].coded_value == 'second')

sc_f = SimpleCookie()
sc_f['id'] = '1'
sc_f['id']['path'] = '/p'
sc_f['id']['secure'] = True
out('output_attrs_filter_keeps_only_requested_attributes_and_custom_header_spacing_bool',
    sc_f.output(attrs=['path']) == 'Set-Cookie: id=1; Path=/p'
    and sc_f.output(header='') == ' id=1; Path=/p; Secure'
    and sc_f.output(header='X-Custom: ').startswith('X-Custom:  id=1'))

m_set = Morsel()
m_set.set('rawkey', 'plain', 'rawcoded')
out('Morsel_set_three_args_updates_key_value_coded_value_independently_bool',
    m_set.key == 'rawkey' and m_set.value == 'plain' and m_set.coded_value == 'rawcoded')

js_s = sc_f.js_output()
out('legacy_js_output_contains_script_and_document_cookie_string_bool',
    '<script' in js_s and 'document.cookie' in js_s and isinstance(js_s, str))

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
special_value_coded_value_quotes_and_octal_escapes_comma_semicolon_bool=true
Morsel_OutputString_has_no_SetCookie_prefix_and_load_restores_value_and_roundtrip_bool=true
assigning_key_with_space_raises_CookieError_while_hyphen_key_valid_bool=true
reassigning_cookie_value_preserves_existing_Morsel_attributes_in_place_bool=true
output_attrs_filter_keeps_only_requested_attributes_and_custom_header_spacing_bool=true
Morsel_set_three_args_updates_key_value_coded_value_independently_bool=true
legacy_js_output_contains_script_and_document_cookie_string_bool=true
```

`special_value_coded_value_quotes_and_octal_escapes_comma_semicolon_bool=true` 验证含逗号分号引号的值 `.value` 保持原文而 `coded_value` 被双引号包裹且包含八进制转义片段；`Morsel_OutputString_has_no_SetCookie_prefix_and_load_restores_value_and_roundtrip_bool=true` 同时确认 `OutputString()` 无前缀、`output()` 等于 `'Set-Cookie: ' + OutputString()`，且无前缀文本经 `load` 完美还原特殊原值。`assigning_key_with_space_raises_CookieError_while_hyphen_key_valid_bool=true` 核对含空格 Cookie 名赋值抛 `CookieError` 而连字符名 `'good-key'` 赋值正常。

`reassigning_cookie_value_preserves_existing_Morsel_attributes_in_place_bool=true` 证明先设 `path = '/keep'` 再 `sc['k'] = 'second'` 后 `path` 仍保留为 `'/keep'`、`value` 和 `coded_value` 都更新为 `'second'`；`output_attrs_filter_keeps_only_requested_attributes_and_custom_header_spacing_bool=true` 验证传 `attrs = ['path']` 只输出指定属性，以及 `header = ''` 产生前导空格和自带尾空格的 `header` 产生两个连续空格的精确拼接规则。

`Morsel_set_three_args_updates_key_value_coded_value_independently_bool=true` 在空 `Morsel()` 上调用 `set('rawkey', 'plain', 'rawcoded')` 后 `.key`/`.value`/`.coded_value` 三个字段各自独立精确等于传入三值；`legacy_js_output_contains_script_and_document_cookie_string_bool=true` 确认 `js_output()` 返回含 `<script` 与 `document.cookie` 的字符串（生产不推荐用于会话 Cookie）。

## 注意事项与适用边界

- `SimpleCookie` 按设计一次只面向「一个 Cookie 及其属性」或「Cookie 请求头键值对」文本——读取多个独立 `Set-Cookie` 响应头请用 HTTP 客户端的多值接口逐个 `load`（如需合并到同一 `SimpleCookie` 实例可连续多次调用 `load`，后加载的同键 Cookie 会合并更新其值但保留之前已设属性）。
- `Morsel` 默认对 `max-age`、`expires` 等属性值只按字符串存储不替你校验日期格式合法性或负数合法性——写业务代码时自己保证传入合法秒数整数或 GMT 日期字符串（`email.utils.formatdate` 可生成合规 HTTP 日期）。
- 浏览器对 Cookie 有大小限制（通常单条约 4096 字节含名称属性）和数量限制——不要把大段 JSON、二进制数据直接塞进 Cookie，需要跨语言传递时先做紧凑编码并控制体积。
- 安全相关属性建议生产默认组合：`HttpOnly` 防止 JS 读取会话 Cookie、`Secure` 限定 HTTPS 传输（localhost 调试除外）、`SameSite=Lax`（或严格场景 `Strict`）缓解跨站请求伪造 CSRF；纯 Cookie 属性本身不能替代 CSRF Token 防护。

