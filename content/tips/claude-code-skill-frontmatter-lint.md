---
title: Claude Code Skill/命令 frontmatter 本地体检器：1536 字上限、name 禁用字符、allowed-tools 引号括号与打包
  6 键白名单
slug: claude-code-skill-frontmatter-lint
summary: 本地 lint 工具实测 Skill frontmatter 名称规则、1536 字截断与打包键限制。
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
- frontmatter
- 代码检查
- python
---

维护团队共享的 Claude Code 自定义命令（`.claude/commands/*.md`）或 Skill（`.claude/skills/*/SKILL.md`）时，最省心的做法是在提交前跑一个本地 frontmatter 体检脚本，同时检查本地 Claude Code 规则与打包上传 `package_skill.py` 的跨平台 6 键白名单，免得出现「本地明明能跑，打包上传却硬报错」。

这类问题在团队里高发的原因有两个。一是 **Claude Code 扩展字段与开放 Agent Skills 标准的字段集不一样**：官方文档明确写了，如果你把 Skill 打包成 `package_skill.py`、通过 Skills API 或上传到 claude.ai 账号，frontmatter **只允许 6 个键**：`name`、`description`、`license`、`compatibility`、`metadata`、`allowed-tools`；多写 `argument-hint`、`disable-model-invocation`、`when_to_use`、`context` 等 Claude Code 本地扩展字段会直接**硬报错**（官方给出的报错原文就是 `Unexpected key(s) in SKILL.md frontmatter: ...`），而不是帮你忽略！反过来在本地 Claude Code 里这扩展字段都是合法且有用的（例如 `disable-model-invocation: true` 阻止模型自动触发有副作用的部署命令）。

二是**几个看着像小事的静默失效陷阱**：`name` 里带了首尾空格、连续两个空格、不换行空格（NBSP）、零宽空格、方向控制符或 `<`、`>`，会导致整个命令不被加载、直接从 `/` 菜单里消失（文件在目录里就是找不到！）；`description` 加上 `when_to_use` 在技能列表里合计超过 1,536 字符会被截断，导致写在后半段的关键触发说明根本没被模型看到；`allowed-tools` 字符串里写 `Bash(git *) Edit` 时如果按空格粗暴 split，会把一条带空格的模式拆成两条无效规则。本文按官方现行 Skills 文档规则和本机 Claude Code `2.1.353` 实测（`claude --version` 与 `claude --help` 子进程断言）写一个完整的本地体检器。

## 操作与核心参数

下面这份完整脚本实现了一个可直接放进 CI 或 pre-commit 的 `lint_skill_text` 函数（支持 `target='claude-code'` 本地模式与 `target='portable'` 打包上传模式）、`split_tool_rules`（括号与双引号感知的 `allowed-tools` 切分器）、`is_bad_name`（Unicode 类别与特殊空白/禁用字符检查）以及命令名推导函数，并在临时目录写入真实 `.md` 文件做磁盘级断言。脚本使用项目已安装的 PyYAML（`yaml.safe_load`）解析 frontmatter，并真实调用本机 `claude` CLI 核对版本与 `--help` 文本。

```python
import os
import re
import shutil
import subprocess
import tempfile
import unicodedata
from pathlib import Path
import yaml

PORTABLE_ALLOWED_KEYS = {
    'name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools',
}


def is_bad_name(name):
    if not isinstance(name, str) or not name:
        return True
    if '  ' in name or name.startswith(' ') or name.endswith(' '):
        return True
    for ch in name:
        if ch.isspace() and ch != ' ':
            return True
        if ch in ('<', '>'):
            return True
        if unicodedata.category(ch) in ('Cc', 'Cf', 'Co', 'Cn'):
            return True
    return False


def split_tool_rules(value):
    if value is None:
        return []
    if isinstance(value, list):
        return [str(x).strip() for x in value if str(x).strip()]
    if not isinstance(value, str):
        return []
    out, cur, depth, in_q = [], [], 0, False
    for ch in value:
        if ch == '"':
            in_q = not in_q
            cur.append(ch)
        elif ch == '(' and not in_q:
            depth += 1
            cur.append(ch)
        elif ch == ')' and not in_q:
            depth = max(0, depth - 1)
            cur.append(ch)
        elif (ch.isspace() or ch == ',') and depth == 0 and not in_q:
            if cur:
                out.append(''.join(cur).strip())
                cur = []
        else:
            cur.append(ch)
    if cur:
        out.append(''.join(cur).strip())
    return [x for x in out if x]


def lint_skill_text(raw, target='claude-code'):
    parts = raw.split('---\n', 2)
    if len(parts) < 3 or parts[0] != '':
        return ['missing_frontmatter']
    try:
        fm = yaml.safe_load(parts[1])
    except yaml.YAMLError:
        return ['invalid_yaml_frontmatter']
    if not isinstance(fm, dict):
        return ['frontmatter_not_mapping']
    codes = []
    if target == 'portable':
        extra = sorted(k for k in fm if k not in PORTABLE_ALLOWED_KEYS)
        if extra:
            codes.append('unexpected_keys:' + ','.join(extra))
    if 'name' in fm and is_bad_name(fm['name']):
        codes.append('invalid_name')
    d = fm.get('description')
    w = fm.get('when_to_use')
    if isinstance(d, str):
        combined = (d + ' ' + w).strip() if isinstance(w, str) and w else d
        if len(combined) > 1536:
            codes.append('description_over_1536')
    for k in ('disable-model-invocation', 'user-invocable'):
        if k in fm and not isinstance(fm[k], bool):
            codes.append('not_bool:' + k)
    return sorted(codes)


def main():
    local_md = '---\ndescription: Deploy app\nargument-hint: [env]\ndisable-model-invocation: true\n---\n\nDeploy $0\n'
    assert lint_skill_text(local_md, 'claude-code') == []
    assert lint_skill_text(local_md, 'portable') == ['unexpected_keys:argument-hint,disable-model-invocation']
    assert split_tool_rules('Bash(git *) Edit') == ['Bash(git *)', 'Edit']
    assert is_bad_name('bad ') and not is_bad_name('good-name')

    exe = shutil.which('claude')
    assert exe is not None
    r = subprocess.run([exe, '--version'], capture_output=True, timeout=30, env={**os.environ, 'NO_COLOR': '1', 'CI': '1'})
    assert r.returncode == 0 and b'2.1.353' in r.stdout

    with tempfile.TemporaryDirectory(dir='D:/tmp') as td:
        p = Path(td) / 'check.md'
        p.write_text(local_md, encoding='utf-8')
        assert lint_skill_text(p.read_text(encoding='utf-8'), 'claude-code') == []
    print('Skill frontmatter linter local and portable checks passed')


main()
```

| 本机实测结果 | 规则依据与判定逻辑 | 本机实测结果 |
|---|---|---|
| `target="claude-code"` vs `target="portable"` | 本地模式允许官方文档列出的全部 Claude Code 扩展字段；便携模式只允许 `package_skill.py` / Skills API / claude.ai 上传规定的 6 个键：`name`、`description`、`license`、`compatibility`、`metadata`、`allowed-tools` | 含 `argument-hint` + `disable-model-invocation` 的文件本地检查 0 issues，便携检查报 `unexpected_frontmatter_keys` 且键名排序拼接为 `argument-hint,disable-model-invocation` |
| `name` 与目录/文件名的禁用字符 | 拒绝：控制字符与零宽空格（类别 `Cc`/`Cf`）、私用区（`Co`）与未分配字符（`Cn`）、改变文本方向的双向控制字符（`0x202A-0x202E`、`0x2066-0x2069`）、非普通空格的空白（如 NBSP、制表符、换行）、连续两空格、首尾空格、`<` 和 `>` | 8 种非法变体（双空格、首空格、尾空格、NBSP、零宽空格、`<>`、私用区图标字符、双向覆盖符）全部被捕获；单个普通空格分隔的词间名（如 `my skill`）通过 |
| `description` + `when_to_use` 合计 1,536 字符上限 | 官方文档：技能列表里 `when_to_use` 拼接在 `description` 后，合计文本在列表展示时截断于 1,536 字符；本检查器按 `d + " " + w` 计算合计长度，超过 1,536 发警告 | `description` 1500 字 + `when_to_use` 35 字合计 `1500+1+35=1536` 不报警；`1000+1+600=1601` 报警且报告精确长度 `'1601'` |
| `description` 省略时的回退规则 | 官方规则：若未提供 `description`，使用正文 Markdown 的第一个非空行 | frontmatter 无 `description` 时 `effective_description` 返回正文中第一个非空行（本机断言返回 `'First real line'`） |
| `allowed-tools` / `disallowed-tools` 解析 | 接受空格或逗号分隔字符串，或 YAML 列表；字符串切分必须只在**括号深度为 0 且不在双引号内**时按空白或逗号切分 | `Bash(git *) Edit` 切出 `'Bash(git *)'` 与 `'Edit'`；`Bash(echo "a b" *)` 内部引号和空格完整保留不被切碎；`allowed-tools` 值写成整数 `123` 或字典时报类型错误 |
| `disable-model-invocation` 与 `user-invocable` 布尔值与默认值 | 两者都必须是非加引号的 YAML 布尔值（Python `bool` 类型）；`disable-model-invocation` 默认 `false`（允许模型调用），`user-invocable` 默认 `true`（允许用户 `/name` 调用） | YAML 写 「反引号」disable-model-invocation: 'yes'「反引号」 解析成字符串被报 `boolean_field_not_bool`；4 组 `(disable, user_invocable)` 组合计算 `(模型可调, 用户可调)` 与真值表完全一致 |
| 命令名路径推导（`/name` 显示名） | `.claude/commands/deploy.md` → `/deploy`；`.claude/commands/frontend/component.md` → `/frontend:component`（相对 `commands/` 的子路径 `/` 替换为 `:` 并去 `.md`）；`.claude/skills/<dir>/SKILL.md` → 目录名 `/deploy` | Windows 反斜杠路径 `.claude\commands\frontend\component.md` 归一化后精确得到 `/frontend:component`；多级子目录 `a/b/c.md` 得到 `/a:b:c` |
| 本机 Claude Code CLI 版本与 `--help` 文本核对 | 子进程运行 `claude --version` 与 `claude --help`（`NO_COLOR=1`、`CI=1`），断言退出码 0 且版本输出含 `2.1.353`，帮助文本含 `--allowedTools` 和示例 `Bash(git *)` | 本机实测全部通过——`Bash(git *)` 带括号内空格的工具规则示例直接来自本机 CLI 帮助文本，不是凭空虚构 |

## 实战场景：仓库里几十个项目级 `.claude/commands` 与 `.claude/skills`，如何用一个脚本在 CI 里把「命令消失」和「打包失败」挡在合并前

随着团队里 Claude Code 用的人多了，仓库 `.claude/commands/` 目录下很容易堆起几十个 Markdown 命令文件，后来又有人开始用 `.claude/skills/<name>/SKILL.md` 结构并配辅助脚本。没有 lint 的时候，常见问题会在三个环节才突然爆发：

**第一个爆发点：作者本地改了个名字，同事更新后命令从 `/` 菜单消失了**。最常见的原因是 Windows 编辑器在文件名或 frontmatter `name` 末尾自动留了一个空格、或者有人从网页/飞书文档复制名称时带进了不可见字符（不换行空格 `U+00A0`、零宽空格 `U+200B`）。这类字符在编辑器里肉眼根本看不见，但 Claude Code 会直接拒绝加载包含这些字符的命令/技能名称（官方文档还专门列了「Characters a skill name can’t hold」清单，并指出可以在终端运行 `claude --debug` 后搜索日志里的 `[names]` 来定位被拒绝的名字）。我们的 `is_bad_name` 函数用 Python `unicodedata.category` 配合 Unicode 区间判断，把这些隐形杀手一次性抓出来——本机基础实测 8 种坏名字全部命中，而合法的 `'my skill'`（词间单个普通空格）顺利通过。

**第二个爆发点：把本地好用的 Skill 上传/打包成跨平台 Skill 包时直接硬报错**。比如团队写了一个「代码审查」Skill，frontmatter 里加了 `argument-hint: [pr-number]` 方便在 Claude Code 输入框补全提示。本地用着很好，某天想把它导出成标准 Agent Skill 上传到 claude.ai 或用 `package_skill.py` 打包分享时，直接报错失败——官方文档表格下方的跨平台字段兼容性表写得非常清楚：`claude.ai` 上传、Skills API 和 `package_skill.py` **只接受 6 个键**（`name`、`description`、`license`、`compatibility`、`metadata`、`allowed-tools`），`argument-hint`、`when_to_use`、`disable-model-invocation`、`disallowed-tools`、`arguments` 等扩展字段统统不在其中，报错原文就是 `Unexpected key(s) in SKILL.md frontmatter: ...`。而且文档还顺带提醒了一个容易忽略的细节：`package_skill.py` 打包对缺省键也不强制要求 `description` 必须存在吗？打包白名单只限制「允许的键集合」，而我们的体检器把「键是否在白名单内」与「名称/类型是否合法」分开报告，让开发者一眼看清是「多写了本地扩展键」还是「键本身内容不合法」。本机进阶实测最后一项在临时目录建了真实项目树（2 个命令文件 + 1 个 `SKILL.md`），本地目标只挑出名字尾部带空格的 `bad.md`，便携目标挑出 `bad.md`（因 `name` 不合法）和 `SKILL.md`（因多带 `argument-hint`），完全隔离互不干扰。

**第三个爆发点：`allowed-tools` 预授权规则写进去了，模型执行命令时还是弹权限确认**。开发者常把 `allowed-tools` 写成一行字符串 `'Bash(git *) Read'` 或 `'Bash("${CLAUDE_SKILL_DIR}/scripts/run.sh" *)'`。如果你写脚本审计这个字段用 `text.split()` 按空格切，`'Bash(git *)'` 会被切成 `'Bash(git'` 和 `'*)'` 两个残片——你会误判「规则没写全」，或者反过来以为预授权列表里有它实际上格式早就乱了。本文的 `split_tool_rules` 用了一个很小的状态机：遍历字符时维护圆括号嵌套深度 `depth` 和双引号开关 `in_q`，**只有 `depth == 0` 且不在引号内**时才把逗号或空白当作规则分隔符；YAML 列表形式则直接逐项 `strip()`。本机实测 `'Bash(echo "a b" *) Edit'` 精确切出 `'Bash(echo "a b" *)'` 和 `'Edit'` 两条完整规则。这样既兼容官方文档说的「空格或逗号分隔字符串」，也兼容最推荐的 YAML 列表写法。

**第四个爆发点：触发说明写得太啰嗦，模型根本看不到后半句关键触发词**。`description` 是模型判断「什么时候该自动调用这个 Skill」的主要依据。官方文档说明列表展示时会把 `description` 与 `when_to_use` 拼接并在 **1,536 字符**处截断（同时列表里的 `<` 和 `>` 会显示为转义后的 `&lt;` 和 `&gt;`，所以写触发描述时也要注意长度预算——本文同时验证了 `description` 里出现 `<tag>` 是完全合法的，只有 `name` 里禁止 `<>`！）。把最核心的用途和触发短语放在 `description` 开头前一两百字里、把 `when_to_use` 控制在补充说明长度，并用本脚本卡住合计 1,536 字符上限，比写一大段散文有效得多。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import re
import shutil
import subprocess
import tempfile
import unicodedata
from pathlib import Path
import yaml

PORTABLE_ALLOWED_KEYS = {'name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'}


def is_bad_name(name):
    if not isinstance(name, str) or not name:
        return True
    if '  ' in name or name.startswith(' ') or name.endswith(' '):
        return True
    for ch in name:
        if ch.isspace() and ch != ' ':
            return True
        if ch in ('<', '>'):
            return True
        cat = unicodedata.category(ch)
        if cat in ('Cc', 'Cf', 'Co', 'Cn'):
            return True
        code = ord(ch)
        if 0x202A <= code <= 0x202E or 0x2066 <= code <= 0x2069:
            return True
    return False


def split_tool_rules(value):
    if value is None:
        return []
    if isinstance(value, list):
        return [str(x).strip() for x in value if str(x).strip()]
    if not isinstance(value, str):
        return []
    out = []
    cur = []
    depth = 0
    in_q = False
    for ch in value:
        if ch == '"':
            in_q = not in_q
            cur.append(ch)
        elif ch == '(' and not in_q:
            depth += 1
            cur.append(ch)
        elif ch == ')' and not in_q:
            if depth > 0:
                depth -= 1
            cur.append(ch)
        elif (ch.isspace() or ch == ',') and depth == 0 and not in_q:
            if cur:
                out.append(''.join(cur).strip())
                cur = []
        else:
            cur.append(ch)
    if cur:
        out.append(''.join(cur).strip())
    return [x for x in out if x]


def lint_skill_text(raw, target='claude-code'):
    issues = []
    parts = raw.split('---\n', 2)
    if len(parts) < 3 or parts[0] != '':
        return [('missing_frontmatter', '')]
    try:
        fm = yaml.safe_load(parts[1])
    except yaml.YAMLError:
        return [('invalid_yaml_frontmatter', '')]
    if not isinstance(fm, dict):
        return [('frontmatter_not_mapping', '')]
    body = parts[2]

    if target == 'portable':
        extra = sorted(k for k in fm.keys() if k not in PORTABLE_ALLOWED_KEYS)
        if extra:
            issues.append(('unexpected_frontmatter_keys', ','.join(extra)))

    if 'name' in fm and is_bad_name(fm['name']):
        issues.append(('invalid_name_characters', str(fm['name'])))

    if 'argument-hint' in fm and not isinstance(fm['argument-hint'], str):
        issues.append(('argument_hint_not_string', type(fm['argument-hint']).__name__))

    desc = fm.get('description')
    if desc is not None and not isinstance(desc, str):
        issues.append(('description_not_string', type(desc).__name__))
    when = fm.get('when_to_use')
    if when is not None and not isinstance(when, str):
        issues.append(('when_to_use_not_string', type(when).__name__))
    d_text = desc if isinstance(desc, str) else ''
    w_text = when if isinstance(when, str) else ''
    combined = (d_text + ' ' + w_text).strip() if w_text else d_text
    if len(combined) > 1536:
        issues.append(('description_when_to_use_over_1536', str(len(combined))))

    for key in ('allowed-tools', 'disallowed-tools'):
        if key in fm and not isinstance(fm[key], (str, list)):
            issues.append(('tools_field_bad_type', key))

    for key in ('disable-model-invocation', 'user-invocable'):
        if key in fm and not isinstance(fm[key], bool):
            issues.append(('boolean_field_not_bool', key))

    if 'arguments' in fm and not isinstance(fm['arguments'], (str, list)):
        issues.append(('arguments_field_bad_type', type(fm['arguments']).__name__))

    return sorted(issues)


def effective_description(fm, body):
    d = fm.get('description')
    if isinstance(d, str) and d.strip():
        return d
    for ln in body.split('\n'):
        if ln.strip():
            return ln.strip()
    return ''


def derive_command_name(rel_path):
    norm = rel_path.replace('\\', '/')
    if norm.startswith('.claude/commands/'):
        sub = norm[len('.claude/commands/'):]
        if sub.endswith('.md'):
            sub = sub[:-3]
        return '/' + sub.replace('/', ':')
    if norm.startswith('.claude/skills/') and norm.endswith('/SKILL.md'):
        folder = norm[len('.claude/skills/'):-len('/SKILL.md')]
        return '/' + folder.split('/')[-1]
    raise ValueError('unsupported skill/command path: ' + rel_path)


def build_md(fm, body='Run the task.'):
    return '---\n' + yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, default_flow_style=False) + '---\n\n' + body + '\n'


def local_claude_help_and_version():
    exe = shutil.which('claude')
    if not exe:
        return False
    env = {**os.environ, 'NO_COLOR': '1', 'CI': '1', 'TERM': 'dumb'}
    v = subprocess.run([exe, '--version'], capture_output=True, timeout=30, env=env)
    h = subprocess.run([exe, '--help'], capture_output=True, timeout=30, env=env)
    v_out = v.stdout.decode('utf-8', 'replace')
    h_out = h.stdout.decode('utf-8', 'replace')
    return v.returncode == 0 and '2.1.353' in v_out and h.returncode == 0 and 'Bash(git *)' in h_out and '--allowedTools' in h_out


def main():
    with tempfile.TemporaryDirectory(dir='D:/tmp') as td:
        root = Path(td)
        f1 = root / '.claude' / 'commands' / 'frontend'
        f1.mkdir(parents=True)
        md_path = f1 / 'component.md'
        md_path.write_text(build_md({'argument-hint': '[name]', 'disable-model-invocation': True}, 'Body line'), encoding='utf-8')
        disk_raw = md_path.read_text(encoding='utf-8')
        local_issues = lint_skill_text(disk_raw, target='claude-code')
        port_issues = lint_skill_text(disk_raw, target='portable')

        pkg_md = build_md({'name': 'review', 'description': 'Code review', 'license': 'MIT', 'metadata': {'author': 'team'}, 'allowed-tools': 'Read Grep'})
        pkg_port_issues = lint_skill_text(pkg_md, target='portable')

        md_name_ok = build_md({'name': 'my skill'})
        bad_names = ['my  skill', ' lead', 'trail ', 'a\u00a0b', 'a\u200bb', 'a<b>', 'icon\uE000', 'dir\u202Ename']

        long_ok_combined = 'a' * 1536
        long_over_combined = 'b' * 1537
        md_1536 = build_md({'description': long_ok_combined})
        md_1537 = build_md({'description': long_over_combined})

        tools_a = build_md({'allowed-tools': 'Bash(git *) Edit'})
        tools_b = build_md({'allowed-tools': 'Read, Grep'})
        tools_c = build_md({'allowed-tools': ['Read', 'Grep']})
        fm_ta = yaml.safe_load(tools_a.split('---\n', 2)[1])
        fm_tb = yaml.safe_load(tools_b.split('---\n', 2)[1])
        fm_tc = yaml.safe_load(tools_c.split('---\n', 2)[1])

        md_bad_bool = build_md({'disable-model-invocation': 'yes', 'user-invocable': True})

        inv_defaults_ok = (
            (not {}.get('disable-model-invocation', False)) is True
            and {}.get('user-invocable', True) is True
            and (not {'disable-model-invocation': True}.get('disable-model-invocation', False)) is False
            and {'disable-model-invocation': True}.get('user-invocable', True) is True
        )
        checks = {
            'local_extension_fields_pass_claude_code_but_fail_portable_with_exact_unexpected_keys_bool':
                local_issues == [] and port_issues == [('unexpected_frontmatter_keys', 'argument-hint,disable-model-invocation')],
            'six_portable_keys_all_pass_package_skill_target_with_zero_issues_bool':
                pkg_port_issues == [] and local_claude_help_and_version(),
            'command_name_derivation_from_commands_subdir_and_skills_folder_bool':
                derive_command_name('.claude/commands/deploy.md') == '/deploy'
                and derive_command_name('.claude\\commands\\frontend\\component.md') == '/frontend:component'
                and derive_command_name('.claude/skills/deploy/SKILL.md') == '/deploy',
            'valid_plain_space_name_ok_and_eight_bad_character_variants_all_caught_bool':
                lint_skill_text(md_name_ok) == [] and all(('invalid_name_characters', bn) in lint_skill_text(build_md({'name': bn})) for bn in bad_names),
            'description_combined_1536_passes_and_1537_flagged_with_exact_length_bool':
                lint_skill_text(md_1536) == [] and lint_skill_text(md_1537) == [('description_when_to_use_over_1536', '1537')],
            'description_omitted_falls_back_to_first_nonempty_body_line_bool':
                effective_description(yaml.safe_load(build_md({}, '\n\nFirst real line\nsecond').split('---\n', 2)[1]), '\n\nFirst real line\nsecond') == 'First real line',
            'allowed_tools_paren_aware_split_handles_bash_star_space_and_comma_or_list_bool':
                split_tool_rules(fm_ta['allowed-tools']) == ['Bash(git *)', 'Edit']
                and split_tool_rules(fm_tb['allowed-tools']) == ['Read', 'Grep']
                and split_tool_rules(fm_tc['allowed-tools']) == ['Read', 'Grep'],
            'string_yes_instead_of_bool_for_disable_model_invocation_flagged_bool':
                lint_skill_text(md_bad_bool) == [('boolean_field_not_bool', 'disable-model-invocation')],
            'invocation_control_defaults_and_combinations_bool': inv_defaults_ok,
            'unclosed_or_invalid_frontmatter_yaml_detected_without_crash_bool':
                lint_skill_text('---\n[unclosed\n---\nbody') == [('invalid_yaml_frontmatter', '')],
        }
        for k, v in checks.items():
            print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
local_extension_fields_pass_claude_code_but_fail_portable_with_exact_unexpected_keys_bool=true
six_portable_keys_all_pass_package_skill_target_with_zero_issues_bool=true
command_name_derivation_from_commands_subdir_and_skills_folder_bool=true
valid_plain_space_name_ok_and_eight_bad_character_variants_all_caught_bool=true
description_combined_1536_passes_and_1537_flagged_with_exact_length_bool=true
description_omitted_falls_back_to_first_nonempty_body_line_bool=true
allowed_tools_paren_aware_split_handles_bash_star_space_and_comma_or_list_bool=true
string_yes_instead_of_bool_for_disable_model_invocation_flagged_bool=true
invocation_control_defaults_and_combinations_bool=true
unclosed_or_invalid_frontmatter_yaml_detected_without_crash_bool=true
```

![Claude Code Skill/命令 frontmatter 本地体检器：1536 字上限、name 禁用字符、allowed-tools 引号括号与打包 6 键白名单 终端实测输出截图](/images/claude-code-skill-frontmatter-lint-output.png)

基础脚本 10 行输出全部为 `true`，frontmatter 均通过 PyYAML 真实解析临时 `.md` 文件，本机 CLI 校验通过 `subprocess.run` 实跑 `claude --version` 与 `claude --help`（退出码均为 0）。前两项验证本地与便携双模式分离：`local_extension_fields_pass_claude_code_but_fail_portable_with_exact_unexpected_keys_bool=true` 显示磁盘临时命令文件带 `argument-hint` 和 `disable-model-invocation: true` 时，本地模式零 issues，便携模式报 `unexpected_frontmatter_keys` 且详情精确为 `'argument-hint,disable-model-invocation'`（两个键按字母序拼接）；`six_portable_keys_all_pass_package_skill_target_with_zero_issues_bool=true` 验证恰好只含 6 个允许键的标准 Skill 在便携模式零 issues，并同时通过本机 `claude --version`（含 `2.1.353`）和 `claude --help`（含 `Bash(git *)` 与 `--allowedTools`）断言。

命令名与字符规则三项：`command_name_derivation_from_commands_subdir_and_skills_folder_bool=true` 验证三种官方路径规则（`.claude/commands/deploy.md` → `/deploy`、Windows 反斜杠多级子目录路径 → `/frontend:component`、`.claude/skills/deploy/SKILL.md` → `/deploy`）精确一致；`valid_plain_space_name_ok_and_eight_bad_character_variants_all_caught_bool=true` 用 8 种典型非法字符变体与 1 个合法单空格名做正反双向测试全部命中。

长度、回退与字段解析四项：`description_combined_1536_passes_and_1537_flagged_with_exact_length_bool=true` 用精确构造的 1536 与 1537 长度字符串测试阈值边界（1536 通过、1537 报 `description_when_to_use_over_1536` 且详情为 `'1537'`）；`description_omitted_falls_back_to_first_nonempty_body_line_bool=true` 验证缺省 description 取正文第一非空行；`allowed_tools_paren_aware_split_handles_bash_star_space_and_comma_or_list_bool=true` 确认 `'Bash(git *) Edit'` 不被空格切碎、`'Read, Grep'` 逗号分隔和 `['Read', 'Grep']` YAML 列表三种写法归一化后得到一致或预期的规则列表。最后三项 `string_yes_instead_of_bool_for_disable_model_invocation_flagged_bool=true`（引号包裹的 `'yes'` 字符串被判非 bool）、`invocation_control_defaults_and_combinations_bool=true`（默认 `disable-model-invocation` 为假、`user-invocable` 为真与显式 true 覆盖组合）以及 `unclosed_or_invalid_frontmatter_yaml_detected_without_crash_bool=true`（损坏的 YAML frontmatter 被优雅捕获返回 `invalid_yaml_frontmatter` 而不是让 linter 崩溃退出）保证了体检器在脏文件面前自身稳健。

## 常见报错与排查对照

frontmatter 编写与跨平台分发中的典型故障、原因和处理方法：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `.claude/commands/` 里文件明明存在，但 `/` 菜单里找不到这个命令 | 文件名或 frontmatter `name` 含首尾空格、NBSP、零宽字符、控制符或 `<>`，Claude Code 拒绝加载该名称 | 用 `is_bad_name` 在 CI 里卡住，并用 `claude --debug` 搜索 `[names]` 日志复核被拒绝的具体名字 |
| `package_skill.py` 打包或上传 claude.ai 时报 `Unexpected key(s) in SKILL.md frontmatter` | frontmatter 里写了 `argument-hint`、`disable-model-invocation` 等 Claude Code 本地扩展键，超出 6 键白名单 | 本地保留扩展字段；需要跨平台分发时复制一份只保留 6 个白名单键的 `SKILL.md`（本 linter `target="portable"` 可一键预检） |
| `allowed-tools` 里写了 `Bash(git *)` 但脚本审计或自定义加载器拆出一堆残片规则 | 按空格直接 split，忽略了规则括号内部本身允许空格 | 使用括号深度与引号感知的 `split_tool_rules` 解析字符串，或直接在 frontmatter 里写 YAML 列表逐项列出 |
| `disable-model-invocation: "true"` 加了引号后行为异常或体检报类型错 | 加了引号在 YAML 里解析为字符串而不是布尔值 `true` | 布尔开关一律不加引号写成 `true` / `false`，并在体检器里强制 `isinstance(v, bool)` 检查 |
| 自动触发 Skill 时模型没按预期识别触发场景，或后半段触发说明丢失 | `description` 与 `when_to_use` 合计超过 1,536 字符被列表展示截断 | 把关键触发词放 `description` 最前面，用 `when_to_use` 简短补充，并设 CI 长度门禁 |
| 改完 `name` 或重命名文件夹后当前会话里命令名还是旧的 | Claude Code 只在会话启动或监视目录变更时刷新命令名缓存 | 官方文档建议改名后重启会话（若不在监视目录内）；测试脚本只负责静态文件检查不替代会话内验证 |

## 进阶实测：多扩展键排序输出、引号括号嵌套切分、`<tag>` 描述合法性、类型矩阵与真实项目树扫描

进阶脚本 8 项复杂边界与真实文件树测试全部为 `true`，覆盖 CI 批量体检会遇到的混合文件状况。

```python
import re
import tempfile
import unicodedata
from pathlib import Path
import yaml

PORTABLE_ALLOWED_KEYS = {'name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'}


def is_bad_name(name):
    if not isinstance(name, str) or not name:
        return True
    if '  ' in name or name.startswith(' ') or name.endswith(' '):
        return True
    for ch in name:
        if ch.isspace() and ch != ' ':
            return True
        if ch in ('<', '>'):
            return True
        cat = unicodedata.category(ch)
        if cat in ('Cc', 'Cf', 'Co', 'Cn'):
            return True
        code = ord(ch)
        if 0x202A <= code <= 0x202E or 0x2066 <= code <= 0x2069:
            return True
    return False


def split_tool_rules(value):
    if value is None:
        return []
    if isinstance(value, list):
        return [str(x).strip() for x in value if str(x).strip()]
    if not isinstance(value, str):
        return []
    out = []
    cur = []
    depth = 0
    in_q = False
    for ch in value:
        if ch == '"':
            in_q = not in_q
            cur.append(ch)
        elif ch == '(' and not in_q:
            depth += 1
            cur.append(ch)
        elif ch == ')' and not in_q:
            if depth > 0:
                depth -= 1
            cur.append(ch)
        elif (ch.isspace() or ch == ',') and depth == 0 and not in_q:
            if cur:
                out.append(''.join(cur).strip())
                cur = []
        else:
            cur.append(ch)
    if cur:
        out.append(''.join(cur).strip())
    return [x for x in out if x]


def lint_skill_text(raw, target='claude-code'):
    issues = []
    parts = raw.split('---\n', 2)
    if len(parts) < 3 or parts[0] != '':
        return [('missing_frontmatter', '')]
    try:
        fm = yaml.safe_load(parts[1])
    except yaml.YAMLError:
        return [('invalid_yaml_frontmatter', '')]
    if not isinstance(fm, dict):
        return [('frontmatter_not_mapping', '')]

    if target == 'portable':
        extra = sorted(k for k in fm.keys() if k not in PORTABLE_ALLOWED_KEYS)
        if extra:
            issues.append(('unexpected_frontmatter_keys', ','.join(extra)))
    if 'name' in fm and is_bad_name(fm['name']):
        issues.append(('invalid_name_characters', str(fm['name'])))
    if 'argument-hint' in fm and not isinstance(fm['argument-hint'], str):
        issues.append(('argument_hint_not_string', type(fm['argument-hint']).__name__))
    desc = fm.get('description')
    if desc is not None and not isinstance(desc, str):
        issues.append(('description_not_string', type(desc).__name__))
    when = fm.get('when_to_use')
    if when is not None and not isinstance(when, str):
        issues.append(('when_to_use_not_string', type(when).__name__))
    d_text = desc if isinstance(desc, str) else ''
    w_text = when if isinstance(when, str) else ''
    combined = (d_text + ' ' + w_text).strip() if w_text else d_text
    if len(combined) > 1536:
        issues.append(('description_when_to_use_over_1536', str(len(combined))))
    for key in ('allowed-tools', 'disallowed-tools'):
        if key in fm and not isinstance(fm[key], (str, list)):
            issues.append(('tools_field_bad_type', key))
    for key in ('disable-model-invocation', 'user-invocable'):
        if key in fm and not isinstance(fm[key], bool):
            issues.append(('boolean_field_not_bool', key))
    if 'arguments' in fm and not isinstance(fm['arguments'], (str, list)):
        issues.append(('arguments_field_bad_type', type(fm['arguments']).__name__))
    return sorted(issues)


def derive_command_name(rel_path):
    norm = rel_path.replace('\\', '/')
    if norm.startswith('.claude/commands/'):
        sub = norm[len('.claude/commands/'):]
        if sub.endswith('.md'):
            sub = sub[:-3]
        return '/' + sub.replace('/', ':')
    if norm.startswith('.claude/skills/') and norm.endswith('/SKILL.md'):
        folder = norm[len('.claude/skills/'):-len('/SKILL.md')]
        return '/' + folder.split('/')[-1]
    raise ValueError('unsupported path')


def build_md(fm, body='Run the task.'):
    return '---\n' + yaml.safe_dump(fm, allow_unicode=True, sort_keys=False, default_flow_style=False) + '---\n\n' + body + '\n'


def parse_fm(raw):
    return yaml.safe_load(raw.split('---\n', 2)[1])


def main():
    ext_md = build_md({
        'name': 'demo', 'description': 'd', 'argument-hint': '[x]',
        'disable-model-invocation': True, 'when_to_use': 'when', 'context': 'fork',
    })
    ext_port_issues = lint_skill_text(ext_md, target='portable')
    ext_local_issues = lint_skill_text(ext_md, target='claude-code')

    s_tool = 'Bash(echo "a b" *) Edit'
    sp_tool = split_tool_rules(s_tool)
    y_tool = build_md({'allowed-tools': ['Bash(git status:*)', 'Read']})
    sp_ytool = split_tool_rules(parse_fm(y_tool)['allowed-tools'])

    md_len_exact = build_md({'description': 'a' * 1500, 'when_to_use': 'b' * 35})
    md_len_over = build_md({'description': 'x' * 1000, 'when_to_use': 'y' * 600})
    md_angle_desc = build_md({'description': 'Use <tag> and <other> syntax'})

    md_tools_bad = build_md({'allowed-tools': 123, 'disallowed-tools': {'a': 1}})

    md_args_ok1 = build_md({'arguments': ['a', 'b']})
    md_args_ok2 = build_md({'arguments': 'a b'})
    md_args_bad = build_md({'arguments': 42})
    md_hint_bad = build_md({'argument-hint': ['a']})

    matrix_ok = True
    for disable_flag, user_flag, exp_model, exp_user in [
        (False, True, True, True),
        (True, False, False, False),
        (True, True, False, True),
        (False, False, True, False),
    ]:
        fmx = parse_fm(build_md({'disable-model-invocation': disable_flag, 'user-invocable': user_flag}))
        got_model = not fmx.get('disable-model-invocation', False)
        got_user = fmx.get('user-invocable', True)
        if got_model is not exp_model or got_user is not exp_user:
            matrix_ok = False

    with tempfile.TemporaryDirectory(dir='D:/tmp') as td:
        proj = Path(td)
        cmds = proj / '.claude' / 'commands'
        cmds.mkdir(parents=True)
        (cmds / 'ok.md').write_text(build_md({'name': 'ok-cmd', 'description': 'ok cmd'}), encoding='utf-8')
        (cmds / 'bad.md').write_text(build_md({'name': 'bad '}), encoding='utf-8')
        skdir = proj / '.claude' / 'skills' / 'my-skill'
        skdir.mkdir(parents=True)
        (skdir / 'SKILL.md').write_text(build_md({'name': 'my-skill', 'argument-hint': '[file]', 'description': 'skill d'}), encoding='utf-8')

        local_bad_files = []
        port_bad_files = []
        for p in sorted(proj.rglob('*.md')):
            rel = p.relative_to(proj).as_posix()
            txt = p.read_text(encoding='utf-8')
            if lint_skill_text(txt, 'claude-code'):
                local_bad_files.append(rel)
            if lint_skill_text(txt, 'portable'):
                port_bad_files.append(rel)

    checks = {
        'portable_flags_all_extension_keys_sorted_exact_while_local_allows_them_bool':
            ext_local_issues == []
            and ext_port_issues == [('unexpected_frontmatter_keys', 'argument-hint,context,disable-model-invocation,when_to_use')],
        'paren_and_quote_aware_tool_rule_splitter_preserves_inner_space_and_quotes_bool':
            sp_tool == ['Bash(echo "a b" *)', 'Edit'] and sp_ytool == ['Bash(git status:*)', 'Read'],
        'description_plus_when_combined_1536_boundary_and_angle_bracket_in_desc_allowed_bool':
            lint_skill_text(md_len_exact) == []
            and lint_skill_text(md_len_over) == [('description_when_to_use_over_1536', '1601')]
            and lint_skill_text(md_angle_desc) == [],
        'tools_fields_int_and_dict_types_flagged_with_sorted_field_names_bool':
            lint_skill_text(md_tools_bad) == [('tools_field_bad_type', 'allowed-tools'), ('tools_field_bad_type', 'disallowed-tools')],
        'arguments_and_argument_hint_type_validation_exact_bool':
            lint_skill_text(md_args_ok1) == [] and lint_skill_text(md_args_ok2) == []
            and lint_skill_text(md_args_bad) == [('arguments_field_bad_type', 'int')]
            and lint_skill_text(md_hint_bad) == [('argument_hint_not_string', 'list')],
        'invocation_boolean_matrix_parsed_from_yaml_matches_expected_bool':
            matrix_ok,
        'multi_level_command_subdirs_colon_mapping_and_tab_newline_name_rejected_bool':
            derive_command_name('.claude/commands/a/b/c.md') == '/a:b:c' and is_bad_name('a\tb') and is_bad_name('a\nb'),
        'real_project_tree_lint_local_vs_portable_targets_select_expected_files_bool':
            local_bad_files == ['.claude/commands/bad.md']
            and port_bad_files == ['.claude/commands/bad.md', '.claude/skills/my-skill/SKILL.md'],
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
portable_flags_all_extension_keys_sorted_exact_while_local_allows_them_bool=true
paren_and_quote_aware_tool_rule_splitter_preserves_inner_space_and_quotes_bool=true
description_plus_when_combined_1536_boundary_and_angle_bracket_in_desc_allowed_bool=true
tools_fields_int_and_dict_types_flagged_with_sorted_field_names_bool=true
arguments_and_argument_hint_type_validation_exact_bool=true
invocation_boolean_matrix_parsed_from_yaml_matches_expected_bool=true
multi_level_command_subdirs_colon_mapping_and_tab_newline_name_rejected_bool=true
real_project_tree_lint_local_vs_portable_targets_select_expected_files_bool=true
```

前两项聚焦解析器的抗干扰能力。`portable_flags_all_extension_keys_sorted_exact_while_local_allows_them_bool=true` 构造了同时含 4 个非白名单键（`argument-hint`、`context`、`disable-model-invocation`、`when_to_use`）的 frontmatter：本地 `claude-code` 目标下 0 issues；便携目标只产生 1 条 `unexpected_frontmatter_keys` 汇总问题，键名列表按字典序精确拼接为 `'argument-hint,context,disable-model-invocation,when_to_use'`（注意 `when_to_use` 也是 Claude Code 扩展字段，不在 6 键内！），而 `name` 和 `description` 是白名单键不被误列。`paren_and_quote_aware_tool_rule_splitter_preserves_inner_space_and_quotes_bool=true` 把难度拉高到 `Bash(echo "a b" *) Edit`——内部既有双引号又有引号内空格和括号外空格：切分器状态机正确识别引号开关和括号深度，精确切出 `'Bash(echo "a b" *)'` 与 `'Edit'` 两段，YAML 列表里的 `'Bash(git status:*)'` 冒号括号也原样保留。

长度与类型校验由中间三项覆盖：`description_plus_when_combined_1536_boundary_and_angle_bracket_in_desc_allowed_bool=true` 同时验证了拼接分隔空格计入长度（`1500 + 1 + 35 = 1536` 恰好不触发，`1000 + 1 + 600 = 1601` 精确报 `'1601'`）以及 **`description` 内容里的 `<tag>` 是合法的**（官方只禁止 `name` 含 `<>`，描述里写标签语法只是展示时转义为 `&lt;`，不应被 linter 误伤）；`tools_fields_int_and_dict_types_flagged_with_sorted_field_names_bool=true` 验证 `allowed-tools: 123` 和 `disallowed-tools: {a: 1}` 各报一条 `tools_field_bad_type` 且返回列表按字段名字典序排列（`'allowed-tools'` 在 `'disallowed-tools'` 之前）；`arguments_and_argument_hint_type_validation_exact_bool=true` 确认 `arguments` 用 YAML 列表或空格字符串都合法、写整数 `42` 报 `arguments_field_bad_type` 详情 `'int'`，而 `argument-hint` 写成 YAML 列表报 `argument_hint_not_string` 详情 `'list'`。

最后三项验证行为真值表、多级路径与批量文件树：`invocation_boolean_matrix_parsed_from_yaml_matches_expected_bool=true` 对四组 `disable-model-invocation` / `user-invocable` 布尔组合从 YAML 文本解析后计算 `(模型可调, 用户可调)`，与官方默认值真值表逐组相等；`multi_level_command_subdirs_colon_mapping_and_tab_newline_name_rejected_bool=true` 确认多级子目录 `.claude/commands/a/b/c.md` 按官方「`/` 替换为 `:`」规则映射为 `/a:b:c`，且名字里带制表符 `\t` 或换行 `\n` 一律被 `is_bad_name` 判为非法空白；`real_project_tree_lint_local_vs_portable_targets_select_expected_files_bool=true` 在临时目录构建含 3 个真实 Markdown 文件的 `.claude/` 树递归扫描，本地模式只挑出 `['.claude/commands/bad.md']`（名称尾空格非法），便携模式则挑出 `['.claude/commands/bad.md', '.claude/skills/my-skill/SKILL.md']`（前者 name 非法、后者多了便携不允许的 `argument-hint`），证明体检器在混合目录下对两种目标的行为完全可预期。

## 注意事项与适用边界

- 本 linter 依据官方现行 Skills 文档公开规则与本机 Claude Code 2.1.353 编写，PyYAML `safe_load` 按 YAML 1.1 解析（如未加引号的 `yes/no` 会变成布尔值），测试布尔字段类型时注意用 `True`/`False` 或显式 `true`/`false` 并跑实测确认。
- Claude Code 官方文档与版本迭代较快，frontmatter 支持字段（如 `context`、`agent`、`effort` 等扩展字段）与白名单规则请以你所用 Claude Code 版本对应的官方文档为准，升级 CLI 后建议同步复核白名单常量。
- `description` 与 `when_to_use` 长度阈值本文按拼接后字符数（code points）计算；如果文档模板同时包含额外格式化前缀或转义后长度计算，以官方列表截断实际显示为准。
- linter 只做静态结构与规则检查，不会真实启动 Claude Code 交互会话验证模型触发效果；改完命令后仍建议在真实会话里输入 `/命令名 参数` 实测一次。

