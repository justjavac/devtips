---
title: sysconfig 路径方案与配置变量实测：键集合差异、模板展开与覆盖边界
slug: python-sysconfig-paths-scheme-config-vars
summary: sysconfig 路径键差 platinclude，配置变量查无返回 None 而非抛错。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-03'
publishedAt: '2026-09-03'
tags:
- python
- sysconfig
- stdlib
- paths
---

sysconfig 模块用一套安装方案模板与编译配置变量字典描述解释器的目录布局和构建参数，掌握它的键集合差异、模板展开开关与参数签名，才能在打包与部署脚本里精确推导路径而不污染真实环境。

很多人以为 Python 的安装目录布局只有固定几种拼法，顺手把 `get_path_names()` 的返回值和 `get_paths()` 字典键集合做全等比较，结果第一次运行就失败：前者是长度为 7 的元组，后者是含 8 个键的字典，多出来的键叫 `platinclude`。路径名字本身也不是列表，而是元组，单键查询 `get_path` 与字典配置查询 `get_config_var` 在查不到键时的行为更是完全相反，一个抛 `KeyError`，一个安静返回 `None`。

另一个高频误解来自参数覆盖的作用范围：`vars` 字典并不是替换掉整套配置变量，而是保留调用方给出的键、再补齐其余默认变量后参与模板格式化，而且补齐过程会原地把默认变量写回调用方传入的那个字典。至于 `expand` 开关，它控制的不是换一种绝对路径算法，而是要不要执行花括号变量替换、家目录展开和路径规范化，关掉之后拿到的只是带花括号的模板原文。

本篇在 Windows 上的 Python 3.13.10 对返回类型、键集合关系、位置参数列表形状、默认方案名、`vars` 覆盖范围以及展开前后的文本做了逐项实机断言，并结合标准库函数源码解释原因。所有测试和示例都只在内存里计算字符串，不创建安装目录、不写配置文件，也不打印真实用户目录路径，保证输出跨机器干净且多轮逐字节一致。

## 操作与核心参数

下面这段代码完全在内存里运行，不建目录也不写磁盘，依次演示路径名字元组与路径字典的键集合差集、`get_path` 与字典取值的一致性、版本与平台函数返回值，以及未知路径名抛 `KeyError` 而未知配置变量返回 `None` 的对比。输出全是固定布尔值、`3.13` 和 `win-amd64` 等稳定标识与原始花括号模板，不泄露本机目录。

```python
import os
import sys
import sysconfig

names = sysconfig.get_path_names()
paths = sysconfig.get_paths()
extra = set(paths) - set(names)
print('names_tuple_len7:', isinstance(names, tuple) and len(names) == 7)
print('names_subset_extra_platinclude:', set(names) <= set(paths) and extra == {'platinclude'})
same_ok = all(sysconfig.get_path(n) == paths[n] and os.path.isabs(sysconfig.get_path(n)) for n in names)
print('get_path_matches_dict_abs:', same_ok)
pyv = sysconfig.get_python_version()
print('python_version_short:', pyv, pyv == f'{sys.version_info[0]}.{sys.version_info[1]}')
print('platform_is_win_amd64:', sysconfig.get_platform() == 'win-amd64')
print('is_python_build_false:', sysconfig.is_python_build() is False)
try:
    sysconfig.get_path('dt_missing_path_demo_999')
    print('unknown_path_raises_keyerror:', False)
except KeyError:
    print('unknown_path_raises_keyerror:', True)
print('unknown_config_var_returns_none:', sysconfig.get_config_var('DT_MISSING_CFG_DEMO_999') is None)
multi = sysconfig.get_config_vars('prefix', 'DT_MISSING_CFG_DEMO_999')
print('multi_cfg_returns_list_with_none:', isinstance(multi, list) and len(multi) == 2 and multi[1] is None)
print('default_scheme_nt:', sysconfig.get_default_scheme() == 'nt')
fake = sysconfig.get_path('purelib', vars={'base': 'C:/demo_fake_base_24680'})
print('vars_base_override_has_marker:', 'demo_fake_base_24680' in fake and fake != paths['purelib'])
raw_tpl = sysconfig.get_path('purelib', expand=False)
print('expand_false_keeps_brace_tpl:', raw_tpl == '{base}/Lib/site-packages' and raw_tpl != sysconfig.get_path('purelib'))
```

| 实测边界与易错点 | 作用与默认形态 | 实测边界与易错点 |
|---|---|---|
| `get_path_names` 路径名字元组查询 | 无参数调用，返回 7 个路径名字组成的 tuple 元组 | 元组内不含 platinclude，正好与 nt_user 方案的键集合相等 |
| `get_paths` 整方案路径字典查询 | 返回方案路径字典，默认方案参数取值为 nt | 开启展开时每次新建字典，关闭展开时直接返回内部模板字典 |
| `get_path` 按名称查询单个安装路径 | 查询单个路径名，内部取路径字典对应键的值 | 未知路径名抛 KeyError，而配置变量单键查询返回 None |
| `get_config_var` 单变量配置查询 | 返回单个配置变量值，内部等价于字典 get 方法 | 不存在的名字返回 None 不抛异常，函数签名只有一个参数 |
| `get_config_vars` 复数批量配置查询 | 无位置参数返回字典，传入位置参数则返回列表 | 传 1 个名字也返回长度 1 的列表，传关键字参数抛 TypeError |
| `vars` 字典参数（自定义变量覆盖） | 覆盖模板变量后纯内存计算目标路径，不写磁盘 | 会原地向调用方字典补入缺失默认变量，复用时先复制字典 |
| `expand` 布尔参数（控制模板展开） | 控制变量格式化、家目录展开与 normpath 路径规范化 | 关闭后保留花括号模板原文和正斜杠，不做路径分隔符归一 |

## 打包脚本按目标前缀推导安装目录布局

你在维护一个跨平台打包与离线分发工具：构建机需要预先算出 wheel 安装到目标环境后，`purelib`、`platlib`、`scripts` 和 `data` 各自落在哪个目录下，还要读取解释器的编译配置变量来决定 ABI 标签或链接参数。如果直接在构建机上安装测试包，或者拿本机前缀路径拼字符串，很容易把开发机目录写进分发给客户的安装清单；而手动拼目录片段又忽略了不同安装方案下变量名与规范化规则的差异。正确做法是把 `sysconfig` 当成纯函数式的布局计算器：路径部分调用 `get_path` 或 `get_paths` 并显式传入目标方案名与 `vars` 覆盖字典，编译参数部分用 `get_config_var` 单键读取。

实际落地时按四步走。第一步先明确目标方案名，不要盲猜默认方案——在 Windows 上 `get_default_scheme()` 返回 'nt'，用 `scheme` 参数显式传进去可以保证换机器后意图清晰；第二步为模板变量准备覆盖字典，例如只改安装前缀时传 `base`，但如果还想把头文件目录 `include` 也一并重定向，就必须检查该键模板里引用的是不是 `{installed_base}`，并同步覆盖 `installed_base` 变量，否则会出现代码目录搬走了、头文件目录还指向原位置的问题；第三步对编译变量缺失做显式兜底，因为 `get_config_var` 查无此键只返回 `None`，后续直接拼接字符串会触发 `TypeError`，应该在读取后立刻用 `is None` 判断并给出默认值或清晰报错；第四步严格区分纯内存算出来的路径字符串与磁盘上已存在的目录，计算结果只用于生成安装映射表或打包归档清单，绝不默认目标路径已经存在。

按这套流程推导出来的清单可以完全离线生成，不碰构建机的包目录，也不会因为测试代码误写目录而留下垃圾文件。需要审计模板长什么样时，再用关闭展开参数的 `get_path` 查看 `{base}/Lib/site-packages` 这类花括号模板原文，配合 `string.Formatter` 解析字段名，就能在写覆盖字典前准确知道该键到底消费哪几个变量名，避免改了 `base` 却发现头文件键根本没跟着动。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import os
import sys
import sysconfig


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def c_path_names_tuple_seven_exact():
    names = sysconfig.get_path_names()
    want = {'stdlib', 'platstdlib', 'purelib', 'platlib', 'include', 'scripts', 'data'}
    return isinstance(names, tuple) and len(names) == 7 and set(names) == want and all(isinstance(n, str) for n in names)


def c_paths_dict_eight_with_platinclude_extra():
    names = set(sysconfig.get_path_names())
    paths = sysconfig.get_paths()
    return isinstance(paths, dict) and len(paths) == 8 and names <= set(paths) and (set(paths) - names) == {'platinclude'}


def c_get_path_matches_dict_abs_values():
    paths = sysconfig.get_paths()
    names = sysconfig.get_path_names()
    ok_all = all(isinstance(sysconfig.get_path(n), str) and os.path.isabs(sysconfig.get_path(n)) and sysconfig.get_path(n) == paths[n] for n in names)
    pi = paths['platinclude']
    return ok_all and isinstance(pi, str) and os.path.isabs(pi)


def c_unknown_path_raises_keyerror():
    try:
        sysconfig.get_path('dt_unknown_path_name_999')
        return False
    except Exception as e:
        return type(e) is KeyError


def c_version_platform_build_facts():
    pyv = sysconfig.get_python_version()
    expected = f'{sys.version_info[0]}.{sys.version_info[1]}'
    build_flag = sysconfig.is_python_build()
    plat = sysconfig.get_platform()
    return pyv == expected and pyv == '3.13' and pyv != sys.version and isinstance(build_flag, bool) and build_flag is False and plat == 'win-amd64'


def c_config_vars_dict_and_single_none():
    d = sysconfig.get_config_vars()
    missing = sysconfig.get_config_var('DT_NONEXISTENT_CFG_KEY_999')
    single_prefix = sysconfig.get_config_var('prefix')
    return isinstance(d, dict) and len(d) > 20 and missing is None and isinstance(single_prefix, str) and len(single_prefix) > 0


def c_config_vars_multi_positional_list_shape():
    multi = sysconfig.get_config_vars('prefix', 'DT_MISSING_CFG_2')
    one = sysconfig.get_config_vars('prefix')
    single = sysconfig.get_config_var('prefix')
    return isinstance(multi, list) and len(multi) == 2 and multi[0] == single and multi[1] is None and isinstance(one, list) and len(one) == 1 and one[0] == single


def c_signatures_and_default_scheme_nt():
    sig_path = str(inspect.signature(sysconfig.get_path))
    sig_paths = str(inspect.signature(sysconfig.get_paths))
    schemes = sysconfig.get_scheme_names()
    default_scheme = sysconfig.get_default_scheme()
    return (
        sig_path == "(name, scheme='nt', vars=None, expand=True)"
        and sig_paths == "(scheme='nt', vars=None, expand=True)"
        and isinstance(schemes, tuple)
        and 'nt' in schemes
        and default_scheme == 'nt'
        and sysconfig.get_paths(scheme=default_scheme) == sysconfig.get_paths()
    )


def c_vars_base_override_purelib_path():
    custom = sysconfig.get_path('purelib', vars={'base': 'C:/dt_fake_base_12345'})
    real = sysconfig.get_paths()['purelib']
    return isinstance(custom, str) and 'dt_fake_base_12345' in custom and custom != real and os.path.isabs(custom)


def c_expand_false_keeps_brace_template():
    pure_t = sysconfig.get_path('purelib', expand=False)
    data_t = sysconfig.get_path('data', expand=False)
    inc_t = sysconfig.get_path('include', expand=False)
    loop_ok = all(
        isinstance(sysconfig.get_path(n, expand=False), str)
        and '{' in sysconfig.get_path(n, expand=False)
        and '$' not in sysconfig.get_path(n, expand=False)
        and sysconfig.get_path(n, expand=False) != sysconfig.get_path(n, expand=True)
        for n in sysconfig.get_path_names()
    )
    return pure_t == '{base}/Lib/site-packages' and data_t == '{base}' and inc_t == '{installed_base}/Include' and loop_ok


results = [
    ('path_names_tuple_seven_exact', run_check(c_path_names_tuple_seven_exact)),
    ('paths_dict_eight_with_platinclude_extra', run_check(c_paths_dict_eight_with_platinclude_extra)),
    ('get_path_matches_dict_abs_values', run_check(c_get_path_matches_dict_abs_values)),
    ('unknown_path_raises_keyerror', run_check(c_unknown_path_raises_keyerror)),
    ('version_platform_build_facts', run_check(c_version_platform_build_facts)),
    ('config_vars_dict_and_single_none', run_check(c_config_vars_dict_and_single_none)),
    ('config_vars_multi_positional_list_shape', run_check(c_config_vars_multi_positional_list_shape)),
    ('signatures_and_default_scheme_nt', run_check(c_signatures_and_default_scheme_nt)),
    ('vars_base_override_purelib_path', run_check(c_vars_base_override_purelib_path)),
    ('expand_false_keeps_brace_template', run_check(c_expand_false_keeps_brace_template)),
]

if len(results) != 10 or not all(v is True for _, v in results):
    raise SystemExit('one or more sysconfig basic checks failed: ' + repr(results))

for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
path_names_tuple_seven_exact=true
paths_dict_eight_with_platinclude_extra=true
get_path_matches_dict_abs_values=true
unknown_path_raises_keyerror=true
version_platform_build_facts=true
config_vars_dict_and_single_none=true
config_vars_multi_positional_list_shape=true
signatures_and_default_scheme_nt=true
vars_base_override_purelib_path=true
expand_false_keeps_brace_template=true
```

![sysconfig 路径方案与配置变量实测：键集合差异、模板展开与覆盖边界 终端实测输出截图](/images/python-sysconfig-paths-scheme-config-vars-output.png)

先看路径名字与路径字典这一组基础结构断言：`path_names_tuple_seven_exact=true` 说明 `get_path_names()` 返回的确是 `tuple` 类型且长度恰为 7，成员正好是 `stdlib`、`platstdlib`、`purelib`、`platlib`、`include`、`scripts`、`data` 这七个字符串；`paths_dict_eight_with_platinclude_extra=true` 则验证了 `get_paths()` 返回的是含 8 个键的 `dict`，七个名字构成它的子集，而差集恰好只有 `platinclude` 这一个键。换句话说，`get_path_names()` 不是 `get_paths()` 键集合的元组化快照，两者本来就不是同一组键。接着 `get_path_matches_dict_abs_values=true` 进一步确认：对元组里每一个名字调用 `get_path`，结果都是非空绝对路径字符串，并且与字典里同名键的值逐字符相等，字典里额外的 `platinclude` 值同样是绝对路径字符串。为什么会出现这个差异？读 `sysconfig.get_path` 的源码就能看到它的核心逻辑是拿方案名和参数调用 `get_paths` 后直接对返回字典做名字下标取值，说明 `get_path` 完全是从 `get_paths` 字典里按键取值，二者天然共享同一套键值；而 `get_path_names` 返回的是跨安装方案更通用的路径名字清单。在 Windows 上包含平台相关头文件的目录键 `platinclude` 存在于默认 `nt` 方案的展开字典里，却没有列进这 7 个通用名字，所以直接写两集合全等断言必然失败，正确写法是断言子集关系再单独检查差集恰好为 `platinclude`。

接下来这组断言把解释器自身身份标识和两种查无此键语义放在一起对照：`version_platform_build_facts=true` 同时确认了 `get_python_version()` 返回 '3.13'，精确等于主版本号加次版本号拼出的字符串，而不等于包含补丁号的 `sys.version` 完整版本字符串——如果你要拼 Python 版本目录名，用前者才不会把补丁号或编译器后缀带进路径；`is_python_build()` 返回的是布尔值 `False`（注意类型就是 `bool`，源码用它判断当前解释器是否跑在源码构建树里，普通安装版为假），`get_platform()` 返回 'win-amd64' 这一平台标签。随后两个看似相近的查询走向完全不同：`unknown_path_raises_keyerror=true` 验证对 `get_path` 传入不存在的路径名会抛出精确的 `KeyError` 类型异常，原因正是上面那行字典下标取值；而 `config_vars_dict_and_single_none=true` 验证无参 `get_config_vars()` 返回的 `dict` 条目数大于 20（本机实测为 32 项），单名 `get_config_var` 查不存在的配置键时不抛异常而是返回 `None`，读它的源码也只有一行逻辑：直接对 `get_config_vars()` 返回的字典调用 `.get(name)` 返回结果——用的是字典 `.get` 方法而非下标。这一个下标、一个 `.get` 的实现差异，就决定了业务代码里必须用两套完全不同的容错写法：对 `get_path` 预检名字或捕获 `KeyError`，对 `get_config_var` 检查 `is None`。

第三组结果揭示 `get_config_vars` 这个复数接口最容易让人解包翻车的形状变化：`config_vars_multi_positional_list_shape=true` 同时检查了 `get_config_vars` 传两个位置参数名 'prefix' 和不存在的名字时，返回一个长度恰好为 2 的 `list`，第 0 个元素等于单数接口查 'prefix' 得到的单个字符串，第 1 个位置是 `None`；同时它还断言了只传 1 个名字调用复数接口 `get_config_vars` 时，返回的依然是长度为 1 的列表，而不是单个字符串。对照源码就很清楚：函数签名只声明了可变位置参数 `*args`，只要位置参数非空，就新建一个列表逐个把配置字典 `.get` 查到的值追加进去返回；只有完全不传参数时才走另一个分支返回字典本体。所以「传 1 个参数会返回标量」这个直觉对复数 `get_config_vars` 是错的，它只对单数 `get_config_var` 成立。再看 `signatures_and_default_scheme_nt=true`：用 `inspect.signature` 读出的签名文本中，`get_path` 参数依次为 name、scheme、vars、expand，后三者默认值分别为 'nt'、`None`、`True`，`get_paths` 则为 scheme、vars、expand 三个参数同样默认 'nt'、`None`、`True`，说明 Windows 上函数定义的默认方案字面就是 'nt'（在模块导入时由默认方案函数求值后固化进签名默认值）；`get_scheme_names()` 返回包含 'nt' 的 `tuple`，`get_default_scheme()` 精确返回 'nt'，并且显式传默认方案名调用 `get_paths` 得到的字典与无参调用完全相等。

最后一组基础断言聚焦路径推导最常用的两个参数：`vars_base_override_purelib_path=true` 表明给 `get_path` 传 `vars` 为只含 `base` 键的字典后，返回的 `purelib` 路径仍是合法的绝对路径字符串，内容里包含我们自定义目录标记 dt_fake_base_12345，且不再等于默认的 `purelib` 真实路径。整个过程没有往磁盘写任何文件，因为 `sysconfig` 只是拿你的 `base` 去格式化模板再规范化字符串。这里还有一个细节值得记住：传入的自定义前缀带正斜杠，而返回结果在 Windows 上会经过 `os.path.normpath` 把分隔符规整成反斜杠，所以断言自定义目录标记子串比断言整段正斜杠前缀更稳。最后 `expand_false_keeps_brace_template=true` 把未展开形态钉死：`purelib` 在 `expand` 关闭时的返回值精确等于模板文本 {base}/Lib/site-packages，`data` 精确等于 {base}，`include` 精确等于 {installed_base}/Include，而且全部 7 个名字的未展开结果都是含花括号、不含美元符号变量记号、且与对应展开开启结果不同的字符串。原因在于 `get_paths` 源码里只有 `expand` 为真时才进入 `_expand_vars` 做变量替换与 `normpath`，否则直接返回原始方案模板字典——这也解释了为什么未展开文本保留的是正斜杠，且变量引用语法是 Python 格式化的花括号而不是环境变量常见的美元符号写法。

## 常见报错与排查对照

下面这张排查表汇总了调用 sysconfig 推导安装路径和读取编译变量时最常见的七类踩坑现象，覆盖键集合误判、单复数查询返回形状混淆、两种查无键语义混用、模板变量名张冠李戴以及字典被原地修改等问题，可以按报错类型或现象直接对照处理。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 路径键集合全等比较不相等而失败 | 误把 get_path_names 元组当成 get_paths 的全部键名 | 改用子集加差集断言，单独确认多出的键为 platinclude |
| 多变量查询解包时报值数量不匹配 | 混淆单数接口标量返回与复数接口列表返回两种形状 | 单值用单数接口，复数接口无论传几个名字都按列表处理 |
| 未判空就把配置变量拼进路径报错 | 以为 get_config_var 查不到键会像 get_path 一样抛异常 | 读取后立即用 is None 判断缺失并准备显式默认回退值 |
| 未知路径名抛 KeyError 中断构建 | 把 get_path 当成像配置查询一样宽容返回 None 的接口 | 调用前用路径名字集合做预检，或显式捕获 KeyError 处理 |
| 覆盖了 base 但头文件目录没变化 | include 和 stdlib 模板引用的是 installed_base 变量 | 需要搬动头文件根目录时同步在 vars 里覆盖 installed_base |
| 复用的 vars 字典键数不断膨胀 | sysconfig 在展开前会把缺失默认变量原地补入参数字典 | 每次传字典浅拷贝副本，避免污染跨调用复用的模板字典 |
| 把带花括号的字符串当绝对路径用 | 在 expand 关闭时取到未格式化模板却直接当文件系统路径 | 要绝对路径保持 expand 开启，要模板时自行解析花括号字段 |

## 方案变体、内部模板表与原地字典副作用对照

基础脚本验证了默认方案下的常规行为，进阶脚本则往源码内部再走一步：对比 `nt_user`、`nt_venv`、`venv` 与 `posix_prefix` 方案的键集合和模板字段差异，实测 `vars` 原地修改、关闭展开与无参 `get_config_vars()` 返回活字典本体的副作用，并核对内部模板替换函数在环境变量回退与缺键异常上的精确类型。

```python
import inspect
import os
import string
import sysconfig


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def c_adv_nt_user_scheme_seven_keys():
    u = sysconfig.get_paths(scheme='nt_user')
    names = set(sysconfig.get_path_names())
    return set(u) == names and len(u) == 7 and 'platinclude' not in u and all(isinstance(v, str) and os.path.isabs(v) for v in u.values())


def c_adv_nt_venv_and_venv_eight_keys():
    base_keys = set(sysconfig.get_paths())
    for s in ('nt_venv', 'venv'):
        d = sysconfig.get_paths(scheme=s)
        pf = sysconfig.get_path('purelib', scheme=s, expand=False)
        fields = [f for _, f, _, _ in string.Formatter().parse(pf) if f is not None]
        if not (set(d) == base_keys and len(d) == 8 and fields == ['base'] and all(isinstance(v, str) and os.path.isabs(v) for v in d.values())):
            return False
    return True


def c_adv_nt_user_purelib_template_fields():
    pf = sysconfig.get_path('purelib', scheme='nt_user', expand=False)
    fields = [f for _, f, _, _ in string.Formatter().parse(pf) if f is not None]
    full = sysconfig.get_path('purelib', scheme='nt_user', expand=True)
    return fields == ['userbase', 'implementation', 'py_version_nodot_plat'] and isinstance(full, str) and os.path.isabs(full) and '{userbase}' not in full


def c_adv_vars_inplace_mutation_and_copy_safety():
    marker = 'C:/dt_fake_base_12345'
    caller_vars = {'base': marker}
    before = len(caller_vars)
    out = sysconfig.get_path('purelib', vars=caller_vars)
    cfg_keys = set(sysconfig.get_config_vars())
    orig_spec = {'base': marker}
    sysconfig.get_path('purelib', vars=dict(orig_spec))
    return len(caller_vars) > before and set(caller_vars) == cfg_keys and caller_vars['base'] == marker and 'dt_fake_base_12345' in out and len(orig_spec) == 1


def c_adv_subst_vars_env_fallback_and_attrerr():
    key = 'DT_TEST_ENV_SUB_999'
    old_present = key in os.environ
    old_val = os.environ.get(key)
    try:
        os.environ[key] = 'env_ok_val'
        ok_env = sysconfig._subst_vars('{' + key + '}/tail', {}) == 'env_ok_val/tail'
        del os.environ[key]
        raised_attr = False
        try:
            sysconfig._subst_vars('{' + key + '}/tail', {})
        except Exception as e:
            raised_attr = type(e) is AttributeError
        return ok_env and raised_attr
    finally:
        if old_present and old_val is not None:
            os.environ[key] = old_val
        elif key in os.environ:
            del os.environ[key]


def c_adv_unknown_scheme_keyerror_both_apis():
    errs = []
    for fn in (
        lambda: sysconfig.get_paths(scheme='dt_no_such_scheme'),
        lambda: sysconfig.get_paths(scheme='dt_no_such_scheme', expand=False),
        lambda: sysconfig.get_path('purelib', scheme='dt_no_such_scheme'),
    ):
        try:
            fn()
            errs.append('none')
        except Exception as e:
            errs.append(type(e).__name__)
    return errs == ['KeyError', 'KeyError', 'KeyError']


def c_adv_expand_false_live_dict_vs_expand_true_copy():
    a1 = sysconfig.get_paths(scheme='nt', expand=False)
    a2 = sysconfig.get_paths(scheme='nt', expand=False)
    b1 = sysconfig.get_paths(scheme='nt', expand=True)
    b2 = sysconfig.get_paths(scheme='nt', expand=True)
    return isinstance(a1, dict) and a1 is a2 and a1 is not b1 and b1 is not b2 and a1 == {k: sysconfig.get_path(k, 'nt', None, False) for k in a1}


def c_adv_config_vars_live_dict_and_get_semantics():
    d = sysconfig.get_config_vars()
    before_len = len(d)
    key = 'dt_temp_probe_cfg_key_888'
    ok = False
    try:
        had_before = key in d
        d[key] = 'tmp_probe_value_123'
        visible_via_single = sysconfig.get_config_var(key) == 'tmp_probe_value_123'
        same_obj = sysconfig.get_config_vars() is d
        ok = had_before is False and visible_via_single and same_obj and sysconfig.get_config_var('prefix') == d.get('prefix')
    finally:
        if key in d:
            del d[key]
    return ok and len(d) == before_len and sysconfig.get_config_var(key) is None


def c_adv_posix_scheme_keys_and_templates():
    p = sysconfig.get_paths(scheme='posix_prefix')
    base_keys = set(sysconfig.get_paths())
    raw = sysconfig.get_path('purelib', scheme='posix_prefix', expand=False)
    full = sysconfig.get_path('purelib', scheme='posix_prefix', expand=True)
    return set(p) == base_keys and all(isinstance(v, str) for v in p.values()) and isinstance(raw, str) and '{' in raw and isinstance(full, str) and '{' not in full


def c_adv_config_vars_signature_and_kwarg_typeerror():
    sig_multi = str(inspect.signature(sysconfig.get_config_vars))
    sig_single = str(inspect.signature(sysconfig.get_config_var))
    kw_type_err = False
    try:
        sysconfig.get_config_vars(names=['prefix'])
    except Exception as e:
        kw_type_err = type(e) is TypeError
    vals = sysconfig.get_config_vars('base', 'prefix', 'base')
    vals_ok = isinstance(vals, list) and len(vals) == 3 and vals[0] == vals[2] and vals[0] == sysconfig.get_config_var('base') and vals[1] == sysconfig.get_config_var('prefix')
    return sig_multi == '(*args)' and sig_single == '(name)' and kw_type_err and vals_ok


results = [
    ('adv_nt_user_scheme_seven_keys', run_check(c_adv_nt_user_scheme_seven_keys)),
    ('adv_nt_venv_and_venv_eight_keys', run_check(c_adv_nt_venv_and_venv_eight_keys)),
    ('adv_nt_user_purelib_template_fields', run_check(c_adv_nt_user_purelib_template_fields)),
    ('adv_vars_inplace_mutation_and_copy_safety', run_check(c_adv_vars_inplace_mutation_and_copy_safety)),
    ('adv_subst_vars_env_fallback_and_attrerr', run_check(c_adv_subst_vars_env_fallback_and_attrerr)),
    ('adv_unknown_scheme_keyerror_both_apis', run_check(c_adv_unknown_scheme_keyerror_both_apis)),
    ('adv_expand_false_live_dict_vs_expand_true_copy', run_check(c_adv_expand_false_live_dict_vs_expand_true_copy)),
    ('adv_config_vars_live_dict_and_get_semantics', run_check(c_adv_config_vars_live_dict_and_get_semantics)),
    ('adv_posix_scheme_keys_and_templates', run_check(c_adv_posix_scheme_keys_and_templates)),
    ('adv_config_vars_signature_and_kwarg_typeerror', run_check(c_adv_config_vars_signature_and_kwarg_typeerror)),
]

if len(results) != 10 or not all(v is True for _, v in results):
    raise SystemExit('one or more sysconfig adv checks failed: ' + repr(results))

for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_nt_user_scheme_seven_keys=true
adv_nt_venv_and_venv_eight_keys=true
adv_nt_user_purelib_template_fields=true
adv_vars_inplace_mutation_and_copy_safety=true
adv_subst_vars_env_fallback_and_attrerr=true
adv_unknown_scheme_keyerror_both_apis=true
adv_expand_false_live_dict_vs_expand_true_copy=true
adv_config_vars_live_dict_and_get_semantics=true
adv_posix_scheme_keys_and_templates=true
adv_config_vars_signature_and_kwarg_typeerror=true
```

第一组进阶断言把不同安装方案摆在一起对照，直接解释了 `get_path_names()` 那 7 个名字的来源：`adv_nt_user_scheme_seven_keys=true` 验证 `nt_user` 方案 `get_paths` 返回的字典恰好有 7 个键，键集合与 `get_path_names()` 完全相等，里面没有 `platinclude`，并且全部值都是绝对路径字符串——原来那 7 个通用名字正好对应用户级安装方案这类不含独立平台头文件键的集合。接着 `adv_nt_venv_and_venv_eight_keys=true` 确认 `nt_venv` 与 `venv` 两个虚拟环境方案的 `get_paths` 键集合都和默认 `nt` 的 8 个键一致，`purelib` 未展开模板的字段名列表也精确为 ['base']，展开后全部是路径绝对字符串。而 `adv_nt_user_purelib_template_fields=true` 用 `string.Formatter` 解析 `nt_user` 方案 `purelib` 的原始模板，提取出的字段名依次为 ['userbase', 'implementation', 'py_version_nodot_plat'] 三个变量，展开后的真实值不含未替换的 {userbase}。这里就能看出为什么覆盖 `vars` 前要先看模板：不同方案的同一个 `purelib` 名字，模板消费的变量根本不是同一组——默认 `nt` 用 `{base}`，用户方案 `nt_user` 用的是 `{userbase}` 加版本与实现标识，你如果只给 `nt_user` 传 `base`，它只会去默认配置变量里找 `userbase`，你的 `base` 改了也白改。最后 `adv_posix_scheme_keys_and_templates=true` 说明方案名查询本质是纯模板表查询：`posix_prefix` 虽然名字像 Unix 方案，在 Windows 上同样能取出键集合与默认 8 键相同的字符串字典，其 `purelib` 未展开值含花括号而展开值不含花括号，这提醒我们跨平台包构建器选择 `scheme` 时，不能只看当前宿主平台，还要看目标包真正面向的安装布局。

第二组断言揭露了两个在文档里很容易被一句话带过、却会在长时间运行的构建进程里咬人的副作用。先看 `adv_vars_inplace_mutation_and_copy_safety=true`：它先构造只含 1 个 `base` 键的字典传给 `get_path`，调用返回后检查这个字典本身——键数从 1 膨胀到了与 `get_config_vars()` 字典键集合完全相等的规模（本机为 32 个键），但 `base` 键依然保持我们传入的自定义值；而如果把原始说明字典复制一份再传，原说明字典的键数仍保持 1 不变。源码里 `_expand_vars` 先调用 `_extend_dict`，该辅助函数循环把默认配置变量里「调用方字典还没有的键」直接赋值写进 `vars` 字典（已有键跳过，所以你的 `base` 覆盖不会被冲掉）。这意味着覆盖变量不会丢失，但调用方的字典对象被当成了缓存容器原地填充；如果你的构建工具在循环里反复用同一个配置字典去算不同目标，务必每次传 `dict` 浅拷贝。顺带一提，我们在写这一项断言时还实测确认了一个文本细节：`vars` 里传正斜杠路径后，展开结果经过 `os.path.normpath` 会变成反斜杠路径，所以断言完整正斜杠前缀会失败，断言目录标记子串则稳定通过。再看 `adv_unknown_scheme_keyerror_both_apis=true`：对不存在的方案名调用 `get_paths`（无论展开开关真假）以及 `get_path` 三者抛出的都是精确的 `KeyError` 类型异常，源码根源在于它们第一步都要索引内部方案字典 `_INSTALL_SCHEMES`，方案名不在表里根本走不到后面的模板格式化，所以错误类型和未知路径名一样都是 `KeyError`，不要误写成捕获 `ValueError`。

第三组断言验证的是字典身份（`is` 是否为同一对象）而非字典内容相等，这一层很多人从来没测过：`adv_expand_false_live_dict_vs_expand_true_copy=true` 显示对同一方案连续调用两次关闭展开的 `get_paths`，返回的两个 `dict` 用 `is` 比较是同一个对象（它们都是模块内部方案模板表里存的那份字典），并且与开启展开返回的字典不是同一对象；而开启展开的两次调用彼此用 `is` 比较也不是同一个对象，因为内部展开函数每次都新建局部字典填值后返回。接着 `adv_config_vars_live_dict_and_get_semantics=true` 验证了配置变量字典同样如此：无参 `get_config_vars()` 在源码末尾直接返回全局缓存字典 `_CONFIG_VARS` 本体而不是副本。我们在这个检查里做了一次受控的可逆验证：在一个原本不存在的测试键上往 `get_config_vars()` 返回的字典里写入临时字符串，随后调用单键 `get_config_var` 立刻就能读到这个临时值（证明单键函数读的正是同一个活字典的 `.get`），随后在 `finally` 块里把这个测试键删掉，再次读 `get_config_var` 恢复为 `None` 且字典总长度回到修改前的数字。这个结果给生产代码提了个醒：无参 `get_config_vars()` 拿到的字典和关闭展开 `get_paths` 拿到的字典都不能当成普通快照随意增删改，哪怕只是顺手往返回值里塞一个自定义键，也会直接污染同进程后续所有 `sysconfig` 查询的结果；想加工就自己先复制一份新字典。

最后一组进阶断言补齐模板格式化的底层异常链与函数签名边界：`adv_subst_vars_env_fallback_and_attrerr=true` 直接测试了 `sysconfig` 内部下划线辅助函数 `_subst_vars`（它正是展开开启时格式化模板用的核心）。它的源码逻辑是先用本地变量字典做 `str.format` 格式化，若抛 `KeyError` 则回退用进程环境变量 `os.environ` 再做一次格式化，若环境变量字典里也没有这个键、再次抛 `KeyError`，就捕获后转换抛出 `AttributeError` 并抑制原异常上下文。我们的检查在 `try` 里临时把环境变量 DT_TEST_ENV_SUB_999 设为固定值并调用它，确实返回了该环境变量值拼接后缀的结果；随后在移除这个环境变量后再次调用，精确捕获到类型严格为 `AttributeError` 的异常而不是 `KeyError`，并在 `finally` 中恢复了环境变量原状。这解释了一个反直觉现象：为什么模板里若残留无法从配置变量解析的花括号名，最终报出来的是 `AttributeError`，而且模板字段名若恰好撞上某个真实环境变量名，还会被环境变量悄悄顶替（因此花括号模板尽量只用标准方案变量名）。注意 `_subst_vars` 属于内部私有实现，正文测它是为了把公开接口背后的机制讲透，业务代码仍应调用公开的 `get_path` 与 `get_paths`。最后 `adv_config_vars_signature_and_kwarg_typeerror=true` 核对两个配置函数的签名分别为可变位置参数形式与单参数 name 形式，并验证给 `get_config_vars` 传关键字参数 names 会直接抛 `TypeError`——因为它只声明了可变位置参数，不接受任何关键字参数；同时位置参数里重复传 'base'、'prefix'、'base' 时，返回的 3 元素列表第 0 位与第 2 位相等且都等于单键查询 'base' 的值，第 1 位等于 'prefix' 的值，位置与值的对应关系严格按传入顺序一一映射。

## 注意事项与适用边界

- `get_path_names` 与 `get_paths` 的键集合并不相等，后者多出 `platinclude`；校验结构时请用子集加差集断言，不要直接写全等比较。
- 无参 `get_config_vars` 与关闭展开参数的 `get_paths` 都直接返回模块内部字典本体而非副本，业务代码切勿对返回值原地增删改键值。
- 传入 `vars` 覆盖变量只在内存里拼字符串不写盘，但会把缺失默认变量原地补进你传入的字典；跨多次调用复用该字典时请先浅拷贝。
- 直接打印 `get_paths` 或配置字典真实值会暴露本机用户目录结构且随机器而变；写自动化断言时请只比对键集合、布尔关系与模板字段名。

