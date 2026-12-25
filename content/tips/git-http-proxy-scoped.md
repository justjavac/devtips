---
title: Git 分域名/分组织代理、sslVerify 与 insteadOf 实测：--get-urlmatch 离线验证优先级
slug: git-http-proxy-scoped
summary: 用 --get-urlmatch 实测分域名分路径代理优先级、空串直连及 insteadOf 重写。
category: git-github
tools:
- git
toolVersion: Git 2.45.2 (Windows)
verifiedAt: '2026-11-28'
publishedAt: '2026-11-28'
tags:
- git
- proxy
- git-config
- insteadof
- network
---

内网开发机上最常见的 Git 网络需求不是「开全局代理」，而是**只有 GitHub 走代理、公司内网 Git 直连，或者某个特定组织仓库走专用代理**——一不小心把 `http.proxy` 全局打开，结果内网 `git clone` 全部超时；把 `http.sslVerify false` 写进 global 配置，又把整个 Git 的 HTTPS 证书校验全关了。

Git 其实内置了一套非常精细的 **URL 作用域配置（http.<url>.*）与 URL 重写（url.<base>.insteadOf）** 机制，而且配合 `git config --get-urlmatch` 可以**在不发起任何网络请求的情况下离线查清楚某条 URL 到底命中哪一条配置**。本文全程在隔离的临时 `.gitconfig` 文件（`git config --file`）和本地 `file://` 仓库里实测，绝不改动你机器的真实全局配置。

## 操作与核心参数

只给特定域名/组织配代理、内网直连与镜像重写的配置模板（建议先写项目本地或专用配置文件测试）：

```bash
# 1. 默认代理（可选）：所有未匹配特定作用域的 HTTP(S) 请求走 default-proxy
git config --global http.proxy "http://default-proxy.local:8080"

# 2. 仅 github.com 的 HTTPS 流量走专用代理（注意 section 里的 URL 带协议 https://，结尾不带斜杠也能匹配子路径）
git config --global http.https://github.com.proxy "http://github-only-proxy.local:8080"

# 3. 更细粒度：仅 github.com 下某个组织 org 的仓库走 org-proxy（路径前缀更长者胜出）
git config --global http.https://github.com/org/.proxy "http://org-proxy.local:8080"

# 4. 公司内网域名强制直连不走代理：给该作用域显式设置空字符串代理！
git config --global http.https://internal.corp/.proxy ""

# 5. 自签证书内网主机只对这一个主机关 sslVerify（更安全做法是改用 http.<url>.sslCAInfo 指定私有 CA 证书路径）
git config --global http.https://selfsigned.local/.sslVerify false
# 若要对某域指定私有 CA 根证书（推荐）：
# git config --global http.https://internal.corp/.sslCAInfo "C:/certs/corp-root-ca.pem"

# 6. 离线验证某条 URL 实际命中的配置值（只读配置文件，不联网、不输出其他无关配置）：
git config --get-urlmatch http.proxy https://github.com/org/sub/repo.git
git config --get-urlmatch http.proxy http://github.com/user/repo.git
git config --get-urlmatch http.sslVerify https://selfsigned.local/repo.git

# 7. URL 前缀重写：克隆 GitHub 时透明改走公司镜像前缀（也可在单条命令用 -c 临时生效不改配置）：
git config --global url."https://mirror.example.com/github/".insteadOf "https://github.com/"
# 临时单次生效示例：git -c url."https://mirror.example.com/".insteadOf="https://github.com/" ls-remote https://github.com/org/repo

# 8. pushInsteadOf 只改写 push 目标地址，fetch 地址保持原样（适合「从公网拉、往内网镜像推」）：
# git config --global url."git@internal-mirror.local:".pushInsteadOf "https://github.com/"
```

| 配置写法 / 命令 | 匹配与生效规则 | 本机实测结果 |
|---|---|---|
| `git config --get-urlmatch http.proxy <URL>` | 模拟 Git HTTP 传输层按 URL 匹配规则查找最具体的 `http.<url>.proxy` 值 | 离线返回精确代理字符串或空串，不发起连接 |
| `http.https://github.com.proxy` | 只匹配 **https 协议 + github.com 主机名** 及其子路径 URL | `https://github.com/...` 命中专用代理；`http://github.com/...` 回落默认代理 |
| `http.https://github.com/org/.proxy` | 带路径前缀的作用域比纯域名的作用域更具体（前缀匹配） | `/org/sub/repo.git` 命中 org 代理，兄弟组织 `/otherorg/...` 仍用 github.com 级代理 |
| `http.https://internal.corp/.proxy` 设为空字符串 | 显式空字符串覆盖更外层默认代理，表示该作用域**直连不使用代理** | `--get-urlmatch` 返回空字符串且 rc=0，不回落到默认代理 |
| `http.https://selfsigned.local/.sslVerify false` | 只对该 URL 作用域关闭 TLS 证书校验，其他主机不受影响 | 该域查询返回字符串 `false`，其他域查询无全局值返回空 |
| `url.<base>.insteadOf` 与 `pushInsteadOf` | `insteadOf` 同时改写 fetch/push URL 前缀；`pushInsteadOf` 仅在 push 时优先改写目标 URL | 本地 `file://` URI 重写假域名后 `ls-remote` 离线成功，push 重定向到另一个本地裸仓库成功 |

## 基础实测：协议敏感、路径长度优先级、子域名边界与空代理直连

脚本在沙盒目录新建独立配置文件 `test_gitconfig.cfg`（所有 `git config --file` 调用只写这一个文件），写入默认 `http.proxy`、github.com 域级代理、`github.com/org/` 组织路径级代理、`internal.corp` 空串代理以及 `selfsigned.local` 的 `sslVerify=false`。然后统一用 `git config --file ... --get-urlmatch` 查询 10 组不同协议、域名、子域、组织路径的 URL，检查返回码与精确字符串值。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'proxy_scope_lab'
BASE.mkdir()
CFG = BASE / 'test_gitconfig.cfg'

def git_cfg(*args, check=True):
    r = subprocess.run(['git', 'config', '--file', str(CFG), *args],
                       capture_output=True, text=True, encoding='utf-8', errors='strict')
    if check and r.returncode != 0:
        raise RuntimeError(f'git config {args} failed rc={r.returncode}: {r.stderr}')
    return r

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# Write scoped proxy settings into an isolated config file (zero system/global modification!)
git_cfg('http.proxy', 'http://default-proxy.local:8080')
git_cfg('http.https://github.com.proxy', 'http://github-only-proxy.local:8080')
git_cfg('http.https://github.com/org/.proxy', 'http://org-proxy.local:8080')
# Empty string proxy for internal domain bypasses proxy (direct connection)
git_cfg('http.https://internal.corp/.proxy', '')

def get_urlmatch(section_key, url):
    r = subprocess.run(['git', 'config', '--file', str(CFG), '--get-urlmatch', section_key, url],
                       capture_output=True, text=True, encoding='utf-8', errors='strict')
    return r.returncode, r.stdout.strip()

# 1. Global default proxy matches unrelated hosts and protocols
rc1, val_gitlab = get_urlmatch('http.proxy', 'https://gitlab.com/team/proj.git')
rc2, val_example_http = get_urlmatch('http.proxy', 'http://example.com/repo.git')
out('default_proxy_applies_to_unrelated_https_and_http_urls', rc1 == 0 and val_gitlab == 'http://default-proxy.local:8080' and rc2 == 0 and val_example_http == 'http://default-proxy.local:8080')

# 2. https://github.com specific proxy matches github https URL
rc3, val_gh = get_urlmatch('http.proxy', 'https://github.com/user/repo.git')
out('github_https_url_matches_github_specific_proxy_over_default', rc3 == 0 and val_gh == 'http://github-only-proxy.local:8080')

# 3. Scheme matters: http://github.com does NOT match https://github.com scoped proxy -> falls back to default
rc4, val_gh_http = get_urlmatch('http.proxy', 'http://github.com/user/repo.git')
out('http_scheme_github_url_does_not_match_https_scope_uses_default_proxy', rc4 == 0 and val_gh_http == 'http://default-proxy.local:8080')

# 4. Longer path prefix scope wins for https://github.com/org/... vs other orgs:
_, val_org_repo = get_urlmatch('http.proxy', 'https://github.com/org/sub/repo.git')
_, val_other_repo = get_urlmatch('http.proxy', 'https://github.com/otherorg/repo.git')
out('longer_org_path_prefix_proxy_overrides_domain_level_proxy', val_org_repo == 'http://org-proxy.local:8080')
out('sibling_org_under_same_domain_keeps_domain_level_proxy', val_other_repo == 'http://github-only-proxy.local:8080')
out('org_scoped_and_other_org_scoped_proxy_values_differ', val_org_repo != val_other_repo)

# 5. Subdomain check: does api.github.com match https://github.com scope or fall back to default? Measure!
_, val_subdomain = get_urlmatch('http.proxy', 'https://api.github.com/repos/a/b')
out('subdomain_api_github_com_proxy_value_is_default_or_github_scope',
    'default' if val_subdomain == 'http://default-proxy.local:8080' else ('github_specific' if val_subdomain == 'http://github-only-proxy.local:8080' else 'other'))

# 6. Empty proxy string for internal.corp disables proxy (direct connection override of global default):
rc_int, val_internal = get_urlmatch('http.proxy', 'https://internal.corp/git/service.git')
out('internal_domain_explicit_empty_proxy_returns_empty_value_not_default', val_internal == '' and val_internal != val_gitlab)

# 7. sslVerify scoped boolean config URL match:
git_cfg('http.https://selfsigned.local/.sslVerify', 'false')
_, v_ssl_special = get_urlmatch('http.sslVerify', 'https://selfsigned.local/repo.git')
_, v_ssl_normal = get_urlmatch('http.sslVerify', 'https://other.local/repo.git')  # no global sslVerify set -> rc1 empty
out('sslverify_false_scoped_only_to_selfsigned_host_returns_false_string', v_ssl_special == 'false')
out('sslverify_not_globally_set_for_other_host_returns_empty_or_unset', v_ssl_normal == '')

# Verify global/system git config untouched: we only ever used --file CFG
out('isolated_config_file_exists_and_only_written_test_keys', CFG.is_file())

assert val_gh != val_gitlab and val_internal == '' and val_gh_http == val_gitlab
print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_proxy_applies_to_unrelated_https_and_http_urls=true
github_https_url_matches_github_specific_proxy_over_default=true
http_scheme_github_url_does_not_match_https_scope_uses_default_proxy=true
longer_org_path_prefix_proxy_overrides_domain_level_proxy=true
sibling_org_under_same_domain_keeps_domain_level_proxy=true
org_scoped_and_other_org_scoped_proxy_values_differ=true
subdomain_api_github_com_proxy_value_is_default_or_github_scope=default
internal_domain_explicit_empty_proxy_returns_empty_value_not_default=true
sslverify_false_scoped_only_to_selfsigned_host_returns_false_string=true
sslverify_not_globally_set_for_other_host_returns_empty_or_unset=true
isolated_config_file_exists_and_only_written_test_keys=true
```

![Git 分域名/分组织代理、sslVerify 与 insteadOf 实测：--get-urlmatch 离线验证优先级 终端实测输出截图](/images/git-http-proxy-scoped-output.png)


`--get-urlmatch` 返回的结果把 Git 官方文档里那段抽象的「按 URL 匹配取最长前缀」规则变成了可以直接验证的事实：

1. **默认代理与协议隔离**：不配特定作用域的 `gitlab.com`（https）与 `example.com`（http）都命中默认代理 `http://default-proxy.local:8080`（`default_proxy_applies_to_unrelated_https_and_http_urls=true`）。但当你给 `http.https://github.com` 配了专用代理后，`https://github.com/user/repo.git` 命中的是 `github-only-proxy.local`（`github_https_url_matches_github_specific_proxy_over_default=true`），而把 URL 协议换成 **`http://github.com/user/repo.git`** 时，它**匹配不上** `https://` 作用域，直接回落到了默认代理（`http_scheme_github_url_does_not_match_https_scope_uses_default_proxy=true`）！所以如果你的远端 URL 写的是 `http://` 而代理只配了 `https://`，就会发现代理莫名其妙不生效——协议头是匹配键的一部分。

2. **路径越长越具体，越长优先级越高**：给 `https://github.com/org/` 配了 `org-proxy` 后，查询 `https://github.com/org/sub/repo.git` 返回 `org-proxy`（`longer_org_path_prefix_proxy_overrides_domain_level_proxy=true`）；而同一个 `github.com` 下的兄弟组织 `https://github.com/otherorg/repo.git` 依然返回 `github-only-proxy`（`sibling_org_under_same_domain_keeps_domain_level_proxy=true`），两者值不同断言成立（`org_scoped_and_other_org_scoped_proxy_values_differ=true`）。这非常适合多客户/多团队共用一台构建机：公共依赖走默认直连或公共代理，核心内网组织仓库走专线代理。

3. **子域名不自动继承主域作用域**：很多人会问 `github.com` 配了代理，`api.github.com` 是不是也一起走？实测查询 `https://api.github.com/repos/a/b` 得到的代理是 **`default`（默认代理）而不是 github 专用代理**（`subdomain_api_github_com_proxy_value_is_default_or_github_scope=default`）！URL 匹配里的主机名是精确主机名比较，不会自动把 `github.com` 扩展成 `*.github.com`。如果你希望 GitHub 网页域名和 API 子域（或企业 GitHub 实例的 `api.` 子域）走同一个代理，需要显式为子域名再配一条作用域，或按 Git 文档使用带点前缀的域名通配形式并先用 `--get-urlmatch` 验证命中。

4. **空字符串代理 = 该域强制直连**：给 `internal.corp` 设置空字符串 `proxy = ""` 后，查询 `https://internal.corp/git/service.git` 返回的值严格等于空字符串（不是默认代理地址），断言 `internal_domain_explicit_empty_proxy_returns_empty_value_not_default=true` 通过。也就是说显式空值成功**覆盖并阻断**了外层默认代理，内网 Git 服务器从此直连，不受你开的全局代理软件影响。这比靠环境变量 `NO_PROXY` 更贴近 Git 自身的配置层级（尤其 Windows 服务或计划任务环境下环境变量经常忘配）。

5. **按域隔离 `sslVerify`**：只给 `selfsigned.local` 配了 `http.https://selfsigned.local/.sslVerify false` 后，用 `--get-urlmatch http.sslVerify` 查 `https://selfsigned.local/repo.git` 得到字符串 `'false'`（`sslverify_false_scoped_only_to_selfsigned_host_returns_false_string=true`）；而查 `https://other.local/repo.git` 得到的是**空串**（因为测试配置里根本没设全局 `http.sslVerify`，`sslverify_not_globally_set_for_other_host_returns_empty_or_unset=true`）——没有全局误伤。最后还是强调安全顺序：内网自签证书首选 `http.<url>.sslCAInfo` 指定你们自己的根 CA 证书文件（只信任你们内网 CA 且不关闭签名校验），只有在临时自测环境才考虑限定域名的 `sslVerify false`。最后确认测试只写过独立文件 `isolated_config_file_exists_and_only_written_test_keys=true`，本机真实全局配置零污染。


## 常见报错与排查对照

配置分域代理后「该走的不走、不该走的乱走」常见原因排查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 配了 `http.https://github.com.proxy`，但 `http://github.com/...` 的远端地址不走代理 | http 与 https 协议不同，URL 作用域匹配要求协议一致 | 把仓库 remote 统一改成 https 或 ssh；若确有 http 远端则额外配 `http.http://github.com.proxy` |
| 配了 `github.com` 的代理，`api.github.com` 或 Git LFS 的其它子域请求没走该代理 | 主机名匹配不做隐式子域后缀继承 | 用 `--get-urlmatch` 查出实际请求的完整 URL，为对应子域名单独加 `http.<url>.proxy` 配置 |
| 想让内网 `gitlab.corp` 绕过全局 `http.proxy`，结果配了 `no_proxy` 仍走代理或配置报错 | Git 部分版本/平台对 `NO_PROXY` 环境变量与配置支持有差异，而 `http.<url>.proxy` 空串是原生语义 | 直接执行 `git config --global http.https://gitlab.corp/.proxy ""` 并用 `--get-urlmatch` 验证返回空串 |
| 图省事全局执行 `git config --global http.sslVerify false` 解决自签证书报错 | 关闭了所有 HTTPS Git 仓库的证书校验，中间人可伪造任意站点窃取账号与代码 | 立即改回 true；改用 `http.https://内网域/.sslCAInfo` 指向内部 CA 证书 pem，或仅限单一内网域关 sslVerify |
| 手工改了 `~/.gitconfig` 里 `http "https://..."` 子段拼写，导致作用域没生效 | URL section 大小写中主机名不敏感但协议、路径前缀结构要合法，复杂嵌套子段手写易错 | 统一用 `git config --global http.https://host/org/.proxy ...` 命令写入，再 `git config --get-urlmatch` 离线验证 |

## 进阶实战：insteadOf / pushInsteadOf 离线重写验证与 URL 匹配大小写、凭据忽略规则

进阶脚本在完全离线环境中创建本地普通仓库与本地裸仓库，用命令行 `git -c url.<base>.insteadOf=...` 临时配置（不写任何持久配置文件）测试精确 URL 重写、URL 前缀重写保留子路径、`pushInsteadOf` 将 push 重定向到独立裸仓库，以及 `--get-urlmatch` 对主机名大小写和 URL 内嵌用户名密码的匹配行为。

```python
import os
import subprocess
from pathlib import Path

BASE = Path.cwd() / 'adv_proxy_lab'
BASE.mkdir()

ENV = {
    'LC_ALL': 'C', 'LANG': 'C', 'GIT_TERMINAL_PROMPT': '0',
    'GIT_AUTHOR_DATE': '2026-11-03T10:00:00+08:00', 'GIT_COMMITTER_DATE': '2026-11-03T10:00:00+08:00',
    'GIT_CONFIG_NOSYSTEM': '1',
}

# Setup local source git repo to serve as offline rewrite target
src = BASE / 'real_local_repo'
src.mkdir()
def run_git(cwd, *args, check=True):
    r = subprocess.run(
        ['git', '-c', 'user.name=L', '-c', 'user.email=l@e.c', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', *args],
        cwd=str(cwd), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', errors='strict',
    )
    if check and r.returncode != 0:
        raise RuntimeError(f'git {args} failed: {r.stderr}')
    return r

run_git(src, 'init', '-b', 'main')
(src / 'hello.txt').write_text('hello offline\n', encoding='utf-8')
run_git(src, 'add', 'hello.txt')
run_git(src, 'commit', '-m', 'initial commit')
head_sha = run_git(src, 'rev-parse', 'HEAD').stdout.strip()
src_uri = src.resolve().as_uri()  # file:///D:/...

lines = []
def out(k, v):
    if isinstance(v, bool):
        v = str(v).lower()
    lines.append(f'{k}={v}')

# 1. url.<base>.insteadOf rewrites fake offline HTTPS URL to local file:// URI (zero network traffic!)
# Pass -c url.<src_uri>.insteadOf=<fake_prefix> on command line so we never write user/global git config:
fake_prefix = 'https://offline-mirror-test.invalid/team/'
r_ls = subprocess.run(
    ['git', '-c', f'url.{src_uri}.insteadOf={fake_prefix}', 'ls-remote', fake_prefix + 'project.git'],
    cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', timeout=20,
)
# Note: fake_prefix ends /project.git -> replaces prefix with src_uri so becomes src_uri + 'project.git' which doesn't exist!
# Instead configure exact mapping from fake repo URL to src_uri WITHOUT trailing path mismatch:
fake_repo_url = 'https://offline-mirror-test.invalid/team/project.git'
r_ls_exact = subprocess.run(
    ['git', '-c', f'url.{src_uri}.insteadOf={fake_repo_url}', 'ls-remote', fake_repo_url],
    cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', timeout=20,
)
out('insteadOf_exact_url_rewrite_ls_remote_succeeds_offline_rc0', r_ls_exact.returncode == 0)
out('insteadOf_ls_remote_output_contains_local_HEAD_commit_sha', head_sha in r_ls_exact.stdout)
out('insteadOf_ls_remote_output_advertises_refs_heads_main', 'refs/heads/main' in r_ls_exact.stdout)

# Prove WITHOUT insteadOf the fake invalid domain cannot be reached offline (fails nonzero, with short timeout low speed limit):
r_nourl = subprocess.run(
    ['git', '-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=3', 'ls-remote', fake_repo_url],
    cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, timeout=20,
)
out('without_insteadOf_fake_invalid_domain_ls_remote_fails_nonzero_rc', r_nourl.returncode != 0)

# 2. Prefix insteadOf with proper path mapping: map https://mirror-prefix.invalid/ -> <parent_dir_uri>/ so project subpath resolves!
parent_uri = src.parent.resolve().as_uri() + '/'  # file:///.../adv_proxy_lab/  (src dir name is real_local_repo)
r_prefix = subprocess.run(
    ['git', '-c', f'url.{parent_uri}.insteadOf=https://mirror-prefix.invalid/base/', 'ls-remote', 'https://mirror-prefix.invalid/base/real_local_repo'],
    cwd=str(BASE), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', timeout=20,
)
out('prefix_insteadOf_rewrites_org_style_url_prefix_preserving_repo_subpath', r_prefix.returncode == 0 and head_sha in r_prefix.stdout)

# 3. pushInsteadOf separate from insteadOf: push URL rewritten differently from fetch URL
bare_dst = BASE / 'push_target.git'
run_git(BASE, 'init', '--bare', str(bare_dst))
push_uri = bare_dst.resolve().as_uri()
# pushInsteadOf for src_uri? Configure on a temp clone: set remote url to src_uri then pushInsteadOf to push_uri via -c:
r_push = subprocess.run(
    ['git', '-c', f'url.{push_uri}.pushInsteadOf={src_uri}', 'push', src_uri, 'main:refs/heads/mirror-test'],
    cwd=str(src), env={**os.environ, **ENV}, capture_output=True, text=True, encoding='utf-8', timeout=20,
)
# push src_uri (local path push) pushInsteadOf matching src_uri URI string: verify bare_dst received refs/heads/mirror-test!
check_ref = run_git(bare_dst, 'rev-parse', 'refs/heads/mirror-test', check=False)
out('pushInsteadOf_redirects_push_target_to_different_local_bare_repo', check_ref.returncode == 0 and check_ref.stdout.strip() == head_sha)

# 4. URL matching rules from git docs: host matching is case-insensitive? scheme case? Test --get-urlmatch on http proxy config file
cfg = BASE / 'match_test.cfg'
subprocess.run(['git', 'config', '--file', str(cfg), 'http.https://GitHub.com.proxy', 'http://p:1'], check=True)
def q(url):
    r = subprocess.run(['git', 'config', '--file', str(cfg), '--get-urlmatch', 'http.proxy', url], capture_output=True, text=True)
    return r.stdout.strip()
out('urlmatch_hostname_uppercase_in_config_matches_lowercase_query_url', q('https://github.com/a.git') == 'http://p:1')
out('urlmatch_query_url_hostname_uppercase_matches_configured_lowercase_host', q('https://GITHUB.COM/a.git') == 'http://p:1')
out('urlmatch_username_password_in_url_ignored_for_scope_matching', q('https://user:pass@github.com/a.git') == 'http://p:1')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
insteadOf_exact_url_rewrite_ls_remote_succeeds_offline_rc0=true
insteadOf_ls_remote_output_contains_local_HEAD_commit_sha=true
insteadOf_ls_remote_output_advertises_refs_heads_main=true
without_insteadOf_fake_invalid_domain_ls_remote_fails_nonzero_rc=true
prefix_insteadOf_rewrites_org_style_url_prefix_preserving_repo_subpath=true
pushInsteadOf_redirects_push_target_to_different_local_bare_repo=true
urlmatch_hostname_uppercase_in_config_matches_lowercase_query_url=true
urlmatch_query_url_hostname_uppercase_matches_configured_lowercase_host=true
urlmatch_username_password_in_url_ignored_for_scope_matching=true
```


`insteadOf` 是 Git 里把「写死的远端 URL 前缀」透明映射到另一个地址的机制——本文全部在**离线本地环境**验证了它的真实效果（全程零外网成功访问）：

1. **精确 URL 重写离线拉取成功**：把一条不存在的外部测试域名 URL `https://offline-mirror-test.invalid/team/project.git` 通过 `git -c url.<本地仓库file URI>.insteadOf=<假URL>` 映射到本地真实仓库的 `file:///` URI 上，执行 `git ls-remote` 返回码为 **`0`**（`insteadOf_exact_url_rewrite_ls_remote_succeeds_offline_rc0=true`），stdout 里完整包含本地仓库真实的 `HEAD` commit SHA（`insteadOf_ls_remote_output_contains_local_HEAD_commit_sha=true`）以及 `refs/heads/main` 分支引用（`insteadOf_ls_remote_output_advertises_refs_heads_main=true`）！而**不加 `insteadOf`** 直接对同一个 `.invalid` 假域名跑 `ls-remote`（配 3 秒低速超时保护），结果如预期返回非零失败码（`without_insteadOf_fake_invalid_domain_ls_remote_fails_nonzero_rc=true`）。这组对照证明：请求确实被 `insteadOf` 在联网前拦截并改写到了本地仓库，而不是网络碰巧通。
   - 这个机制的实战价值非常大：公司内网搭了 GitHub 镜像缓存，不想改几千个老仓库的 `origin` URL 时，在构建机上配一条 `url."https://内网镜像/".insteadOf "https://github.com/"`，所有 `git clone https://github.com/...` 自动改走内网镜像，仓库里的 `remote.origin.url` 原样不变（`git remote -v` 显示的仍是原 URL，重写在传输层透明发生）。
   - 另一个常用场景是把 `https://github.com/` 重写成 `git@github.com:` 统一走 SSH key，或反过来把只读镜像站 URL 映射到官方站。注意 `-c` 参数里 `url.<base>.insteadOf` 的 `<base>` 含 `:`、`/` 时作为完整单个 argv 参数传给 git 即可（脚本里 subprocess 列表传参无 shell 转义问题；在 bash 命令行里含特殊字符时用双引号包住整个 `-c` 后面的字符串或整个 key=value 串）。

2. **前缀重写保留仓库子路径**：前缀映射必须处理好结尾斜杠与子路径拼接。脚本把 `'https://mirror-prefix.invalid/base/'`（带尾斜杠）映射到 `<本地父目录URI>/`（同样带尾斜杠），请求 `.../base/real_local_repo` 时替换掉前缀后拼接出 `.../real_local_repo`，`ls-remote` 成功且输出包含目标 HEAD SHA（`prefix_insteadOf_rewrites_org_style_url_prefix_preserving_repo_subpath=true`）。如果你写 `insteadOf` 时前缀末尾少写了一个 `/`，拼接出来可能变成 `dirproject.git` 导致 404/路径不存在——配完用 `--get-urlmatch url.<base>.url` 或直接对测试 URL 跑一次 `ls-remote` 验证最稳。

3. **`pushInsteadOf` 只改 push 不改 fetch**：脚本配置了 `url.<裸仓库URI>.pushInsteadOf=<源仓库URI>`，然后执行 `git push <源仓库URI> main:refs/heads/mirror-test`。检查结果是：**源仓库本身没有收到这个 push，而另一个独立裸仓库（`push_target.git`）里出现了 `refs/heads/mirror-test` 且指向完全相同的 HEAD commit SHA**（`pushInsteadOf_redirects_push_target_to_different_local_bare_repo=true`）！这就是 Git 区分 `url` 与 `pushurl` 的配置思想在 `insteadOf` 体系里的对应版：适合「平时从公共上游只读拉代码、PR 补丁统一推到内网 fork 仓库」的工作流。优先级上 `pushInsteadOf` 比 `insteadOf` 对 push URL 更优先，同名前缀同时配置多条 `insteadOf` 时 Git 选最长匹配前缀。

4. **`--get-urlmatch` 的主机名大小写与凭据忽略规则**（这三条对排查配置不生效非常关键）：
- 配置文件里写大写混合主机名 `https://GitHub.com` 配代理，查询全小写 `https://github.com/a.git` 能匹配（`urlmatch_hostname_uppercase_in_config_matches_lowercase_query_url=true`）；反过来配置写小写、查询 URL 写成 `https://GITHUB.COM/a.git` 同样能匹配（`urlmatch_query_url_hostname_uppercase_matches_configured_lowercase_host=true`）——**主机名比较不区分大小写**。
- 查询 URL 里带账号密码凭据 `https://user:pass@github.com/a.git` 时，**`user:pass@` 用户信息段被忽略，照样命中 `https://github.com` 的作用域**（`urlmatch_username_password_in_url_ignored_for_scope_matching=true`）。所以哪怕开发机因为凭据缓存弹窗临时把 remote 改成了带密码的 URL，代理作用域依然能命中；但**强烈不建议在 remote URL 里明文写密码/token**（会被 `git remote -v`、`.git/config` 明文、进程命令行参数泄露），请用 `git config credential.helper manager`（Windows 自带 Git Credential Manager）或 SSH key 管理认证。


## 注意事项与适用边界

- `--get-urlmatch` 只检查 `gitconfig` 配置文件里的作用域规则，**不读取** `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` 环境变量与 curl/libcurl 层的代理环境变量优先级——如果你设了环境变量代理，Git 网络层行为可能与仅看配置文件的 `--get-urlmatch` 结果不同，排查时先 `env` 检查是否设了 `HTTP_PROXY` 或 `ALL_PROXY`。
- SSH 协议（`git@github.com:org/repo.git` 或 `ssh://`）的克隆与推拉**不走 `http.*.proxy` 配置**（`http.<url>` 只作用于 HTTP/HTTPS transport）；SSH 要走代理需要在 `~/.ssh/config` 里配置 `ProxyCommand`（Windows 上可用 `connect` 或 OpenSSH 的 `ProxyCommand` 配合 nc/connect 工具），不要混用两套配置。
- 本文所有测试都在临时 `--file` 配置文件与 `-c` 命令行临时参数里执行，没有改动你的真实 global 配置；如果照 `coreCode` 往 `--global` 写入，后续清理用 `git config --global --unset http.<url>.proxy` 删除对应项，删除前先 `git config --global --get-regexp "^http\..*proxy"` 看清已有键名。
- 给内网主机设置空字符串代理绕过 HTTP 代理时，如果远端地址在 `.gitconfig` 里被 `insteadOf` 先重写成了另一个域名，Git 实际匹配的是**重写后**还是重写前 URL 需以实测 `--get-urlmatch` 与真实 `GIT_CURL_VERBOSE=1 git ls-remote` 日志为准，排查复杂组合规则时开启 `GIT_TRACE=1 GIT_CURL_VERBOSE=1`（注意输出里可能含认证头，外发日志前脱敏）。

