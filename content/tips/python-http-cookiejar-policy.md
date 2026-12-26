---
title: http.cookiejar 客户端 Cookie 策略实测：默认宽松子域发送、strict_ns_domain 收紧、路径段匹配与 ignore_discard
  双开关
slug: python-http-cookiejar-policy
summary: 实测 CookieJar 域/路径/Secure/过期匹配与文件持久化 ignore_discard 规则。
category: network-security
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-19'
publishedAt: '2026-10-19'
tags:
- python
- cookiejar
- cookie
- http
- 安全策略
---

标准库 `http.cookiejar` 的 `CookieJar` 配合 `DefaultCookiePolicy` 负责客户端 Cookie 的存储、域名/路径/Secure/过期过滤和文件持久化，不发起真实网络请求也能用内存 `urllib.request.Request` 精确模拟每个 URL 会带上哪个 `Cookie` 请求头。

实测下来它的默认策略比很多现代 RFC 6265 直觉「宽松」得多：默认 `strict_ns_domain=0`（Netscape 宽松域规则）下，一个没声明域属性的非 domain cookie 居然会被发给子域名；`Domain` 属性校验、`domain_initial_dot` 标志与规范化后的 `.domain` 前导点并不是一回事；会话 cookie 在 `save` 和 `load` 两侧各有一道 `ignore_discard` 闸门，漏传一边都找不回来！另外 `HttpOnly` 这类无值属性的属性值是 `None`，不能用值真值判断是否存在。本文在 Python 3.13.10 上用纯内存请求/模拟响应头逐项实测了这些行为（零网络请求、零外部依赖）。

## 操作与核心参数

核心代码演示用内存 `urllib.request.Request` 搭配 `add_cookie_header` 检查不同 URL 的 Cookie 匹配结果（域名后缀攻击拦截、默认宽松子域与严格 flag 对比、路径段边界、Secure 与 `wss` 协议）：

```python
import http.cookiejar as cj
import urllib.request


def mk(name, value, domain='example.com', domain_spec=False, path='/', secure=False):
    return cj.Cookie(0, name, value, None, False, domain, domain_spec, domain.startswith('.'),
                     path, True, secure, None, True, None, None, {}, False)


def hdr(jar, url):
    req = urllib.request.Request(url)
    ret = jar.add_cookie_header(req)
    return ret, req.get_header('Cookie')


j = cj.CookieJar()
j.set_cookie(mk('ho', '1', domain_spec=False))
for u in ['http://example.com/', 'http://sub.example.com/', 'http://evil-example.com/', 'http://EXAMPLE.com/']:
    ret, h = hdr(j, u)
    print(u, '-> ret is None:', ret is None, 'Cookie:', h)

# Strict Netscape non-domain flag blocks non-domain cookie on subdomains
js = cj.CookieJar(policy=cj.DefaultCookiePolicy(strict_ns_domain=cj.DefaultCookiePolicy.DomainStrictNonDomain))
js.set_cookie(mk('ho', '1', domain_spec=False))
print('strict policy sub.example.com Cookie (expect None):', hdr(js, 'http://sub.example.com/')[1])
print('strict policy apex example.com Cookie (still sent):', hdr(js, 'http://example.com/')[1])

jp = cj.CookieJar()
jp.set_cookie(mk('p', '1', path='/app'))
for u in ['http://example.com/app/page', 'http://example.com/application']:
    print('path test', u, '->', hdr(jp, u)[1])

jsec = cj.CookieJar()
jsec.set_cookie(mk('sec', '1', secure=True))
print('secure on http:', hdr(jsec, 'http://example.com/')[1], 'on https:', hdr(jsec, 'https://example.com/')[1], 'on wss:', hdr(jsec, 'wss://example.com/')[1])
```

| 实测关键行为 | 作用 | 实测关键行为 |
|---|---|---|
| `CookieJar(policy=None)` | 默认创建使用 `DefaultCookiePolicy()` 的 Cookie 罐 | 默认 `strict_ns_domain=0`（`DomainLiberal` 宽松 Netscape 域规则），`netscape=True`，默认 `secure_protocols=('https', 'wss')`（含 WebSocket Secure！） |
| 非 domain cookie（`domain_specified=False`）的默认发送范围 | 默认可发往构造时 domain 及其子域名 | 实测 `domain='example.com'` 且 `domain_specified=False` 的 cookie 默认也发给 `sub.example.com`；相似伪造域 `evil-example.com`、`notexample.com` 不发（请求头保持 `None`） |
| `strict_ns_domain` 标志位常量 | 收紧子域/点规则的策略位掩码 | `DomainLiberal=0`、`DomainStrictNoDots=1`、`DomainStrictNonDomain=2`、`DomainStrict=3`（等于 `NoDots` 位组合 `NonDomain` 位）、`DomainRFC2965Match=4`；传 `DomainStrictNonDomain` 可拦截非 domain cookie 发子域但保留根域发送 |
| 路径匹配规则 | 按路径段边界匹配而非裸字符串前缀 | cookie `path='/app'` 匹配 `/app`、`/app/`、`/app/page`，**不匹配** `/application` 或 `/ap`（不匹配时不设置 Cookie 头，`get_header` 为 `None`） |
| `secure=True` 与协议列表 | 仅向安全协议发送 | 默认安全协议含 `'https'` 和 `'wss'`：http 不发送，https 和 wss 均发送；可用 `DefaultCookiePolicy(secure_protocols=('https',))` 自定义后把 wss 排除 |
| 同名 Cookie 身份与头部顺序 | 身份由 `(domain, path, name)` 三元组决定 | 同三元组 `set_cookie` 原地替换值（数量不变）；不同路径保留多条且 **`Cookie` 头里更长路径的排前面**（如 `'same=long; same=short'`） |
| 过期处理与 `clear` | 过期 Cookie 清理与删除 | `add_cookie_header` 跳过过期 cookie 并**顺带把它从罐里清除**（调用前后 `len(jar)` 会减）；`clear_expired_cookies()` 不依赖请求直接清；`clear(domain, path, name)` 删不存在三元组抛 `KeyError`，无参 `clear()` 清空全部 |
| `add_cookie_header(req)` 返回值与请求头 | 给 `urllib.request.Request` 原地加请求头 | 返回 **`None`**（原地修改 `req`）；无匹配时不设 Cookie 头（`get_header` 为 `None`）；version 0 Cookie 不生成 `Cookie2` 头 |
| 文件持久化 `save`/`load` 与 `ignore_discard` | Netscape / LWP 格式读写会话与持久 cookie | `save()` 默认不写会话 cookie（`discard=True`）；要让会话 cookie 同时「写进文件」且「读回来」必须 **`save(ignore_discard=True)` 和 `load(ignore_discard=True)` 两边都传** |
| `extract_cookies(response, request)` | 从响应 `Set-Cookie` 头解析入库（离线可用模拟响应对象） | 返回 `None`；省略 `Path` 时默认取请求 URL 目录部分（如 `/dir/page` 得 `'/dir'`）；`Max-Age=0` 立即丢弃不入库；跨站 `Domain` 后缀不匹配拒绝入库；`HttpOnly` 值存为 `None` 需用 `has_nonstandard_attr` 判断存在 |

## 实测场景：离线复现「服务器回了 Set-Cookie 后客户端下一跳到底发不发 Cookie」的排障过程

排查「服务端明明返回了 Set-Cookie，客户端下一次请求怎么没带 Cookie？」时，根本不用反复重放真实请求——在本地用 `email.message.Message` 装入若干 `Set-Cookie` 响应头、外套一个提供 `.info()` 方法的简易响应类，连同 `urllib.request.Request(url)` 一起传给 `jar.extract_cookies`，再用不同的目标 URL 构造新 `Request` 调 `jar.add_cookie_header` 检查生成的 `Cookie` 头，就能离线完整复现 Cookie 的存储与发送决策。完整基础脚本 10 项断言全部零网络执行，覆盖了域后缀边界与大小写、默认宽松子域与严格 flag 对比、路径段边界、`wss` 默认安全协议、同路径身份替换与长路径优先顺序、过期自动清除与手动清除、`clear` 精确删除/无参清空/`KeyError`、会话 cookie 的 save/load 双侧 `ignore_discard` 四种组合矩阵，以及 LWP 格式往返属性保持。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import http.cookiejar as cj
import tempfile
import time
import urllib.request
from pathlib import Path


def mk_cookie(name, value, domain='example.com', domain_spec=False, path='/', secure=False, expires=None, discard=None):
    if discard is None:
        discard = expires is None
    return cj.Cookie(
        0, name, value, None, False, domain, domain_spec, domain.startswith('.'),
        path, True, secure, expires, discard, None, None, {}, False,
    )


def get_cookie_header(jar, url):
    req = urllib.request.Request(url)
    jar.add_cookie_header(req)
    return req.get_header('Cookie')


def header_map(jar, url):
    h = get_cookie_header(jar, url)
    if h is None:
        return None
    out = {}
    for part in h.split('; '):
        k, _, v = part.partition('=')
        out[k] = v
    return out


def main():
    checks = {}
    now_i = int(time.time())

    jd = cj.CookieJar()
    jd.set_cookie(mk_cookie('d1', '1', domain='example.com', domain_spec=True))
    checks['domain_cookie_case_insensitive_host_and_rejects_lookalike_domains_bool'] = (
        header_map(jd, 'http://example.com/') == {'d1': '1'}
        and header_map(jd, 'http://EXAMPLE.com/') == {'d1': '1'}
        and get_cookie_header(jd, 'http://evil-example.com/') is None
        and get_cookie_header(jd, 'http://notexample.com/') is None
    )

    j_lib = cj.CookieJar()
    j_lib.set_cookie(mk_cookie('ho', '1', domain='example.com', domain_spec=False))
    j_strict = cj.CookieJar(policy=cj.DefaultCookiePolicy(strict_ns_domain=cj.DefaultCookiePolicy.DomainStrictNonDomain))
    j_strict.set_cookie(mk_cookie('ho', '1', domain='example.com', domain_spec=False))
    checks['default_liberal_policy_sends_nondomain_cookie_to_subdomain_but_strict_ns_flag_blocks_bool'] = (
        cj.DefaultCookiePolicy.DomainStrictNonDomain == 2
        and header_map(j_lib, 'http://sub.example.com/') == {'ho': '1'}
        and get_cookie_header(j_strict, 'http://sub.example.com/') is None
        and header_map(j_strict, 'http://example.com/') == {'ho': '1'}
    )

    jp = cj.CookieJar()
    jp.set_cookie(mk_cookie('p1', 'v', domain='example.com', path='/app'))
    checks['cookie_path_prefix_must_match_at_segment_boundary_bool'] = (
        header_map(jp, 'http://example.com/app') == {'p1': 'v'}
        and header_map(jp, 'http://example.com/app/') == {'p1': 'v'}
        and header_map(jp, 'http://example.com/app/page') == {'p1': 'v'}
        and get_cookie_header(jp, 'http://example.com/application') is None
        and get_cookie_header(jp, 'http://example.com/ap') is None
    )

    js = cj.CookieJar()
    js.set_cookie(mk_cookie('sec', '1', domain='example.com', secure=True))
    js.set_cookie(mk_cookie('plain', '1', domain='example.com', secure=False))
    pol_default = cj.DefaultCookiePolicy()
    checks['secure_cookie_blocked_on_http_allowed_on_https_and_wss_default_protocols_bool'] = (
        header_map(js, 'http://example.com/') == {'plain': '1'}
        and header_map(js, 'https://example.com/') == {'sec': '1', 'plain': '1'}
        and header_map(js, 'wss://example.com/x') == {'sec': '1', 'plain': '1'}
        and tuple(pol_default.secure_protocols) == ('https', 'wss')
    )

    jo = cj.CookieJar()
    jo.set_cookie(mk_cookie('same', 'short', domain='example.com', path='/'))
    jo.set_cookie(mk_cookie('same', 'long', domain='example.com', path='/a/b'))
    checks['overlapping_paths_longer_path_cookie_emitted_first_in_header_string_bool'] = (
        get_cookie_header(jo, 'http://example.com/a/b/c') == 'same=long; same=short'
        and get_cookie_header(jo, 'http://example.com/') == 'same=short'
    )

    jr = cj.CookieJar()
    jr.set_cookie(mk_cookie('k', 'v1', domain='example.com', path='/'))
    jr.set_cookie(mk_cookie('k', 'v2', domain='example.com', path='/'))
    len_after_same_key_replace = len(jr)
    jr.set_cookie(mk_cookie('k', 'v3', domain='example.com', path='/sub'))
    checks['same_name_domain_path_replaces_value_while_distinct_path_keeps_second_cookie_bool'] = (
        len_after_same_key_replace == 1 and len(jr) == 2
        and get_cookie_header(jr, 'http://example.com/sub/x') == 'k=v3; k=v2'
    )

    ja = cj.CookieJar()
    ja.set_cookie(mk_cookie('live', '1', domain='example.com', expires=now_i + 3600))
    ja.set_cookie(mk_cookie('dead', '1', domain='example.com', expires=now_i - 3600))
    before_h = len(ja)
    h_a = get_cookie_header(ja, 'http://example.com/')
    after_h = len(ja)

    jb = cj.CookieJar()
    jb.set_cookie(mk_cookie('live', '1', domain='example.com', expires=now_i + 3600))
    jb.set_cookie(mk_cookie('dead', '1', domain='example.com', expires=now_i - 3600))
    before_clear_exp = len(jb)
    jb.clear_expired_cookies()
    after_clear_exp = len(jb)
    checks['expired_cookies_skipped_and_auto_purged_on_header_add_and_by_clear_expired_bool'] = (
        before_h == 2 and h_a == 'live=1' and after_h == 1
        and before_clear_exp == 2 and after_clear_exp == 1
    )

    jx = cj.CookieJar()
    jx.set_cookie(mk_cookie('t', '1', domain='example.com', path='/'))
    jx.set_cookie(mk_cookie('keep', '1', domain='example.com', path='/'))
    jx.clear('example.com', '/', 't')
    after_target_clear = len(jx)
    missing_key_err = None
    try:
        jx.clear('example.com', '/', 'never_existed')
    except Exception as e:
        missing_key_err = type(e)
    jx.clear()
    checks['clear_exact_triple_and_clear_all_work_and_missing_triple_raises_keyerror_bool'] = (
        after_target_clear == 1 and missing_key_err is KeyError and len(jx) == 0
    )

    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        p_default = str(base / 'default.txt')
        p_sess_saved = str(base / 'with_sess.txt')

        m1 = cj.MozillaCookieJar(p_default)
        m1.set_cookie(mk_cookie('sess', 's1', domain='example.com'))
        m1.set_cookie(mk_cookie('pers', 'p1', domain='example.com', expires=now_i + 3600, discard=False))
        m1.save()
        txt_def = Path(p_default).read_text(encoding='utf-8')
        ld_def = cj.MozillaCookieJar(p_default)
        ld_def.load()
        ld_def_ig = cj.MozillaCookieJar(p_default)
        ld_def_ig.load(ignore_discard=True)

        m2 = cj.MozillaCookieJar(p_sess_saved)
        m2.set_cookie(mk_cookie('sess', 's1', domain='example.com'))
        m2.set_cookie(mk_cookie('pers', 'p1', domain='example.com', expires=now_i + 3600, discard=False))
        m2.save(ignore_discard=True)
        txt_all = Path(p_sess_saved).read_text(encoding='utf-8')
        ld_all_def = cj.MozillaCookieJar(p_sess_saved)
        ld_all_def.load()
        ld_all_ig = cj.MozillaCookieJar(p_sess_saved)
        ld_all_ig.load(ignore_discard=True)
        sess_loaded = [c for c in ld_all_ig if c.name == 'sess']
        checks['mozilla_save_and_load_ignore_discard_both_gates_required_for_session_cookies_bool'] = (
            txt_def.startswith('# Netscape HTTP Cookie File')
            and 'sess' not in txt_def and 'pers' in txt_def
            and len(ld_def) == 1 and len(ld_def_ig) == 1
            and 'sess' in txt_all and len(ld_all_def) == 1 and len(ld_all_ig) == 2
            and len(sess_loaded) == 1 and sess_loaded[0].discard is True and sess_loaded[0].expires is None
        )

    with tempfile.TemporaryDirectory() as td2:
        lp = str(Path(td2) / 'lwp.txt')
        lw = cj.LWPCookieJar(lp)
        lw.set_cookie(mk_cookie('lk', 'lv', domain='example.com', expires=now_i + 3600, discard=False, secure=True))
        lw.save()
        lwp_first = Path(lp).read_text(encoding='utf-8').splitlines()[0]
        lw2 = cj.LWPCookieJar(lp)
        lw2.load()
        item = next(iter(lw2))
        checks['lwp_cookiejar_lwp2_header_and_attributes_preserved_on_reload_bool'] = (
            lwp_first == '#LWP-Cookies-2.0' and len(lw2) == 1 and item.name == 'lk'
            and item.value == 'lv' and item.secure is True and item.path == '/'
        )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
domain_cookie_case_insensitive_host_and_rejects_lookalike_domains_bool=true
default_liberal_policy_sends_nondomain_cookie_to_subdomain_but_strict_ns_flag_blocks_bool=true
cookie_path_prefix_must_match_at_segment_boundary_bool=true
secure_cookie_blocked_on_http_allowed_on_https_and_wss_default_protocols_bool=true
overlapping_paths_longer_path_cookie_emitted_first_in_header_string_bool=true
same_name_domain_path_replaces_value_while_distinct_path_keeps_second_cookie_bool=true
expired_cookies_skipped_and_auto_purged_on_header_add_and_by_clear_expired_bool=true
clear_exact_triple_and_clear_all_work_and_missing_triple_raises_keyerror_bool=true
mozilla_save_and_load_ignore_discard_both_gates_required_for_session_cookies_bool=true
lwp_cookiejar_lwp2_header_and_attributes_preserved_on_reload_bool=true
```

![http.cookiejar 客户端 Cookie 策略实测：默认宽松子域发送、strict_ns_domain 收紧、路径段匹配与 ignore_discard 双开关 终端实测输出截图](/images/python-http-cookiejar-policy-output.png)

前三条把域名和路径匹配边界量清楚：`domain_cookie_case_insensitive_host_and_rejects_lookalike_domains_bool=true` 确认 domain cookie 在 `example.com` 与 `EXAMPLE.com`（大小写不敏感）都发送，而在伪造后缀域 `evil-example.com` 和 `notexample.com` 上完全不发且**请求 `Cookie` 头不存在（返回 `None` 而不是空字符串）**。`default_liberal_policy_sends_nondomain_cookie_to_subdomain_but_strict_ns_flag_blocks_bool`（对应键 `default_liberal_policy_sends_nondomain_cookie_to_subdomain_but_strict_ns_flag_blocks_bool=true`）揭示默认宽松行为与收紧开关：默认 `strict_ns_domain` 设为 `0` 下 `domain_specified` 设为 `False` 的 `'ho'` cookie 在 `sub.example.com` 也会发送；传入 `strict_ns_domain` 设为 `DomainStrictNonDomain`（常量精确值 `2`）后子域请求不再带 `'ho'`（请求头为 `None`），但根域 `example.com` 仍正常发送。`cookie_path_prefix_must_match_at_segment_boundary_bool=true` 验证路径是按段边界匹配的：路径 `'/app'` 匹配 `/app`、`/app/`、`/app/page`，但对 `/application` 和 `/ap` 都不发送（避免把前缀子串误当目录归属）。

第 4~6 行是协议、顺序与身份：`secure_cookie_blocked_on_http_allowed_on_https_and_wss_default_protocols_bool`（对应键 `secure_cookie_blocked_on_http_allowed_on_https_and_wss_default_protocols_bool=true`）确认 `secure` 设为 `True` cookie 在 `http` 下不发，在 `https` 和 **`wss`（WebSocket Secure）** 下都发——因为 `DefaultCookiePolicy().secure_protocols` 实测精确等于 `('https', 'wss')` 二元组（如果你的代理自定义了非标准安全 scheme，需要调整这个元组）。`overlapping_paths_longer_path_cookie_emitted_first_in_header_string_bool=true` 给出精确头部字符串：同名 `'same'` 在 `/`（值 short）和 `/a/b`（值 long）两条路径并存时，请求 `/a/b/c` 的 `Cookie` 头精确为 `'same=long; same=short'`（更长更具体的路径排前面），而请求根路径只带 `'same=short'`。`same_name_domain_path_replaces_value_while_distinct_path_keeps_second_cookie_bool=true` 说明 Cookie 的身份键是 `(domain, path, name)` 三元组：同路径重复 `set_cookie` 原地更新值（数量仍 1），换路径再 `set_cookie` 则并存为第 2 条（`len` 变 2，子路径请求下头精确为 `'k=v3; k=v2'`——这也是为什么同名 Cookie 多路径并存时服务端若只取第一个值会读到更具体路径的那个）。

第 7~10 行是清理、持久化双开关与文件格式：`expired_cookies_skipped_and_auto_purged_on_header_add_and_by_clear_expired_bool`（对应键 `expired_cookies_skipped_and_auto_purged_on_header_add_and_by_clear_expired_bool=true`）用两只独立罐子（各 1 活 1 过期）对比验证：A 罐 `add_cookie_header` 前长度 2，头部只发 `'live=1'`，调用后罐内长度**自动降到 1**（过期项在发头过程中被顺带清掉！）；B 罐不发请求直接调 `clear_expired_cookies()` 也从 2 降到 1。`clear_exact_triple_and_clear_all_work_and_missing_triple_raises_keyerror_bool=true` 验证 `clear(domain, path, name)` 精确删除目标三元组（其他保留），删除不存在的三元组抛 `KeyError`，无参 `jar.clear()` 清空整罐归零。`mozilla_save_and_load_ignore_discard_both_gates_required_for_session_cookies_bool`（对应键 `mozilla_save_and_load_ignore_discard_both_gates_required_for_session_cookies_bool=true`）测出会话 cookie 持久化最容易误解的四组合矩阵：
- 默认 `save()`（`ignore_discard` 设为 `False`）：文件首行是 `'# Netscape HTTP Cookie File'`，文件里只有持久 cookie `'pers'` 字符串、**根本没有会话 cookie `'sess'`**——此时无论用默认 `load()` 还是 `load(ignore_discard=True)` 加载都只读回 **1** 条（文件里没写，`load` 怎么开关也变不出来！）。
- 改用 `save(ignore_discard=True)`：文件里写进了 `'sess'`，但默认 `load()` 读回仍只有 **1** 条；必须同时 `load(ignore_discard=True)` 才读回 **2** 条，且读回的会话 cookie `.discard` 仍为 `True`、`.expires` 仍为 `None`！
一句话记住：**会话 cookie 跨进程保存恢复要 `save(ignore_discard=True)` 与 `load(ignore_discard=True)` 同时开**。最后 `lwp_cookiejar_lwp2_header_and_attributes_preserved_on_reload_bool=true` 验证 `LWPCookieJar` 保存文件首行是 `'#LWP-Cookies-2.0'`，重新加载后数量 1 且 `.name`、`.value`、`.secure=True`、`.path` 属性精确保留。

## 常见报错与排查对照

使用 `http.cookiejar` 对接爬虫或模拟客户端会话时，常见误判与排查方法如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `domain_specified=False` 的非 domain cookie 像现代严格 host-only 规则一样绝不发子域，结果子域请求带上了它 | `DefaultCookiePolicy` 默认 `strict_ns_domain=0` 采用 Netscape 宽松域匹配 | 需要严格限制非 domain cookie 只发精确主机时，创建 `CookieJar(policy=DefaultCookiePolicy(strict_ns_domain=DefaultCookiePolicy.DomainStrictNonDomain))` |
| 把 `req = jar.add_cookie_header(req)` 返回值赋回给 `req` 后下一行报 `AttributeError` | `add_cookie_header` 原地修改请求对象并返回 `None` | 单独写 `jar.add_cookie_header(req)` 后继续使用原 `req` 变量（返回值可忽略） |
| 导出了 cookie 文件后重新 `load` 发现登录态丢了（服务器发的是不带 Expires/Max-Age 的会话 cookie） | 会话 cookie `discard=True` 默认不被 `save()` 写进文件 | 确实需要持久化会话 cookie 时同时给 `save(ignore_discard=True)` 和 `load(ignore_discard=True)` 传参；注意安全性（等同保存了临时令牌到磁盘） |
| 解析 `Set-Cookie` 里的 `HttpOnly` 时写 `if cookie.get_nonstandard_attr("HttpOnly"):` 结果一直是 False | 无值属性的存储值是 `None`，`get_nonstandard_attr` 返回 `None` 在布尔判断中为假 | 改用成员存在性检查 `cookie.has_nonstandard_attr('HttpOnly')`（存在即 True，与属性值无关） |
| 同名 Cookie 在 `/` 和 `/app` 各有一条，服务端总读到非预期的那个值 | Cookie 身份包含路径，不同路径同名 Cookie 并存且更长路径在请求头里排最前 | 检查设置 Cookie 时的 Path 属性是否一致；清理时用 `clear(domain, path, name)` 精确清掉旧路径残留 |
| 用 `fnmatch` 或裸 `startswith(domain)` 自己写域名匹配判断 Cookie 归属，被 `evil-example.com` 绕过 | 字符串前缀/子串不包含点边界和完整后缀匹配规则 | 直接交给 `CookieJar` + `add_cookie_header` 或策略方法做域名匹配，不要自己手撸域名字符串比较 |

## 进阶验证：离线 `extract_cookies` 解析 `Set-Cookie` 属性、默认路径推导、Max-Age=0 即弃、Domain 后缀门禁与 `domain_initial_dot` 字面标志

进阶部分全部围绕 `extract_cookies`（离线模拟响应头解析）和 `DefaultCookiePolicy` 参数细节展开：不联网即可从真实 `Set-Cookie` 字符串观察 Cookie 对象各字段如何被填充、默认值如何推导、非法 Domain 如何被拒、`domain_initial_dot` 与规范化 `.domain` 的区别，以及自定义 `secure_protocols` 元组的效果。

```python
import email.message
import http.cookiejar as cj
import tempfile
import time
import urllib.request
from pathlib import Path


class FakeResp:
    def __init__(self, set_cookie_lines):
        self._msg = email.message.Message()
        for line in set_cookie_lines:
            self._msg.add_header('Set-Cookie', line)

    def info(self):
        return self._msg


def mk_cookie(name, value, domain='example.com', domain_spec=False, path='/', secure=False, expires=None):
    return cj.Cookie(
        0, name, value, None, False, domain, domain_spec, domain.startswith('.'),
        path, True, secure, expires, expires is None, None, None, {}, False,
    )


def header_for(jar, url):
    req = urllib.request.Request(url)
    jar.add_cookie_header(req)
    return req.get_header('Cookie')


def main():
    checks = {}

    jar1 = cj.CookieJar()
    ret1 = jar1.extract_cookies(FakeResp(['sid=abc123']), urllib.request.Request('http://example.com/dir/page'))
    jar_root = cj.CookieJar()
    jar_root.extract_cookies(FakeResp(['r=1']), urllib.request.Request('http://example.com/top'))
    jar_slash = cj.CookieJar()
    jar_slash.extract_cookies(FakeResp(['s=1']), urllib.request.Request('http://example.com/'))
    c = next(iter(jar1))
    checks['extract_cookies_offline_returns_none_and_computes_default_path_from_request_url_bool'] = (
        ret1 is None and len(jar1) == 1
        and c.name == 'sid' and c.value == 'abc123' and c.domain == 'example.com'
        and c.domain_specified is False and c.domain_initial_dot is False
        and c.path == '/dir' and c.secure is False and c.discard is True and c.expires is None
        and [x.path for x in jar_root] == ['/'] and [x.path for x in jar_slash] == ['/']
        and header_for(jar1, 'http://example.com/dir/next') == 'sid=abc123'
    )

    jar2 = cj.CookieJar()
    jar2.extract_cookies(
        FakeResp(['token=xyz; Path=/api; Secure; HttpOnly; Max-Age=3600']),
        urllib.request.Request('https://example.com/'),
    )
    ct = next(iter(jar2))
    checks['set_cookie_flags_maxage_secure_path_and_httponly_nonstandard_attr_api_bool'] = (
        ct.path == '/api' and ct.secure is True and ct.discard is False and ct.expires is not None
        and ct.has_nonstandard_attr('HttpOnly') is True
        and ct.get_nonstandard_attr('HttpOnly', 'sentinel') is None
        and ct.has_nonstandard_attr('NoSuch') is False
        and ct.get_nonstandard_attr('NoSuch', 'sentinel') == 'sentinel'
        and header_for(jar2, 'http://example.com/api/x') is None
        and header_for(jar2, 'https://example.com/api/x') == 'token=xyz'
    )

    jar3 = cj.CookieJar()
    ret3 = jar3.extract_cookies(FakeResp(['tmp=1; Max-Age=0']), urllib.request.Request('http://example.com/'))
    checks['set_cookie_max_age_zero_discarded_immediately_not_stored_in_jar_bool'] = (
        ret3 is None and len(jar3) == 0 and header_for(jar3, 'http://example.com/') is None
    )

    rejected_evil = cj.CookieJar()
    rejected_evil.extract_cookies(FakeResp(['x=1; Domain=evil.com']), urllib.request.Request('http://sub.example.com/page'))
    rejected_sibling = cj.CookieJar()
    rejected_sibling.extract_cookies(FakeResp(['x=1; Domain=other.example.com']), urllib.request.Request('http://sub.example.com/page'))
    accepted_nodot = cj.CookieJar()
    accepted_nodot.extract_cookies(FakeResp(['x=1; Domain=sub.example.com']), urllib.request.Request('http://sub.example.com/page'))
    accepted_withdot = cj.CookieJar()
    accepted_withdot.extract_cookies(FakeResp(['x=1; Domain=.sub.example.com']), urllib.request.Request('http://sub.example.com/page'))
    cn = next(iter(accepted_nodot)) if len(accepted_nodot) else None
    cw = next(iter(accepted_withdot)) if len(accepted_withdot) else None
    checks['domain_initial_dot_reflects_header_literal_dot_while_domain_normalized_bool'] = (
        len(rejected_evil) == 0 and len(rejected_sibling) == 0
        and cn is not None and cn.domain == '.sub.example.com' and cn.domain_specified is True and cn.domain_initial_dot is False
        and cw is not None and cw.domain == '.sub.example.com' and cw.domain_specified is True and cw.domain_initial_dot is True
    )

    jar5 = cj.CookieJar()
    jar5.extract_cookies(FakeResp(['a=1', 'b=2; Path=/x']), urllib.request.Request('http://example.com/'))
    checks['multiple_set_cookie_headers_all_extracted_with_individual_paths_and_longest_first_bool'] = (
        len(jar5) == 2
        and header_for(jar5, 'http://example.com/') == 'a=1'
        and header_for(jar5, 'http://example.com/x/page') == 'b=2; a=1'
    )

    jar6 = cj.CookieJar()
    jar6.set_cookie(mk_cookie('v', '1'))
    req6 = urllib.request.Request('http://example.com/')
    ret6 = jar6.add_cookie_header(req6)
    jar_empty = cj.CookieJar()
    req_empty = urllib.request.Request('http://example.com/')
    jar_empty.add_cookie_header(req_empty)
    checks['add_cookie_header_mutates_request_returns_none_and_get_header_default_fallback_bool'] = (
        ret6 is None and req6.get_header('Cookie') == 'v=1' and req6.get_header('Cookie2') is None
        and req_empty.get_header('Cookie') is None and req_empty.get_header('Cookie', 'fallback-c') == 'fallback-c'
    )

    pol_https_only = cj.DefaultCookiePolicy(secure_protocols=('https',))
    js = cj.CookieJar(policy=pol_https_only)
    js.set_cookie(mk_cookie('sec', '1', secure=True))
    checks['custom_secure_protocols_policy_tuple_controls_wss_treatment_bool'] = (
        header_for(js, 'https://example.com/') == 'sec=1'
        and header_for(js, 'wss://example.com/') is None
        and header_for(js, 'wss://example.com/') is None
    )

    d = cj.DefaultCookiePolicy
    checks['domain_strict_bitflag_constants_and_default_policy_attributes_bool'] = (
        d.DomainLiberal == 0 and d.DomainStrictNoDots == 1 and d.DomainStrictNonDomain == 2 and d.DomainStrict == 3
        and d.DomainStrict == (d.DomainStrictNoDots | d.DomainStrictNonDomain)
        and d.DomainRFC2965Match == 4
        and cj.DefaultCookiePolicy().strict_ns_domain == 0 and cj.DefaultCookiePolicy().netscape is True
    )

    with tempfile.TemporaryDirectory() as td:
        p_file = str(Path(td) / 'extracted.txt')
        je = cj.CookieJar()
        je.extract_cookies(FakeResp(['s=1', 'p=1; Max-Age=60']), urllib.request.Request('http://example.com/'))
        names_sorted = sorted(x.name for x in je)
        sp_map = {x.name: x for x in je}
        mj = cj.MozillaCookieJar(p_file)
        for cookie_obj in je:
            mj.set_cookie(cookie_obj)
        mj.save()
        m_re = cj.MozillaCookieJar(p_file)
        m_re.load()
        re_names = [x.name for x in m_re]
        now_f = int(time.time())
        checks['extracted_session_and_persistent_cookies_differ_in_discard_and_default_save_bool'] = (
            len(je) == 2 and names_sorted == ['p', 's']
            and sp_map['s'].discard is True and sp_map['s'].expires is None
            and sp_map['p'].discard is False and sp_map['p'].expires is not None and sp_map['p'].expires > now_f
            and len(m_re) == 1 and re_names == ['p']
        )

    # Policy strict_ns_domain DomainStrict combined check functional verification on non-domain cookie
    pol_comb = cj.DefaultCookiePolicy(strict_ns_domain=(d.DomainStrictNoDots | d.DomainStrictNonDomain))
    jc = cj.CookieJar(policy=pol_comb)
    jc.set_cookie(mk_cookie('nd', '1', domain='example.com', domain_spec=False))
    checks['combined_domain_strict_policy_blocks_nondomain_cookie_on_subdomain_keeps_apex_bool'] = (
        pol_comb.strict_ns_domain == 3
        and header_for(jc, 'http://example.com/') == 'nd=1'
        and header_for(jc, 'http://sub.example.com/') is None
    )

    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
extract_cookies_offline_returns_none_and_computes_default_path_from_request_url_bool=true
set_cookie_flags_maxage_secure_path_and_httponly_nonstandard_attr_api_bool=true
set_cookie_max_age_zero_discarded_immediately_not_stored_in_jar_bool=true
domain_initial_dot_reflects_header_literal_dot_while_domain_normalized_bool=true
multiple_set_cookie_headers_all_extracted_with_individual_paths_and_longest_first_bool=true
add_cookie_header_mutates_request_returns_none_and_get_header_default_fallback_bool=true
custom_secure_protocols_policy_tuple_controls_wss_treatment_bool=true
domain_strict_bitflag_constants_and_default_policy_attributes_bool=true
extracted_session_and_persistent_cookies_differ_in_discard_and_default_save_bool=true
combined_domain_strict_policy_blocks_nondomain_cookie_on_subdomain_keeps_apex_bool=true
```

前三条验证从 `Set-Cookie` 解析入库的属性推导规则：`extract_cookies_offline_returns_none_and_computes_default_path_from_request_url_bool=true` 用带 `.info()` 返回 `email.message.Message` 的 `FakeResp` 类离线喂入 `'sid=abc123'`（不带任何属性）——`extract_cookies` 返回 `None`，罐中生成 1 个 cookie：域名取请求主机 `'example.com'`、`domain_specified` 设为 `False`、**默认路径取请求 URL 的目录部分**（请求 URL 是 `/dir/page`，cookie 的 `.path` 精确为 `'/dir'` 而不是 `'/'` 或 `'/dir/'`）、`discard` 设为 `True`、无 `expires`。同时验证请求路径为 `/top` 和 `/` 时默认路径都是 `'/'`，且该 cookie 在同目录后续 URL 上正常发出。`set_cookie_flags_maxage_secure_path_and_httponly_nonstandard_attr_api_bool=true` 测试复杂属性串 `'token=xyz; Path=/api; Secure; HttpOnly; Max-Age=3600'`：解析后路径 `'/api'`、`secure` 设为 `True`、`discard` 设为 `False`（因 `Max-Age` 变成持久 cookie）、`.expires` 非 None；关键是 `HttpOnly` 无值属性在内部 `_rest` 字典里键存在但值是 `None`——所以 `c.has_nonstandard_attr('HttpOnly')` 返回 **True** 而 `c.get_nonstandard_attr('HttpOnly', 'sentinel')` 返回 **`None`**（不是 `'sentinel'`！默认值只在键不存在时返回，缺失键实测才返回 `'sentinel'`）。发送侧匹配同时生效：对 `http://example.com/api/x` 因 Secure 不匹配请求头为 `None`，对 `https://example.com/api/x` 则正常发出 `'token=xyz'`。`set_cookie_max_age_zero_discarded_immediately_not_stored_in_jar_bool=true` 验证 `Set-Cookie: tmp=1; Max-Age=0` 到达瞬间就被按过期丢弃——**连罐子都没进（`len(jar)` 直接为 0）**，自然也不会发给任何后续请求。

第 4~5 行聚焦 `Domain` 属性入库门禁与多响应头处理：`domain_initial_dot_reflects_header_literal_dot_while_domain_normalized_bool`（对应键 `domain_initial_dot_reflects_header_literal_dot_while_domain_normalized_bool=true`）揭示一组极容易混淆的三个字段关系——从主机 `sub.example.com` 收到 Set-Cookie 时，`Domain` 设为 `evil.com`（外站后缀）和 `Domain` 设为 `other.example.com`（兄弟子域而非父域后缀）都被**拒绝入库（`len(jar)` 为 0）**；而 `Domain` 设为 `sub.example.com`（精确匹配主机、**原始头里不带点前导**）被接受，但存进对象后 `.domain` 字符串被规范化补成了 `'.sub.example.com'`、`.domain_specified` 为 True、**`.domain_initial_dot` 却是 `False`**（因为这个布尔标志忠实记录原始头里有没有字面点号！）；对比传 `Domain` 设为 `.sub.example.com`（原始头带前导点）时 `.domain` 同样是 `'.sub.example.com'`，而 `domain_initial_dot` 才变成 **True**。所以判断存储域形态看 `.domain` 和 `domain_specified`，判断协议原文字面点号才看 `domain_initial_dot`，三者不可混用。`multiple_set_cookie_headers_all_extracted_with_individual_paths_and_longest_first_bool=true` 模拟响应同时返回两条 `Set-Cookie`（`'a=1'` 和 `'b=2; Path=/x'`）：两条都被解析入库（`len` 2），在根路径请求下头精确为 `'a=1'`，在 `/x/page` 下同时发两条且长路径在前为 `'b=2; a=1'`。

第 6~10 行验证方法返回值、自定义策略元组与位掩码组合：`add_cookie_header_mutates_request_returns_none_and_get_header_default_fallback_bool`（对应键 `add_cookie_header_mutates_request_returns_none_and_get_header_default_fallback_bool=true`）确认 `add_cookie_header` 返回 `None` 且原 `req` 已被原地写上 `'v=1'`；version 0 cookie 不生成 `Cookie2` 头（`None`）；空罐子 `add_cookie_header` 后请求仍无 Cookie 头，利用 `req.get_header('Cookie', 'fallback-c')` 可拿到指定默认值。`custom_secure_protocols_policy_tuple_controls_wss_treatment_bool=true` 说明 `secure_protocols` 是可配置元组——传 `DefaultCookiePolicy(secure_protocols=('https',))` 后 secure cookie 仍发给 `https` 但**不再发给 `wss`**（`wss` 请求头为 `None`），比默认包含 `wss` 更严格时可显式定制。`domain_strict_bitflag_constants_and_default_policy_attributes_bool=true` 精确核对全部域严格位常量整数值（`DomainLiberal` 设为 `0`、`DomainStrictNoDots` 设为 `1`、`DomainStrictNonDomain` 设为 `2`、`DomainStrict` 设为 `3` 且满足按位组合等式、`DomainRFC2965Match` 设为 `4`）及默认实例 `.strict_ns_domain=0`、`.netscape=True` 属性。`combined_domain_strict_policy_blocks_nondomain_cookie_on_subdomain_keeps_apex_bool=true` 用按位组合出的 `DomainStrict`（值为 3）构造策略实测：同样拦截非 domain cookie 到子域（`None`），保留根域 `'nd=1'`。最后 `extracted_session_and_persistent_cookies_differ_in_discard_and_default_save_bool=true` 把 `extract_cookies` 与文件持久化串成闭环：从两条 `Set-Cookie`（会话 `'s=1'` 与持久 `'p=1; Max-Age=60'`）解析入库后，会话 cookie `.discard=True`/`.expires=None`、持久 cookie `.discard=False`/`.expires` 在未来时刻；默认 `save()` 只把持久 cookie 写进文件，重新 `load()` 后只剩名字为 `'p'` 的一条——把会话 cookie 与持久 cookie 从解析到落盘的差异完整串了起来。

## 注意事项与适用边界

- `http.cookiejar` 是客户端侧 Cookie 存储与匹配引擎，不会发起网络请求；要配合 `urllib.request` 的 `HTTPCookieProcessor` 自动收发，或按本文方式手动把生成的请求头接入你自己的 HTTP 客户端。
- 默认域匹配采用较宽松的 Netscape 规则（非 domain cookie 可发子域）；对多租户子域隔离有安全要求的应用请显式配置 `strict_ns_domain` 策略标志，并始终注意不要把会话凭据随意持久化到不安全磁盘路径。
- Cookie 域后缀与公共后缀（Public Suffix List，如 `.co.uk` 或 `.com.cn`）防注入并非 `DefaultCookiePolicy` 默认强项——处理高对抗第三方 Cookie 输入时建议在策略之外叠加公共后缀校验。
- `Max-Age` 与 `Expires` 并存时的优先级由标准库按实现规则处理；测试时间相关行为时尽量用相对当前时间偏移的固定秒数（如 `now ± 3600`）避免临界秒翻转导致断言抖动。

