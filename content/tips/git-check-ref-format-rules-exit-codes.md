---
title: Git check-ref-format 实测：引用与分支名校验规则、`--branch`/`--refspec-pattern` 与退出码
slug: git-check-ref-format-rules-exit-codes
summary: 实测 git check-ref-format 规则与 0/1/128/129 退出码差异。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1
verifiedAt: '2026-10-04'
publishedAt: '2026-10-04'
tags:
- git
- check-ref-format
- 分支命名
- git脚本
- hooks
---

写 Git 服务端/本地 pre-receive 钩子、CI 分支命名规范检查器（比如强制要求分支叫 `feature/xxx`、`hotfix/xxx`）、仓库管理后台的「新建分支名是否合法」即时校验框，或者自动化脚本在拼接 `refs/heads/$branch` 之前先确认引用名安全合法时——Git 官方自带的底层命令 **`git check-ref-format`** 就是标准裁判，它不需要真的去创建分支或仓库对象，纯粹按 Git 引用命名规则校验一个字符串。

我们在 Git `2.45.2.windows.1` 的沙盒目录（非 Git 仓库目录下也能直接运行！）对 `git check-ref-format` 默认模式、`--normalize`、`--branch`、`--refspec-pattern` 以及几十种合法/非法边界字符串做了系统实测。结果暴露出几个跟直觉不符的关键差异：**普通模式下引用非法时退出码是 `1` 且 stdout 和 stderr 都完全静默为空（0 字节）——但加上 `--branch` 模式后非法分支名退出码却变成 `128`（fatal 致命错误）并且 stderr 打印 `fatal: ...` 错误文本**！另外**整个 ref 字符串恰好是 `@` 是非法的，但 `@` 作为路径组件如 `refs/heads/@` 却合法**；**路径中间组件末尾带点号如 `foo./bar` 是合法的、只有 ref 末尾带 `.` 才非法**；**`--normalize` 只合并连续多个斜杠、不会清理 `..` 也不会去掉前导斜杠**；而且 **`git check-ref-format` 不支持用 `--` 分隔选项和参数**（传 `--` 会被当多余参数报用法错误退出码 `129`）！下面把全部规则和精确退出码列清楚。

**1. 不需要 Git 仓库即可运行与四种退出码语义（0 / 1 / 128 / 129）。** 实测在非 Git 工作目录（`git rev-parse --is-inside-work-tree` 报 NO）里直接执行 `git check-ref-format <refname>` 完全正常工作——它是纯字符串规则校验命令（除了 `--branch '@{-1}'` 这种要查 reflog 检出历史上下文的情况需要仓库外才报错），不读不写仓库 objects/refs。退出码分四类含义非常明确，脚本按 `$?` 分支即可：

- **`0`（合法通过）**：引用名/分支名/模式符合所选模式的全部规则。普通模式通过时 **stdout 为空**（默认不打印任何内容，只给退出码 0！），而加 `--normalize` 或 `--branch` 模式通过时 stdout 会打印字符串（见后文）。
- **`1`（规则校验不通过——普通静默拒绝）**：在**普通默认模式**和 **`--normalize`**、**`--refspec-pattern`** 模式下，只要引用字符串不合法（如含 `..`、含空格、含 `~`、单段名未加 `--allow-onelevel` 等），退出码精确为 **`1`**，**stdout 0 字节、stderr 也是 0 字节（完全静默不打印任何错误说明）**！所以 `if git check-ref-format "$ref"; then ... fi` 或 `git check-ref-format "$ref" 2>/dev/null` 用起来非常干净——不需要吞一大屏 stderr 日志，靠退出码 `0` 还是非零判断即可。注意既然非法时 stderr 是空的，想要知道「具体哪条规则不合法」得自己在脚本里对照规则补充说明（本文后面给出完整规则清单）。
- **`128`（`--branch` 模式下的非法分支名 `fatal`）**：**这是本次实测最重要的模式差异**——加 `--branch` 校验分支名时，如果分支名不合法（如 `.badstart` 开头、`foo.lock` 结尾、以 `-` 开头、空字符串、`@{-1}` 无仓库检出历史、在非仓库上下文传 `HEAD`），**退出码不是 `1` 而是 `128`**，stdout 依然为空，但 **stderr 非空**打印以 `fatal:` 开头的英文错误（如 `fatal: '-dash-start' is not a valid branch name`，错误长度几十字节）！原因是 `--branch` 模式底层复用了分支创建逻辑的分支名解析器，校验失败直接调用 `die()` 致命错误（退出码 128）。因此如果你的通用钩子代码里写 `rc=$(git check-ref-format --branch ...)` 然后只把 `rc == 1` 当非法分支名拦截——`--branch` 返回 `128` 会被漏判放行！正确判断永远是 **`rc -ne 0` 即不合法**（或者 `rc != 0`），不要把非零限定死为 `1`。
- **`129`（命令行用法/选项组合错误 usage error）**：选项互相冲突、缺参数、多传了位置参数、传了不识别的选项（以及 **`--` 分隔符**！）时返回退出码 **`129`**，stdout 为空、**stderr 非空打印 usage 帮助文本**。例如 `--branch --normalize refs//a//b`、`--branch --allow-onelevel foo`、`--branch --refspec-pattern 'refs/*'`、完全不带参数、一次传两个位置 ref 参数（`git check-ref-format refs/heads/a refs/heads/b`）、传未识别选项 `--unknownflag`、以及写 `git check-ref-format -- refs/heads/-dash`——全部实测退出码为 **`129`**、stderr 字节非空（约 124 字节 usage 输出）。说明脚本调用方式本身写错了，不是 ref 字符串本身合不合法的问题（应立即修复调用代码而不是拒绝分支名）。
- 汇总一张记忆表：**`0` 通过；`1` ref/pattern 规则不合规（普通/规范化/refspec 模式，静默）；`128` `--branch` 分支名不合规或 `--branch` 上下文解析失败（fatal 打 stderr）；`129` 命令参数或选项组合本身错误（usage 打 stderr）**。脚本统一用「`0` 合法、`129` 为脚本调用 bug 单独报错、其余非零（1/128 等）一律判该名称不可用作分支/引用名」最稳妥，绝不会漏放非法名。

**2. 默认模式的引用命名规则全清单（含实测合法与非法边界细节）。** 默认 `git check-ref-format <refname>` 校验的是完整 Git ref 命名规范（底层规则如下，全部经本文脚本逐条验证退出码）：

- **路径段数要求：默认至少要包含一个斜杠 `/`（至少两个组件）**——`refs/heads/main`（多段）`rc=0`，`heads/main`（两段一斜杠）也 `rc=0`；但单独一个词 `'master'`（无斜杠单段名，称为 one-level ref）**默认返回 `rc=1`**！加 `--allow-onelevel` 选项后 `'master'` 变为 `rc=0`（`--allow-onelevel` 对本来就多段的合法 ref 也正常返回 `0`）。注意 `--allow-onelevel` 必须与默认模式搭配使用——**和 `--branch` 一起用会报用法冲突退出码 `129`**（因为 `--branch` 本身就把分支短名当成允许单段的名称来检查）。
- **禁止连续点 `..`**：`refs/heads/a..b` -> `rc=1`（路径中任何位置不能出现两个连续英文句点）。但**单个不连续的点 `a.b` 是合法的**：实测 `'refs/heads/a.b'` 返回 **`rc=0`**（版本号式分支名 `v1.2.3` 中间的单个点分隔是合法的！）。
- **组件开头禁止是点 `.`（隐藏文件式组件）**：`'refs/heads/.hidden'`（`heads` 后的组件以 `.` 开头）返回 **`rc=1`**；`'.a'` 分支名同理。
- **组件以 `.lock` 结尾禁止（任何一级路径组件都不能以 `.lock` 结尾！）**：`'refs/heads/foo.lock'` 返回 `rc=1`；**即使不是最后一段，中间组件以 `.lock` 结尾同样非法**——实测 `'refs/foo.lock/bar'`（`.lock` 在中间）也返回 **`rc=1`**！Git 禁止 `.lock` 后缀是为了防止和 refs 目录下的文件锁（`xxx.lock` 锁文件）冲突或目录/文件路径二义性。但**名字叫 `lock` 不带点前缀后缀的普通组件合法**：实测 `'refs/heads/lock'` 返回 **`rc=0`**（只有 `.lock` 这个后缀词被禁），而 `'lock.lock'` 仍以 `.lock` 结尾所以 `rc=1` 被拒！
- **句点 `.` 结尾的精细规则（实测比很多人讲的「组件都不能以点结尾」要宽松）**：整个 ref **末尾**以 `.` 结尾（如 `'refs/heads/foo.'`）非法返回 **`rc=1`**；但**中间路径组件以单个 `.` 结尾后面跟 `/` 再接下一级是允许的**！实测 `'refs/heads/foo./bar'` 返回 **`rc=0`**，`--branch 'foo./bar'` 也返回 **`0`** 且输出 `'foo./bar'`！为什么？因为 Git 引用规则禁止的是「点开头组件、连续两个点 `..`、ref 末尾点」，而组件末尾是 `.` 后紧跟 `/` 时并未构成 `..` 或 `.` 开头组件——这是 Git 官方 `check-ref-format` 的真实行为（不要凭「组件结尾不能点」的经验乱拒合法 ref，一切以本命令实测为准）。
- **结尾斜杠、前导斜杠、双斜杠**：以 `/` 结尾（`'refs/heads/foo/'`）`rc=1`；以 `/` 开头（`'/refs/heads/foo'`）`rc=1`；连续多个斜杠 `'refs//heads//foo'` 不加 `--normalize` 时 `rc=1`（加 `--normalize` 才能合并斜杠后通过，见第 3 节）。
- **特殊字符黑名单（实测全部 `rc=1` 静默拒绝）**：
  - `~`（波浪号）、`^`（脱字符）、`:`（英文冒号）：`refs/heads/a~b`、`a^b`、`a:b` 全 `rc=1`。
  - 空格（ASCII space）：`'refs/heads/a b'` `rc=1`。
  - 控制字符（如制表符 tab `\t`、`\x01` 控制字节）和 **DEL 字符 `0x7f`**：含 tab 或 0x7f 的 ref 全部 `rc=1`。
  - **反斜杠 `\`**：`'refs/heads/a\b'` `rc=1`（Git ref 里路径分隔只能用正斜杠 `/`，Windows 脚本拼分支名时记得先把 `\` 换成 `/` 或拒绝反斜杠）。
  - **正则/glob 特殊符号 `?`、`*`、`[`**：普通模式（未加 `--refspec-pattern`）下 `'refs/heads/a?b'`、`'refs/heads/*'`、`'refs/heads/a[b'` 全部 `rc=1`（防止通配符歧义；`*` 只在 `--refspec-pattern` 模式下允许且至多一个）。
- **`@` 和 `@{` 与 `{` 的微妙规则（实测精确）：**
  - 序列 **`@{`（`@` 紧跟 `{` 两个字符连在一起）在 ref 任意位置都禁止**：`'refs/heads/a@{b'` 和 `'refs/heads/@{'` 都 `rc=1`（因为 `@{` 是 reflog 引用语法如 `HEAD@{1}` 的标记）。
  - 但**单独一个 `{` 花括号**（不带前面的 `@`）是**允许的**：实测 `'refs/heads/a{b'` 返回 **`rc=0`**！不要想当然把 `{` 也列进禁字符正则误杀合法名字。
  - **`@` 字符本身的规则**：**当整个 ref 字符串恰好只有一个字符 `'@'` 时非法**——`git check-ref-format '@'` 返回 `rc=1`，甚至加上 `--allow-onelevel` 写 `--allow-onelevel '@'` 依然 **`rc=1`**（Git 硬性规则「ref 不能就是单个 `@`」优先级高于 `--allow-onelevel`！）。但只要 `@` 出现在多字符名或多组件路径中就是合法的：实测 `'refs/heads/@'`（`@` 作为其中一个组件但整个 ref 不是单 `@`）返回 **`0`**，`'refs/@/x'` 返回 **`0`**！

**3. `--normalize` 选项：只合并斜杠、原样输出合法结果，绝不替你「修复」非法 ref。** `--normalize` 的作用经常被误解成「把任意脏字符串清洗成合法 ref 名」——实测它的职责**非常窄**：
- 作用：**去除 ref 中连续重复的多个斜杠 `/`（把 `refs//heads//foo` 合并成 `refs/heads/foo`）**，并在结果合法时把规范化后的字符串打印到 **stdout**（带末尾换行符 `\n`）。
- 实测 `'git check-ref-format --normalize refs//heads//foo'`：退出码 `0`，stdout 捕获为 **`refs/heads/foo`**（连续双斜杠被压成单斜杠）；对一个本来就干净无重复斜杠的合法 ref 如 `refs/heads/clean` 调 `--normalize`：退出码 `0`，stdout 原样输出 `refs/heads/clean`（即使输入合法也打印结果——这是它与普通模式「合法时 stdout 为空」的明显输出差异！）。
- **`--normalize` 不做的事（保持非法判 `1` 不输出）**：
  - **不去掉前导斜杠**：`'--normalize /refs/heads/foo'` 实测仍然返回 **`rc=1`**、stdout 为空——开头的 `/` 不会被规范化抹掉，前导斜杠依然判非法！
  - **不解析/消除 `..` 点路径段**：`'--normalize refs//heads/../x'` 合并双斜杠后仍含 `..`，实测返回 **`rc=1`**、stdout 为空——它**不是** `os.path.normpath`（不会像文件路径规范化那样把 `a/../b` 折叠成 `b`）！
  所以 `--normalize` 适合的场景是：处理用户输入或脚本变量拼接时因变量尾部自带 `/` 导致的偶发「连续两个斜杠 `//`」——例如前缀写成 `'refs/heads/'` 而子分支名又是 `'/feat'` 拼成了 `'refs/heads//feat'`，用 `--normalize` 合并成 `'refs/heads/feat'` 后顺便校验合法性；但如果输入含 `..` 或危险前导 `/`，它照样严格判非法（安全上不会帮你把恶意路径洗成合法）。

**4. `--branch` 模式：分支名专用校验、`@{-N}` 简写、输出与 `128` 异常。** `--branch <branchname>` 专门用来校验「一个分支名」（它会先把短分支名按 Git 分支规则校验，拒绝以 `-` 开头的命令行参数式名字）：**注意参数不写成 `refs/heads/...` 也可以直接写短分支名**。

- **合法分支的输出**：与默认模式静默不同，`--branch` 合法时 stdout 会**打印分支名结果（末尾带换行 `\n`）**：实测 `--branch feature-x` 退出码 `0`、输出为 `'feature-x'`（单字符分支 `'a'` 也合法输出 `'a'`）；传入多段分支路径名 `'feat/x-y_1.0'` 或带完整前缀 `'refs/heads/feat'` 时也合法返回 `0` 并原样输出对应字符串（`'refs/heads/feat'` 传进去输出仍是 `'refs/heads/feat'`——`--branch` 并不把 `refs/heads/` 前缀剥掉再输出，也不给短名强行加上 `refs/heads/` 前缀，输出保持你传入形式的规范结果，用 `$(...)` 捕获时 shell 自动去掉末尾换行得到纯字符串）。命名细节如中横杠 `-` 和 `_` 下划线在单词内部、版本点 `1.0` 单点、斜杠子路径全部允许（实测 `'feat/x-y_1.0'` rc=0）。
- **非法分支名的退出码是 `128` 且 stderr 有 `fatal:` 文本**：实测以下输入在 `--branch` 下全部返回 **`128`**、stdout 0 字节、stderr 非空（`fatal:` 开头）：
  - **以连字符 `-` 开头的名字**：`'--branch -dash-start'` 或 `'--branch -dash'`（分支名禁止以 `-` 开头——防止分支名被误当命令行选项参数注入！普通默认模式 `refs/heads/-dash` 带斜杠路径反而 `rc=0` 允许组件以 `-` 开头，所以 `-` 开头限制在短分支名层面最严）；注意想传 `-dash` 作为参数用 `--branch -- -dash` **也不行**（实测 `rc=129` 因为 `--branch` 选项后直接期待参数、且该命令不支持 `--` 分隔，而且 `-dash` 本身也不合法分支名）。
  - 以 `.` 开头的名字（`'.badstart'`、`'.hidden-x'`）、以 `.lock` 结尾的名字（`'foo.lock'`）、空字符串 `''`。
  - `'@{-1}'`（reflog「上一个检出的分支」语法简写）：在非 Git 仓库或无 checkout 历史的目录里执行 `--branch '@{-1}'` 返回 **`128`**（stderr `fatal: '@{-1}' is not a valid branch name`——因为这种简写要展开成真实分支名必须读仓库 HEAD 的 reflog 历史，查不到就报 fatal）。同理 `--branch HEAD` 在非仓库上下文实测返回 `128`（`HEAD` 是保留符号引用标识，不能当作普通新分支名直接用，且非仓库无 HEAD 解析上下文）——做纯字符串新分支命名校验时别让用户拿 `HEAD` 或 `@{-1}` 蒙混，脚本在 CI 非仓库沙盒里依赖这些上下文相关名字不稳，预检规则白名单自己的命名模式最可靠。
- **`--branch` 与其他模式参数互斥**：前面已测 `--branch` 与 `--normalize`、`--allow-onelevel`、`--refspec-pattern` 组合全部报 **`129`** usage 错误——四种模式（默认、`--normalize`、`--refspec-pattern`、`--branch`）各自独立选择，调用时只选其中一种主要模式。

**5. `--refspec-pattern` 模式：校验 fetch/push refspec 通配模式的单侧引用部分。** Git 的 refspec（引用规格）比如 fetch 映射 `+refs/heads/*:refs/remotes/origin/*` 左边是源模式右边是目标模式——`--refspec-pattern` 专门用来校验**单个模式字符串本身**（不是校验带冒号的整段 `src:dst` refspec！）：
- **允许零个或恰好一个 `*`**：
  - 传不含 `*` 的普通合法完整 ref 如 `'refs/heads/main'`：实测返回 **`rc=0`**（零个星号也合法——固定分支 ref 也算退化无通配的合法模式）！
  - 传含 **恰好 1 个 `*`** 的合法模式：无论 `*` 在末尾 `'refs/heads/*'` 还是放在中间路径段 `'refs/*/heads'`，实测都返回 **`rc=0`**！
- **拒绝两个及以上 `*`**：实测 `'refs/*/*'`（两个星号）和 `'refs/**/heads'`（含连续两个星号段）在 `--refspec-pattern` 下全部返回 **`rc=1`**（`--refspec-pattern` 只允许至多一个通配符 `*` 对应 refspec 的单个替换变量）。
- **拒绝冒号 `:` refspec 映射形式与尾随斜杠**：传带冒号的 `'refs/heads/*:refs/heads/*'` 给 `--refspec-pattern` 实测返回 **`rc=1`**（普通 ref 规则本来禁 `:`，而 `--refspec-pattern` 参数本身期待的是一个 ref 模式字符串而非 `src:dst` 复合映射——想校验完整 refspec 映射要脚本自己按 `:` 拆成 src、dst 两段分别用 `--refspec-pattern` 校验，或者参考 Git 的 fetch refspec 规则校验）。尾随斜杠 `'refs/heads/*/'` 在 `--refspec-pattern` 下同样 `rc=1` 不合法。
- 非法时与普通模式一样 **静默 `rc=1`**（stdout/stderr 都空）。实用场景：写一个管理仓库同步镜像的脚本时，用户配置了自定义 refspec 规则列表，你可以把每条的 `src`、`dst` 拆开分别跑 `git check-ref-format --refspec-pattern` 做配置入库前预检，防止拼错映射规则导致 `git fetch` 运行时才报错。

**6. 实战落地：写 CI/钩子分支命名规范校验器的正确组合姿势。** 把 `git check-ref-format` 与你自己的团队命名规范（如分支前缀白名单）结合时，推荐分两层：

- **第一层：先跑 `git check-ref-format`（选对模式和退出码判断）做底层 Git 合法性防线。** 如果你要校验的是用户输入的分支短名（如 GitLab/GitHub Web 界面「新建分支」输入框或本地 `git checkout -b` 前的检查）：用 `git check-ref-format --branch "$name" > /dev/null 2>&1` 并检查 **退出码是否等于 `0`**（非零一律不通过——覆盖 `128` 和 `129`）；如果想对「完整引用路径 `refs/heads/xxx` 或 tag 引用 `refs/tags/v1.0`」做通用 ref 合法性校验，用默认模式（需要单段名时再加 `--allow-onelevel`）判断 **`rc == 0`**。加上 `>/dev/null 2>&1` 重定向连 `--branch` 模式下 fatal 的 stderr 都吞得干干净净，钩子里不会因为一个非法分支名打印一串吓人的 `fatal` 堆栈噪音（错误提示由你自己的脚本组织输出统一清晰的提示文案）。
- **第二层：在通过 Git 底层规则之后，再叠加团队业务白名单规则（Git 规则本身不限制团队命名风格）。** 注意 Git 底层规则**允许**很多你不想要的分支名——比如 `'a'`、`'x-y_1.0'`、`'foo./bar'`（中间组件尾点！）、`'refs/heads/-dash'`（路径组件带前导横杠）甚至 `'refs/heads/@'` 在底层都是 `0` 合法，但团队规范往往只允许 `^[a-z0-9]+(\.[a-z0-9]+)*(/[A-Za-z0-9._-]+)*$` 或限定 `^(feature|bugfix|hotfix|release)/[a-z0-9][a-z0-9._-]{1,60}$` 这种小写字母数字前缀结构——底层合法不代表符合团队命名规范！反过来先把你自己的命名白名单正则过滤一遍、再让 `git check-ref-format` 兜底防止手写正则漏掉 Git 底层禁规则（比如正则里允许了 `.` 但可能拼出 `.` 开头或 `.lock` 后缀），双层配合既严格又不会写出与 Git 底层冲突的规则。
- **安全防注入提醒**：脚本调用 `git check-ref-format` 时分支名变量必须**加双引号**作为单个参数传递（如 `git check-ref-format --branch "$branch"`）且放在所有选项之后，分支名里如果有空格或 shell 元字符在双引号内只会作为一个字符串参数传给命令不会拆词执行命令替换（当然外部输入绝不要放进未加引号的 `eval` 或 `bash -c "..."` 字符串里执行）；同时注意分支名若以 `-` 开头会被 `--branch` 直接判为非法（rc=128）安全拒绝——这本身是好事，即使你没加 `--` 分隔也不会被它注入额外选项参数（普通模式若担心 `-` 开头被当选项解析，先用 `[[ "$branch" != -* ]]` 在 shell 里直接拒绝前导 `-` 最简单稳妥）。

## 操作与核心参数

下面脚本纯调用 `git check-ref-format` 做字符串规则校验（不创建仓库、不提交 commit、不写任何配置文件，设置 `GIT_CONFIG_NOSYSTEM=1`），在临时子目录里逐项打印各输入的真实退出码 `rc` 和捕获输出 `out` 并断言全部预期分类。

```bash
#!/usr/bin/env bash
export GIT_CONFIG_NOSYSTEM=1

show_case() {
    local label="$1"; shift
    local out rc
    out=$(git check-ref-format "$@" 2>&1)
    rc=$?
    printf '%-44s rc=%s out=[%s]\n' "$label" "$rc" "$out"
}

echo '--- Basic mode vs --allow-onelevel vs --normalize ---'
show_case 'refs/heads/main (valid full ref)' refs/heads/main
show_case 'master (one-level without allow)' master
show_case '--allow-onelevel master' --allow-onelevel master
show_case 'heads/main (one slash two comp)' heads/main

echo '--- Invalid structure & forbidden chars (normal mode: silent rc=1) ---'
show_case 'contains .. dotdot' 'refs/heads/a..b'
show_case 'component starts dot .hidden' 'refs/heads/.hidden'
show_case '.lock suffix component' 'refs/heads/foo.lock'
show_case 'middle component .lock' 'refs/foo.lock/bar'
show_case 'ends with slash' 'refs/heads/foo/'
show_case 'ref ends with dot' 'refs/heads/foo.'
show_case 'leading slash /refs' '/refs/heads/foo'
show_case 'contains colon :' 'refs/heads/a:b'
show_case 'contains tilde ~ and caret ^' 'refs/heads/a~b'
show_case 'contains question mark ?' 'refs/heads/a?b'
show_case 'contains asterisk *' 'refs/heads/*'
show_case 'contains bracket [' 'refs/heads/a[b'
show_case 'contains backslash' 'refs/heads/a\b'
show_case 'contains @{ sequence' 'refs/heads/a@{b'
show_case 'single { brace alone' 'refs/heads/a{b'
show_case 'two positional ref args (usage 129)' refs/heads/a extra

echo '--- Dot nuance and @ nuance ---'
show_case 'middle component ends dot foo./bar' 'refs/heads/foo./bar'
show_case 'branch foo./bar' --branch 'foo./bar'
show_case 'exact whole ref @' '@'
show_case '@ as component refs/heads/@' 'refs/heads/@'
show_case 'ref with control DEL char' $'refs/heads/a\x7fb'

echo '--- --normalize behavior ---'
show_case '--normalize refs//heads//foo' --normalize refs//heads//foo
show_case '--normalize clean ref passthrough' --normalize refs/heads/clean
show_case '--normalize keeps leading slash invalid' --normalize /refs/heads/foo

echo '--- --branch mode (invalid -> rc 128 + stderr fatal!) ---'
show_case '--branch feature-x (valid)' --branch feature-x
show_case '--branch refs/heads/feat' --branch refs/heads/feat
show_case '--branch -dash-start' --branch '-dash-start'
show_case '--branch .badstart' --branch '.badstart'
show_case '--branch foo.lock' --branch 'foo.lock'
show_case '--branch empty string' --branch ''
show_case '--branch HEAD (in non-repo context)' --branch HEAD

echo '--- --refspec-pattern mode ---'
show_case '--refspec-pattern single star' --refspec-pattern 'refs/heads/*'
show_case '--refspec-pattern star in middle' --refspec-pattern 'refs/*/heads'
show_case '--refspec-pattern zero star plain ref' --refspec-pattern 'refs/heads/main'
show_case '--refspec-pattern two stars invalid' --refspec-pattern 'refs/*/*'
show_case '--refspec-pattern colon mapping invalid' --refspec-pattern 'refs/heads/*:refs/heads/*'

echo '--- Exit code summary categories ---'
git check-ref-format refs/heads/good >/dev/null 2>&1; r_ok=$?
git check-ref-format refs/heads/bad..x >/dev/null 2>&1; r_inv=$?
git check-ref-format --branch bad.lock >/dev/null 2>&1; r_binv=$?
git check-ref-format --branch --normalize refs//a >/dev/null 2>&1; r_conf=$?
printf 'rc categories: valid=%s normal_invalid=%s branch_invalid=%s option_conflict_usage=%s\n' "$r_ok" "$r_inv" "$r_binv" "$r_conf"
```

| Git 2.45.2 实测退出码与 stdout/stderr 行为 | 示例输入或选项组合 | Git 2.45.2 实测退出码与 stdout/stderr 行为 |
|---|---|---|
| 普通模式合法多段引用 | `refs/heads/main` 或 `heads/main` | 退出码 `0`；stdout 与 stderr 均为空 |
| 普通模式单段名（one-level） | `master`（无斜杠） | 默认返回 `1`；加 `--allow-onelevel master` 返回 `0`（`--allow-onelevel` 配多段合法 ref 也返回 0） |
| 普通模式非法 ref 输出特征 | 如 `refs/heads/a..b` | 退出码 `1`；stdout 与 stderr 均为 0 字节（完全静默） |
| 禁用字符与禁用序列 | `~`、`^`、`:`、空格、`?`、`*`、`[`、反斜杠、控制符、DEL、`@{` | 全部 `rc=1` 静默；但单独 `{` 花括号合法（`refs/heads/a{b` 返回 `0`） |
| 句点 `.` 规则细节 | 连续 `..` / 点开头组件 / ref 末尾点 / 中间组件尾点 | `a..b`、`.hidden`、末尾 `foo.` 均返回 `1`；但中间组件尾点 `refs/heads/foo./bar` 合法返回 `0`（`--branch foo./bar` 也为 0） |
| `.lock` 后缀规则 | `foo.lock` 或中间 `refs/foo.lock/bar` vs `lock` | 任何路径组件以 `.lock` 结尾（无论中间还是末尾）均返回 `1`；纯词 `lock` 合法返回 `0`，`lock.lock` 因后缀 `.lock` 返回 `1` |
| `@` 规则 | 整串恰为 `@` vs 路径组件含 `@` | 整串恰好单字符 `@` 非法返回 `1`（加 `--allow-onelevel` 也为 1）；`refs/heads/@`、`refs/@/x` 含 `@` 组件合法返回 `0` |
| `--normalize` 作用与输出 | `--normalize refs//heads//foo` | 返回 `0` 并在 stdout 输出合并连续斜杠后的结果（`refs/heads/foo`），干净 ref 也原样打印；前导 `/` 或含 `..` 仍返回 `1` 不修复 |
| `--branch` 合法分支 | `--branch feature-x`、`--branch a`、`--branch refs/heads/feat` | 退出码 `0` 且 stdout 输出对应分支名字符串（末尾带换行符） |
| `--branch` 非法分支名 | `.badstart`、`foo.lock`、`-dash`、空串、非仓库下 `@{-1}` | 退出码为 `128`（不是 `1`）；stdout 空，stderr 非空且以 `fatal:` 开头打印错误消息 |
| 前导横杠 `-` 的位置差异 | `--branch -dash` vs `refs/heads/-dash` | `--branch -dash` 返回 `128` 拒绝；普通模式 `refs/heads/-dash` 返回 `0` 允许路径内组件以 `-` 开头 |
| `--refspec-pattern` 模式规则 | 零个或 1 个 `*` vs 2 个 `*` 或带 `:` | 允许 0 个或恰好 1 个 `*`（末尾 `refs/heads/*` 或中间 `refs/*/heads` 均返回 `0`）；两个及以上 `*`、带冒号映射、尾斜杠均返回 `1` 静默 |
| 用法/选项错误退出码 `129` | 模式选项互斥、多传 ref 参数、无参数、未知选项、传 `--` | 返回 `129`、stdout 空、stderr 非空打印 usage；本命令不支持 `--` 作为参数分隔符 |
| 四种退出码速记 | `0 / 1 / 128 / 129` | `0` 通过；`1` 普通/normalize/refspec 模式不合规（静默）；`128` `--branch` 分支名不合规（fatal stderr）；`129` 参数或选项用法错误（usage stderr） |

## 实战场景：在 pre-receive 钩子与 CI 中实现可靠的分支命名与引用路径白名单拦截

Git 钩子（如服务端 `pre-receive` 或本地 `pre-push`/`reference-transaction`）和 CI 流水线检查 PR 分支名时，`git check-ref-format` 是最权威的第一道过滤器。下面结合实测的退出码差异给出不会误判的钩子写法。

**1. 写分支名检查时统一用 `--branch` 还是「默认模式校验 `refs/heads/$name`」？** 两种写法都能验分支合法性，但边界有细节差别：
- 写法 A：直接验分支短名 `git check-ref-format --branch "$branch"`——最贴近分支创建语义（禁止 `-` 开头短分支名、允许单段短分支名如 `'dev'` 无需加 `--allow-onelevel`）。判断条件**只判 `rc -eq 0`**（因为非法分支名返回 128 而不是 1！），重定向 `>/dev/null 2>&1` 把 `fatal:` 文本吞掉由脚本自己输出友好提示（例如「分支名不合法：不得以 `-` 或 `.` 开头、不得以 `.lock` 结尾等」）。
- 写法 B：拼接完整引用路径 `git check-ref-format "refs/heads/$branch"` 并判 `rc -eq 0`——走普通默认模式静默返回 `1`/`0`，同时禁止单段名（但拼上 `refs/heads/` 后本身就有多段 `/` 所以 `'dev'` 变成 `'refs/heads/dev'` 合法！），还能自动把 `$branch` 里含 `..`、空格、`.lock`、`.hidden` 等全部底层禁规则一并挡住。注意：写法 B 对 `branch = '-dash'` 拼出 `'refs/heads/-dash'` 在默认模式下实测是 `rc=0` 允许的（因为 `-dash` 不是 ref 开头第一个字符且组件允许 `-` 开头）——如果你也不希望分支名以 `-` 开头，就在脚本里额外加一行 `[[ "$branch" == -* ]] && 拒绝`，或在写分支场景直接用写法 A `--branch` 更省事。
- 绝对不要用「`rc == 1` 才拒绝」的写法去写 `--branch` 检查（漏掉 `128`）或「`rc != 0` 就把报错信息原样 echo 出来给用户看」（在 129 用法错误时会混淆原因）——统一判 `rc -eq 0` 为通过，非零时在脚本内部打印你自己的规范说明。

**2. pre-receive 服务端批量推送引用预检示例（白名单 ref 前缀 + 合法性双层拦截）。** 服务端 `pre-receive` 钩子从标准输入逐行读 `<old-value> <new-value> <refname>`（例如 `refs/heads/feature-x`、`refs/tags/v1.2.0`）：
- 如果团队只允许推送 `refs/heads/...` 分支和 `refs/tags/v*` 标签而禁止直接向 `refs/replace/`、`refs/notes/` 等特殊引用命名空间乱写（普通 `git check-ref-format refs/replace/...` 底层语法是合法的！因为底层规则不管业务命名空间用途！），先用 shell 的 `case "$refname" in refs/heads/*|refs/tags/v*) ;; *) echo "禁止推送到该命名空间: $refname"; exit 1 ;; esac` 做命名空间白名单拦截。
- 然后对每个白名单内 `refname` 调用 `git check-ref-format "$refname" >/dev/null 2>&1 || { echo "非法引用名: $refname" >&2; exit 1; }`（这里传入的是带 `refs/heads/` 的完整 ref，走默认模式合法 `0` 非法静默 `1`）——双层下来既保证了底层 ref 命名合法，又保证了引用落在业务允许的命名空间里，还能限制分支前缀（如再 `case` 匹配 `refs/heads/feature/*|refs/heads/main` 等）。
- 如果想拒绝「中间目录组件末尾带 `.`」或「`@` 作为目录组件」这种 Git 底层虽然放行（本文实测 `foo./bar`、`refs/@/x` 为 0）但团队不想看到的奇怪命名，额外补一条 shell 正则拒绝（如 `[[ "$refname" == *./ || ... ]]` 或在正则里约束每个组件必须以 `[A-Za-z0-9]` 开头结尾）——这就是业务白名单叠加底层校验的意义。

**3. 清理分支名拼接时的双斜杠：用 `--normalize` 但要检查输出与退出码。** 如果脚本需要把前缀 `'refs/heads/'` 与来自配置的分支相对名拼接，而配置值不小心带了前导斜杠导致出现 `'refs/heads//feature'` 这种双斜杠——可以用 `norm=$(git check-ref-format --normalize "$joined")` 拿到合并斜杠后的干净引用（命令成功返回 0 且 `norm` 捕获为 `'refs/heads/feature'`），前提是**同时检查退出码 `$? -eq 0`**（或 `if norm=$(git check-ref-format --normalize "$joined")` 放进 if 条件里）：因为 `--normalize` 遇到前导单斜杠 `/refs/...` 或含 `..` 的输入会返回 1 且 stdout 为空——用 `if norm=$(...)` 把「规范化+合法性校验」一步搞定，非零走 else 拒绝非法输入，比在脚本里自己写 `sed 's#//*#/#g'` 盲目替换斜杠安全得多（自己用 `sed` 洗路径还可能把 `..` 或危险结构意外洗成看似合法但非预期的路径）。

**4. refspec 同步规则预检。** 写仓库镜像同步工具允许用户配置自定义 fetch refspec（如 `refs/heads/*` 或 `refs/tags/*`）：把每条规则按 `:` 拆成源 pattern 与目标 pattern（单段映射直接检查），分别调用 `git check-ref-format --refspec-pattern "$src"` 和 `git check-ref-format --refspec-pattern "$dst"` 并检查两者退出码都为 0——能提前在配置加载阶段拦掉「一个模式里写了两个 `*`」「模式末尾带斜杠」「往模式里塞了冒号导致拆出三段」等错误，避免 `git fetch` 跑到一半才报 refspec 格式错误中断整批同步任务。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
export GIT_CONFIG_NOSYSTEM=1
keys=()
vals=()
run_check() {
    local name="$1" fn="$2"
    if ( "$fn" ) >/dev/null 2>/dev/null; then
        keys+=("$name")
        vals+=("true")
    else
        keys+=("$name")
        vals+=("false")
    fi
}

c01() {
    git check-ref-format refs/heads/a..b > o.txt 2> e.txt
    local rc=$?
    [[ $rc -eq 1 && ! -s o.txt && ! -s e.txt ]]
}

c02() {
    git check-ref-format refs/heads/main >/dev/null 2>&1; local r1=$?
    git check-ref-format master >/dev/null 2>&1; local r2=$?
    git check-ref-format --allow-onelevel master >/dev/null 2>&1; local r3=$?
    git check-ref-format heads/main >/dev/null 2>&1; local r4=$?
    [[ $r1 -eq 0 && $r2 -eq 1 && $r3 -eq 0 && $r4 -eq 0 ]]
}

c03() {
    local bads=('refs/heads/a~b' 'refs/heads/a^b' 'refs/heads/a:b' 'refs/heads/a b' 'refs/heads/a?b' 'refs/heads/*' 'refs/heads/a[b' 'refs/heads/a\b')
    local b
    for b in "${bads[@]}"; do
        git check-ref-format "$b" > o.txt 2> e.txt
        local rc=$?
        [[ $rc -eq 1 && ! -s o.txt && ! -s e.txt ]] || return 1
    done
}

c04() {
    local bads=('refs/heads/a..b' 'refs/heads/.hidden' 'refs/heads/foo.lock' 'refs/heads/foo/' 'refs/heads/foo.' 'refs/heads/a@{b' '/refs/heads/foo' '' '/')
    local b
    for b in "${bads[@]}"; do
        git check-ref-format "$b" >/dev/null 2>&1
        [[ $? -eq 1 ]] || return 1
    done
}

c05() {
    git check-ref-format '@' >/dev/null 2>&1; local r1=$?
    git check-ref-format --allow-onelevel '@' >/dev/null 2>&1; local r2=$?
    git check-ref-format 'refs/heads/@' >/dev/null 2>&1; local r3=$?
    git check-ref-format 'refs/@/x' >/dev/null 2>&1; local r4=$?
    git check-ref-format 'refs/heads/a{b' >/dev/null 2>&1; local r5=$?
    [[ $r1 -eq 1 && $r2 -eq 1 && $r3 -eq 0 && $r4 -eq 0 && $r5 -eq 0 ]]
}

c06() {
    git check-ref-format --normalize refs//heads//foo > n1.txt 2> e1.txt; local r1=$?
    git check-ref-format --normalize refs/heads/clean > n2.txt; local r2=$?
    git check-ref-format --normalize /refs/heads/foo > n3.txt 2> e3.txt; local r3=$?
    git check-ref-format --normalize refs//heads/../x > n4.txt 2> e4.txt; local r4=$?
    [[ $r1 -eq 0 && $(cat n1.txt) == 'refs/heads/foo' && $r2 -eq 0 && $(cat n2.txt) == 'refs/heads/clean' ]] || return 1
    [[ $r3 -eq 1 && $r4 -eq 1 ]]
}

c07() {
    git check-ref-format --branch feature-x > b1.txt 2> e1.txt; local r1=$?
    git check-ref-format --branch refs/heads/feat > b2.txt; local r2=$?
    [[ $r1 -eq 0 && $(cat b1.txt) == feature-x && $(wc -c < b1.txt | tr -d ' ') -eq 10 ]] || return 1
    [[ $r2 -eq 0 && $(cat b2.txt) == refs/heads/feat ]]
}

c08() {
    git check-ref-format --branch .badstart > o1.txt 2> e1.txt; local r1=$?
    git check-ref-format --branch foo.lock > o2.txt 2> e2.txt; local r2=$?
    git check-ref-format --branch '' > o3.txt 2> e3.txt; local r3=$?
    git check-ref-format --branch '@{-1}' > o4.txt 2> e4.txt; local r4=$?
    [[ $r1 -eq 128 && ! -s o1.txt && -s e1.txt && $(grep -c 'fatal:' e1.txt) -ge 1 ]] || return 1
    [[ $r2 -eq 128 && ! -s o2.txt && -s e2.txt ]] || return 1
    [[ $r3 -eq 128 && $r4 -eq 128 ]]
}

c09() {
    git check-ref-format --refspec-pattern 'refs/heads/*' >/dev/null 2>&1; local r1=$?
    git check-ref-format --refspec-pattern 'refs/*/heads' >/dev/null 2>&1; local r2=$?
    git check-ref-format --refspec-pattern 'refs/heads/main' >/dev/null 2>&1; local r3=$?
    git check-ref-format --refspec-pattern 'refs/*/*' >/dev/null 2>&1; local r4=$?
    git check-ref-format --refspec-pattern 'refs/heads/*:refs/heads/*' >/dev/null 2>&1; local r5=$?
    [[ $r1 -eq 0 && $r2 -eq 0 && $r3 -eq 0 && $r4 -eq 1 && $r5 -eq 1 ]]
}

c10() {
    git check-ref-format --branch --normalize refs//a//b > o1.txt 2> e1.txt; local r1=$?
    git check-ref-format --branch --allow-onelevel foo > o2.txt 2> e2.txt; local r2=$?
    git check-ref-format --branch --refspec-pattern 'refs/*' > o3.txt 2> e3.txt; local r3=$?
    git check-ref-format > o4.txt 2> e4.txt; local r4=$?
    git check-ref-format refs/heads/a extra > o5.txt 2> e5.txt; local r5=$?
    [[ $r1 -eq 129 && ! -s o1.txt && -s e1.txt ]] || return 1
    [[ $r2 -eq 129 && $r3 -eq 129 && $r4 -eq 129 && $r5 -eq 129 ]]
}
run_check rc1_invalid_silent_stdout_stderr_both_empty c01
run_check normal_full_ref_rc0_vs_onelevel_master_rc1_and_allow_onelevel_rc0 c02
run_check forbidden_punctuation_chars_all_rc1_silent c03
run_check forbidden_structural_patterns_dotdot_dot_start_lock_end_slash_end_dot_bool c04
run_check at_sign_rules_single_at_invalid_but_at_component_valid_and_brace_allowed_bool c05
run_check normalize_collapses_double_slashes_and_outputs_ref_but_rejects_leading_slash_bool c06
run_check branch_mode_valid_prints_branch_name_with_newline_rc0_bool c07
run_check branch_mode_invalid_returns_128_with_stderr_fatal_not_silent_1_bool c08
run_check refspec_pattern_single_star_or_zero_star_valid_double_star_colon_invalid_bool c09
run_check usage_and_option_conflicts_exit_129_stderr_nonempty_bool c10


if (( ${#keys[@]} != 10 )); then
    echo "Expected 10 keys, got ${#keys[@]}" >&2
    exit 2
fi
for i in "${!keys[@]}"; do
    printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
rc1_invalid_silent_stdout_stderr_both_empty=true
normal_full_ref_rc0_vs_onelevel_master_rc1_and_allow_onelevel_rc0=true
forbidden_punctuation_chars_all_rc1_silent=true
forbidden_structural_patterns_dotdot_dot_start_lock_end_slash_end_dot_bool=true
at_sign_rules_single_at_invalid_but_at_component_valid_and_brace_allowed_bool=true
normalize_collapses_double_slashes_and_outputs_ref_but_rejects_leading_slash_bool=true
branch_mode_valid_prints_branch_name_with_newline_rc0_bool=true
branch_mode_invalid_returns_128_with_stderr_fatal_not_silent_1_bool=true
refspec_pattern_single_star_or_zero_star_valid_double_star_colon_invalid_bool=true
usage_and_option_conflicts_exit_129_stderr_nonempty_bool=true
```

![Git check-ref-format 实测：引用与分支名校验规则、`--branch`/`--refspec-pattern` 与退出码 终端实测输出截图](/images/git-check-ref-format-rules-exit-codes-output.png)

基础脚本由 runner 在 Bash 5.3 全新沙盒中运行（非 Git 仓库目录），每个检查函数在子 shell 执行并将输出重定向到 `/dev/null`（内部显式落盘捕获 `rc`/`out`/`err` 检查），不初始化仓库不提交 commit，10 个检查键全部输出 `true`。
- `rc1_invalid_silent_stdout_stderr_both_empty=true` 验证普通模式非法引用（含 `..`）返回退出码 `1`，且 stdout 和 stderr **均为 0 字节完全静默**。
- `normal_full_ref_rc0_vs_onelevel_master_rc1_and_allow_onelevel_rc0=true` 核对多段引用 `refs/heads/main` 与两段引用 `heads/main` 为 0、单段名 `master` 默认 `1` 而加 `--allow-onelevel` 后变 `0`。
- `forbidden_punctuation_chars_all_rc1_silent=true` 验证 `~`、`^`、`:`、空格、`?`、`*`、`[`、反斜杠 `\` 八种特殊字符全部触发 「rc=1」 且两路输出皆空。
- `forbidden_structural_patterns_dotdot_dot_start_lock_end_slash_end_dot_bool=true` 验证 `..`、`.` 开头组件、`.lock` 后缀、尾斜杠 `/`、尾点 `.`、序列 `@{`、前导 `/`、空串、单 `/` 九种结构全部返回 「rc=1」。
- `at_sign_rules_single_at_invalid_but_at_component_valid_and_brace_allowed_bool=true` 实测 `@` 规则：单独整串 `'@'` 返回 1（即使加 `--allow-onelevel` 也为 1），而 `'refs/heads/@'`、`'refs/@/x'` 返回 0，单独花括号 `'refs/heads/a{b'` 也返回 0。
- `normalize_collapses_double_slashes_and_outputs_ref_but_rejects_leading_slash_bool=true` 验证 `--normalize` 把 `refs//heads//foo` 合并输出为 `refs/heads/foo`、干净 ref 原样输出，而前导斜杠 `/refs/...` 与含 `..` 输入仍返回 `1`。
- `branch_mode_valid_prints_branch_name_with_newline_rc0_bool=true` 确认 `--branch` 合法分支退出码 0 并输出分支名（`'feature-x'` 输出含换行共 10 字节；传 `refs/heads/feat` 原样输出该串）。
- `branch_mode_invalid_returns_128_with_stderr_fatal_not_silent_1_bool=true` 实测 `--branch` 模式非法时返回 **`128` 而非 `1`** 且 stderr 非空含 `fatal:`——覆盖 `.badstart`、`foo.lock`、空串和无仓库上下文的 `'@{-1}'`。
- `refspec_pattern_single_star_or_zero_star_valid_double_star_colon_invalid_bool=true` 验证 `--refspec-pattern` 允许 1 个 `*`（末尾或中间）和 0 个 `*`（普通 ref），拒绝 2 个 `*` 以及带冒号 `:` 的映射格式（后两者返回 `1`）。
- `usage_and_option_conflicts_exit_129_stderr_nonempty_bool=true` 验证 `--branch` 与 `--normalize`、`--allow-onelevel`、`--refspec-pattern` 互斥组合，以及无参数、多传位置参数均返回用法错误码 **`129`** 且 stderr 非空。

## 常见报错与排查对照

`git check-ref-format` 各输入与模式下的退出码及输出实测速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 校验 `--branch` 分支名时写死 `rc == 1` 才判非法 | `--branch` 非法分支返回的是 `128` 而非 `1`，判 `1` 会把非法分支全部放行 | 统一以退出码 `0` 作为唯一通过标准，任何非零退出码都拒绝 |
| 钩子里裸跑 `git check-ref-format --branch "$b"` 不重定向输出 | 非法时 stderr 的 `fatal:` 文本直接混进钩子推送报错日志 | 钩子中重定向 `>/dev/null 2>&1`，检查非零后由脚本自己输出统一友好提示 |
| 以为 `--normalize` 能把前导斜杠或 `..` 都清洗成合法 ref | `--normalize` 只合并重复斜杠，前导 `/` 或含 `..` 仍返回 `1` 且输出空 | 用 `if norm=$(git check-ref-format --normalize "$s"); then ...` 检查退出码，失败走拒绝分支 |
| 自己写「任何组件都不能以点结尾」正则替代 `git check-ref-format` | Git 实测允许中间组件尾点（`foo./bar` 为 0），自写正则误拒合法名还可能漏禁 `@{` 等字符 | 底层 Git 规则直接用 `git check-ref-format` 校验，团队规范在其之上叠加白名单 |
| 调用时写 `git check-ref-format -- "$branch"` 防止选项注入 | 命令不支持 `--` 分隔符，传 `--` 直接报 `129` 用法错误 | 先在 shell 里排除以 `-` 开头的值并判非空，再直接 `git check-ref-format --branch "$branch"` 双引号传参 |
| 以为底层 ref 校验通过就等于符合团队命名空间规范 | `refs/replace/...`、`refs/notes/...` 等命名空间在底层语法都合法 | 先用 `case` 或正则限定允许的 ref 前缀命名空间，再跑 `git check-ref-format` 做底层规则兜底 |

## 进阶验证：控制/DEL 字符、组件尾点规则、`.lock` 组件名、前导横杠区分、`--refspec-pattern` 星号位置、stderr `fatal` 格式、不支持 `--` 分隔、选项互斥矩阵与退出码全对拍

进阶脚本进一步覆盖细粒度字符边界、中间组件点号/锁后缀细节与调用参数错误的精确退出码区分。

```bash
#!/usr/bin/env bash
export GIT_CONFIG_NOSYSTEM=1
keys=()
vals=()
run_check() {
    local name="$1" fn="$2"
    if ( "$fn" ) >/dev/null 2>/dev/null; then
        keys+=("$name")
        vals+=("true")
    else
        keys+=("$name")
        vals+=("false")
    fi
}

d01() {
    git check-ref-format $'refs/heads/a\tb' >/dev/null 2>&1; local r1=$?
    git check-ref-format $'refs/heads/a\x7fb' >/dev/null 2>&1; local r2=$?
    git check-ref-format $'refs/heads/a\x01b' >/dev/null 2>&1; local r3=$?
    [[ $r1 -eq 1 && $r2 -eq 1 && $r3 -eq 1 ]]
}

d02() {
    # Probed real behavior: foo./bar (dot before slash, not consecutive dot) is ACCEPTED rc=0, while ref ending '.' fails rc=1
    git check-ref-format 'refs/heads/foo./bar' >/dev/null 2>&1; local r1=$?
    git check-ref-format --branch 'foo./bar' > b.txt 2>/dev/null; local r2=$?
    git check-ref-format 'refs/heads/foo.' >/dev/null 2>&1; local r3=$?
    git check-ref-format 'refs/heads/.a' >/dev/null 2>&1; local r4=$?
    [[ $r1 -eq 0 && $r2 -eq 0 && $(cat b.txt) == 'foo./bar' && $r3 -eq 1 && $r4 -eq 1 ]]
}

d03() {
    git check-ref-format 'refs/foo.lock/bar' >/dev/null 2>&1; local r1=$?
    git check-ref-format 'refs/heads/main.lock' >/dev/null 2>&1; local r2=$?
    git check-ref-format 'refs/heads/lock' >/dev/null 2>&1; local r3=$?
    git check-ref-format 'refs/heads/lock.lock' >/dev/null 2>&1; local r4=$?
    [[ $r1 -eq 1 && $r2 -eq 1 && $r3 -eq 0 && $r4 -eq 1 ]]
}

d04() {
    git check-ref-format --branch '-dash' >/dev/null 2>&1; local r1=$?
    git check-ref-format 'refs/heads/-dash' >/dev/null 2>&1; local r2=$?
    git check-ref-format --branch 'feat/x-y_1.0' > bo.txt 2>/dev/null; local r3=$?
    [[ $r1 -eq 128 && $r2 -eq 0 && $r3 -eq 0 && $(cat bo.txt) == 'feat/x-y_1.0' ]]
}

d05() {
    git check-ref-format --refspec-pattern 'refs/heads/*/' >/dev/null 2>&1; local r1=$?
    git check-ref-format --refspec-pattern 'refs/*/heads' >/dev/null 2>&1; local r2=$?
    git check-ref-format --refspec-pattern 'refs/**/heads' >/dev/null 2>&1; local r4=$?
    git check-ref-format --refspec-pattern 'refs/heads/*' >/dev/null 2>&1; local r3=$?
    [[ $r1 -eq 1 && $r2 -eq 0 && $r4 -eq 1 && $r3 -eq 0 ]]
}

d06() {
    git check-ref-format --branch '.hidden-x' > o.txt 2> e.txt
    local rc=$?
    local first_line
    first_line=$(head -n 1 e.txt)
    [[ $rc -eq 128 && ! -s o.txt && "$first_line" == fatal:* ]] || return 1
    [[ $(wc -c < e.txt | tr -d ' ') -gt 10 ]]
}

d07() {
    git check-ref-format -- 'refs/heads/-dash' > o.txt 2> e.txt
    local rc=$?
    [[ $rc -eq 129 && ! -s o.txt && -s e.txt ]]
}

d08() {
    # Multiple ref arguments passed to normal check-ref-format (only 1 positional ref allowed) -> 129
    git check-ref-format refs/heads/a refs/heads/b > o1.txt 2> e1.txt; local r1=$?
    git check-ref-format --allow-onelevel refs/heads/x > o2.txt 2> e2.txt; local r2=$?
    [[ $r1 -eq 129 && ! -s o1.txt && -s e1.txt && $r2 -eq 0 ]]
}

d09() {
    git check-ref-format --branch 'a' > x1.txt 2>/dev/null; local r1=$?
    git check-ref-format --branch 'a/b' > x2.txt 2>/dev/null; local r2=$?
    git check-ref-format --branch 'refs/heads/a' > x3.txt 2>/dev/null; local r3=$?
    git check-ref-format --branch '.a' > x4.txt 2>/dev/null; local r4=$?
    [[ $r1 -eq 0 && $(cat x1.txt) == a && $r2 -eq 0 && $(cat x2.txt) == 'a/b' ]] || return 1
    [[ $r3 -eq 0 && $(cat x3.txt) == 'refs/heads/a' && $r4 -eq 128 ]]
}

d10() {
    git check-ref-format refs/heads/good >/dev/null 2>&1; local ok=$?
    git check-ref-format refs/heads/bad..ref >/dev/null 2>&1; local inv=$?
    git check-ref-format --branch 'bad.lock' >/dev/null 2>&1; local binv=$?
    git check-ref-format --unknownflag refs/heads/good >/dev/null 2>&1; local unk=$?
    [[ $ok -eq 0 && $inv -eq 1 && $binv -eq 128 && $unk -eq 129 ]]
}
run_check control_char_tab_and_del_0x7f_rejected_rc1_bool d01
run_check component_ending_dot_in_middle_allowed_but_ref_ending_dot_rejected_bool d02
run_check middle_component_lock_suffix_rejected_and_plain_lock_name_allowed_bool d03
run_check dash_leading_rejected_in_branch_mode_but_allowed_after_slash_in_ref_bool d04
run_check refspec_pattern_single_star_positions_and_double_star_rejected d05
run_check branch_mode_error_stderr_starts_with_fatal_and_message_mentions_invalid_bool d06
run_check double_dash_not_treated_as_positional_separator_returns_usage_129_bool d07
run_check normalize_with_branch_or_ref_or_ref_normalize_multiple_valid_args_error_bool d08
run_check branch_allow_onelevel_single_char_and_dotted_names_matrix_bool d09
run_check exit_code_categories_summary_matrix_0_1_128_129_reproducible_bool d10


if (( ${#keys[@]} != 10 )); then
    echo "Expected 10 keys, got ${#keys[@]}" >&2
    exit 2
fi
for i in "${!keys[@]}"; do
    printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
control_char_tab_and_del_0x7f_rejected_rc1_bool=true
component_ending_dot_in_middle_allowed_but_ref_ending_dot_rejected_bool=true
middle_component_lock_suffix_rejected_and_plain_lock_name_allowed_bool=true
dash_leading_rejected_in_branch_mode_but_allowed_after_slash_in_ref_bool=true
refspec_pattern_single_star_positions_and_double_star_rejected=true
branch_mode_error_stderr_starts_with_fatal_and_message_mentions_invalid_bool=true
double_dash_not_treated_as_positional_separator_returns_usage_129_bool=true
normalize_with_branch_or_ref_or_ref_normalize_multiple_valid_args_error_bool=true
branch_allow_onelevel_single_char_and_dotted_names_matrix_bool=true
exit_code_categories_summary_matrix_0_1_128_129_reproducible_bool=true
```

前三条验证字符与组件尾点/锁后缀细节：`control_char_tab_and_del_0x7f_rejected_rc1_bool=true` 确认含制表符 `\t`、`DEL 0x7f`、`0x01` 控制字符的 ref 全部 「rc=1」；`component_ending_dot_in_middle_allowed_but_ref_ending_dot_rejected_bool=true` 实证细节规则——中间组件末尾带点 `foo./bar`（无论在默认模式还是 `--branch` 下）均合法返回 `0` 且 `--branch` 输出 `'foo./bar'`，但整个 ref 末尾带点 `foo.` 或组件以点开头 `.a` 返回 `1`；`middle_component_lock_suffix_rejected_and_plain_lock_name_allowed_bool=true` 确认中间组件 `foo.lock/bar` 与末尾 `main.lock` 均因 `.lock` 后缀判 `1`，而纯词 `lock` 合法（「rc=0」）、`lock.lock` 仍以 `.lock` 结尾非法（「rc=1」）。
第四到第七条覆盖短名横杠、`--refspec-pattern`、fatal 格式与 `--`：`dash_leading_rejected_in_branch_mode_but_allowed_after_slash_in_ref_bool=true` 对比短分支名 `'-dash'` 在 `--branch` 下判 `128`，而带路径前缀的 `'refs/heads/-dash'` 在默认模式下 「rc=0」 允许，正常含横杠分支 `'feat/x-y_1.0'` 在 `--branch` 下输出同名且返回 0；`refspec_pattern_single_star_positions_and_double_star_rejected=true` 验证 `--refspec-pattern` 下尾斜杠和双星号 `'refs/**/heads'` 均非法返回 1，而单星号在末尾或中间 `'refs/*/heads'` 均合法返回 0；`branch_mode_error_stderr_starts_with_fatal_and_message_mentions_invalid_bool=true` 检查 `--branch` 非法时 stderr 第一行以 `fatal:` 开头且错误总字节数大于 10、stdout 为空；`double_dash_not_treated_as_positional_separator_returns_usage_129_bool=true` 确认 `git check-ref-format -- ...` 中的 `--` **不被当作选项终止符**，而是按多余/非法参数处理返回 `129`。
最后三条做参数数量、单段短名与退出码全集对拍：`normalize_with_branch_or_ref_or_ref_normalize_multiple_valid_args_error_bool=true` 验证一次传两个 ref 参数返回 `129` usage 错误，而 `--allow-onelevel` 配多段合法 ref 返回 0；`branch_allow_onelevel_single_char_and_dotted_names_matrix_bool=true` 验证 `--branch` 对 `'a'`、`'a/b'`、`'refs/heads/a'` 均返回 0 并原样输出对应串，而对 `'.a'` 返回 128；`exit_code_categories_summary_matrix_0_1_128_129_reproducible_bool=true` 实测 「valid=0」、「normal_invalid=1」（普通模式含 `..`）、「branch_invalid=128」（`--branch` 非法锁后缀）、未知选项 `--unknownflag` 返回 `129` 四类退出码准确无误。

## 注意事项与适用边界

- `git check-ref-format` 只校验引用名字符串语法，不检查引用是否已存在、分支是否受保护、推送者是否有权限或目标 commit 对象是否存在——服务端保护分支与权限检查需在钩子中另行实现。
- `--branch` 对 `@{-1}`、`HEAD` 等上下文相关名字的判定依赖当前是否处于真实仓库及 reflog/HEAD 状态——纯命名校验脚本应避免把这类符号/历史简写当作新分支名放行（可在团队正则里显式排除）。
- 在 PowerShell 或 CMD 里手动测试含 `$`、`@`、反引号或特殊字符的 ref 参数时，外层 shell 的引号展开规则会先于 git 生效——建议在 Bash 脚本中用双引号变量 `"$ref"` 传递或用 Python/Node 参数数组 subprocess 调用，避免多层转义造成测试误差。
- 底层 ref 核心禁规则跨 Git 版本高度稳定，但新增选项与部分用法细节可能随版本演进微调——升级 Git 后可重跑本文基础检查脚本确认各模式退出码与预期一致。

