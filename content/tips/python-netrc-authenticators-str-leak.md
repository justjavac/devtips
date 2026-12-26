---
title: Python netrc 解析 .netrc 凭证：三元组结构、default 回退与 str 明文泄露陷阱
slug: python-netrc-authenticators-str-leak
summary: 实测 netrc 三元组取值、default 回退、分词转义与明文泄露。
category: network-security
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-03'
publishedAt: '2026-10-03'
tags:
- python
- netrc
- credentials
- stdlib
---

Python 标准库 netrc 可以把分散在 .netrc 里的机器登录凭证读成三元组字典，但子域不会匹配父域、str 对象会原样吐出明文密码，排错时绝不能直接打印整个对象。

很多命令行工具（如 pip 私有源、curl 的 --netrc、部分部署脚本）都约定从用户主目录的 .netrc 读取机器账号。Python 的 netrc 模块只暴露 netrc 类与 NetrcParseError 异常两个主要公开名字，接口看起来极简：构造一个 netrc 实例，再调用 authenticators(host) 就能拿到 (login, account, password) 三元组。

真正容易踩坑的地方全在边界行为里。实测在 Python 3.13.10 上，default 条目会作为普通键 'default' 混进 hosts 字典；查询 sub.example.com 时不会自动回退到 example.com，而是直接落到 default；主机名查找严格区分大小写；文件不存在抛的是 FileNotFoundError 而不是 NetrcParseError；同一个实例 str() 之后密码完全不打码。

本篇基于实机解析与源码核对，把返回元组、user 别名、字段顺序、引号与反斜杠分词规则、宏 macdef、编码回退、行号偏移以及 Unix 权限检查的触发前提逐条跑通，帮你写出不泄密码、不误配账号的凭证读取代码。

## 操作与核心参数

下面这段最小示例在系统临时目录里生成一份隔离的 .netrc（绝不碰真实的用户主目录配置），分别验证三元组结构、user 别名、子域回退到 default、大小写敏感、str 泄露布尔判断以及 NetrcParseError 的消息字段。

可以直接保存为 netrc_demo.py 运行（示例用了临时目录上下文管理器，退出时自动清理）：

```python
import netrc
import tempfile
from pathlib import Path

content = "\n".join([
    "machine git.example.com login alice account build password s3cr3t-9",
    "machine mirror.example.com user bob password bob-pw",
    "default login anonymous password guest",
    "",
])

with tempfile.TemporaryDirectory() as tmp:
    cfg = Path(tmp) / ".netrc"
    cfg.write_text(content, encoding="utf-8")
    n = netrc.netrc(str(cfg))

    print("example tuple =", n.authenticators("git.example.com"))
    print("user alias tuple =", n.authenticators("mirror.example.com"))
    print("subdomain fallback =", n.authenticators("sub.git.example.com"))
    print("case mismatch fallback =", n.authenticators("GIT.example.com")[0])
    print("default key in hosts =", "default" in n.hosts)

    leaked = "s3cr3t-9" in str(n)
    print("str(obj) leaks password =", leaked)

    bad = Path(tmp) / "bad.netrc"
    bad.write_text("machine ok login u password my secret\n", encoding="utf-8")
    try:
        netrc.netrc(str(bad))
    except netrc.NetrcParseError as exc:
        print("caught NetrcParseError msg =", exc.msg)
        print("lineno reported =", exc.lineno)
```

| 使用建议 | 本机实测返回或行为 | 使用建议 |
|---|---|---|
| netrc.netrc(file=None) | file 省略时拼 expanduser("~") 下的 .netrc，按 utf-8 优先读取失败再按 locale 重读 | 测试与多账号隔离时显式传文件路径，别依赖用户家目录 |
| authenticators(host) | 返回 (login, account, password) 三元组；查不到且无 default 时返回 None | 先判空再解包，account 没写时是空字符串而不是 None |
| user 与 login 字段 | user 是 login 的同义词；同一条目里后出现的值覆盖先出现的值 | 统一用 login 书写，排查旧配置时注意两个名字等价 |
| 重复 machine 条目 | 后一个完整块覆盖前一个同名条目，hosts 里只保留一个键 | 追加配置前先检查旧块，否则密码可能整段被清空 |
| str(n) 字符串化 | 输出可读的 machine/login/password 文本，密码原样保留 | 日志和异常上下文只打印 hosts 的键列表或脱敏元组 |
| NetrcParseError | 直接继承 Exception，实例属性为 msg、filename、lineno，args 只有 msg | 读取异常信息用 exc.msg，不要访问不存在的 exc.message |

## 多环境部署脚本加载凭证时的典型翻车现场

假设团队在 CI 和本地开发机共用一份部署脚本：生产机配置 machine deploy.prod.internal login ci password Prod#2026，预发配置 machine deploy.stage.internal login ci password StagePw，末尾再补一行 default login guest password guest-only。开发同事发现把主机名写成子域镜像 sub.deploy.prod.internal 时，脚本没有用生产账号，而是悄悄拿到了 default 里的 guest——因为 netrc 的 authenticators 只做精确字符串匹配（查 self.hosts）再回退 'default'，完全没有 DNS 域名后缀匹配逻辑。

另一个高频事故是日志脱敏漏掉了容器对象。有人写了 logger.debug("loaded netrc: %s", nrc)，以为字符串化会自动隐藏 password，结果整条密码进了构建日志并触发密钥扫描告警。正确的日志写法是只输出 sorted(nrc.hosts) 键名或 authenticators(host) 的非敏感两元组。还要注意重复 machine 块并不是字段级合并：第二块只写了 login new_user 没写 password，会把第一块的密码覆盖成空字符串 ''。

最后在 Windows 与 Linux 混部时还要知道权限检查的边界：源码里 _security_check 只在 _can_security_check() 为真、且默认路径读取（default_netrc 为真，即构造时不传 file）、且 login 不等于 anonymous 三个条件同时成立时才执行属主与组/他人权限位检查。本机 Windows 上 _can_security_check() 实测返回 False；在 Linux 上如果你显式传了自定义路径（比如 CI 挂载的临时密钥文件），default_netrc 为 False，同样不会触发权限检查——所以文件权限要由部署侧自己收紧。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import netrc
import tempfile
import warnings
from pathlib import Path

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def write_case(text, name='.netrc'):
    d = Path(tempfile.mkdtemp(prefix='nrc-basic-'))
    p = d / name
    p.write_text(text, encoding='utf-8', newline='\n')
    return str(p), n_safe(p)


def n_safe(p):
    try:
        return netrc.netrc(str(p))
    except Exception:
        return None


add('module_exports_exception_mro_and_signatures', lambda: (
    netrc.NetrcParseError.__mro__[1:] == (Exception, BaseException, object)
    and str(inspect.signature(netrc.netrc.__init__)) == '(self, file=None)'
    and str(inspect.signature(netrc.netrc.authenticators)) == '(self, host)'
))

def c_tuple():
    p, n = write_case('machine example.com login alice account acct-1 password s3cr3t-pass\nmachine other.org login bob password bobpw\n')
    return n.hosts['example.com'] == ('alice', 'acct-1', 's3cr3t-pass') and n.hosts['other.org'] == ('bob', '', 'bobpw') and n.authenticators('other.org') == ('bob', '', 'bobpw')
add('hosts_values_are_3_tuples_and_missing_account_is_empty_string', c_tuple)

def c_default():
    p, n = write_case('machine example.com login a password p\ndefault login anon password dfpw\n')
    return ('default' in n.hosts and n.hosts['default'] == ('anon', '', 'dfpw')
            and n.authenticators('sub.example.com') == ('anon', '', 'dfpw')
            and n.authenticators('unknown.invalid') == ('anon', '', 'dfpw')
            and n.authenticators('example.com') == ('a', '', 'p'))
add('default_stored_under_key_and_subdomain_does_not_match_parent_domain', c_default)

def c_no_default():
    p, n = write_case('machine h.example login u password p\n')
    p2, n2 = write_case('default login anon password dpw\n')
    return (n.authenticators('default') is None and n.authenticators('nope.example') is None
            and n2.authenticators('default') == ('anon', '', 'dpw') and n2.authenticators('anything') == ('anon', '', 'dpw'))
add('missing_host_without_default_returns_none_and_literal_default_lookup_works', c_no_default)

def c_str_leak():
    p, n = write_case('machine example.com login alice password s3cr3t-pass\n')
    s = str(n)
    return 's3cr3t-pass' in s and 'example.com' in s
add('str_of_netrc_object_leaks_plaintext_password', c_str_leak)

def c_user_order():
    p, n = write_case('machine h1 user u9 password pw9\nmachine h2 password pwfirst login ufirst\nmachine h3 user u1 login u2 password pw\n')
    return (n.authenticators('h1') == ('u9', '', 'pw9')
            and n.authenticators('h2') == ('ufirst', '', 'pwfirst')
            and n.authenticators('h3') == ('u2', '', 'pw'))
add('user_is_synonym_for_login_and_field_order_free_and_login_overrides_user', c_user_order)

def c_dup():
    p, n = write_case('machine dup.com login u1 password p1\nmachine dup.com login u2 password p2\n')
    return list(n.hosts.keys()) == ['dup.com'] and n.authenticators('dup.com') == ('u2', '', 'p2')
add('duplicate_machine_entry_last_block_overwrites_previous', c_dup)

def c_case():
    p, n = write_case('machine Example.COM login upper password p\n')
    return n.authenticators('Example.COM') == ('upper', '', 'p') and n.authenticators('example.com') is None and 'Example.COM' in n.hosts
add('host_key_lookup_is_case_sensitive', c_case)

def c_missing_fields():
    p1, n1 = write_case('machine a.com login x\n')
    p2, n2 = write_case('machine a.com password p\n')
    return n1.authenticators('a.com') == ('x', '', '') and n2.authenticators('a.com') == ('', '', 'p')
add('missing_login_or_password_defaults_to_empty_string_without_error', c_missing_fields)

def c_quotes_comments():
    p, n = write_case('# full line comment\nmachine h1 login u password "my secret" # trailing words here\nmachine h2 login u2 password #abc\nmachine h3 login u3 password ab#cd\n')
    return (n.authenticators('h1') == ('u', '', 'my secret')
            and n.authenticators('h2')[2] == '#abc'
            and n.authenticators('h3')[2] == 'ab#cd')
add('double_quotes_keep_space_and_hash_after_keyword_is_value', c_quotes_comments)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_exports_exception_mro_and_signatures=true
hosts_values_are_3_tuples_and_missing_account_is_empty_string=true
default_stored_under_key_and_subdomain_does_not_match_parent_domain=true
missing_host_without_default_returns_none_and_literal_default_lookup_works=true
str_of_netrc_object_leaks_plaintext_password=true
user_is_synonym_for_login_and_field_order_free_and_login_overrides_user=true
duplicate_machine_entry_last_block_overwrites_previous=true
host_key_lookup_is_case_sensitive=true
missing_login_or_password_defaults_to_empty_string_without_error=true
double_quotes_keep_space_and_hash_after_keyword_is_value=true
```

![Python netrc 解析 .netrc 凭证：三元组结构、default 回退与 str 明文泄露陷阱 终端实测输出截图](/images/python-netrc-authenticators-str-leak-output.png)

基础演示脚本用 10 组断言覆盖了日常最常用的解析语义，每一行 `=true` 都对应一组实机断言（下面用键名引用，完整 `key` 对应值 `true` 行见上方真实输出）：

- 结构与缺省值：`hosts_values_are_3_tuples_and_missing_account_is_empty_string=true` 确认 value 恒为三元组、缺 account 时是 `''`；`missing_login_or_password_defaults_to_empty_string_without_error=true` 进一步确认只写 login 或只写 password 都能构造成功，缺的那一项静默补空字符串——这意味着拼错字段名写成了别的 token 会报 bad follower token，但单纯漏写字段却不会报错。
- default 与回退：`default_stored_under_key_and_subdomain_does_not_match_parent_domain=true` 与 `missing_host_without_default_returns_none_and_literal_default_lookup_works=true` 表明：有 default 时子域和未知主机都拿到 default 元组，且 `authenticators('default')` 本身也能按字面键取出 default；没有 default 时这两类查询一律返回 `None`。
- 覆盖与大小写：`user_is_synonym_for_login_and_field_order_free_and_login_overrides_user=true` 证明字段顺序任意、user 等价 login；`duplicate_machine_entry_last_block_overwrites_previous=true` 与 `host_key_lookup_is_case_sensitive=true` 说明 `Example.COM` 与 `example.com` 是两个完全不同的键。
- 引号与 `#`：`double_quotes_keep_space_and_hash_after_keyword_is_value=true` 里三种写法结果截然不同——`password "my secret"` 因双引号保留空格；紧跟在 `password` 后面的 `#abc` 被直接当作密码值读入；而密码后的 `pw # comment words` 里独立的 `#` token 才被当成行内注释忽略。

特别留意输出中 `str_of_netrc_object_leaks_plaintext_password=true`：这个 `true` 的含义是密码明文确实出现在 `str(n)` 结果里，是风险确认而不是安全保证。

## 常见报错与排查对照

下表整理了在 Python 代码里使用 netrc 时最容易遇到的异常类型、触发条件与对应处理方式。注意把「文件不存在」「编码解码失败」「语法错误」分开捕获，它们的异常类型并不相同。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| FileNotFoundError（文件名指向家目录或自定义路径） | 对应路径下没有 .netrc 文件；文件不存在不走 NetrcParseError | 用 os.path.isfile 预判或捕获 OSError/FileNotFoundError，给出明确缺文件提示 |
| NetrcParseError: bad toplevel token ... | 顶层出现了 machine、default、macdef、注释以外的关键字 | 检查拼写、缩进位置与是否把环境变量行写进了 .netrc |
| NetrcParseError: bad follower token ... | 条目内出现无法识别的后续 token，最常见于密码含未加双引号的空格或单引号包裹字符串 | 含空格密码用双引号包起来；转义字符用反斜杠 |
| NetrcParseError: Macro definition missing null line terminator. | macdef 宏块末尾缺少真正的空行（CRLF 统一换行后空行必须是单独的换行） | 在 macdef 最后一行之后补一个空行再开始下一个 machine |
| UnicodeDecodeError（utf-8 与 locale 两次都失败） | 文件先按 utf-8 解码失败，回退 locale（本机为 GBK）仍然解不出字节 | 统一把 .netrc 转存为合法 UTF-8 编码，不要混存 Latin-1 裸字节 |
| TypeError: expected str, bytes or os.PathLike object, not StringIO | 把 io.StringIO 等文件对象直接传给 netrc() 构造器 | netrc 只接受路径参数；内存文本先写临时文件再传路径 |

## 进阶实测：分词器细节、行号偏移、宏块与权限检查源码

基础脚本只覆盖了常规键值结构，进阶脚本进一步拆解 netrc 内部的手写词法分析器 `_netrclex` 与异常字段。它并不是标准 shlex 的完整配置，而是一套只有几十行逻辑的状态机：只把双引号当字符串定界符、在引号内外都把反斜杠当转义符（转义符本身会被吞掉），并且在读取未加引号的 token 时直接把结束的那个空白字符消耗掉——这直接解释了为什么带换行结尾的单行坏配置，报出来的 `lineno` 会是 2 而不是 1。

下面脚本还在源码层面验证了权限检查条件、环境变量支持与编码回退顺序（不修改系统环境变量，纯读取函数源码做静态断言）：

```python
import inspect
import io
import netrc
import tempfile
import warnings
from pathlib import Path

checks = {}


def add(name, fn):
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter('ignore')
            checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def make(text, binary=False):
    d = Path(tempfile.mkdtemp(prefix='nrc-adv-'))
    p = d / 'custom.netrc'
    if binary:
        p.write_bytes(text)
    else:
        p.write_text(text, encoding='utf-8', newline='\n')
    return str(p)


def parse_err(text):
    try:
        netrc.netrc(make(text))
        return None
    except Exception as e:
        return e


def c_parse_err_fields():
    e1 = parse_err('garbage_token_xxx')
    e2 = parse_err('garbage_token_xxx\n')
    return (isinstance(e1, netrc.NetrcParseError) and not hasattr(e1, 'message')
            and e1.msg == "bad toplevel token 'garbage_token_xxx'" and e1.args == (e1.msg,)
            and e1.filename.endswith('custom.netrc') and e1.lineno == 1 and e2.lineno == 2
            and str(e1).endswith(', line 1)') and str(e2).endswith(', line 2)'))
add('netrc_parse_error_msg_filename_lineno_fields_and_newline_consumed_lineno_shift', c_parse_err_fields)

def c_bad_follower():
    e = parse_err('machine h login u password my secret\n')
    return isinstance(e, netrc.NetrcParseError) and e.msg == "bad follower token 'secret'" and str(e).startswith("bad follower token 'secret' (")
add('unquoted_space_password_raises_bad_follower_token_error', c_bad_follower)

def c_machine_name():
    e1 = parse_err('machine\n')
    n = netrc.netrc(make('default login anon password x\n'))
    return (isinstance(e1, netrc.NetrcParseError) and "missing 'machine' name" in str(e1)
            and n.authenticators('default') == ('anon', '', 'x'))
add('machine_missing_name_raises_but_default_takes_no_name', c_machine_name)

def c_macdef():
    n = netrc.netrc(make('macdef init\r\necho A\r\necho B\r\n\r\nmachine h login u password p\r\n'))
    e = parse_err('macdef m1\nline1\n')
    return (n.macros == {'init': ['echo A\n', 'echo B\n']} and n.authenticators('h') == ('u', '', 'p')
            and isinstance(e, netrc.NetrcParseError)
            and 'Macro definition missing null line terminator.' in str(e))
add('macdef_macro_lines_kept_in_dict_and_missing_blank_terminator_raises', c_macdef)

def c_file_errors():
    try:
        netrc.netrc(make('') + '.missing-suffix')
        f_ok = False
    except Exception as e:
        f_ok = isinstance(e, FileNotFoundError) and not isinstance(e, netrc.NetrcParseError)
    try:
        netrc.netrc(io.StringIO('machine a login b password c\n'))
        s_ok = False
    except Exception as e:
        s_ok = isinstance(e, TypeError)
    return f_ok and s_ok
add('missing_file_raises_filenotfound_and_filelike_stringio_raises_typeerror', c_file_errors)

def c_sec_src():
    src_chk = inspect.getsource(netrc.netrc._security_check)
    src_init = inspect.getsource(netrc.netrc.__init__)
    n = netrc.netrc(make('machine h login anonymous password p\n'))
    return (netrc._can_security_check() is False
            and 'default_netrc' in src_chk and 'login != "anonymous"' in src_chk
            and 'os.getuid()' in src_chk and n.authenticators('h')[0] == 'anonymous')
add('windows_can_security_check_false_and_source_conditions_owner_mode_anonymous', c_sec_src)

def c_encoding():
    n = netrc.netrc(make('machine h login u password \u5bc6\u7801abc\n'))
    src_init = inspect.getsource(netrc.netrc.__init__)
    latin1_err = None
    try:
        netrc.netrc(make(b'machine h login u password caf\xe9\n', binary=True))
    except Exception as e:
        latin1_err = type(e).__name__
    return (n.authenticators('h')[2] == '\u5bc6\u7801abc'
            and 'encoding="utf-8"' in src_init and 'encoding="locale"' in src_init
            and 'except UnicodeDecodeError' in src_init and latin1_err == 'UnicodeDecodeError')
add('utf8_first_then_locale_fallback_and_utf8_password_roundtrip', c_encoding)

def c_identity_mutation():
    p = make('machine h login u1 password p1\n')
    n = netrc.netrc(p)
    same_obj = n.authenticators('h') is n.authenticators('h')
    isinstance_dicts = isinstance(n.hosts, dict) and isinstance(n.macros, dict)
    n.hosts['h'] = ('u2', '', 'p2')
    return same_obj and isinstance_dicts and n.authenticators('h') == ('u2', '', 'p2')
add('authenticators_returns_live_dict_tuple_object_and_hosts_mutation_visible', c_identity_mutation)

def c_env_and_home():
    src_all = inspect.getsource(netrc)
    src_init = inspect.getsource(netrc.netrc.__init__)
    return ('NETRC' not in src_all and 'os.path.expanduser("~")' in src_init and '".netrc"' in src_init and 'os.path.join' in src_init)
add('no_NETRC_env_support_in_source_and_default_path_uses_expanduser_home', c_env_and_home)

def c_backslash_singlequote():
    e_sq = parse_err("machine h login u password 'my secret'\n")
    n1 = netrc.netrc(make('machine h login u password my\\ secret\n'))
    n2 = netrc.netrc(make('machine h login u password ab\\cd\n'))
    n3 = netrc.netrc(make('machine h login #u password p\n'))
    return (isinstance(e_sq, netrc.NetrcParseError) and e_sq.msg.startswith('bad follower token')
            and n1.authenticators('h')[2] == 'my secret'
            and n2.authenticators('h')[2] == 'abcd'
            and n3.authenticators('h')[0] == '#u')
add('backslash_escapes_next_char_drops_itself_and_single_quotes_not_special_and_login_hash_value', c_backslash_singlequote)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
netrc_parse_error_msg_filename_lineno_fields_and_newline_consumed_lineno_shift=true
unquoted_space_password_raises_bad_follower_token_error=true
machine_missing_name_raises_but_default_takes_no_name=true
macdef_macro_lines_kept_in_dict_and_missing_blank_terminator_raises=true
missing_file_raises_filenotfound_and_filelike_stringio_raises_typeerror=true
windows_can_security_check_false_and_source_conditions_owner_mode_anonymous=true
utf8_first_then_locale_fallback_and_utf8_password_roundtrip=true
authenticators_returns_live_dict_tuple_object_and_hosts_mutation_visible=true
no_NETRC_env_support_in_source_and_default_path_uses_expanduser_home=true
backslash_escapes_next_char_drops_itself_and_single_quotes_not_special_and_login_hash_value=true
```

进阶输出里 `netrc_parse_error_msg_filename_lineno_fields_and_newline_consumed_lineno_shift=true` 是最有排错价值的一条：

- 异常对象上存的是 `msg` 而不是 `message`，`args` 里也只有 `msg` 一个元素；`filename` 与 `lineno` 单独挂在属性上。无尾换行的 `'garbage_token_xxx'` 报 `lineno` 对应值 `1`，同样的字符串末尾多一个换行符就变成 `lineno` 对应值 `2`，因为词法器读完整 token 时顺手把终止换行吃掉并让计数器自增了。所以对照报错行号时如果偏差 1 行，先看行尾换行。
- `unquoted_space_password_raises_bad_follower_token_error=true` 与 `backslash_escapes_next_char_drops_itself_and_single_quotes_not_special_and_login_hash_value=true` 给出了密码特殊字符的准确规则：单引号完全没有引号作用，`password 'my secret'` 会把 `'my` 当密码、`secret'` 当非法 follower；`my\ secret` 和 `"my secret"` 都能得到带空格的密码；反斜杠后接任意字符都会丢掉反斜杠本身（`ab\cd` 解析成 `abcd`，双引号里的 `\q` 也变成 `q`），所以密码里真有反斜杠必须写成两个连续反斜杠或避免裸写；紧跟在 `login` 后的 `#u` 是用户名 `#u` 而不是注释，只有循环开头遇到的 `#` 开头 token 才按注释跳到行尾。
- `macdef_macro_lines_kept_in_dict_and_missing_blank_terminator_raises=true` 显示宏内容存到 `n.macros[name]`，每行元素保留末尾 `\n`（CRLF 文件会被文本模式统一成 `\n`），结束空行不可省。
- `windows_can_security_check_false_and_source_conditions_owner_mode_anonymous=true` 与 `no_NETRC_env_support_in_source_and_default_path_uses_expanduser_home=true` 说明：模块源码不支持用 `NETRC` 环境变量改路径；默认路径固定是 `os.path.join(os.path.expanduser("~"), ".netrc")`；Unix 权限检查还要求属主等于当前 `os.getuid()` 且无组/他人 rwx 位，非匿名登录的默认文件才会查。
- 最后 `authenticators_returns_live_dict_tuple_object_and_hosts_mutation_visible=true` 表明 `authenticators` 内部只是查字典，两次返回同一元组对象引用，手动改 `n.hosts` 会立即影响后续查询结果——多线程并发改 hosts 时要自己加锁。

## 注意事项与适用边界

- 绝对不要直接 print、f-string 或日志格式化输出 netrc 实例本身：`str(n)` 实测原样包含明文密码；需要记录诊断信息时只打印 `sorted(n.hosts.keys())` 或把密码字段替换成固定掩码后再构造日志结构。
- 子域不会继承父域凭证：查询 `sub.example.com` 时只会精确查 `'sub.example.com'` 然后回退 `'default'`；如果希望多个子域共用账号，要在配置生成阶段显式为每个主机写条目或在代码里做受控的候选主机列表查询。
- 显式传 `file=` 参数会绕过 Unix 权限检查（`default_netrc=False`），Windows 本机 `_can_security_check()` 恒为 False；即便解析成功也不代表文件权限安全，敏感凭证文件权限需由操作系统层单独保证。
- 同一实例的 `hosts` 是普通可变 dict，`authenticators()` 直接返回其中的元组引用；如果程序在运行期动态增删凭证或刷新过期密码，建议重新构造新实例再原子替换旧引用，避免读写交错看到半更新状态。

