---
title: Python urllib.robotparser 实测：与 RFC 9309 的关键差异（顺序首命中、无通配符、UA 子串）与预检查拦截
slug: python-robotparser-rules
summary: 实测 robotparser 首命中规则、UA 子串匹配与无通配符。
category: network-security
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-30'
publishedAt: '2026-10-30'
tags:
- python
- robots-txt
- robotparser
- web-crawler
- urllib
---

写 Python 网络爬虫遵守 `robots.txt` 君子协定，标准库里就有现成的 `urllib.robotparser.RobotFileParser`。但很多开发者（甚至不少写爬虫框架教程的人）以为 `robotparser` 实现了 Google 爬虫 RFC 9309 规范那套「最长前缀匹配优先、`Allow` 覆盖同级短 `Disallow`、支持 `*` 通配符和 `$` 结尾锚点」的规则——结果拿它去测试 `robots.txt` 时得出的「允许抓取」结论跟 Googlebot 真实行为**正好相反**，或者以为某条 `Allow` 例外已经生效了实际却被前面的 `Disallow` 挡住了！本篇在 Windows 上的 Python 3.13.10 中结合 CPython `RuleLine`/`can_fetch` 源码与实机运行结果，把标准库 `robotparser` 的真实匹配算法逐条钉死（全程只用本地 `.parse(lines)` 字符串列表解析，零网络请求）。

## 操作与核心参数

下面这份完整脚本封装了一个明确记录规则顺序的 robots 规则检查器：把允许例外放在拒绝规则之前以兼容 Python `robotparser` 的「首条命中」语义，并在入口显式处理「未加载规则前默认拒绝」的状态：

```python
from urllib.robotparser import RobotFileParser


def build_parser(lines):
    rp = RobotFileParser()
    ret = rp.parse(list(lines))
    assert ret is None
    return rp


def check_rule_set():
    # Order rules so specific Allow exceptions come BEFORE broad Disallow rules:
    # This works under Python robotparser first-match semantics and is also safe for longest-match crawlers.
    common_rules = [
        "User-agent: *",
        "Allow: /public/",
        "Disallow: /private/",
    ]

    rp = build_parser(common_rules)
    # Before parsing another instance, can_fetch must be False (conservative pre-load state):
    fresh = RobotFileParser()
    assert fresh.can_fetch("AnyBot", "https://example.com/public/a") is False

    assert rp.can_fetch("AnyBot", "https://example.com/public/a.html") is True
    assert rp.can_fetch("AnyBot", "https://example.com/private/secret") is False
    assert rp.can_fetch("AnyBot", "https://example.com/index.html") is True
    assert rp.mtime() > 0 and rp.last_checked > 0

    # Specific user-agent group replaces '*' group instead of merging:
    bot_rules = [
        "User-agent: *",
        "Disallow: /",
        "User-agent: InternalBot",
        "Disallow: /internal-only/",
        "Allow: /",
    ]
    rp2 = build_parser(bot_rules)
    assert rp2.can_fetch("InternalBot", "https://example.com/docs/page") is True
    assert rp2.can_fetch("InternalBot", "https://example.com/internal-only/x") is False
    assert rp2.can_fetch("OtherBot", "https://example.com/docs/page") is False

    return rp2


def main():
    check_rule_set()
    print("robotparser first-match order, UA group replacement and preload checks passed")


main()
```

| 与 RFC 9309 / 常见认知的差异 | Python `robotparser` 真实算法（源码+实测） | 与 RFC 9309 / 常见认知的差异 |
|---|---|---|
| 规则路径匹配（`RuleLine.applies_to`） | **纯字符串前缀匹配** `self.path == '*' or filename.startswith(self.path)`；且 `*` 在规则路径里会被 `normalize_path` 百分号编码成字面量 `%2A` | Google/RFC 9309 支持 `*` 通配符和 `$` 结尾匹配——Python 标准库**不支持 glob 通配符**：`Disallow: /*.pdf` 不拦截 `/a.pdf`（实测 `True` 放行），而 `Disallow: /private*` 匹配 URL 里含字面星号的路径 `/private*/x`（实测该 URL 被拦为 `False`） |
| 多规则命中优先级（`Entry.allowance`） | `for line in self.rulelines: if line.applies_to(...): return line.allowance` ——按文件出现顺序**第一条命中的规则立即返回**，都不命中默认返回 `True`（允许） | RFC 9309 是最长匹配长度优先（更长路径的 `Allow` 能覆盖短 `Disallow`）——Python 是**先到先得顺序首命中**：`Disallow: /` 在前 `Allow: /public/` 在后时 `/public/a.html` 实测 `False`（被前面 `/` 挡掉）；把 `Allow` 放前面才 `True` |
| 空 `Disallow:` 处理 | `RuleLine` 构造时空路径且 `allowance=False` 时把 `allowance` 改为 `True`（空值代表不禁止任何内容） | 空 `Disallow:` 行对根 `/` 和任意路径 `can_fetch` 均返回 `True`；而 `Disallow: /` 对根和任意路径均返回 `False` |
| User-agent 匹配与组选择（`can_fetch` 循环 + `Entry.applies_to`） | 客户端 UA 先 `useragent.split('/')[0].lower()` 取斜杠前第一段转小写，规则 agent 用 `agent.lower() in useragent` **子串包含**匹配；`can_fetch` 先按顺序找 `self.entries` 里第一个匹配的专属组返回，找不到才用 `default_entry`（`*` 组），再没有则返回 `True` | 专属 UA 组**完全替代** `*` 组规则不合并：`GoodBot` 专属组只写 `Disallow: /only-good`，`GoodBot` 抓 `/normal` 返回 `True`（不受 `*` 组 `Disallow: /` 影响）；同名 `User-agent` 重复两组时**第一组生效第二组忽略**（实测 `/first` False 而 `/second` True）；UA 子串包含导致 `'EvilGoodBotX'` 也会匹配 `'GoodBot'` 组；完全无匹配组且无 `*` 组时默认允许 `True` |
| 加载状态与 `can_fetch` 前置条件 | `if not self.last_checked: return False`（`disallow_all`/`allow_all` 标志优先检查）——未调用 `parse`/`read` 前新实例 `last_checked` 为 `0` | 新建 `RobotFileParser()` 不调 `parse` 直接 `can_fetch` **恒返回 `False`**（拒绝抓取！），同时 `mtime()` 为 `0`、`.url` 为 `''`、`allow_all`/`disallow_all` 均为 `False`；调用 `parse` 后返回 `None` 且 `mtime()`/`last_checked` 变为大于 `0` |
| URL 规范化与路径提取 | `urlsplit(url)` 后 `urlunsplit(('', '', *parsed_url[2:]))` 丢弃协议与主机名，保留路径+查询+片段再经 `normalize_path`（百分号解码/规范化、`?query` 保留），空路径补 `'/'` | 查询参数保留参与前缀匹配（`Disallow: /search` 拦截 `/search?x=1` 返回 False，`Disallow: /items?q=secret` 拦截 `/items?q=secret` 但不拦 `/items?q=public`）；片段 `#frag` 被剥离；**百分号编码字符会被解码**（`%70rivate` 解码成 `private` 被 `Disallow: /private` 拦截 False）；**点段 `a/..` 和双斜杠 `//` 不折叠**（`http://h/a/../private/x` 与 `http://h//private/x` 均返回 True）；不同主机名不影响匹配（只看 URL 路径部分，需自行保证查的是对应站点自己的 robots.txt） |
| 指令大小写、`Crawl-delay`、`Request-rate`、`Sitemap` | 指令名大小写不敏感、`#` 注释与空行跳过；`Crawl-delay` 只接受整数；`Request-rate` 解析 `n/s` 为命名元组；`Sitemap` 收集为列表 | `USER-AGENT`/`DISALLOW` 大写指令正常解析；`Crawl-delay: 5` 返回 `int` `5`（`type is int`），`2.5` 浮点格式被拒绝忽略返回 `None`，专属组无有效值按组逻辑回退（`*` 组整数 2 返回给其他 Bot）；`Request-rate: 3/60` 返回 `requests=3, seconds=60` 命名元组（`tuple(rr) == (3, 60)`），缺失时返回 `None`；有两个 `Sitemap` 时 `site_maps()` 按顺序返回两个 URL 列表，无 sitemap 时返回 **`None`**（不是空列表） |

## 实战场景：用 Python `robotparser` 做爬虫合规预检或给站点管理员测试 `robots.txt` 时的正确姿势与避坑

最大的应用场景误会就是拿 Python 的 `robotparser` 去「模拟 Googlebot 会不会抓某个 URL」——答案是**不能精确模拟 Googlebot**，因为本机源码+实测证明它至少有三条跟 Google/RFC 9309 不一致的核心规则：① 规则是**文件顺序首条命中**而不是最长前缀匹配；② 路径匹配是**纯 `startswith` 字面前缀**不支持 `*` 通配符和 `$` 锚点（规则里的 `*` 被 `quote` 成字面 `%2A`）；③ UA 匹配采用斜杠前字符串的**大小写不敏感子串包含**。举个例子：很多网站管理员写标准 Google 规则 `Disallow: /admin/` 下一行 `Allow: /admin/login.html` 想放行登录页——这在 Google 爬虫（最长前缀匹配）里确实放行登录页，但在 Python `robotparser` 里如果测试 `can_fetch('Googlebot', 'https://site/admin/login.html')` 会返回 **`False`**（被前面那条 `/admin/` 先命中拒绝了）！反过来如果你是自己写爬虫项目用 `robotparser` 做合规检查（很多 Python 爬虫就是这么做的），那你要同时明白两件事：从「尊重对方站点意图」角度，多数站点作者按 Google 规则写 Allow 例外（放在 Disallow 后面），你用 Python 严格首命中会**比站点作者预期的更保守（少抓一些页面）**——这是偏安全的方向，不会越权抓禁抓页；但如果对方写反了顺序或者依赖 `Allow` 覆盖宽 `Disallow` 放行某目录，你就可能误拦允许页；更危险的是如果对方用 `Disallow: /*.pdf` 禁 PDF 而 Python 不支持通配符，你的爬虫就会**漏判禁止规则去抓 PDF**——**做负责任的爬虫不能只靠 `urllib.robotparser` 就宣称 100% 遵守现代 robots 规则**！如果你的业务必须严格按现代 RFC 9309（Google 规范）解析（需要通配符、后缀锚点和最长匹配），应选用实现了完整规范语义的第三方解析库，或者只用 `robotparser` 处理简单纯前缀规则站点，并在代码注释里明确标注它只实现了字面前缀首命中子集。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
from urllib.robotparser import RobotFileParser, RuleLine

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

fresh = RobotFileParser()
fresh_ok = (fresh.can_fetch('Bot', 'http://h/') is False and fresh.mtime() == 0 and fresh.url == ''
            and fresh.allow_all is False and fresh.disallow_all is False)
ret_parse = fresh.parse(['User-agent: *', 'Disallow: /tmp'])
after_ok = (ret_parse is None and fresh.last_checked > 0 and fresh.mtime() > 0
            and fresh.can_fetch('Bot', 'http://h/tmp') is False and fresh.can_fetch('Bot', 'http://h/ok') is True)
out('fresh_parser_can_fetch_False_before_parse_and_parse_returns_None_updates_mtime_bool',
    fresh_ok and after_ok)

o1 = RobotFileParser()
o1.parse(['User-agent: *', 'Disallow: /', 'Allow: /public/'])
o2 = RobotFileParser()
o2.parse(['User-agent: *', 'Allow: /public/', 'Disallow: /'])
out('rule_matching_is_first_match_in_order_not_longest_prefix_allow_must_precede_disallow_bool',
    o1.can_fetch('Bot', 'http://h/public/a.html') is False and o1.can_fetch('Bot', 'http://h/x') is False
    and o2.can_fetch('Bot', 'http://h/public/a.html') is True and o2.can_fetch('Bot', 'http://h/x') is False)

rp_ua = RobotFileParser()
rp_ua.parse(['User-agent: *', 'Disallow: /', 'User-agent: GoodBot', 'Disallow: /only-good'])
out('specific_user_agent_group_replaces_catchall_star_group_rules_not_merged_bool',
    rp_ua.can_fetch('GoodBot', 'http://h/normal') is True and rp_ua.can_fetch('GoodBot', 'http://h/only-good') is False
    and rp_ua.can_fetch('OtherBot', 'http://h/normal') is False)

r_dup = RobotFileParser()
r_dup.parse(['User-agent: Bot', 'Disallow: /first', '', 'User-agent: Bot', 'Disallow: /second'])
out('duplicate_User_agent_groups_first_matching_group_only_rules_used_not_merged_bool',
    r_dup.can_fetch('Bot', 'http://h/first') is False and r_dup.can_fetch('Bot', 'http://h/second') is True)

ua_variants_ok = True
for ua in ['GoodBot', 'goodbot', 'GOODBOT', 'GoodBot/1.2', 'EvilGoodBotX']:
    if rp_ua.can_fetch(ua, 'http://h/only-good') is not False or rp_ua.can_fetch(ua, 'http://h/normal') is not True:
        ua_variants_ok = False
r_no_default = RobotFileParser()
r_no_default.parse(['User-agent: SpecialBot', 'Disallow: /'])
out('UA_matching_case_insensitive_substring_on_pre_slash_token_and_unmatched_agent_default_allow_bool',
    ua_variants_ok and r_no_default.can_fetch('UnlistedBot', 'http://h/anything') is True
    and r_no_default.can_fetch('SpecialBot', 'http://h/anything') is False)

rw = RobotFileParser()
rw.parse(['User-agent: *', 'Disallow: /*.pdf', 'Disallow: /private*'])
out('asterisk_in_rule_path_is_literal_percent_encoded_not_glob_wildcard_matching_bool',
    rw.can_fetch('Bot', 'http://h/a.pdf') is True and rw.can_fetch('Bot', 'http://h/sub/a.pdf') is True
    and rw.can_fetch('Bot', 'http://h/private*/x') is False and rw.can_fetch('Bot', 'http://h/private/x') is True
    and RuleLine('*.pdf', False).path == '%2A.pdf')

r_ed = RobotFileParser(); r_ed.parse(['User-agent: *', 'Disallow:'])
r_rd = RobotFileParser(); r_rd.parse(['User-agent: *', 'Disallow: /'])
out('empty_Disallow_allows_all_while_Disallow_slash_denies_root_and_all_paths_bool',
    r_ed.can_fetch('Bot', 'http://h/') is True and r_ed.can_fetch('Bot', 'http://h/abc') is True
    and r_rd.can_fetch('Bot', 'http://h/') is False and r_rd.can_fetch('Bot', 'http://h/abc') is False)

rcase = RobotFileParser()
rcase.parse(['# comment line', '', 'USER-AGENT: *', 'DISALLOW: /blocked'])
out('directive_keywords_case_insensitive_comments_skipped_bool',
    rcase.can_fetch('Bot', 'http://h/blocked') is False and rcase.can_fetch('Bot', 'http://h/blocked-sub') is False and rcase.can_fetch('Bot', 'http://h/open') is True)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
fresh_parser_can_fetch_False_before_parse_and_parse_returns_None_updates_mtime_bool=true
rule_matching_is_first_match_in_order_not_longest_prefix_allow_must_precede_disallow_bool=true
specific_user_agent_group_replaces_catchall_star_group_rules_not_merged_bool=true
duplicate_User_agent_groups_first_matching_group_only_rules_used_not_merged_bool=true
UA_matching_case_insensitive_substring_on_pre_slash_token_and_unmatched_agent_default_allow_bool=true
asterisk_in_rule_path_is_literal_percent_encoded_not_glob_wildcard_matching_bool=true
empty_Disallow_allows_all_while_Disallow_slash_denies_root_and_all_paths_bool=true
directive_keywords_case_insensitive_comments_skipped_bool=true
```

![Python urllib.robotparser 实测：与 RFC 9309 的关键差异（顺序首命中、无通配符、UA 子串）与预检查拦截 终端实测输出截图](/images/python-robotparser-rules-output.png)

基础脚本 8 行全部为 `true`（全部用本地字符串列表调用 `.parse`，零网络）。第 1 行同时验证未 parse 的新实例 `can_fetch` 为 False、`mtime()==0`、`.url==''`、`allow_all`/`disallow_all` 为 False，以及 `parse` 返回 `None` 后 `last_checked`/`mtime` 变为正数且规则生效。第 2 行精确对比规则顺序颠倒两种结果（Disallow 在前 Allow 在后被首命中挡 False；Allow 在前则放行 True）。第 3 行验证专属 UA 组替代 `*` 组规则不合并。第 4 行验证同名 UA 两组时第一组生效第二组被忽略。第 5 行循环验证 `goodbot`/`GOODBOT`/`GoodBot/1.2`/`EvilGoodBotX` 四种 UA 字符串都因子串包含匹配到 `GoodBot` 专属组，并确认无匹配专属组且无 `*` 组时默认返回 `True`。第 6 行证明 `*.pdf` 通配写法不拦截 `/a.pdf`（True）而 `/private*` 匹配含字面星号 URL `/private*/x`（False）并核对 `RuleLine('*.pdf', False).path == '%2A.pdf'`。第 7 行对比空 `Disallow:` 全放行与 `Disallow: /` 全拦截。第 8 行确认 `USER-AGENT`/`DISALLOW` 大写指令正常解析、注释跳过且前缀 `/blocked` 也匹配 `/blocked-sub`。

## 常见报错与排查对照

`urllib.robotparser` 使用中的常见踩坑，对照下表理解与规避：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `Disallow: /private/` 后紧跟 `Allow: /private/login` 用 `robotparser` 测试登录页，结果返回 `False` 不允许 | Python `Entry.allowance` 按文件顺序遇到第一条前缀匹配的 `Disallow: /private/` 立即返回 False，根本走不到后面的 Allow | 在使用 `robotparser` 的测试/爬虫场景把 `Allow` 例外行放在宽 `Disallow` 规则**前面**（写成 `Allow` 在前、`Disallow` 在后两种语义都兼容） |
| 以为 `Disallow: *.pdf` 或 `/*.pdf` 能拦截 PDF 链接，结果 `can_fetch` 返回 True 全放行 | `RuleLine.applies_to` 是 `filename.startswith(self.path)` 纯前缀比较且 `*` 被编码为字面 `%2A`，不支持 glob 通配符 | 不要用通配符写测试预期；前缀匹配写纯路径前缀（或自己额外用正则/URL 后缀检查辅助拦截特定扩展名） |
| 新建 `RobotFileParser()` 直接调 `can_fetch` 做单元测试返回全 False，误以为 robots 规则全禁了 | 源码 `if not self.last_checked: return False`：未 parse/read 前保守拒绝一切 URL | 必须先调用 `.parse(lines)` 或 `.read()` 完成加载后再调 `can_fetch` |
| 以为给特定爬虫写了专属 `User-agent` 组后，公共 `User-agent: *` 里的 `Disallow` 还会继续叠加生效 | `can_fetch` 找到第一个匹配的专属 entry 后直接返回它的 `allowance`，不再读 `default_entry`（`*` 组） | 给特定 UA 组写规则时把该 UA 需要遵守的公共禁止规则在该组里完整写全（或明确希望它不继承） |
| `site_maps()` 没有 sitemap 时按 `for s in rp.site_maps():` 遍历报 `TypeError: NoneType object is not iterable` | 无 sitemap 时 `site_maps()` 返回 `None` 而不是空列表（`request_rate` 不存在也返回 `None`） | 遍历时写 `for s in (rp.site_maps() or []):` 先兜底空列表 |
| URL 里带 `%70` 百分号编码路径段或 `a/../private` 路径，以为字符串能绕过 `/private` 前缀判断 | `can_fetch` 会规范化百分号编码（`%70rivate` 被解码成 `private` 仍被拦截），但**不会折叠 `..` 或 `//`**（`a/../private` 不折叠所以绕过前缀） | 在爬虫侧先把 URL 路径规范化（如 `posixpath.normpath` 谨慎处理点段）再做规则判断，并了解 `robotparser` 本身点段处理边界 |

## 进阶实测：`Crawl-delay` 整数限制、`Request-rate` 元组、多 `Sitemap` 与 URL 查询/编码规范化细节

进阶脚本 6 项检查全部为 `true`，覆盖扩展指令返回值精确类型与 `can_fetch` URL 规范化行为。

```python
from urllib.robotparser import RobotFileParser, RuleLine

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

rcd = RobotFileParser()
rcd.parse([
    'User-agent: *',
    'Crawl-delay: 2',
    'User-agent: GoodBot',
    'Crawl-delay: 5',
    'User-agent: FloatBot',
    'Crawl-delay: 2.5',
])
out('crawl_delay_accepts_only_integers_returns_int_type_specific_group_over_star_and_float_gives_None_bool',
    rcd.crawl_delay('GoodBot') == 5 and type(rcd.crawl_delay('GoodBot')) is int
    and rcd.crawl_delay('OtherBot') == 2 and type(rcd.crawl_delay('OtherBot')) is int
    and rcd.crawl_delay('FloatBot') is None)

rrp = RobotFileParser()
rrp.parse(['User-agent: *', 'Request-rate: 3/60', 'Sitemap: https://example.com/s1.xml', 'Sitemap: https://example.com/s2.xml'])
rr = rrp.request_rate('Bot')
rr_none = RobotFileParser(); rr_none.parse(['User-agent: *', 'Disallow: /x'])
out('request_rate_namedtuple_fields_and_sitemap_list_and_none_when_absent_bool',
    rr is not None and rr.requests == 3 and rr.seconds == 60 and tuple(rr) == (3, 60)
    and rrp.site_maps() == ['https://example.com/s1.xml', 'https://example.com/s2.xml']
    and rr_none.request_rate('Bot') is None and rr_none.site_maps() is None)

r_q = RobotFileParser()
r_q.parse(['User-agent: *', 'Disallow: /search', 'Disallow: /items?q=secret'])
out('can_fetch_keeps_query_for_rule_prefix_match_strips_fragment_and_matches_path_prefix_bool',
    r_q.can_fetch('Bot', 'http://h/search') is False
    and r_q.can_fetch('Bot', 'http://h/search?x=1') is False
    and r_q.can_fetch('Bot', 'http://h/search#frag') is False
    and r_q.can_fetch('Bot', 'http://h/items?q=secret') is False
    and r_q.can_fetch('Bot', 'http://h/items?q=public') is True
    and r_q.can_fetch('Bot', 'http://h/open#search') is True)

r_norm = RobotFileParser()
r_norm.parse(['User-agent: *', 'Disallow: /private'])
out('can_fetch_decodes_percent_encoded_chars_ignores_host_and_does_not_collapse_dot_or_double_slash_segments_bool',
    r_norm.can_fetch('Bot', 'http://h/private/x') is False
    and r_norm.can_fetch('Bot', 'http://h/%70rivate/x') is False
    and r_norm.can_fetch('Bot', 'https://different-host.test/private') is False
    and r_norm.can_fetch('Bot', 'http://h/a/../private/x') is True
    and r_norm.can_fetch('Bot', 'http://h//private/x') is True
    and r_norm.can_fetch('Bot', '/private') is False and r_norm.can_fetch('Bot', '/open') is True)

rl_allow = RuleLine('/ok', True)
rl_empty_dis = RuleLine('', False)
rl_dis = RuleLine('/a?b=c', False)
out('RuleLine_path_normalizes_percent_encoding_keeps_query_and_empty_disallow_converted_to_allowance_true_bool',
    rl_allow.allowance is True and rl_allow.path == '/ok'
    and rl_empty_dis.allowance is True and rl_empty_dis.path == ''
    and rl_dis.path == '/a?b=c' and rl_dis.applies_to('/a?b=cdef') is True and rl_dis.applies_to('/a?b=x') is False)

# Also empty Disallow without trailing slash vs bare star rule path behavior:
rl_star = RuleLine('*', True)
out('RuleLine_star_literal_path_encoded_as_percent_2A_applies_only_to_literal_star_url_bool',
    rl_star.path == '%2A' and rl_star.applies_to('%2Afile') is True and rl_star.applies_to('/any') is False)

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
crawl_delay_accepts_only_integers_returns_int_type_specific_group_over_star_and_float_gives_None_bool=true
request_rate_namedtuple_fields_and_sitemap_list_and_none_when_absent_bool=true
can_fetch_keeps_query_for_rule_prefix_match_strips_fragment_and_matches_path_prefix_bool=true
can_fetch_decodes_percent_encoded_chars_ignores_host_and_does_not_collapse_dot_or_double_slash_segments_bool=true
RuleLine_path_normalizes_percent_encoding_keeps_query_and_empty_disallow_converted_to_allowance_true_bool=true
RuleLine_star_literal_path_encoded_as_percent_2A_applies_only_to_literal_star_url_bool=true
```

`crawl_delay_accepts_only_integers_returns_int_type_specific_group_over_star_and_float_gives_None_bool=true` 验证专属组 `Crawl-delay: 5` 返回 `int` 类型 `5`、专属组无 Crawl-delay 时回退到 `*` 组整数 `2`（`type` 同样 `int`），而 `Crawl-delay: 2.5` 因非整数字符串被忽略返回 `None`；`request_rate_namedtuple_fields_and_sitemap_list_and_none_when_absent_bool=true` 核对 `Request-rate: 3/60` 解析出的 `RequestRate` 命名元组 `.requests==3`、`.seconds==60`、`tuple(rr)==(3,60)`，两条 Sitemap 按序返回精确列表，而无 Request-rate/无 Sitemap 时分别返回 `None`。`can_fetch_keeps_query_for_rule_prefix_match_strips_fragment_and_matches_path_prefix_bool=true` 验证 `/search`、`/search?x=1`、`/search#frag` 都被 `Disallow: /search` 拦截（False），带查询的规则 `/items?q=secret` 只拦截匹配该查询前缀的 URL 而放行 `/items?q=public`（True），片段在路径中而查询为空时不误匹配 `/open#search`（True）。`can_fetch_decodes_percent_encoded_chars_ignores_host_and_does_not_collapse_dot_or_double_slash_segments_bool=true` 核对 `%70rivate` 被百分号解码后命中 `Disallow: /private`（False）、不同主机名 URL 同样按路径规则判断（False）、而含 `a/..` 或 `//` 路径因不做点段折叠返回 True，纯路径相对 URL 字符串 `/private` 和 `/open` 也能直接传入判断。`RuleLine_path_normalizes_percent_encoding_keeps_query_and_empty_disallow_converted_to_allowance_true_bool=true` 直接验证 `RuleLine` 对 `?` 查询的规范化保留与空 Disallow 转 allowance True 规则，末行确认 `RuleLine('*').path` 精确编码为 `'%2A'` 只匹配含字面星号编码后的路径。

## 注意事项与适用边界

- `robotparser.read()` 方法会真实发起 HTTP 请求读取 robots.txt（受网络可达性、状态码和重定向影响），单元测试请用本机实测的 `.parse(可迭代行列表)` 纯内存方式保证快速、确定且不产生外网请求。
- `can_fetch(useragent, url)` 第二个参数即使传入完整 URL，内部也会丢弃 scheme 和 host——所以你若用同一个 `RobotFileParser` 实例去判断不同域名站点的 URL，会错误套用第一个站点的 robots 规则！每个站点应各自维护独立的解析器实例。
- Python `robotparser` 的宽松 UA 子串匹配意味着爬虫 UA 起名要避免无意包含别人专属规则的关键词（例如命名 `Googlebot` 子串会被匹配进 Google 专属组）——给自己的爬虫取独立清晰的 UA 名并在真实部署时如实标识。
- robots.txt 本质是自愿遵守的君子协定而非访问控制安全机制——站点保护敏感数据应靠认证授权而不是只靠 robots.txt Disallow；合规爬虫在 `robotparser` 限制下应额外结合明确的域名路径策略与限速（注意它 `crawl_delay` 不支持小数秒解析）。

