---
title: shutil 归档与格式注册：make_archive 回调与双注册表
slug: python-shutil-make-archive-register-format
summary: make_archive 的 format 必传，回调须接 **kwargs；打包与解包是两套独立注册表。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-15'
publishedAt: '2026-08-15'
tags:
- python
- shutil
- archive
- stdlib
---

shutil.make_archive 与 shutil.unpack_archive 是 Python 标准库里直接面向「整棵目录树打包成归档文件」和「按归档格式解回目录」的高层入口，配合 register_archive_format 三件套可以把自定义打包格式登记进 shutil 的格式表，由 make_archive 统一按格式名回调执行。

日常写发布脚本、收集测试产物或制作离线部署包时，很多人只会先写 zipfile 或 tarfile 的循环遍历，自己拼包内相对路径、处理目录项、判断压缩扩展名，代码写了一大堆却在跨平台路径分隔符和包内根前缀上频繁踩坑。实际上标准库 shutil 早就把这一层流程封装好了：调一次 make_archive 就能得到按 root_dir 映射好的 zip 或 tar 归档，调一次 unpack_archive 就能按扩展名把包还原到指定目录。但高层封装也意味着它的参数约定有不少「想当然就会写错」的地方——make_archive 的 format 是第二个必传位置参数、没有默认值，省略它只传 base_name 会在参数绑定阶段直接抛 TypeError；而 unpack_archive 的 format 反而默认是 None，可以不写并按文件扩展名自动推断。

另一个极易混淆的概念是「打包格式注册表」与「解包格式注册表」其实是两套彼此独立的表。register_archive_format、unregister_archive_format、get_archive_formats 这组函数操作的是供 make_archive 查找回调函数的打包表；而 unpack_archive 认的是 get_unpack_formats 与 register_unpack_format 那一套解包表。因此你通过 register_archive_format 注册了一个自定义打包格式，只是让 make_archive 学会了怎么生成这种产物，shutil.unpack_archive 并不会自动获得解开它的能力。这两张表连函数签名返回值结构都不一样：打包表每项是二元字符串元组，解包表每项是带扩展名列表的三元组。本篇全部断言都会把这条边界用实测结果固定下来。

自定义打包格式的回调契约则是本篇最深的一层硬核细节。make_archive 并不是简单地把用户传入的参数原封不动交给你的函数：它内部会先把 base_name 转成绝对路径，再临时把工作目录切到源根目录上下文，把 base_dir 以相对路径点号的形式传给回调，并在关键字参数里除了你注册的 extra_args 之外额外塞进 dry_run、group、logger、owner 四个固定键。如果自定义函数只写了死板的固定形参而没写 **kwargs 兜底，或者没在最后 return 产物路径，轻则抛 TypeError 报意外关键字参数，重则让 make_archive 把 None 当成返回值传给上层。本文将在 Python 3.13.10 的 Windows 环境里把签名、回调参数、临时 cwd 切换、返回值透传和注销边界逐一跑清楚。

## 操作与核心参数

下面这段核心演示先打印 make_archive 与 unpack_archive 的完整签名文本，让读者一眼看到 format 在两个函数里的必填与可选差异，以及 unpack_archive 中 filter 前面的星号所代表的仅限关键字传递约束。随后在临时目录里构造含子目录的两文件源树，用内建 zip 格式打出归档并用 zipfile 读回包内名称列表核对目录项写法，再分别用显式 format 参数调用 unpack_archive 验证返回值为 None 且文件字节内容完整还原。

后半段注册一个自定义打包格式并传入 extra_args 列表，观察回调函数收到的 base_dir、排序后的 kwargs 键名列表以及 make_archive 最终返回的产物路径是否与回调返回值一致，同时检查刚注册的打包格式名是否出现在解包格式表里。代码在内外两层 finally 中都带名称存在性检查的注销保护，确保无论哪一步出错都不会把测试格式残留在 shutil 的全局注册表里；coreCode 不引用 __file__，可以直接以 python -X utf8 -c 字符串方式执行，所有临时文件都在 TemporaryDirectory 内自动清理。

```python
import inspect
import os
import shutil
import tempfile
import zipfile
from pathlib import Path

FMT = 'demo_pkg_fmt'
orig_names = [x[0] for x in shutil.get_archive_formats()]
try:
    print('make_sig:', str(inspect.signature(shutil.make_archive)))
    print('unpack_sig:', str(inspect.signature(shutil.unpack_archive)))
    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / 'payload'
        (src / 'sub').mkdir(parents=True)
        (src / 'a.txt').write_text('AAA', encoding='utf-8')
        (src / 'sub' / 'b.txt').write_text('BBB', encoding='utf-8')
        cwd0 = os.getcwd()
        made = shutil.make_archive(str(Path(td) / 'pack'), 'zip', root_dir=str(src))
        with zipfile.ZipFile(made) as zf:
            print('zip_names:', sorted(zf.namelist()))
        dest = Path(td) / 'unpacked'
        ret_u = shutil.unpack_archive(made, extract_dir=str(dest), format='zip')
        print('unpack_ret_none:', ret_u is None, 'roundtrip:', (dest / 'a.txt').read_text(encoding='utf-8') == 'AAA')
        seen = []
        def custom_archiver(base_name, base_dir, **kwargs):
            rels = sorted(p.relative_to(base_dir).as_posix() for p in Path(base_dir).rglob('*') if p.is_file())
            out = base_name + '.pkg'
            Path(out).write_text(','.join(rels) + ';TAG=' + str(kwargs['tag']), encoding='utf-8')
            seen.append((base_dir, sorted(kwargs.keys())))
            return out
        shutil.register_archive_format(FMT, custom_archiver, [('tag', 'T88')], 'demo custom')
        try:
            out_c = shutil.make_archive(str(Path(td) / 'cust'), FMT, root_dir=str(src))
            print('custom_cb_base_dir:', seen[0][0], 'kw_keys:', seen[0][1])
            print('custom_return_ok:', os.path.basename(out_c) == 'cust.pkg', 'content_ok:', Path(out_c).read_text(encoding='utf-8') == 'a.txt,sub/b.txt;TAG=T88')
            print('unpack_table_has_custom:', FMT in [u[0] for u in shutil.get_unpack_formats()])
        finally:
            if FMT in [x[0] for x in shutil.get_archive_formats()]:
                shutil.unregister_archive_format(FMT)
        print('unreg_restored:', [x[0] for x in shutil.get_archive_formats()] == orig_names)
        print('cwd_unchanged:', os.getcwd() == cwd0)
finally:
    if FMT in [x[0] for x in shutil.get_archive_formats()]:
        shutil.unregister_archive_format(FMT)
```

| 实测回调、返回值与异常边界 | 签名与默认取值 | 实测回调、返回值与异常边界 |
|---|---|---|
| `make_archive` 整体签名 | `base_name, format` 起头，`format` 为必传第二参 | 只传 base_name 省略 format 在参数绑定阶段直接抛 `TypeError` |
| `base_name` 路径前缀 | 产物路径前缀，内建 zip 在其后追加 `.zip` | 传已带 `.zip` 的名字会得到双后缀；相对前缀会转绝对路径处理 |
| `root_dir` 与 `base_dir` | 两者默认可为 `None`，`root_dir` 决定收集根 | 包内名称相对 `root_dir`；给 `base_dir` 子目录会保留该子路径前缀 |
| `unpack_archive` 的 `format` | 默认 `None` 按文件扩展名查解包格式表推断 | 可省略按 `.zip` 推断成功；返回值恒为 `None` 而非解包目录路径 |
| `unpack_archive` 的 `filter` | 签名星号后仅限关键字传递，默认 `None` | 第 4 个位置参数直接 `TypeError`；透传给解包后端，zip 后端不收此参数 |
| `get_archive_formats` | 返回打包格式列表，每项为二元字符串元组结构 | 每项为名称与描述，名称互不重复；本机默认含 `zip`、`tar` 等 5 项 |
| `register_archive_format` | 签名为名称、函数、可选 `extra_args` 二元组列表、描述 | `extra_args` 展开进回调关键字参数；注册项进打包表不进解包表 |
| `unregister_archive_format` | 签名仅一个位置参数 `name`，底层从表中移除键 | 注销已注册名后格式名列表恢复原顺序；注销未注册名抛 `KeyError` |

## 发布产物打包分发与自定义清单归档

设想一个跨平台发布流水线的产物收集环节：构建完成后工作目录下有可执行文件、资源子目录和说明文档，CI 脚本要把它们打成一个 zip 包上传到制品库，部署机收到 zip 后再解开到指定安装目录做冒烟检查。使用 make_archive 时最容易被忽略的第一步就是 format 必须显式传——不少从 tar 或压缩工具习惯迁过来的同学记得 gztar 之类常见格式，就以为省略第二个参数会默认给一个通用格式，于是写出只传 base_name 和 root_dir 的调用。实测这种写法在参数绑定阶段就抛 TypeError，目标文件根本不会生成；正确做法是明确写出第二个参数 format 为 zip 字符串（也可以用 format 等于 zip 的关键字写法传入），并始终把 base_name 当作不含扩展名的路径前缀来传，因为 base_name 后面传 already.zip 这样的名字实测会得到 already.zip.zip 双扩展名文件。

第二个关键环节是把控包内目录结构。源目录 payload 下放着 a.txt 和子目录 sub 里的 b.txt，调用时传 root_dir 等于 payload 目录本身，打出来的 zip 里 sorted 后的名称列表精确是 a.txt、sub/、sub/b.txt——文件落在包的顶层而不是多一层 payload 文件夹，sub 目录自身也作为一个以正斜杠结尾的目录项进包（即使在 Windows 上也是如此）。如果只想打包子目录 sub 里的内容，有两种思路要分清：传 root_dir 等于 payload 再加 base_dir 等于 sub 参数时，包内名称会带上 sub/ 前缀；若希望包内直接就是 b.txt 而不带外层文件夹，应该把 root_dir 直接指向 payload/sub 目录。解包一侧则务必记住 unpack_archive 返回的是 None，正确写法是先自己定义好目标目录路径 dest，调用解包函数后去 dest 下读文件，绝对不要写 dest 等于 unpack_archive 的返回值再把 dest 当路径拼下去。

第三类真实需求是自定义一种团队内部使用的「清单型归档格式」，例如只收集源目录里文件的相对路径清单加上一个自定义标签写成小文件，用于快速核对包内容而不用真压缩。这时用 register_archive_format 注册名字、回调函数和 extra_args，extra_args 要写成二元组列表，比如包含标签名与标签值的那组二元组。注册后 make_archive 回调会被精确调用一次，回调签名务必写成接收 base_name、base_dir 两个位置参数再带 **kwargs 的标准形态：base_dir 实测是相对点号，回调执行时的 os.getcwd() 已经被内部临时切到了源根目录，所以用 Path(base_dir) 遍历再 relative_to 出来的就是干净的包内相对路径；而 base_name 已经被转成绝对路径前缀，回调在它后面拼自己的自定义后缀写文件就能写到调用者预期的外部目录，不受内部 cwd 切换影响。

自定义格式收尾时必须把「注销」和「解包分工」两件事做规范。首先自定义打包注册完成后它只出现在打包格式列表里，并不会出现在解包格式列表里；如果团队确实需要 unpack_archive 也能直接认这种自定义后缀，还得另外用 register_unpack_format 系列去登记解包函数，本篇自定义产物只演示用 make_archive 生成与核对。其次在注册-使用代码块外面要套 try/finally 做兜底注销，但 finally 里千万不要裸写 unregister——底层从字典移除键时若键不存在会抛 KeyError，一旦主流程已经抛了别的异常，finally 里的裸注销会再抛 KeyError 把原始业务异常盖掉。最稳妥的写法是封装一个小的安全注销辅助函数，里面 try 注销并 except KeyError 静默跳过，这样多次调用或重复清理都幂等安全。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import os
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

CUSTOM_NAME = 'dt_custom_basic_fmt'


def safe_unregister(name):
    try:
        shutil.unregister_archive_format(name)
    except KeyError:
        pass


def run_basic():
    res = []
    sigs_ok = (
        str(inspect.signature(shutil.make_archive)) == '(base_name, format, root_dir=None, base_dir=None, verbose=0, dry_run=0, owner=None, group=None, logger=None)'
        and str(inspect.signature(shutil.unpack_archive)) == '(filename, extract_dir=None, format=None, *, filter=None)'
        and str(inspect.signature(shutil.register_archive_format)) == "(name, function, extra_args=None, description='')"
        and str(inspect.signature(shutil.unregister_archive_format)) == '(name)'
    )
    res.append(('signatures_exact_strings', sigs_ok))

    orig_cwd = os.getcwd()
    with tempfile.TemporaryDirectory() as td:
        try:
            no_fmt_err = ''
            try:
                shutil.make_archive(os.path.join(td, 'only_base_no_fmt'))
            except BaseException as e:
                no_fmt_err = type(e).__name__
            stray_created = os.path.exists(os.path.join(td, 'only_base_no_fmt.zip'))
            res.append(('make_archive_missing_format_typeerror', no_fmt_err == 'TypeError' and not stray_created and os.getcwd() == orig_cwd))

            fmts = shutil.get_archive_formats()
            names = [x[0] for x in fmts] if isinstance(fmts, list) else []
            shape_ok = (
                isinstance(fmts, list)
                and len(fmts) > 3
                and all(isinstance(x, tuple) and len(x) == 2 and isinstance(x[0], str) and isinstance(x[1], str) for x in fmts)
                and len(set(names)) == len(names)
                and 'zip' in names
                and 'tar' in names
            )
            res.append(('archive_formats_shape_and_names', shape_ok))

            src = os.path.join(td, 'payload')
            os.makedirs(os.path.join(src, 'sub'))
            Path(src, 'a.txt').write_text('AAA', encoding='utf-8')
            Path(src, 'sub', 'b.txt').write_text('BBB', encoding='utf-8')
            cwd_before = os.getcwd()
            made_zip = shutil.make_archive(os.path.join(td, 'out_zip'), 'zip', root_dir=src)
            cwd_after = os.getcwd() == cwd_before
            with zipfile.ZipFile(made_zip, 'r') as zf:
                nl = sorted(zf.namelist())
                zread_ok = zf.read('a.txt').decode('utf-8') == 'AAA' and zf.read('sub/b.txt').decode('utf-8') == 'BBB'
            res.append((
                'zip_build_return_and_namelist',
                os.path.isabs(made_zip) and os.path.isfile(made_zip)
                and nl == ['a.txt', 'sub/', 'sub/b.txt'] and zread_ok and cwd_after,
            ))

            dest1 = os.path.join(td, 'unpack_explicit')
            ret_u = shutil.unpack_archive(made_zip, extract_dir=dest1, format='zip')
            bytes_ok1 = (
                Path(dest1, 'a.txt').read_text(encoding='utf-8') == 'AAA'
                and Path(dest1, 'sub', 'b.txt').read_text(encoding='utf-8') == 'BBB'
            )
            res.append(('unpack_returns_none_and_bytes_match', ret_u is None and bytes_ok1))

            dest2 = os.path.join(td, 'unpack_infer')
            ret_u2 = shutil.unpack_archive(made_zip, extract_dir=dest2)
            bytes_ok2 = (
                Path(dest2, 'a.txt').read_text(encoding='utf-8') == 'AAA'
                and Path(dest2, 'sub', 'b.txt').read_text(encoding='utf-8') == 'BBB'
            )
            res.append(('unpack_format_none_infers_zip', ret_u2 is None and bytes_ok2))

            unpack_fns_exist = all(hasattr(shutil, n) for n in ('register_unpack_format', 'unregister_unpack_format', 'get_unpack_formats'))
            ufmts = shutil.get_unpack_formats()
            unames = [x[0] for x in ufmts]
            unpack_shape_ok = (
                isinstance(ufmts, list)
                and len(ufmts) >= 3
                and all(isinstance(x, tuple) and len(x) == 3 for x in ufmts)
                and 'zip' in unames
                and 'tar' in unames
            )
            res.append(('unpack_tables_independent', unpack_fns_exist and unpack_shape_ok))

            calls_log = []

            def custom_archiver(base_name, base_dir, **kwargs):
                rel_files = sorted(
                    p.relative_to(base_dir).as_posix()
                    for p in Path(base_dir).rglob('*')
                    if p.is_file()
                )
                out_path = base_name + '.customfmt'
                body = 'FILES=' + ','.join(rel_files) + ';TAG=' + str(kwargs.get('dt_tag'))
                Path(out_path).write_text(body, encoding='utf-8')
                calls_log.append((
                    base_dir,
                    kwargs.get('dt_tag'),
                    sorted(kwargs.keys()),
                    os.path.isabs(base_name),
                    os.getcwd(),
                ))
                return out_path

            orig_names = [x[0] for x in shutil.get_archive_formats()]
            shutil.register_archive_format(CUSTOM_NAME, custom_archiver, [('dt_tag', 'CUSTOM_TAG_77')], 'Basic custom format')
            try:
                cwd_pre_custom = os.getcwd()
                made_custom = shutil.make_archive(os.path.join(td, 'out_custom'), CUSTOM_NAME, root_dir=src)
                log_ok = (
                    len(calls_log) == 1
                    and calls_log[0][0] == '.'
                    and calls_log[0][1] == 'CUSTOM_TAG_77'
                    and calls_log[0][2] == ['dry_run', 'dt_tag', 'group', 'logger', 'owner']
                    and calls_log[0][3] is True
                )
                content_read = Path(made_custom).read_text(encoding='utf-8') if os.path.isfile(made_custom) else ''
                res.append((
                    'custom_register_and_extra_args_callback',
                    log_ok
                    and content_read == 'FILES=a.txt,sub/b.txt;TAG=CUSTOM_TAG_77'
                    and os.path.basename(made_custom) == 'out_custom.customfmt'
                    and os.getcwd() == cwd_pre_custom,
                ))
            finally:
                safe_unregister(CUSTOM_NAME)

            before_reg = [x[0] for x in shutil.get_archive_formats()]
            shutil.register_archive_format('dt_temp_reg_fmt', custom_archiver, None, 'Temp desc v1')
            try:
                after_reg = shutil.get_archive_formats()
                names_after = [x[0] for x in after_reg]
                desc_match = [x[1] for x in after_reg if x[0] == 'dt_temp_reg_fmt'] == ['Temp desc v1']
                count_ok = names_after.count('dt_temp_reg_fmt') == 1 and (len(after_reg) - len(before_reg) == 1) and desc_match
                reg_mid_ok = count_ok and before_reg == orig_names
            finally:
                shutil.unregister_archive_format('dt_temp_reg_fmt')
            restored_names = [x[0] for x in shutil.get_archive_formats()]
            res.append(('register_list_entry_and_unregister_restores', reg_mid_ok and restored_names == orig_names))

            val_err_type = ''
            val_err_msg = ''
            try:
                shutil.make_archive(os.path.join(td, 'out_unknown'), 'dt_no_such_fmt_xyz', root_dir=src)
            except BaseException as e:
                val_err_type = type(e).__name__
                val_err_msg = str(e)
            key_err_type = ''
            key_err_arg = None
            try:
                shutil.unregister_archive_format('dt_never_registered_xyz_99')
            except BaseException as e:
                key_err_type = type(e).__name__
                key_err_arg = e.args[0] if e.args else None
            res.append((
                'unknown_and_unregistered_errors',
                val_err_type == 'ValueError'
                and val_err_msg == "unknown archive format 'dt_no_such_fmt_xyz'"
                and key_err_type == 'KeyError'
                and key_err_arg == 'dt_never_registered_xyz_99',
            ))
        finally:
            os.chdir(orig_cwd)
            safe_unregister(CUSTOM_NAME)
            safe_unregister('dt_temp_reg_fmt')
    return res


orig_cwd = os.getcwd()
try:
    checks = run_basic()
finally:
    os.chdir(orig_cwd)

assert len(checks) == 10 and len({k for k, _ in checks}) == 10, len(checks)
bad = [k for k, v in checks if v is not True]
if bad or os.getcwd() != orig_cwd:
    sys.stderr.write('failed: ' + ','.join(bad) + '\n')
    sys.exit(1)
for k, _ in checks:
    sys.stdout.write(k + '=true\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
signatures_exact_strings=true
make_archive_missing_format_typeerror=true
archive_formats_shape_and_names=true
zip_build_return_and_namelist=true
unpack_returns_none_and_bytes_match=true
unpack_format_none_infers_zip=true
unpack_tables_independent=true
custom_register_and_extra_args_callback=true
register_list_entry_and_unregister_restores=true
unknown_and_unregistered_errors=true
```

![shutil 归档与格式注册：make_archive 回调与双注册表 终端实测输出截图](/images/python-shutil-make-archive-register-format-output.png)

基础脚本围绕「签名核对 → 内建 zip 往返 → 双注册表识别 → 自定义格式回调 → 注册注销闭环」五条主线展开，每条断言都在独立临时目录内执行并保证调用前后 os.getcwd() 不变。开头 `signatures_exact_strings=true` 与 `make_archive_missing_format_typeerror=true` 用 inspect.signature 的精确字符串把四个核心入口的参数形态固定下来：make_archive 完整签名以 base_name 和 format 开头，format 后面直接跟逗号而不是等号默认值；unpack_archive 是 filename、extract_dir、format=None 再跟一个星号隔开 filter=None；register 签名里 extra_args 默认 None、description 默认空字符串；unregister 只有一个 name 形参。第二行进一步真调了一次只传 base_name 的 make_archive，捕获到精确异常类型 TypeError，并确认目标位置没有生成任何残留 zip 文件，证明失败发生在参数绑定阶段而非打包中途。

`archive_formats_shape_and_names=true` 验证了默认打包格式表的稳定不变量：返回类型是 list，长度大于 3，每一项都是长度为 2 的元组且两个元素都是字符串，所有格式名放进集合后长度与列表长度相等（名称互不重复），并且列表里同时含有 zip 和 tar。在本机 Python 3.13.10 环境里实测默认打包格式排序后就是 bztar、gztar、tar、xztar、zip 这五个，对应描述也都是固定英文短语；脚本之所以断言「不变量加 zip/tar 存在」而不是把五个名字写死成唯一合法全集，是因为不同 Python 编译环境或可用压缩后端下默认可注册后端可能略有出入，抓结构性不变量最稳健。

`zip_build_return_and_namelist=true`、`unpack_returns_none_and_bytes_match=true` 与 `unpack_format_none_infers_zip=true` 三行完整验证了内建 zip 的打包与解包闭环。make_archive 返回的 made_zip 既是绝对路径又是真实存在的文件，用 zipfile 打开后 sorted 的 namelist 精确等于三元素列表 a.txt、sub/、sub/b.txt，两个文件读出的字节内容分别精确还原为 AAA 和 BBB，且调用前后 cwd 字符串完全相等。随后显式传 format 为 zip 解到 dest1 时返回值 ret_u 是 None，省略 format 参数只传 filename 和 extract_dir 解到 dest2 时返回值同样是 None，两次解出的 a.txt 和 sub/b.txt 内容都逐字正确——第二组省略 format 的测试专门证明了 format 为 None 时 unpack_archive 确实会根据文件名后缀去解包格式表里匹配条目，而不是因为上一次传过 zip 记住了格式。

`unpack_tables_independent=true` 把「两套独立注册表」从函数名层面推进到了数据结构层面：shutil 上 register_unpack_format、unregister_unpack_format、get_unpack_formats 三个函数全部存在，get_unpack_formats 返回的列表长度至少为 3、包含 zip 和 tar，且它的每个元素都是长度为 3 的元组（实测为格式名、扩展名后缀列表、描述字符串三元组，例如 zip 那项带着后缀列表只有点 zip 一项），与打包表的二元字符串元组结构截然不同。紧接着 `custom_register_and_extra_args_callback=true` 检验自定义打包回调契约：注册时第三参 extra_args 传入包含 dt_tag 与 CUSTOM_TAG_77 的二元组列表、第四参描述字符串自定义，调用 make_archive 后回调记录显示函数被恰好调用 1 次，base_dir 是点号，排序后的 kwargs 键列表精确为 dry_run、dt_tag、group、logger、owner 五个键，dt_tag 值正是注册的 CUSTOM_TAG_77；回调遍历文件生成的正文 FILES=a.txt,sub/b.txt;TAG=CUSTOM_TAG_77 被完整写入产物文件，make_archive 返回路径的文件名部分精确是 out_custom.customfmt。

最后两行 `register_list_entry_and_unregister_restores=true` 与 `unknown_and_unregistered_errors=true` 验证注册表管理的可逆性和异常类型。临时注册项出现在格式列表中时名称恰好出现 1 次、描述字符串与传入值相等、列表总长比注册前净增 1，注销后完整格式名列表用列表相等运算符比对与最初快照逐元素、逐顺序一致，没有任何残留或乱序。未注册的格式名传给 make_archive 抛出 ValueError，消息字符串与探针原样逐字相等，开头是**小写** u 的 unknown 加 archive format 和单引号包住的格式名；而对从未注册的名字调 unregister_archive_format 抛的是 KeyError，其 args 第一个元素精确等于被注销的那个名字，而不是静默忽略或抛 ValueError。

## 常见报错与排查对照

归档与格式注册相关的报错横跨参数绑定、内部 chdir、后端解包函数和注册表字典操作四个层面，下面这张表按实测异常类型把原因与处理动作一一对齐。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `TypeError` 提示缺少 format 位置参数 | 调用 `make_archive` 时只传了 `base_name` 以为格式有默认值 | 显式给出第二个参数 `format`（如传 `zip`），或写 `format` 关键字参数 |
| `ValueError` 消息含小写 unknown archive format | 打包格式名拼错或尚未用 `register_archive_format` 注册 | 先用 `get_archive_formats()` 核对已注册名称，自定义格式先注册再调用 |
| `TypeError` 意外关键字参数 unexpected keyword argument | 自定义归档回调没写 `**kwargs` 接住固定注入的四个关键字键 | 把回调定义成 `def cb(base_name, base_dir, **kwargs):` 形式 |
| `FileNotFoundError` 在打包或恢复 cwd 阶段 | `root_dir` 指向不存在目录导致内部 `os.chdir` 失败 | 打包前检查 `root_dir` 存在且是目录，失败后用当前 cwd 复查未改变 |
| `ReadError` 在调用解包函数时抛出 | `unpack_archive` 输入的归档文件不存在或无法作为归档读取 | 解包前先确认归档路径存在且生成完整，捕获 `shutil.ReadError` 处理 |
| `ValueError` 含大写开头 Unknown unpack format | 给 `unpack_archive` 传了未在解包格式表注册的 `format` 名 | 省略 `format` 让按扩展名推断，或核对解包格式表中的合法名称 |
| `TypeError` 提示 filter 意外关键字或参数过多 | 把 `filter` 当第 4 个位置参数传，或给 zip 解包传 `filter` 键 | `filter` 只用关键字传且只对支持它的后端（如 tar 系）传值 |
| `KeyError` 在 finally 清理块里覆盖原异常 | 兜底调用 `unregister_archive_format` 时名称已注销或从未注册 | 封装安全注销函数捕获 `KeyError`，或先查当前格式名列表再注销 |

## 回调 cwd 切换、返回值透传与解包后端差异

进阶脚本把自定义归档函数放进「相对 base_name 加相对 root_dir」的调用环境里，直接记录回调内部看到的 os.getcwd()、base_name 绝对化形态、无 extra_args 时的默认 kwargs 键集，以及 make_archive 对回调返回值的透传规则。同时补测 dry_run 的实际副作用、base_dir 与 root_dir 组合对包内前缀的影响、filter 参数在不同解包后端上的接受程度，以及安全注销辅助函数的幂等行为。

所有自定义格式名都使用本测试专属前缀并在每项断言后立刻注销，最后还有一层外层 finally 统一兜底清理并核对全局格式名列表恢复到最初快照，保证脚本可重复运行且不污染后续任何 Python 逻辑。

```python
import os
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

FMT_CB = 'dt_adv_cb_fmt'
FMT_RET = 'dt_adv_ret_fmt'
FMT_NONE = 'dt_adv_noextra_fmt'
FMT_PA = 'dt_adv_multi_a'
FMT_PB = 'dt_adv_multi_b'
ALL_FMTS = [FMT_CB, FMT_RET, FMT_NONE, FMT_PA, FMT_PB]


def safe_unregister(name):
    try:
        shutil.unregister_archive_format(name)
        return True
    except KeyError:
        return False


def run_adv():
    res = []
    orig_cwd = os.getcwd()
    orig_fmt_names = [x[0] for x in shutil.get_archive_formats()]

    try:
        with tempfile.TemporaryDirectory() as td:
            try:
                src = os.path.join(td, 'src_root')
                os.makedirs(os.path.join(src, 'sub'))
                Path(src, 'a.txt').write_text('AAA', encoding='utf-8')
                Path(src, 'sub', 'b.txt').write_text('BBB', encoding='utf-8')

                cb_seen = []

                def cb_record(base_name, base_dir, **kwargs):
                    rel_files = sorted(
                        p.relative_to(base_dir).as_posix()
                        for p in Path(base_dir).rglob('*')
                        if p.is_file()
                    )
                    cb_seen.append({
                        'base_name': base_name,
                        'base_dir': base_dir,
                        'cwd_in': os.getcwd(),
                        'kw_keys': sorted(kwargs.keys()),
                        'rel_files': rel_files,
                        'tag': kwargs.get('tag'),
                    })
                    out_p = base_name + '.pkg'
                    Path(out_p).write_text('PKG;' + ','.join(rel_files), encoding='utf-8')
                    return out_p

                shutil.register_archive_format(FMT_CB, cb_record, [('tag', 'T_99')], 'adv cb')
                os.chdir(td)
                try:
                    made_rel = shutil.make_archive('rel_base_name_out', FMT_CB, root_dir='src_root')
                    cwd_after_rel_make = os.getcwd() == td
                finally:
                    os.chdir(orig_cwd)
                rec = cb_seen[0] if len(cb_seen) == 1 else {}
                expected_src_abs = os.path.normcase(os.path.normpath(src))
                cwd_in_norm = os.path.normcase(os.path.normpath(rec.get('cwd_in', '')))
                res.append((
                    'base_name_absolutized_and_callback_cwd',
                    len(cb_seen) == 1
                    and os.path.isabs(rec.get('base_name', ''))
                    and rec.get('base_dir') == '.'
                    and cwd_in_norm == expected_src_abs
                    and rec.get('rel_files') == ['a.txt', 'sub/b.txt']
                    and rec.get('kw_keys') == ['dry_run', 'group', 'logger', 'owner', 'tag']
                    and rec.get('tag') == 'T_99'
                    and cwd_after_rel_make
                    and made_rel == os.path.join(td, 'rel_base_name_out.pkg')
                    and os.path.isfile(os.path.join(td, 'rel_base_name_out.pkg')),
                ))

                z_all = shutil.make_archive(os.path.join(td, 'z_all'), 'zip', root_dir=src)
                z_sub_base = shutil.make_archive(os.path.join(td, 'z_sub_base'), 'zip', root_dir=src, base_dir='sub')
                z_sub_root = shutil.make_archive(os.path.join(td, 'z_sub_root'), 'zip', root_dir=os.path.join(src, 'sub'))
                with zipfile.ZipFile(z_all) as z1, zipfile.ZipFile(z_sub_base) as z2, zipfile.ZipFile(z_sub_root) as z3:
                    n1 = sorted(z1.namelist())
                    n2 = sorted(z2.namelist())
                    n3 = sorted(z3.namelist())
                    slash_ok = all('\\' not in nm for nm in (n1 + n2 + n3))
                    dir_flag_ok = z1.getinfo('sub/').is_dir() and (not z1.getinfo('a.txt').is_dir())
                    no_prefix_ok = 'src_root/a.txt' not in n1 and 'payload/a.txt' not in n1
                res.append((
                    'root_dir_vs_base_dir_namelist',
                    n1 == ['a.txt', 'sub/', 'sub/b.txt']
                    and n2 == ['sub/', 'sub/b.txt']
                    and n3 == ['b.txt']
                    and slash_ok and dir_flag_ok and no_prefix_ok,
                ))

                dry_base = os.path.join(td, 'dry_zip_target')
                ret_dry = shutil.make_archive(dry_base, 'zip', root_dir=src, dry_run=1)
                res.append((
                    'dry_run_returns_target_without_writing',
                    isinstance(ret_dry, str) and ret_dry == dry_base + '.zip' and (not os.path.exists(dry_base + '.zip')),
                ))

                ret_keys_seen = []

                def cb_ret_marker(base_name, base_dir, **kwargs):
                    ret_keys_seen.append(sorted(kwargs.keys()))
                    return 'MY_MARKER_RET'

                shutil.register_archive_format(FMT_RET, cb_ret_marker, None, 'ret marker')
                ret_m = shutil.make_archive(os.path.join(td, 'out_marker'), FMT_RET, root_dir=src)
                res.append((
                    'custom_return_value_passthrough_and_no_extra_keys',
                    ret_m == 'MY_MARKER_RET' and ret_keys_seen == [['dry_run', 'group', 'logger', 'owner']],
                ))
                safe_unregister(FMT_RET)

                shutil.register_archive_format(FMT_NONE, cb_record, None, 'none extra')
                try:
                    shutil.make_archive(os.path.join(td, 'out_noextra'), FMT_NONE, root_dir=src)
                    rec_none_kw = cb_record and cb_seen[-1]['kw_keys'] == ['dry_run', 'group', 'logger', 'owner']
                finally:
                    safe_unregister(FMT_NONE)
                in_pack_only = FMT_CB in [x[0] for x in shutil.get_archive_formats()]
                in_unpack_only = FMT_CB in [u[0] for u in shutil.get_unpack_formats()]
                res.append((
                    'custom_registered_not_in_unpack_table',
                    rec_none_kw and in_pack_only and (not in_unpack_only),
                ))
                safe_unregister(FMT_CB)

                made_zip = shutil.make_archive(os.path.join(td, 'zip_for_unpack_err'), 'zip', root_dir=src)
                pos_filter_err = ''
                try:
                    shutil.unpack_archive(made_zip, os.path.join(td, 'u_pos_filter'), 'zip', 'data')
                except BaseException as e:
                    pos_filter_err = type(e).__name__
                zip_kw_filter_err = ''
                zip_kw_filter_msg = ''
                try:
                    shutil.unpack_archive(made_zip, os.path.join(td, 'u_zip_kw_filter'), format='zip', filter='data')
                except BaseException as e:
                    zip_kw_filter_err = type(e).__name__
                    zip_kw_filter_msg = str(e)
                made_tar = shutil.make_archive(os.path.join(td, 'tar_for_filter'), 'tar', root_dir=src)
                dest_tar = os.path.join(td, 'u_tar_data')
                ret_tar = shutil.unpack_archive(made_tar, extract_dir=dest_tar, format='tar', filter='data')
                tar_data_ok = ret_tar is None and Path(dest_tar, 'a.txt').read_text(encoding='utf-8') == 'AAA'
                res.append((
                    'unpack_filter_keyword_only_backend_dependent',
                    pos_filter_err == 'TypeError'
                    and zip_kw_filter_err == 'TypeError'
                    and 'filter' in zip_kw_filter_msg
                    and tar_data_ok,
                ))

                miss_type = ''
                try:
                    shutil.unpack_archive(os.path.join(td, 'missing_archive_none.zip'), os.path.join(td, 'u_miss'))
                except BaseException as e:
                    miss_type = type(e).__name__
                    miss_is_shutil = isinstance(e, shutil.ReadError)
                unk_type = ''
                unk_msg = ''
                try:
                    shutil.unpack_archive(made_zip, os.path.join(td, 'u_unk_fmt'), format='dt_no_unpack_fmt')
                except BaseException as e:
                    unk_type = type(e).__name__
                    unk_msg = str(e)
                res.append((
                    'unpack_missing_file_and_unknown_fmt_errors',
                    miss_type == 'ReadError'
                    and miss_is_shutil
                    and unk_type == 'ValueError'
                    and unk_msg == "Unknown unpack format 'dt_no_unpack_fmt'",
                ))

                cwd_b = os.getcwd()
                mr_err = ''
                try:
                    shutil.make_archive(os.path.join(td, 'out_mr'), 'zip', root_dir=os.path.join(td, 'no_such_root_dir'))
                except BaseException as e:
                    mr_err = type(e).__name__
                res.append(('make_missing_root_dir_restores_cwd', mr_err == 'FileNotFoundError' and os.getcwd() == cwd_b))

                shutil.register_archive_format(FMT_PA, cb_record, None, 'multi A')
                shutil.register_archive_format(FMT_PB, cb_record, None, 'multi B')
                multi_names = [x[0] for x in shutil.get_archive_formats()]
                both_once = multi_names.count(FMT_PA) == 1 and multi_names.count(FMT_PB) == 1
                len_plus2 = len(multi_names) - len(orig_fmt_names) == 2
                safe_unregister(FMT_PA)
                second_ret = safe_unregister(FMT_PA)
                safe_unregister(FMT_PB)
                res.append((
                    'multiple_register_safe_cleanup_guard',
                    both_once and len_plus2 and second_ret is False and [x[0] for x in shutil.get_archive_formats()] == orig_fmt_names,
                ))

                made_kw_fmt = shutil.make_archive(os.path.join(td, 'kwfmt_out'), format='zip', root_dir=src)
                made_double_ext = shutil.make_archive(os.path.join(td, 'already.zip'), 'zip', root_dir=src)
                res.append((
                    'base_name_suffix_literal_append_kw_format',
                    os.path.basename(made_kw_fmt) == 'kwfmt_out.zip'
                    and os.path.isfile(made_kw_fmt)
                    and os.path.basename(made_double_ext) == 'already.zip.zip'
                    and os.path.isfile(made_double_ext),
                ))
            finally:
                os.chdir(orig_cwd)
    finally:
        os.chdir(orig_cwd)
        for name in ALL_FMTS:
            safe_unregister(name)
    return res, orig_fmt_names


orig_cwd = os.getcwd()
try:
    checks, orig_fmt_names = run_adv()
finally:
    os.chdir(orig_cwd)

all_restored = [x[0] for x in __import__('shutil').get_archive_formats()] == orig_fmt_names
assert len(checks) == 10 and len({k for k, _ in checks}) == 10, len(checks)
bad = [k for k, v in checks if v is not True]
if bad or (not all_restored) or os.getcwd() != orig_cwd:
    sys.stderr.write('failed: ' + ','.join(bad) + ' restored=' + str(all_restored) + '\n')
    sys.exit(1)
for k, _ in checks:
    sys.stdout.write(k + '=true\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
base_name_absolutized_and_callback_cwd=true
root_dir_vs_base_dir_namelist=true
dry_run_returns_target_without_writing=true
custom_return_value_passthrough_and_no_extra_keys=true
custom_registered_not_in_unpack_table=true
unpack_filter_keyword_only_backend_dependent=true
unpack_missing_file_and_unknown_fmt_errors=true
make_missing_root_dir_restores_cwd=true
multiple_register_safe_cleanup_guard=true
base_name_suffix_literal_append_kw_format=true
```

最硬的一行是 `base_name_absolutized_and_callback_cwd=true`，它一次性揭开了 make_archive 调用自定义回调时的工作环境。脚本先切到临时目录 td，用相对字符串 rel_base_name_out 当 base_name、相对字符串 src_root 当 root_dir 调 make_archive；结果回调内部记录到的 base_dir 严格等于相对点号字符串，回调里现场取的 os.getcwd() 规范化后与源根目录 src 的绝对路径完全相等——说明 make_archive 为了按相对源根收集文件，内部临时把工作目录切到了源根目录并把 base_dir 以点号形式传给回调。与此同时，回调收到的第一个参数 base_name 却是绝对的完整路径（os.path.isabs 为 True），即使调用者传的是相对名字也已经被预先转成了绝对前缀，所以回调把输出路径拼成 base_name 加自定义后缀时写到了临时根目录下而不是误写进源目录里。make_archive 返回后调用者一侧的 os.getcwd() 又恢复为 td，最终返回给调用者的产物路径正是回调 return 的那个完整路径。由此得到自定义回调的黄金写法：遍历源文件用相对 base_dir 即可拿到干净的包内相对路径，写产物和返回路径用绝对化的 base_name 拼接后缀，两条路径绝不混用。

`root_dir_vs_base_dir_namelist=true` 用三组 zip 包内名称列表把 root_dir 与 base_dir 的分工演示得清清楚楚：root_dir 指向 payload、不给 base_dir 时包内为 a.txt、sub/、sub/b.txt；root_dir 指向 payload 但 base_dir 传 sub 时，包内名称变成带 sub/ 前缀的两项 sub/ 与 sub/b.txt；而直接把 root_dir 指向 src/sub 子目录本身时，包内只剩顶层 b.txt 没有 sub 前缀。三组结果同时验证了所有包内路径分隔符都是正斜杠、sub/ 条目的 is_dir 为真而 a.txt 的 is_dir 为假、且没有任何源目录名前缀漏进包顶层。`dry_run_returns_target_without_writing=true` 补了一个实用参数：给 make_archive 传 dry_run 为 1 时，返回类型仍是字符串且值等于预期拼出的目标 zip 路径（base_name 加 .zip），但磁盘上对应的归档文件并没有被创建出来——dry_run 确实模拟了目标命名而不落盘。`base_name_suffix_literal_append_kw_format=true` 又从另一面证实了后缀规则就是字面拼接：传 format 关键字 zip 正常生成对应 zip 文件，而 base_name 本身就带 .zip 时产物名变成了双后缀。

接下来三行把自定义回调的关键字参数来源与返回值契约补完整。`custom_return_value_passthrough_and_no_extra_keys=true` 注册了一个不写任何文件、直接 return 固定字符串 MY_MARKER_RET 的回调，且 extra_args 传 None：结果 make_archive 返回给调用者的字符串原封不动就是 MY_MARKER_RET，连路径存在性检查或额外包装都没有；而这个不带 extra_args 的回调收到的 kwargs 排序键列表精确是 dry_run、group、logger、owner 四个键。这里有个值得记住的细节：make_archive 自己的函数签名里明明有 verbose 形参，但实测它传给归档回调的固定 kwargs 是 dry_run、group、logger、owner 这四个，并不包含 verbose。`custom_registered_not_in_unpack_table=true` 则在 extra_args 为 None 的另一轮注册中再次验证收到这四个基础键，并确认自定义打包格式名只存在于打包格式列表中、解包格式列表里完全找不到它，直接印证了两张注册表互不联动的架构事实。

解包一侧的两行高级断言纠正了两个流传很广的想当然。`unpack_filter_keyword_only_backend_dependent=true` 做了三步对照：第一步给 unpack_archive 按位置传第 4 个参数，立即抛 TypeError，证明签名星号把 filter 锁成了仅限关键字参数；第二步用关键字形式传 filter 为 data 但解的是 zip 包，依然抛 TypeError 且消息里含 filter 字样（底层 zip 解包函数不接收 filter 关键字，shutil 把 kwargs 透传下去后由后端函数拒绝）；第三步换成 tar 包并以关键字传 filter 为 data，解包正常完成、返回 None 且解出的文件内容完好。这说明 filter 并不是所有归档格式通吃的安全开关，它的合法性与具体解包后端的函数签名绑定，给 zip 统一加 filter 反而会把解包搞挂。`unpack_missing_file_and_unknown_fmt_errors=true` 与 `make_missing_root_dir_restores_cwd=true` 则对比了错误文本与异常类型的不对称：unpack_archive 面对不存在的归档文件抛的是 shutil.ReadError（实测 isinstance 为 shutil.ReadError 且类名 ReadError，不是 FileNotFoundError）；面对未知解包格式抛 ValueError，消息开头是大写 U 的 Unknown 加 unpack format，恰好与 make_archive 小写 u 开头的 unknown archive format 形成鲜明的大小写和措辞差异；make_archive 遇到不存在的 root_dir 则抛 FileNotFoundError 且调用前后 cwd 保持不变。

收尾一行 `multiple_register_safe_cleanup_guard=true` 验证批量注册与安全清理组合：同时注册两个指向同一回调函数的不同格式名时，两个名称在格式列表里各出现 1 次、总长度净增恰好为 2；用自定义的 safe_unregister 辅助函数先注销其中一个再重复注销第二次，第二次按预期返回 False 表示遇到 KeyError 已捕获而未抛出，最后把剩余那个也清掉后格式名列表与最初快照完全相等。这正是写插件式格式注册表时应当采用的幂等清理模式——注销动作可以被重复调用而不会用 KeyError 打断清理流程。

## 注意事项与适用边界

- `make_archive` 的 `format` 没有默认值，必须显式传入；`base_name` 是不带扩展名的路径前缀，传已带 `.zip` 的名字会生成双后缀文件。
- 自定义打包回调必须接收 `**kwargs` 兜住注入的四个固定键与 `extra_args`，并用 `return` 返回产物路径，否则 `make_archive` 会把回调返回值原样透传。
- 打包格式注册表与解包格式注册表相互独立，`register_archive_format` 注册的格式不会自动支持 `unpack_archive`，解包需另行登记解包格式。
- 内部切源根 cwd 的实现意味着多线程并发调用时要留意进程全局 cwd 共享；临时注销统一用捕获 `KeyError` 的安全函数避免掩盖原异常。

