---
title: git check-attr 自定义属性实测：四种状态输出、宏展开与根级限制、四层属性文件优先级与 -z 三元组解析
slug: git-check-attr-custom
summary: 实测 git check-attr 输出格式、宏规则与属性优先级。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1 (Windows)
verifiedAt: '2026-10-30'
publishedAt: '2026-10-30'
tags:
- git
- gitattributes
- check-attr
- git-hooks
- cli
---

`.gitattributes` 除了大家熟悉的 `text`/`eol`/`diff` 换行配置，还支持给任意路径打自定义「属性标签」（布尔开关、取消开关、键值对），广泛用于自定义归档排除（`export-ignore`）、二进制标记、代码生成标记、CI 路径门禁或内部工具元数据。解析这些属性判断某个路径有没有某标记时，官方底层接口是 **`git check-attr`**——别自己去逐行正则解析 `.gitattributes`（你会漏掉子目录覆盖、`!attr` 重置、`[attr]` 宏展开和 `.git/info/attributes` 优先级）。但 `check-attr` 的输出字符串格式、`unspecified`/`set`/`unset`/值的区分、宏定义只能放根级的坑，以及 `-z` NUL 分隔输出格式都和普通命令不太一样。本篇在 Windows 上的 Git 2.45.2.windows.1 中全部实机测出精确字节输出。

## 操作与核心参数

下面这份 Python 脚本实现一个健壮的 `git check-attr -z` 解析器：按「路径、属性名、属性状态/值」三个 NUL token 一组解析成结构化字典，支持批量路径查询，并在临时仓库中实测属性规则、宏展开和覆盖优先级：

```python
import os
import subprocess
import tempfile
from pathlib import Path


def check_attrs_map(repo, attrs, paths, env):
    """Return list of dicts {path, values: {attr: state_or_value}} preserving input order."""
    cmd = ["git", "check-attr", "-z", *attrs, "--", *paths]
    r = subprocess.run(cmd, cwd=repo, env=env, capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode(errors="replace"))
    raw = r.stdout
    assert b"\n" not in raw and raw.endswith(b"\x00")
    tokens = raw.split(b"\x00")
    assert tokens[-1] == b""
    body = tokens[:-1]
    assert len(body) % 3 == 0

    by_path = {}
    order = []
    for i in range(0, len(body), 3):
        p = body[i].decode("utf-8")
        a = body[i + 1].decode("utf-8")
        v = body[i + 2].decode("utf-8")
        if p not in by_path:
            by_path[p] = {}
            order.append(p)
        by_path[p][a] = v
    return [(p, by_path[p]) for p in order]


def main():
    with tempfile.TemporaryDirectory(prefix="attrdemo_") as td:
        env = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": str(Path(td) / "nog"),
            "LC_ALL": "C",
        }
        repo = Path(td) / "repo"
        repo.mkdir()
        subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, env=env, check=True, capture_output=True)

        ga = (
            "[attr]releasepkg export-ignore custom-tag=stable\n"
            "*.dist releasepkg\n"
            "*.cfg custom-tag=normal\n"
            "special.cfg -custom-tag\n"
        )
        (repo / ".gitattributes").write_text(ga, encoding="utf-8", newline="\n")

        results = check_attrs_map(str(repo), ["custom-tag", "export-ignore", "custom-tag"], ["a.cfg"], env)
        # Requested attrs preserved in explicit order; duplicate query attr key overwrites in dict representation:
        assert results[0][0] == "a.cfg" and results[0][1]["custom-tag"] == "normal"

        r2 = check_attrs_map(str(repo), ["custom-tag", "export-ignore"], ["app.dist", "special.cfg", "other.bin"], env)
        d = dict(r2)
        assert d["app.dist"]["custom-tag"] == "stable" and d["app.dist"]["export-ignore"] == "set"
        assert d["special.cfg"]["custom-tag"] == "unset" and d["special.cfg"]["export-ignore"] == "unspecified"
        assert d["other.bin"]["custom-tag"] == "unspecified"

        # Precedence: .git/info/attributes overrides root .gitattributes for value attribute:
        (repo / ".git" / "info" / "attributes").write_text("a.cfg custom-tag=info\n", encoding="utf-8", newline="\n")
        r3 = check_attrs_map(str(repo), ["custom-tag"], ["a.cfg"], env)
        assert r3[0][1]["custom-tag"] == "info"

    print("git check-attr -z triple parser and precedence checks passed")


main()
```

| 本机实测精确结果 | 输出格式与解析语义 | 本机实测精确结果 |
|---|---|---|
| 非 `-z` 默认输出格式 | 每行 `<路径>: <属性名>: <状态或值>\n`（冒号后各带一个空格）；属性为裸布尔设置时状态字串是 `'set'`、`-attr` 是 `'unset'`、无匹配规则是 `'unspecified'`、赋值属性直接显示值字符串（如 `'low'`、`'yes'`） | `check-attr customattr -- a.txt` 输出精确 `b'a.txt: customattr: set\n'`；多属性按**命令行请求属性的先后顺序**逐行输出（如 customattr、unsetattr、valuedattr、nonexistentattr 四行顺序与请求完全一致） |
| `-a`（全部属性）选项 | 只列出在该路径上有非 unspecified 状态的属性（已 set / unset / 赋值的属性），**对没有任何匹配属性的文件 `-a` 输出完全为空字节串 `b''`**；而显式点名查询所有未知属性仍逐行打印 `unspecified` | `plain.bin` 执行 `-a` 返回 `(0, b'', b'')`，而显式查 `customattr valuedattr` 返回两行 `'unspecified'`；`a.txt` 的 `-a` 三行含 set/unset/值条目 |
| `!attr` 与 `-attr` 的区别、后续行覆盖前序行 | `-attr` 设为明确 `unset`；`!attr` 把属性重置回 `'unspecified'`（未指定状态）；同一个属性多条匹配规则**后出现的行覆盖前面的值或状态**，更具体的模式写在后面可覆盖通配行 | `*.txt valuedattr=high` 后又写 `valuedattr=low` 结果为 `'low'`；`special.txt -customattr` 覆盖 `*.txt customattr` 得 `'unset'`；`spec.txt !customattr` 覆盖 `customattr=hello` 得 `'unspecified'` |
| `[attr]` 宏定义与展开 | 根级定义 `[attr]宏名 attr1 attr2=v` 后，在路径行写宏名即可展开成员属性；在 `-a` 输出里**被应用的宏名本身也作为 `set` 属性出现一行**，显式查询成员属性则只输出成员行；**子目录 `.gitattributes` 不允许定义宏** | 根级 `mybundle` 使 `f.dat` `-a` 三行精确为 `customattr:set`、`valuedattr:bundle`、`mybundle:set`，显式查两个成员只输出两行成员值；在 `sub/.gitattributes` 写 `[attr]submacro...` 时 **Git stderr 输出警告 `[attr]... not allowed: sub/.gitattributes:1` 但退出码仍为 `0`**，宏名本身作为 `submacro: set` 出现在 `-a` 里而成员属性全部保持 `'unspecified'` 不展开 |
| 四层属性文件优先级 | 优先级从高到低：**`.git/info/attributes` > 靠近文件的子目录 `.gitattributes` > 仓库根 `.gitattributes` > 全局 `core.attributesfile`**；`.gitattributes` 未 commit（仅在工作区）也生效，且按路径规则判断不要求目标文件真实存在 | 逐级叠加同一属性 `prio` 实测输出值依次从 `glob` → `root` → `sub` → `info` 精确覆盖；根未设置的属性用全局值 `only_global`；目标文件磁盘不存在（如 `does-not-exist.ghost`）时仍按扩展名模式返回属性值 |
| `--stdin` 与 `-z`（NUL 分隔）格式 | `-z` 输出时每个结果由**连续 3 个 NUL 分隔 token** 组成：`<path>\0<attr>\0<value_or_state>\0`，所有记录末尾带收尾 NUL，输出完全无换行；`--stdin` 从标准输入读路径（无 `-z` 按换行分隔，配 `-z` 输入也按 NUL 分隔） | `check-attr -z customattr valuedattr -- a.txt` 切分 NUL 后非尾空 token 精确为 `['a.txt','customattr','set','a.txt','valuedattr','low']` 两组三元组、末元素为 `b''`；`--stdin -z` 输入两个 NUL 路径也精确解析为 2 组三元组（路径顺序与输入一致）；路径含空格和中文时 `-z` 输出路径不加引号原样 UTF-8 字节 |
| 内置属性如 `diff` 与 `check-attr` 退出码 | 内置属性名同样可查询（`-diff` 显示 `'diff: unset'`）；查询结果全为 `unspecified` 也返回退出码 `0`；stderr 属性语法警告不影响退出码（仍为 `0`） | `sub/x.log` 的 `-diff` 行精确 `'diff: unset'`；各未命中属性查询退出码全为 `0`；子目录非法宏警告场景 rc 也是 `0` 但 stderr 非空 |

## 实战场景：在 CI 或提交/归档钩子里按自定义属性筛选文件时避开手写解析与 `-z` 步长错误

假设你想做一个「只对带 `lint-required` 属性的文件强制跑 ESLint/代码检查」「打包发布时跳过带 `skip-bundle` 属性的生成文件」的自动化脚本，用 `.gitattributes` 维护标签比维护一份单独的 JSON 清单优雅得多——因为它能跟着目录结构就近继承、支持通配模式、跟代码同库版本化。但在脚本里做判断时第一个误区是「用 Python 自己逐行读 `.gitattributes` 匹配 glob」：这看似十几行就能写，实际会踩一连串语义坑——`!attr` 重置状态你当成 `False` 处理了、子目录 `.gitattributes` 里更近的规则覆盖了根目录你没实现覆盖优先级、`.git/info/attributes`（本地不入库的特殊覆盖）你没算进去、`[attr]` 宏展开你没支持、`!` 开头的属性名与取反语法混淆。直接把筛选交给官方底层命令最稳。在脚本里推荐封装核心代码那样的 **`git check-attr -z <attr列表> -- <路径列表>` 批量接口**——一次子进程调用把所有待检查路径的指定属性全部查回来（比循环里每个文件起一个 `git check-attr` 子进程快几十上百倍，Windows 上进程创建开销大差别尤其明显），拿到原始字节后按 `b'\\x00'` 切 token、每 3 个一组还原 `(path, attr, state)`。注意解析 `-z` 时我们的游标步长必须走 **`3`**（本机实测 token 序列精确为 `path, attr, val, path, attr, val` 重复加末尾一个空 token）——按 1 或 2 步长跳就会把下一个属性名当成文件路径！同时把值映射回业务语义时区分四种状态字符串：`set`（布尔为真）、`unset`（布尔为假，区别于未配置）、`unspecified`（未定义该属性规则，既不是 True 也不是 False）以及具体属性值字符串——例如做开关判断时如果你只想要显式打开的标签，条件应写 `val == 'set'` 而不是 `bool(val)`（因为字符串 `'unset'` 和 `'unspecified'` 在 Python 里都是非空字符串，真值判断居然都是 True！**这是最常见的属性解析真值陷阱：`bool('unset')` 是 `True`！** 一定要显式比较字符串 `'set'`）。而如果业务上「未指定属性」应当视为未开启，写 `val == 'set'` 自然就排除了 `unset` 和 `unspecified`；需要读取键值属性如 `custom-tag` 时直接读返回值与默认值比较即可。

第二个来自实测的坑是**宏（`[attr]`）的定义位置和 stderr 警告处理**：本机意外但精确地测到——把 `[attr]submacro ...` 写进子目录 `sub/.gitattributes` 时，Git **并不展开宏**，而是在 stderr 输出一行 `'[attr]submacro ... not allowed: sub/.gitattributes:1'` 警告（`[attr]` 宏定义只允许出现在顶层根 `.gitattributes`、`.git/info/attributes` 或全局属性文件中），同时命令**退出码依然是 `0`**，输出里 `submacro` 本身还被当成普通属性标成了 `set`（导致 `-a` 里多出一条 `submacro: set` 记录，而它的成员属性全是 `unspecified`）！所以：① 要用宏统一封装属性组时，**宏定义统一放在仓库根目录 `.gitattributes` 顶部**（或 `.git/info/attributes`/全局文件里），子目录 `.gitattributes` 只写「哪些路径应用哪个已定义宏名」；② 你的脚本如果用 `subprocess.run(..., capture_output=True)` 检查属性，**不要见到 stderr 非空就当命令失败抛异常**——Git 对属性语法问题常采用「stderr 打警告但退出码仍为 0 并继续输出」的宽松策略；判断成败先看 `returncode`（非 0 才按错误处理），stderr 单独收集起来在 CI 日志里作为 warning 展示提醒维护者修正 `.gitattributes`。同时像本机显式查询 `custom-tag` 和 `export-ignore` 时按你查询的属性名白名单提取值，忽略不关心的额外属性名，也能避免 `-a` 里宏自身多出一条记录干扰统计。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_ca_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    repo = os.path.join(td, 'r')
    os.makedirs(repo)
    def g(args, inp=None):
        r = subprocess.run(['git', *args], cwd=repo, env=env, input=inp, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'])
    attrs = (
        '# comment line\n'
        '*.txt customattr\n'
        '*.txt -unsetattr\n'
        '*.txt valuedattr=high\n'
        '*.txt valuedattr=low\n'
        'special.txt -customattr\n'
        'sub/*.log -diff\n'
        '[attr]mybundle customattr valuedattr=bundle\n'
        '*.dat mybundle\n'
    )
    Path(repo, '.gitattributes').write_text(attrs, encoding='utf-8', newline='\n')
    for rel in ['a.txt', 'special.txt', 'sub/x.log', 'f.dat', 'plain.bin', 'macroonly']:
        p = Path(repo, rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text('x', encoding='utf-8')

    r1 = g(['check-attr', 'customattr', '--', 'a.txt'])
    out('check_attr_basic_set_attribute_exact_line_format_exit_0_stderr_empty_bool',
        r1 == (0, b'a.txt: customattr: set\n', b''))

    r_all = g(['check-attr', '-a', '--', 'a.txt'])
    out('check_attr_dash_a_returns_set_unset_value_entries_sorted_lines_match_exact_bool',
        r_all[0] == 0 and r_all[2] == b''
        and sorted(r_all[1].decode().splitlines()) == sorted([
            'a.txt: customattr: set', 'a.txt: unsetattr: unset', 'a.txt: valuedattr: low',
        ]))

    r_multi = g(['check-attr', 'customattr', 'unsetattr', 'valuedattr', 'nonexistentattr', '--', 'a.txt'])
    out('explicit_attribute_query_order_preserved_and_unspecified_printed_for_unknown_attr_bool',
        r_multi[1].decode().splitlines() == [
            'a.txt: customattr: set', 'a.txt: unsetattr: unset',
            'a.txt: valuedattr: low', 'a.txt: nonexistentattr: unspecified',
        ])

    r_spec = g(['check-attr', 'customattr', '--', 'special.txt'])
    out('later_pattern_line_minus_attr_overrides_earlier_set_for_specific_path_bool',
        r_spec == (0, b'special.txt: customattr: unset\n', b''))

    r_pall = g(['check-attr', '-a', '--', 'plain.bin'])
    r_pexp = g(['check-attr', 'customattr', 'valuedattr', '--', 'plain.bin'])
    out('no_matching_attrs_dash_a_outputs_empty_bytes_while_explicit_query_prints_unspecified_rc0_bool',
        r_pall == (0, b'', b'') and r_pexp == (0, b'plain.bin: customattr: unspecified\nplain.bin: valuedattr: unspecified\n', b''))

    r_mall = g(['check-attr', '-a', '--', 'f.dat'])
    r_mexp = g(['check-attr', 'customattr', 'valuedattr', '--', 'f.dat'])
    out('attribute_macro_expands_to_member_values_and_macro_itself_shown_set_in_dash_a_bool',
        sorted(r_mall[1].decode().splitlines()) == sorted(['f.dat: customattr: set', 'f.dat: valuedattr: bundle', 'f.dat: mybundle: set'])
        and r_mexp[1].decode().splitlines() == ['f.dat: customattr: set', 'f.dat: valuedattr: bundle'])

    r_diff = g(['check-attr', 'diff', 'customattr', '--', 'sub/x.log'])
    out('builtin_attribute_minus_diff_reports_unset_and_customattr_unspecified_bool',
        r_diff == (0, b'sub/x.log: diff: unset\nsub/x.log: customattr: unspecified\n', b''))

    rc_z, out_z, err_z = g(['check-attr', '-z', 'customattr', 'valuedattr', '--', 'a.txt'])
    toks = out_z.split(b'\x00')
    triples = [(toks[i].decode(), toks[i + 1].decode(), toks[i + 2].decode()) for i in range(0, len(toks) - 1, 3)] if toks and toks[-1] == b'' else []
    out('dash_z_output_is_nul_separated_path_attr_value_triples_with_trailing_nul_no_newlines_bool',
        rc_z == 0 and err_z == b'' and b'\n' not in out_z and toks[-1] == b''
        and triples == [('a.txt', 'customattr', 'set'), ('a.txt', 'valuedattr', 'low')])

    r_sin = g(['check-attr', 'customattr', '--stdin'], b'a.txt\nspecial.txt\n')
    r_sinz = g(['check-attr', '--stdin', '-z', 'customattr'], b'a.txt\x00special.txt\x00')
    zt = r_sinz[1].split(b'\x00')
    zt_ok = zt[-1] == b'' and len(zt) == 7 and [tuple(x.decode() for x in zt[i:i+3]) for i in range(0, 6, 3)] == [
        ('a.txt', 'customattr', 'set'), ('special.txt', 'customattr', 'unset')]
    out('stdin_paths_newline_or_nul_with_z_produce_expected_outputs_in_input_order_bool',
        r_sin == (0, b'a.txt: customattr: set\nspecial.txt: customattr: unset\n', b'') and r_sinz[0] == 0 and zt_ok)

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
check_attr_basic_set_attribute_exact_line_format_exit_0_stderr_empty_bool=true
check_attr_dash_a_returns_set_unset_value_entries_sorted_lines_match_exact_bool=true
explicit_attribute_query_order_preserved_and_unspecified_printed_for_unknown_attr_bool=true
later_pattern_line_minus_attr_overrides_earlier_set_for_specific_path_bool=true
no_matching_attrs_dash_a_outputs_empty_bytes_while_explicit_query_prints_unspecified_rc0_bool=true
attribute_macro_expands_to_member_values_and_macro_itself_shown_set_in_dash_a_bool=true
builtin_attribute_minus_diff_reports_unset_and_customattr_unspecified_bool=true
dash_z_output_is_nul_separated_path_attr_value_triples_with_trailing_nul_no_newlines_bool=true
stdin_paths_newline_or_nul_with_z_produce_expected_outputs_in_input_order_bool=true
```

![git check-attr 自定义属性实测：四种状态输出、宏展开与根级限制、四层属性文件优先级与 -z 三元组解析 终端实测输出截图](/images/git-check-attr-custom-output.png)

基础脚本 9 行全部为 `true`（在隔离临时 Git 仓库中构造固定 `.gitattributes` 与测试路径文件，全部断言精确字节输出）。前 3 行验证基础 `set` 行精确格式、`customattr: set` / `unsetattr: unset` / `valuedattr: low` 在 `-a` 下的三行集合以及显式查询按参数顺序输出含 `'unspecified'` 的四行列表；第 4 行验证后面的 `special.txt -customattr` 覆盖前面的 `*.txt customattr` 得 `'unset'`；第 5 行验证无匹配文件 `-a` 输出 `b''` 而显式查询输出 `'unspecified'` 且 rc 为 `0`；第 6 行验证根级宏展开出成员值 `bundle` 且 `-a` 额外包含 `mybundle: set` 自身行；第 7 行验证内置属性 `-diff` 输出 `'diff: unset'`；第 8 行验证 `-z` 无换行、末尾 NUL 与两组三元组精确内容；第 9 行验证 `--stdin` 换行路径输入和 `--stdin -z` NUL 路径输入各自按输入顺序产出精确结果。

## 常见报错与排查对照

使用 `git check-attr` 查询属性时的常见误区，对照下表处理：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 判断 `check-attr` 返回的属性值时写 `if attrs["skip"]: ...` 结果所有文件都被判定为跳过 | 未设置时输出字符串 `"unspecified"` 或 `"unset"` 都是非空字符串，Python/JS 布尔上下文里为真值 | 布尔开关属性显式判断 `attrs.get("skip") == "set"`；状态为 `"unset"` 或 `"unspecified"` 都不算开启 |
| 按行 `line.split(":")` 解析非 `-z` 输出遇到路径含冒号或解析顺序混乱 | 路径本身可能含特殊字符/引号转义，且非 `-z` 中文路径默认有 C 风格引号转义 | 机器解析统一加 `-z` 按 NUL 切分每 3 个 token 一组读取（路径段原样 UTF-8 不加引号） |
| 在子目录 `.gitattributes` 里写 `[attr]` 宏定义发现成员属性没生效，脚本又没检查 stderr | Git 只允许在根级属性文件/info/全局文件定义宏，子目录宏报 `not allowed` 警告到 stderr 且返回码为 0 | 把 `[attr]` 宏定义移到仓库根目录 `.gitattributes`；脚本检查 stderr 警告但不因 stderr 非空就误判退出失败 |
| 循环里每个文件调用一次 `git check-attr` 查询属性，几千个文件时 CI 慢得离谱 | 子进程进程创建开销在 Windows 上尤其昂贵 | 把路径列表一次性传给 `git check-attr -z <attrs> -- <paths...>`（或 `--stdin` 管道批量喂入）单次进程批量查询 |
| 以为属性没匹配时 `check-attr` 会返回非零退出码，用它退出码判断「该文件没有此标签」 | `check-attr` 查到 `unspecified` 时退出码仍是 `0`（退出码只表示命令本身是否成功执行） | 必须读取 stdout 中对应属性的状态字段判断是否 `set`，而不是看命令退出码判断属性真假 |
| 以为 `.gitattributes` 修改后必须先 `git commit` 才能影响 `git check-attr` | `check-attr` 读取工作区当前的 `.gitattributes` 文件内容（除非查索引模式），未提交改动立即生效 | 本地测试属性规则改完 `.gitattributes` 不用提交即可直接跑 `git check-attr` 验证 |

## 进阶实测：四级属性优先级链、全局属性兜底、路径不存在仍判定、`!attr` 重置与 UTF-8 `-z` 路径

进阶脚本 6 项检查全部为 `true`，把属性优先级顺序、特殊语法和子目录宏边界验证到位。

```python
import os
import subprocess
import tempfile
from pathlib import Path

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

with tempfile.TemporaryDirectory(prefix='dt_caa_') as td:
    env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.path.join(td, 'nog'), 'XDG_CONFIG_HOME': os.path.join(td, 'xdg'), 'LC_ALL': 'C'}
    repo = os.path.join(td, 'r')
    os.makedirs(repo)
    def g(args):
        r = subprocess.run(['git', *args], cwd=repo, env=env, capture_output=True)
        return r.returncode, r.stdout, r.stderr

    g(['init', '-q', '-b', 'main'])
    os.makedirs(os.path.join(repo, 'sub'))
    Path(repo, 'sub', 'x.log').write_text('x', encoding='utf-8')
    Path(repo, '.gitattributes').write_text('*.log prio=root\n', encoding='utf-8', newline='\n')
    Path(repo, 'sub', '.gitattributes').write_text('*.log prio=sub\n', encoding='utf-8', newline='\n')
    info_p = Path(repo, '.git', 'info', 'attributes')
    info_p.write_text('sub/x.log prio=info\n', encoding='utf-8', newline='\n')

    glob_file = Path(td, 'global.attrs')
    glob_file.write_text('*.log prio=glob\n*.log prio_glob_only=only_global\n', encoding='utf-8', newline='\n')
    cfg_args = ['-c', f'core.attributesfile={glob_file}']

    def prio(extra=()):
        _, out_t, _ = g([*extra, 'check-attr', 'prio', '--', 'sub/x.log'])
        return out_t.decode()

    v_all4 = prio(cfg_args)
    # Temporarily move root & sub & info away to test each layer in isolation/recombination? Simpler: create separate attr names unique per stage:
    # Instead create fresh 4-stage files for attr prioStep using rewrites sequentially:
    Path(repo, '.gitattributes').write_text('', encoding='utf-8')
    Path(repo, 'sub', '.gitattributes').write_text('', encoding='utf-8')
    info_p.write_text('', encoding='utf-8')
    s1 = prio(cfg_args)  # global prio=glob applies
    Path(repo, '.gitattributes').write_text('*.log prio=root\n', encoding='utf-8')
    s2 = prio(cfg_args)  # root overrides global
    Path(repo, 'sub', '.gitattributes').write_text('*.log prio=sub\n', encoding='utf-8')
    s3 = prio(cfg_args)  # sub overrides root
    info_p.write_text('sub/x.log prio=info\n', encoding='utf-8')
    s4 = prio(cfg_args)  # info overrides all worktree

    out('four_level_attribute_precedence_global_root_subdir_info_attributes_exact_sequence_bool',
        s1.endswith('prio: glob\n') and s2.endswith('prio: root\n') and s3.endswith('prio: sub\n') and s4.endswith('prio: info\n')
        and v_all4.endswith('prio: info\n'))

    _, g_only_out, _ = g([*cfg_args, 'check-attr', 'prio_glob_only', '--', 'sub/x.log'])
    out('global_attribute_applies_when_not_overridden_by_repo_attribute_files_bool',
        g_only_out == b'sub/x.log: prio_glob_only: only_global\n')

    # check-attr works on nonexistent worktree path (path-based rules not requiring file on disk) and on uncommitted gitattributes:
    Path(repo, '.gitattributes').write_text('*.ghost specialmark=yes\n', encoding='utf-8')
    r_ghost = g(['check-attr', 'specialmark', '--', 'does-not-exist.ghost'])
    out('attributes_evaluated_by_path_pattern_even_when_target_file_missing_on_disk_and_gitattributes_uncommitted_bool',
        r_ghost == (0, b'does-not-exist.ghost: specialmark: yes\n', b''))

    # Reset special attribute with !attr syntax back to unspecified:
    Path(repo, '.gitattributes').write_text('*.txt customattr=hello\nspec.txt !customattr\n', encoding='utf-8')
    Path(repo, 'a.txt').write_text('a')
    Path(repo, 'spec.txt').write_text('b')
    r_bang = g(['check-attr', 'customattr', '--', 'a.txt', 'spec.txt'])
    out('exclamation_bang_prefix_attr_rule_resets_attribute_to_unspecified_state_bool',
        r_bang == (0, b'a.txt: customattr: hello\nspec.txt: customattr: unspecified\n', b''))

    # -z handles path containing space and non-ASCII cleanly without C quoting:
    Path(repo, '.gitattributes').write_text('*.txt tagspace=yes\n', encoding='utf-8')
    sp_name = 'my 文件.txt'
    Path(repo, sp_name).write_text('s', encoding='utf-8')
    rc_sp, out_sp, _ = g(['check-attr', '-z', 'tagspace', '--', sp_name])
    expected_sp = sp_name.encode('utf-8') + b'\x00tagspace\x00yes\x00'
    out('dash_z_output_keeps_space_and_utf8_path_unquoted_exact_three_tokens_bool',
        rc_sp == 0 and out_sp == expected_sp)

    # Subdirectory-scoped macro defined in sub/.gitattributes applies to sub files:
    Path(repo, 'sub', '.gitattributes').write_text('[attr]submacro localflag subval=v1\n*.dat submacro\n', encoding='utf-8')
    Path(repo, 'sub', 'm.dat').write_text('m')
    r_submac = g(['check-attr', 'localflag', 'subval', '--', 'sub/m.dat'])
    r_submac_a = g(['check-attr', '-a', '--', 'sub/m.dat'])
    out('subdirectory_gitattributes_macro_not_allowed_warns_stderr_rc0_macro_set_without_expanding_members_bool',
        r_submac[0] == 0 and b'not allowed' in r_submac[2] and b'sub/.gitattributes:1' in r_submac[2]
        and r_submac[1] == b'sub/m.dat: localflag: unspecified\nsub/m.dat: subval: unspecified\n'
        and r_submac_a[1] == b'sub/m.dat: submacro: set\n')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
four_level_attribute_precedence_global_root_subdir_info_attributes_exact_sequence_bool=true
global_attribute_applies_when_not_overridden_by_repo_attribute_files_bool=true
attributes_evaluated_by_path_pattern_even_when_target_file_missing_on_disk_and_gitattributes_uncommitted_bool=true
exclamation_bang_prefix_attr_rule_resets_attribute_to_unspecified_state_bool=true
dash_z_output_keeps_space_and_utf8_path_unquoted_exact_three_tokens_bool=true
subdirectory_gitattributes_macro_not_allowed_warns_stderr_rc0_macro_set_without_expanding_members_bool=true
```

`four_level_attribute_precedence_global_root_subdir_info_attributes_exact_sequence_bool=true` 通过逐步写入根、子目录、info 属性文件实测同一 `prio` 属性值按 `glob`（仅全局 `core.attributesfile` 时）→ `root`（加根 `.gitattributes` 后覆盖全局）→ `sub`（加子目录 `.gitattributes` 后覆盖根）→ `info`（加 `.git/info/attributes` 后覆盖工作区所有属性文件）依次变化；`global_attribute_applies_when_not_overridden_by_repo_attribute_files_bool=true` 确认未被仓库属性覆盖的独立属性 `prio_glob_only` 正常取到全局文件的值 `'only_global'`。`attributes_evaluated_by_path_pattern_even_when_target_file_missing_on_disk_and_gitattributes_uncommitted_bool=true` 验证磁盘上不存在的 `does-not-exist.ghost` 也按扩展名匹配到 `specialmark: yes`，证明属性判定纯按路径字符串模式而不 stat 目标文件。`exclamation_bang_prefix_attr_rule_resets_attribute_to_unspecified_state_bool=true` 精确验证 `!customattr` 把值属性重置为 `'unspecified'`（区别于 `-customattr` 的 `'unset'`）而同文件另一路径保持 `'hello'`。`dash_z_output_keeps_space_and_utf8_path_unquoted_exact_three_tokens_bool=true` 用含双空格与中文字符的文件名 `'my 文件.txt'` 验证 `-z` 输出精确等于「原始 UTF-8 路径字节 + NUL + `tagspace` + NUL + `yes` + NUL」，无任何引号转义。最后一条验证子目录宏限制：rc 精确为 `0`、stderr 含 `'not allowed'` 和 `'sub/.gitattributes:1'`、显式查成员返回 `'unspecified'` 而 `-a` 返回 `'submacro: set'`。

## 注意事项与适用边界

- 不要把自定义属性名跟内置行为属性（如 `text`、`eol`、`merge`、`filter`）同名乱赋值——自定义标签请用有业务前缀的名字（如 `mytool-skip`、`ci-profile`）避免意外触发 Git 内置合并/过滤/换行转换行为。
- 属性值字符串里避免空格（属性行以空白分隔属性 token，`attr=value` 等号两侧不要加空格——写成 `attr = value` 会被拆成独立属性 `attr` 和 `value` 而不是赋值！），键值标签推荐用紧凑无空格编码如 `profile=fast`。
- 查询大量路径时命令行参数长度受操作系统限制（Windows 命令行约 32KB 上限）——上千条路径批量检查请用 `--stdin` 把路径通过 stdin 传入，避免命令行过长截断失败。
- 不同 Git 版本对属性宏警告格式或 `--stdin` 参数顺序提示可能略有差异——本机结果基于 Git 2.45.2.windows.1 实测；脚本解析输出优先采用 `-z` 稳定结构，判断错误优先看退出码。

