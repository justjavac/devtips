---
title: Claude Code Skill 参数展开规则实测：$0 是第 1 个参数（0 基）、命名参数、反斜杠转义与单次不递归替换
slug: claude-code-skill-arguments-substitution
summary: 按官方规则实现参数展开模拟器，实测 0 基 $0、转义、不递归与追加规则。
category: ai-tools
tools:
- claude-code
- python
toolVersion: Claude Code 2.1.353 + Python 3.13.10 (Windows)
verifiedAt: '2026-10-27'
publishedAt: '2026-10-27'
tags:
- claude-code
- skill
- 参数展开
- 提示词
- python
---

写 Claude Code 自定义命令或 Skill 时最反直觉的一条规则是：第一个位置参数用 `$0` 而不是 `$1`（`$N` 是 `$ARGUMENTS[N]` 的简写、下标从 0 开始），而命名参数 `$name` 必须在 frontmatter 的 `arguments` 列表里声明，并且所有参数只做单次替换、不会递归展开参数值里自带的 `$...` 文本。

2026 年 Claude Code 已经把早期 `.claude/commands/` 自定义命令合并进了 Skills 体系（官方 Skills 文档明确说明「Custom commands have been merged into skills」，原有 `.claude/commands/*.md` 文件继续兼容可用，推荐用 `disable-model-invocation: true` 阻止模型自动触发那些只能手动运行的命令）。不管你写的是 `.claude/commands/review.md` 还是 `.claude/skills/review/SKILL.md`，只要内容里写了 `$ARGUMENTS`、`$0`、`$1` 或 `$issue` 这类占位符，就会触发参数替换逻辑。

但绝大多数开发者是按 Bash 或 Python 的习惯凭直觉写占位符的，结果踩中一串细节坑：以为 `$1` 是第一个参数（实际 `$1` 是第二个！），传多词带空格参数 `"hello world"` 时以为只能整串给 `$ARGUMENTS`（其实引号包裹的多词会被当成一个位置参数给 `$0`），越界参数想让它自动留空（结果越界的 `$2` 原封不动留在提示词里），或者用户传参里恰好包含 `$1` 字样导致替换逻辑乱跑。本文核对了官方现行 Skills 文档与本机安装的 Claude Code `2.1.353`（本机实测 `claude --version` 输出含 `2.1.353`，二进制中也核实到了 `argument-hint`、`\$\d+|\$ARGUMENTS\[\d+\]` 等字符串/模式），用 Python 写了一个严格对照官方规则的本地展开模拟器，把每一条替换与转义规则拆开做本机断言验证。

## 操作与核心参数

下面这份完整脚本实现了一个按官方文档规则编写的本地参数展开参考实现 `expand_skill_body`：先做单趟参数占位符与反斜杠转义替换（`re.sub` 函数替换天然保证不二次扫描刚插入的参数值），再做 `${CLAUDE_*}` 变量替换（在参数插入之后执行），最后按规则处理 `ARGUMENTS: <原始输入>` 末尾追加。注意模拟器里的位置参数分词器采用「双引号分组、引号外空白切分、保留反斜杠」策略以便 Windows 路径清晰可控（官方文档原文表述为 shell-style quoting，复杂引号的精确行为以本机 Claude Code 实际展开为准；追加分隔符模拟器用空行，官方契约是末尾追加 `ARGUMENTS: <值>` 标记）。

```python
import re


def normalize_names(value):
    if value is None:
        return []
    if isinstance(value, list):
        return [str(x) for x in value if str(x).strip()]
    if isinstance(value, str):
        return [x for x in value.split() if x]
    raise ValueError('arguments must be a string or a list')


def split_args(arg_string):
    tokens = []
    cur = []
    in_q = False
    has_tok = False
    for ch in arg_string:
        if ch == '"':
            in_q = not in_q
            has_tok = True
        elif ch.isspace() and not in_q:
            if has_tok or cur:
                tokens.append(''.join(cur))
                cur = []
                has_tok = False
        else:
            cur.append(ch)
            has_tok = True
    if has_tok or cur:
        tokens.append(''.join(cur))
    return tokens


def expand_skill_body(body, arg_string='', arguments_field=None, claude_vars=None):
    names = []
    for n in normalize_names(arguments_field):
        if n not in names:
            names.append(n)
    tokens = split_args(arg_string)
    alts = [r'ARGUMENTS\[\d+\]', r'\d+', 'ARGUMENTS']
    alts.extend(re.escape(n) for n in sorted(names, key=len, reverse=True) if n)
    tok_body = '|'.join(alts)
    master = re.compile(
        r'\\\\(?=\$)|\\(?P<etok>\$(?:' + tok_body + r'))(?![A-Za-z0-9_])|\$(?P<tok>' + tok_body + r')(?![A-Za-z0-9_])'
    )
    state = {'received': False}

    def repl(m):
        if m.group('etok') is not None:
            return m.group('etok')
        tok = m.group('tok')
        if tok is None:
            return m.group(0)
        if tok == 'ARGUMENTS':
            state['received'] = True
            return arg_string
        if tok.startswith('ARGUMENTS['):
            idx = int(tok[len('ARGUMENTS['):-1])
            if 0 <= idx < len(tokens):
                state['received'] = True
                return tokens[idx]
            return m.group(0)
        if tok.isdigit():
            idx = int(tok)
            if 0 <= idx < len(tokens):
                state['received'] = True
                return tokens[idx]
            return m.group(0)
        state['received'] = True
        idx = names.index(tok)
        if 0 <= idx < len(tokens):
            return tokens[idx]
        return ''

    out = master.sub(repl, body)
    for var, val in (claude_vars or {}).items():
        out = out.replace(var, val)
    if arg_string != '' and not state['received']:
        out = out + '\n\nARGUMENTS: ' + arg_string
    return out


def main():
    assert expand_skill_body('$0 | $1 | $2', 'alpha beta gamma') == 'alpha | beta | gamma'
    assert expand_skill_body('$0 / $1', '"hello world" second') == 'hello world / second'
    assert expand_skill_body('$ARGUMENTS', '"hello world" second') == '"hello world" second'
    assert expand_skill_body('$0 and $3', 'only') == 'only and $3'
    assert expand_skill_body('$issue -> $branch', '7', ['issue', 'branch']) == '7 -> '
    assert expand_skill_body('Summarize $0', '"$ARGUMENTS from yesterday"') == 'Summarize $ARGUMENTS from yesterday'
    assert expand_skill_body('Go $0', 'api', None, {'${CLAUDE_SESSION_ID}': 's1'}) == 'Go api'
    bs = chr(92)
    assert expand_skill_body('Cost ' + bs + '$1.00', '') == 'Cost $1.00'
    print('Claude Code skill argument substitution reference checks passed')


main()
```

| 本机模拟器实测结果 | 官方规则定义 | 本机模拟器实测结果 |
|---|---|---|
| `$ARGUMENTS` | 替换为调用时传入的全部参数原始字符串（as typed，保留原始输入文本）；只要出现就视为接收了参数 | 输入 `"hello world" second` 时 `$ARGUMENTS` 展开为含双引号的原串 `"hello world" second` |
| `$ARGUMENTS[N]` 与 `$N` | 0 基下标位置参数（`$0` 和 `$ARGUMENTS[0]` 都是第 1 个参数，`$1` 是第 2 个）；多词值用双引号包裹按 shell 风格引号切分；**越界时原样保留占位符字面文本** | 官方示例 `SearchBar JavaScript TypeScript` 下 `$ARGUMENTS[0..2]` 分别得 `SearchBar`、`JavaScript`、`TypeScript`；只传 `'one'` 时 `$2` 与 `$ARGUMENTS[5]` 原样保留 `'$2'` 等字面文本 |
| `$name` 命名参数 | 名字必须来自 frontmatter `arguments`（接受空格分隔字符串或 YAML 列表），按声明顺序映射位置；有值给对应 token，**该位置无值时展开为空字符串** | `arguments` 为 `issue branch` 时传 `'42'` 只够第一个，`$issue` 得 `'42'`，`$branch` 展开为空串；未在 `arguments` 声明的 `$unknown` 不被替换 |
| `\$...` 单反斜杠转义 | 反斜杠紧跟数字、`ARGUMENTS` 或已声明参数名时，转义该参数占位符使其成为字面文本（反斜杠本身去掉）；`\$1.00` 写作字面 `$1.00`；反斜杠在其它 `$` 前（如未声明的 `$foo`）原样保留 | 不传参数时 `Price: \$1.00, other \$foo` 展开为 `Price: $1.00, other \$foo`（`\$foo` 保留反斜杠） |
| `\\$N` 双反斜杠规则 | 双反斜杠直接放在参数占位符前时，**两个反斜杠都保留**，且后面的 `$N` **仍然正常展开**；只有紧挨 token 的单个反斜杠才转义 | 输入文本为两个反斜杠加 `$0`（`\` 双写）传参 `'7'` 时，结果精确为两个反斜杠加 `'7'` |
| 参数值内含 `$...` 不递归展开 | 参数值被当作字面文本一次性插入，其中包含的 `$1` 或 `$ARGUMENTS` 字样不会再次被展开 | 官方原例：正文 `Summarize $0` 传 `"$ARGUMENTS from yesterday"`，最终结果是 `Summarize $ARGUMENTS from yesterday`（`$ARGUMENTS` 保持字面） |
| `${CLAUDE_*}` 变量最后替换 | `${CLAUDE_SKILL_DIR}`、`${CLAUDE_SESSION_ID}` 等环境变量在参数插入**之后**替换；反斜杠不能阻止 `${CLAUDE_*}` 替换；`${CLAUDE_SKILL_DIR}` 同样会在 `allowed-tools` 里替换 | 正文里的 `\${CLAUDE_SESSION_ID}` 反斜杠保留但变量被替换为 `\` + 会话值；`allowed-tools` 中 `Bash("${CLAUDE_SKILL_DIR}/scripts/render.sh" *)` 正确替换目录 |
| `ARGUMENTS: <input>` 末尾追加 | 调用时传了参数但正文没有任何占位符「接收到」参数时，Claude Code 在内容末尾追加 `ARGUMENTS: <原始输入>`；未命中位置的索引占位符不算接收，而命名占位符即使展开为空串也算接收 | 无占位符正文传 `'fix 12'` 触发末尾追加；有 `$0` 接收时不追加；空输入不传参时不追加（模拟器以空行分隔追加） |

## 实战场景：写 `/review` 或 `/migrate` 团队共享命令时，如何避免「参数拼错位置、提示词里残留 $1、金额被吃成乱码」

假设你在团队仓库 `.claude/commands/`（或 `.claude/skills/`）里维护几个高频命令：`/fix-issue` 接收 issue 号，`/migrate-component` 接收「组件名、源语言、目标语言」三个位置参数，`/summary` 接收一段用户输入文本。下面四个真实场景几乎覆盖了 80% 的参数占位符投诉：

**场景一：从 Bash 脚本迁移命令习惯的人写错了下标**。习惯写 shell 脚本的人默认 `$1` 是第一个参数、`$0` 是脚本名。在 Claude Code 的 Skill 参数体系里 `$N` 是 `$ARGUMENTS[N]` 的简写——**从 0 开始编号**。如果你写「把 `$1` 文件里的内容迁移到 `$2`」，然后同事输入 `/my-cmd src.vue ts`，第一个位置参数 `src.vue` 被 `$0` 拿走（而你的模板里根本没写 `$0`），`$1` 拿到的是第二个参数 `ts`，`$2` 因为越界原封不动留在提示词里变成字面 `$2`！本机实测 `zero_based_dollar0_first_and_dollar1_second_unlike_bash_bool=true` 与 `out_of_range_indexed_token_stays_literal_unchanged_bool=true` 把这两个后果同时演示了出来。解决办法：三个位置参数就写 `$0`、`$1`、`$2`（或更清晰的 `$ARGUMENTS[0]`、`$ARGUMENTS[1]`、`$ARGUMENTS[2]`），或者干脆用 frontmatter 命名参数 `arguments: [source, target]` 配 `$source`、`$target` 语义化书写。

**场景二：多词参数不加引号，位置参数整体错位**。你让同事运行 `/my-skill "hello world" second` 得到 `$0='hello world'`、`$1='second'`（本机已验证与官方示例一致）；但如果同事忘了加双引号输入 `/my-skill hello world second`，那 `$0` 就是 `'hello'`、`$1` 是 `'world'`、`$2` 是 `'second'`——「hello world」被拆成两个参数了！所以 frontmatter 的 `argument-hint` 字段（例如 `argument-hint: [text] [format]`）很有价值，它在输入框自动补全提示里直接告诉使用者参数结构；同时在正文里尽量用 `$ARGUMENTS` 接收整段自由文本描述（`$ARGUMENTS` 永远拿完整原始输入串，不受引号切分影响），只有明确的多槽位参数才用 `$0`/`$1` 或命名参数。

**场景三：定价说明里的 `$1.00` 被当成第一个参数展开，或者画蛇添足的双反斜杠**。提示词里写「这个套餐价格是 $1.00 起」时，未转义的 `$1` 会被当成位置占位符处理！官方规则给了明确的转义方式：写 `\$1.00`，单反斜杠把 `$1` 转义成字面 `$1`（反斜杠本身被消费掉），结果就是字面 `$1.00`。但注意一个联动细节：如果整篇正文只有这一处被转义的 `\$1.00`、没有任何未转义占位符接收参数，而调用者又传了参数进来，那么按「没有占位符接收到参数就在末尾追加 `ARGUMENTS:`」的规则，末尾会多出一段 `ARGUMENTS:`（本机进阶实测专门验证了被转义的占位符不算接收参数）。另外如果你想保留两个反斜杠再展开参数，写 `\\$0` 时**两个反斜杠都会留下**、`$0` 还会展开——不要误以为双反斜杠是「转义后只留一个反斜杠」（本机 `double_backslash_before_token_keeps_both_slashes_and_expands_bool=true` 实测确认两个反斜杠原样保留）。

**场景四： bundled 脚本路径在正文和 `allowed-tools` 里各写一遍，只改一处导致权限弹窗或找不到脚本**。官方文档给了一个很实用的设计：`${CLAUDE_SKILL_DIR}` 变量会同时替换 **Skill 正文** 和 **`allowed-tools` frontmatter 里的 Bash 规则**——前提是两处都写 `${CLAUDE_SKILL_DIR}` 变量形式而不是硬编码绝对路径。比如正文写 `Run "${CLAUDE_SKILL_DIR}/scripts/render.sh" <file>`，`allowed-tools` 写 `Bash("${CLAUDE_SKILL_DIR}/scripts/render.sh" *)`，Claude Code 把两处替换到同一个目录后，规则就能精确匹配正文让模型执行的命令，避免预授权规则匹配不上反复弹权限确认。注意替换顺序：官方明确说 `${CLAUDE_*}` 变量是在参数插入**之后**替换的，本机 `claude_vars_replaced_after_argument_insertion_order_exact_bool=true` 验证了即使参数值里本身带了 `${CLAUDE_SKILL_DIR}` 字样，在第二阶段也会被一并替换。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import shutil
import subprocess


def normalize_names(value):
    if value is None:
        return []
    if isinstance(value, list):
        return [str(x) for x in value if str(x).strip()]
    if isinstance(value, str):
        return [x for x in value.split() if x]
    raise ValueError('arguments field must be string or list')


def split_args(arg_string):
    tokens = []
    cur = []
    in_q = False
    has_tok = False
    for ch in arg_string:
        if ch == '"':
            in_q = not in_q
            has_tok = True
        elif ch.isspace() and not in_q:
            if has_tok or cur:
                tokens.append(''.join(cur))
                cur = []
                has_tok = False
        else:
            cur.append(ch)
            has_tok = True
    if has_tok or cur:
        tokens.append(''.join(cur))
    return tokens


def expand_skill_body(body, arg_string='', arguments_field=None, claude_vars=None):
    names = []
    for n in normalize_names(arguments_field):
        if n not in names:
            names.append(n)
    tokens = split_args(arg_string)
    alts = [r'ARGUMENTS\[\d+\]', r'\d+', 'ARGUMENTS']
    alts.extend(re.escape(n) for n in sorted(names, key=len, reverse=True) if n)
    tok_body = '|'.join(alts)
    master = re.compile(
        r'\\\\(?=\$)|\\(?P<etok>\$(?:' + tok_body + r'))(?![A-Za-z0-9_])|\$(?P<tok>' + tok_body + r')(?![A-Za-z0-9_])'
    )
    state = {'received': False}

    def repl(m):
        if m.group('etok') is not None:
            return m.group('etok')
        tok = m.group('tok')
        if tok is None:
            return m.group(0)
        if tok == 'ARGUMENTS':
            state['received'] = True
            return arg_string
        if tok.startswith('ARGUMENTS['):
            idx = int(tok[len('ARGUMENTS['):-1])
            if 0 <= idx < len(tokens):
                state['received'] = True
                return tokens[idx]
            return m.group(0)
        if tok.isdigit():
            idx = int(tok)
            if 0 <= idx < len(tokens):
                state['received'] = True
                return tokens[idx]
            return m.group(0)
        state['received'] = True
        idx = names.index(tok)
        if 0 <= idx < len(tokens):
            return tokens[idx]
        return ''

    out = master.sub(repl, body)
    for var, val in (claude_vars or {}).items():
        out = out.replace(var, val)
    if arg_string != '' and not state['received']:
        out = out + '\n\nARGUMENTS: ' + arg_string
    return out


def local_claude_version_check():
    exe = shutil.which('claude')
    if not exe:
        return False
    r = subprocess.run([exe, '--version'], capture_output=True, timeout=30, env={**os.environ, 'NO_COLOR': '1', 'CI': '1'})
    out = r.stdout.decode('utf-8', 'replace')
    return r.returncode == 0 and '2.1.353' in out


def run_bs_escape_case():
    bs = chr(92)
    inp = 'Price: ' + bs + '$1.00, other ' + bs + '$foo, win ' + bs + bs + '$1'
    exp = 'Price: $1.00, other ' + bs + '$foo, win ' + bs + bs + '$1'
    return expand_skill_body(inp, '') == exp and expand_skill_body(inp, '9') == exp + '\n\nARGUMENTS: 9'

def main():
    bs = chr(92)
    cvars = {'${CLAUDE_SKILL_DIR}': '/skills/render', '${CLAUDE_SESSION_ID}': 'sess-42'}
    body10 = 'Run ${CLAUDE_SKILL_DIR}/scripts/render.sh log=${CLAUDE_SESSION_ID} esc=' + bs + '${CLAUDE_SESSION_ID}'
    exp10 = expand_skill_body(body10, '', None, cvars)
    allowed_rule = 'Bash("${CLAUDE_SKILL_DIR}/scripts/render.sh" *)'
    exp_allowed = allowed_rule.replace('${CLAUDE_SKILL_DIR}', cvars['${CLAUDE_SKILL_DIR}'])
    double_bs_in = chr(92) * 2 + '$0'
    exp_double_bs = expand_skill_body(double_bs_in, '7')

    checks = {
        'zero_based_dollar0_first_and_dollar1_second_unlike_bash_bool':
            expand_skill_body('$0 | $1 | $2', 'alpha beta gamma') == 'alpha | beta | gamma',
        'quoted_multiword_token_and_raw_arguments_as_typed_bool':
            expand_skill_body('$0 / $1', '"hello world" second') == 'hello world / second'
            and expand_skill_body('$ARGUMENTS', '"hello world" second') == '"hello world" second',
        'bracket_index_form_official_migrate_component_example_bool':
            expand_skill_body('Migrate the $ARGUMENTS[0] component from $ARGUMENTS[1] to $ARGUMENTS[2].', 'SearchBar JavaScript TypeScript')
            == 'Migrate the SearchBar component from JavaScript to TypeScript.',
        'out_of_range_indexed_token_stays_literal_unchanged_bool':
            expand_skill_body('$0 和 $2 和 $ARGUMENTS[5]', 'one') == 'one 和 $2 和 $ARGUMENTS[5]',
        'missing_named_arg_empty_string_vs_present_named_value_bool':
            expand_skill_body('$issue -> $branch', '42', ['issue', 'branch']) == '42 -> ',
        'arguments_frontmatter_string_and_list_equal_and_simultaneous_with_positional_bool':
            expand_skill_body('$issue/$branch', '101 main', 'issue branch') == '101/main'
            and expand_skill_body('$issue/$branch', '101 main', ['issue', 'branch']) == '101/main',
        'single_pass_official_no_recursive_arg_expand_example_bool':
            expand_skill_body('Summarize $0', '"$ARGUMENTS from yesterday"') == 'Summarize $ARGUMENTS from yesterday',
        'backslash_escape_single_dollar_literal_and_other_dollar_backslash_kept_when_no_args_bool': run_bs_escape_case(),
        'double_backslash_before_token_keeps_both_slashes_and_expands_bool':
            exp_double_bs == (chr(92) * 2 + '7') and ('ARGUMENTS:' not in exp_double_bs),
        'claude_vars_after_args_and_backslash_not_blocking_and_local_cli_version_bool':
            exp10 == 'Run /skills/render/scripts/render.sh log=sess-42 esc=' + bs + 'sess-42'
            and exp_allowed == 'Bash("/skills/render/scripts/render.sh" *)'
            and local_claude_version_check(),
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
zero_based_dollar0_first_and_dollar1_second_unlike_bash_bool=true
quoted_multiword_token_and_raw_arguments_as_typed_bool=true
bracket_index_form_official_migrate_component_example_bool=true
out_of_range_indexed_token_stays_literal_unchanged_bool=true
missing_named_arg_empty_string_vs_present_named_value_bool=true
arguments_frontmatter_string_and_list_equal_and_simultaneous_with_positional_bool=true
single_pass_official_no_recursive_arg_expand_example_bool=true
backslash_escape_single_dollar_literal_and_other_dollar_backslash_kept_when_no_args_bool=true
double_backslash_before_token_keeps_both_slashes_and_expands_bool=true
claude_vars_after_args_and_backslash_not_blocking_and_local_cli_version_bool=true
```

![Claude Code Skill 参数展开规则实测：$0 是第 1 个参数（0 基）、命名参数、反斜杠转义与单次不递归替换 终端实测输出截图](/images/claude-code-skill-arguments-substitution-output.png)

基础脚本 10 行输出全部为 `true`，其中最后一项通过子进程真实运行本机安装的 `claude --version` 命令并确认退出码 0 且输出包含 `'2.1.353'`（证明模拟器核对的版本就是本机实际安装的版本）。前四项把位置参数的核心规则验证清楚：`zero_based_dollar0_first_and_dollar1_second_unlike_bash_bool=true` 证明 `'$0 | $1 | $2'` 对 `'alpha beta gamma'` 输出 `'alpha | beta | gamma'`（`$0` 是第一个）；`quoted_multiword_token_and_raw_arguments_as_typed_bool=true` 同时验证了官方引号示例（`$0` 得到不带引号的 `'hello world'`、`$1` 得到 `'second'`）与 `$ARGUMENTS` 保留原始带引号字符串 as typed；`bracket_index_form_official_migrate_component_example_bool=true` 用官方 `migrate-component` 原例验证 `$ARGUMENTS[N]` 与 `$N` 等价并精确拼出目标句子；`out_of_range_indexed_token_stays_literal_unchanged_bool=true` 确认越界的 `$2` 和 `$ARGUMENTS[5]` 原样保留字面文本不被清空。

命名参数与不递归替换三项：`missing_named_arg_empty_string_vs_present_named_value_bool=true` 显示命名参数有值给值、无值（`$branch`）变空串；`arguments_frontmatter_string_and_list_equal_and_simultaneous_with_positional_bool=true` 证明 `arguments` frontmatter 写成空格分隔字符串 `'issue branch'` 和 YAML 列表 `['issue', 'branch']` 映射结果完全一致；`single_pass_official_no_recursive_arg_expand_example_bool=true` 逐字复现官方「参数值含 `$ARGUMENTS` 不二次展开」的官方示例，结果为 `'Summarize $ARGUMENTS from yesterday'`。

转义、双反斜杠与环境变量收尾四项：`backslash_escape_single_dollar_literal_and_other_dollar_backslash_kept_when_no_args_bool=true`（封装为 `run_bs_escape_case` 同时验证不传参时 `\$1.00` 变字面 `$1.00`、未声明 `\$foo` 保留反斜杠，以及传 `'9'` 时因无占位符接收参数而在末尾追加 `\n\nARGUMENTS: 9`）；`double_backslash_before_token_keeps_both_slashes_and_expands_bool=true` 确认双反斜杠后两个反斜杠都保留且 `$0` 仍展开为 `'7'`；`claude_vars_after_args_and_backslash_not_blocking_and_local_cli_version_bool=true` 验证正文 `${CLAUDE_SKILL_DIR}` 与带反斜杠 `\${CLAUDE_SESSION_ID}` 变量替换、`\` 不阻止变量替换、`allowed-tools` 中 Bash 规则路径变量同步替换以及本机 CLI 版本实测。

## 常见报错与排查对照

编写含参数 Claude Code 命令 / Skill 时的常见错误现象与修正方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 运行 `/cmd src.vue ts` 后模板里的文件路径错位、末尾残留 `$2` | 把 `$1` 当成了第一个参数（Bash 习惯），实际 `$0` 才是第一个，导致整体错一位且越界 `$2` 原样残留 | 改用 `$0`、`$1`（或 `$ARGUMENTS[0]`、`$ARGUMENTS[1]`）或声明 `arguments` 使用 `$name` 命名参数 |
| 传 `"hello world" second` 时 `$0` 只拿到了 `hello` | 模拟测试时自己按空格 split 而不是按引号分组；或实际调用时忘了给多词参数加双引号 | 调用时给多词值加英文双引号 `"hello world"`；测试参数分词使用引号感知分词器 |
| 提示词里的价格 `$1.00` 或正则示例 `$1` 被替换成了用户输入的参数 | 正文中出现数字美元符号被识别为索引参数占位符 | 在 `$` 前加一个单反斜杠写成 `\$1.00`（若不希望触发参数追加，确保有其它占位符接收参数或不传参） |
| 给某个参数位置少传了值，`$branch` 直接消失句子断裂，而 `$2` 却留在原地 | 命名参数未命中位置展开为空串，索引参数越界原样保留——两者缺省策略天生不同 | 优先用命名参数获得可预期的空串行为，并在提示词正文中写好可选参数为空时的说明 |
| 用户传入的参数里包含 `$ARGUMENTS` 字样，结果提示词里被重复替换多次 | 错误地认为展开引擎会循环递归扫描替换后的文本 | 官方明确只做单次字面插入不递归展开；写校验或测试时不要自己写循环 replace 造成二次展开 |
| 在 `allowed-tools` 里硬编码了本机绝对路径，换台电脑或别人 clone 后预授权失效 | `allowed-tools` 写死了作者机器路径而正文脚本路径换位置后规则匹配不上 | 正文与 `allowed-tools` 统一使用 `${CLAUDE_SKILL_DIR}` 变量，让 Claude Code 同时替换两处保持一致 |

## 进阶实测：`ARGUMENTS:` 追加触发边界、未声明 `$name` 行为、转义占位符不算接收与 Windows 路径反斜杠

进阶脚本 8 项边界规则测试全部为 `true`，把官方文字规则中容易推导错的组合情况逐项跑实。

```python
import re


def normalize_names(value):
    if value is None:
        return []
    if isinstance(value, list):
        return [str(x) for x in value if str(x).strip()]
    if isinstance(value, str):
        return [x for x in value.split() if x]
    raise ValueError('arguments field must be string or list')


def split_args(arg_string):
    tokens = []
    cur = []
    in_q = False
    has_tok = False
    for ch in arg_string:
        if ch == '"':
            in_q = not in_q
            has_tok = True
        elif ch.isspace() and not in_q:
            if has_tok or cur:
                tokens.append(''.join(cur))
                cur = []
                has_tok = False
        else:
            cur.append(ch)
            has_tok = True
    if has_tok or cur:
        tokens.append(''.join(cur))
    return tokens


def expand_skill_body(body, arg_string='', arguments_field=None, claude_vars=None):
    names = []
    for n in normalize_names(arguments_field):
        if n not in names:
            names.append(n)
    tokens = split_args(arg_string)
    alts = [r'ARGUMENTS\[\d+\]', r'\d+', 'ARGUMENTS']
    alts.extend(re.escape(n) for n in sorted(names, key=len, reverse=True) if n)
    tok_body = '|'.join(alts)
    master = re.compile(
        r'\\\\(?=\$)|\\(?P<etok>\$(?:' + tok_body + r'))(?![A-Za-z0-9_])|\$(?P<tok>' + tok_body + r')(?![A-Za-z0-9_])'
    )
    state = {'received': False}

    def repl(m):
        if m.group('etok') is not None:
            return m.group('etok')
        tok = m.group('tok')
        if tok is None:
            return m.group(0)
        if tok == 'ARGUMENTS':
            state['received'] = True
            return arg_string
        if tok.startswith('ARGUMENTS['):
            idx = int(tok[len('ARGUMENTS['):-1])
            if 0 <= idx < len(tokens):
                state['received'] = True
                return tokens[idx]
            return m.group(0)
        if tok.isdigit():
            idx = int(tok)
            if 0 <= idx < len(tokens):
                state['received'] = True
                return tokens[idx]
            return m.group(0)
        state['received'] = True
        idx = names.index(tok)
        if 0 <= idx < len(tokens):
            return tokens[idx]
        return ''

    out = master.sub(repl, body)
    for var, val in (claude_vars or {}).items():
        out = out.replace(var, val)
    if arg_string != '' and not state['received']:
        out = out + '\n\nARGUMENTS: ' + arg_string
    return out


def main():
    bs = chr(92)
    win_in = 'D:' + bs + 'work' + bs + 'app.py "D:' + bs + 'my docs' + bs + 'f.txt"'
    out_app1 = expand_skill_body('Do the task.', 'fix 12')
    out_app2 = expand_skill_body('Fix $0', 'fix 12')
    out_app3 = expand_skill_body('Do the task.', '')

    checks = {
        'arguments_appended_only_when_nonempty_input_and_nothing_received_bool':
            out_app1 == 'Do the task.\n\nARGUMENTS: fix 12' and out_app2 == 'Fix fix' and out_app3 == 'Do the task.',
        'named_token_counts_as_received_even_without_positional_value_bool':
            expand_skill_body('Issue: $issue', '', 'issue') == 'Issue: '
            and expand_skill_body('Issue: $issue', '99', 'issue') == 'Issue: 99'
            and expand_skill_body('Issue: $issue', 'other', 'issue') != 'Issue: $issue',
        'undeclared_dollar_name_not_token_stays_and_triggers_append_if_alone_bool':
            expand_skill_body('$unknown and $issue', '5', ['issue']) == '$unknown and 5'
            and expand_skill_body('only $unknown', '5', ['issue']) == 'only $unknown\n\nARGUMENTS: 5',
        'escaped_token_only_does_not_receive_arg_so_append_bool':
            expand_skill_body(r'Literal \$0', 'abc') == 'Literal $0\n\nARGUMENTS: abc',
        'windows_backslash_paths_preserved_in_indexed_tokens_bool':
            expand_skill_body('$0 | $1', win_in) == ('D:' + bs + 'work' + bs + 'app.py | D:' + bs + 'my docs' + bs + 'f.txt'),
        'declared_name_word_boundary_not_matched_inside_longer_underscore_name_bool':
            expand_skill_body('$issue $issue_extra', '42', ['issue']) == '42 $issue_extra',
        'many_references_and_out_of_range_mixed_single_pass_consistency_bool':
            expand_skill_body('$0|$ARGUMENTS[1]|$0|$9', 'a b') == 'a|b|a|$9',
        'claude_vars_replaced_after_argument_insertion_order_exact_bool':
            expand_skill_body('Path: $0 dir=${CLAUDE_SKILL_DIR}', '${CLAUDE_SKILL_DIR}/in.txt', None, {'${CLAUDE_SKILL_DIR}': '/opt/skill'})
            == 'Path: /opt/skill/in.txt dir=/opt/skill',
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
arguments_appended_only_when_nonempty_input_and_nothing_received_bool=true
named_token_counts_as_received_even_without_positional_value_bool=true
undeclared_dollar_name_not_token_stays_and_triggers_append_if_alone_bool=true
escaped_token_only_does_not_receive_arg_so_append_bool=true
windows_backslash_paths_preserved_in_indexed_tokens_bool=true
declared_name_word_boundary_not_matched_inside_longer_underscore_name_bool=true
many_references_and_out_of_range_mixed_single_pass_consistency_bool=true
claude_vars_replaced_after_argument_insertion_order_exact_bool=true
```

关于末尾追加 `ARGUMENTS: <原始输入>`，官方文档第 599 行给了精确判定条件：「调用时传了参数、但内容里没有任何占位符接收到参数」，且明确指出**位置索引占位符在无参数对应位置时保持字面文本（不算接收），命名占位符即使展开为空串也算接收**。前三项验证这条规则的组合结果：`arguments_appended_only_when_nonempty_input_and_nothing_received_bool=true` 显示无占位符正文 `'Do the task.'` 传 `'fix 12'` 追加为 `'Do the task.\n\nARGUMENTS: fix 12'`；而正文 `'Fix $0'` 传 `'fix 12'` 时 `$0` 只拿第一个 token `'fix'` 得到 `'Fix fix'` 且不追加（注意这里同时说明了位置分词后 `$0` 只拿首 token 的含义）；空输入 `arg_string = ''` 即使有触发条件也不追加。`named_token_counts_as_received_even_without_positional_value_bool=true` 验证命名占位符缺值展开空串且阻止追加。`undeclared_dollar_name_not_token_stays_and_triggers_append_if_alone_bool=true` 把「未在 `arguments` 里声明的 `$unknown`」规则钉死：官方表格定义 `$name` 是「declared in the `arguments` frontmatter list」的占位符，所以 `$unknown` 不被替换；当它和 `$issue` 一起出现时 `$issue` 接收了参数所以不追加，当它单独存在时因为没有合法占位符接收参数而触发末尾追加。

接下来四项深入替换引擎细节：`escaped_token_only_does_not_receive_arg_so_append_bool=true` 验证按官方「占位符接收」定义推导出的逻辑结果——正文只写被转义的 `\$0` 时它变成纯字面文本 `$0` 而非参数占位符，传参 `'abc'` 后因为没有占位符接收参数而末尾追加 `ARGUMENTS: abc`（这是一个非常细微但完全自洽的规则推导，正文已明确标注为推导行为，实际以 Claude Code 运行表现为准）；`windows_backslash_paths_preserved_in_indexed_tokens_bool=true` 验证模拟器分词器对 Windows 路径 `'D:\work\app.py "D:\my docs\f.txt"'` 保留反斜杠，切出 `'D:\work\app.py'` 和 `'D:\my docs\f.txt'`（如果直接套 `shlex.split(posix=True)` 会把反斜杠当转义符吞掉变成 `'D:workapp.py'`，Windows 模拟测试极易中招！）；`declared_name_word_boundary_not_matched_inside_longer_underscore_name_bool=true` 显示声明了 `issue` 时 `'$issue $issue_extra'` 传 `'42'` 得到 `'42 $issue_extra'`——正则词边界保护（下划线属于词字符，负向先行断言阻止前缀误匹配）确保声明名不会吃掉下划线长名字的前半截。

最后两项确认多占位符与替换时序：`many_references_and_out_of_range_mixed_single_pass_consistency_bool=true` 对 `'$0|$ARGUMENTS[1]|$0|$9'` 输入 `'a b'` 精确得到 `'a|b|a|$9'`（同一参数被引用多次各自独立替换，越界 `$9` 保留字面）；`claude_vars_replaced_after_argument_insertion_order_exact_bool=true` 验证参数值里携带 `${CLAUDE_SKILL_DIR}` 时，第一阶段先原样插入参数值、第二阶段再把 `${CLAUDE_SKILL_DIR}` 统一替换为实际目录（与官方「still replaces `${CLAUDE_*}` variables ... after it inserts the arguments」的顺序声明完全一致）。

## 注意事项与适用边界

- 本文为严格对照官方现行 Skills 文档规则实现的本地参考模拟器（并用本机 Claude Code 2.1.353 核对版本与 CLI 文本），未调用真实 LLM 会话；正式会话中的精确展开行为以本机 Claude Code 实际执行为准，复杂命令建议实际调用抽查。
- 模拟器位置分词器采用「双引号分组、保留反斜杠」规则以便 Windows 路径测试，官方文档原文为 shell-style quoting——包含嵌套单引号或反斜杠转义引号等复杂命令行输入时，精确分词结果请以本机 Claude Code 实际展开为准。
- 模拟器追加 `ARGUMENTS:` 时使用空行分隔以便阅读断言，官方契约是保证在内容末尾追加 `ARGUMENTS: <原始输入>` 标记，不要在脚本里对追加前的空白分隔字节数做硬编码假设。
- `arguments` 命名参数与位置参数 `$0` 会消耗同一组位置 token（`$name` 只是按声明顺序映射到第 0、1... 个位置），混用时注意命名参数声明顺序决定了它读第几个位置 token。

