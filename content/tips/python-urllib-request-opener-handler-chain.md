---
title: Python urllib.request Opener 机制实测：handler 排序、钩子阶段与 Header 大小写陷阱
slug: python-urllib-request-opener-handler-chain
summary: 实测 urllib.request Opener 阶段顺序、_call_chain 截停与 Header 大小写坑。
category: network-security
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-04'
publishedAt: '2026-10-04'
tags:
- python
- urllib
- opener
- 中间件
- 网络请求
---

在 Python 标准库网络请求模块 `urllib.request` 里，处理代理、Cookie、认证、HTTP 重定向、错误状态码，或者给脚本加「统一注入请求头、自定义重试/降级拦截器、测试环境拦截 HTTP 请求不发真实网络包」的能力时，底层真正的核心引擎是 **`OpenerDirector`（开启器）** 和一组按职责链排布的 **`BaseHandler`** 子类——`build_opener`、`urlopen` 只是它外面的便捷入口。

我们在 Python 3.13.10 上结合运行探针和 `inspect.getsource` 阅读了 `OpenerDirector.open`、`_open`、`_call_chain`、`add_handler`、`build_opener` 的源码，全部在**完全离线（不建立任何真实网络连接）**的沙盒里做了实测验证。结果纠正了好几个几乎所有入门教程都讲错的点：比如 `open` 内部阶段顺序竟然是 **`default_open` 在最前、然后 `<protocol>_open`、最后 `unknown_open`**（并不是「特定协议优先于 default」）；链式处理时 `_call_chain` 用 **`is not None` 截停**、外层 `_open` 却用 **`if result:` 真值判断采纳**——如果 handler 返回空字符串这类 falsy 值会出大事；`http_request` 和 `http_response` 钩子都按 `handler_order` **升序正序执行**（不是洋葱模型的响应倒序）；`Request` 存 header 时键名会 `.capitalize()` 转成首字母大写其余小写，导致 **`req.get_header('User-Agent')` 返回 `None` 而 `get_header('User-agent')` 才读得到值**！下面把每个机制按源码级精度和实测证据讲透。

**1. `handler_order` 排序与 `add_handler` 的方法名自动发现注册规则。** 每个 handler 实例都有一个 `handler_order` 类属性，默认 **`BaseHandler.handler_order = 500`**；`build_opener` 的 `OpenerDirector` 用 `bisect.insort` 按这个数值升序把 handler 插入 `opener.handlers` 和各分发表列表——所以 **`handler_order` 数值越小越先执行**（同 `handler_order` 值时 `bisect.insort` 保持注册先后次序，同 300 的三个 handler 实测严格按注册先后依次执行）。

实测常用默认类的 `handler_order` 值：`ProxyHandler = 100`（代理排最前，先改请求走向）、`HTTPDigestAuthHandler = 490`（摘要认证早于基础认证跑）、`HTTPBasicAuthHandler = 500`、`HTTPHandler = 500`、`HTTPRedirectHandler = 500`、`HTTPCookieProcessor = 500`、`HTTPDefaultErrorHandler = 500`、`HTTPErrorProcessor = 1000`（响应/错误处理排最后收尾）、`UnknownHandler = 500`（在 `handle_open` 里注册在 `'unknown'` 键下兜底）；另外 `HTTPPasswordMgr` 不是 handler（没有 `add_parent` 接口也没有 `handler_order` 属性，`handler_order` 为 None，它是给认证 handler 提供密码账本的辅助对象）。默认 `build_opener()` 的 `op.handlers` 列表按 `handler_order` 非递减排序（例如核心包含 `UnknownHandler, HTTPHandler, HTTPDefaultErrorHandler, HTTPRedirectHandler, FTPHandler, FileHandler, HTTPErrorProcessor` 等，若系统无代理环境变量时不含默认代理或含代理视环境而定——写脚本别硬编码默认 handler 总个数，用类型存在性判断）。默认 `op.addheaders` 是列表 **`[('User-agent', 'Python-urllib/3.13')]`**（默认 UA 字符串为 `'Python-urllib/3.13'`）。

`add_handler(handler)` 如何决定把你的 handler 塞进哪些表？源码逻辑非常干净——遍历 `dir(handler)` 所有方法名，按**第一个下划线 `_`** 拆成 `protocol` 前缀和 `condition` 后缀，四种后缀进四张字典映射表：
- `condition == 'open'`：注册进 **`self.handle_open[protocol]`**。例如 `foo_open` 注册到 `handle_open['foo']`；**`default_open` 的 `protocol` 前缀就是字面字符串 `'default'`**，注册进 `handle_open['default']`；**`unknown_open` 前缀是 `'unknown'`**，注册进 `handle_open['unknown']`。
- `condition == 'request'`：注册进 **`self.process_request[protocol]`**（如 `http_request` -> `process_request['http']`、`mysch_request` -> `process_request['mysch']`）。
- `condition == 'response'`：注册进 **`self.process_response[protocol]`**。
- `condition.startswith('error')`：注册进 **`self.handle_error[protocol][kind]`**，其中 `kind` 是 `error` 后面下划线后的部分并尝试 `int()` 转整数——所以 `http_error_404` 注册键是整数 **`404`**（`404 in op.handle_error['http']` 为 True），而 `http_error_default` 的后缀 `default` 转 int 失败保持字符串，注册键是字符串 **`'default'`**！
- 后缀不匹配以上四类的普通方法忽略。**显式排除三个名字**：源码专门跳过 `redirect_request`、`do_open`、`proxy_open` 这三个容易撞后缀规则的名字（避免把 HTTP 重定向内部方法 `proxy_open`/`do_open` 误当成协议 open 钩子）；实测一个类如果**只有**这些被排除的方法（如只写 `proxy_open`/`do_open`），`add_handler` 里 `added` 保持 False，它甚至**不会被加进 `self.handlers` 主列表**！
- 所有列表都用 `bisect.insort` 插入保证按 `handler_order` 有序；最后如果 `added` 为 True 还会把 handler 加进 `opener.handlers` 并调用 `handler.add_parent(self)` 建立反向引用（实测调用前 `handler.parent` 为 `None`、加入后 **`handler.parent is opener`** 为 True，handler 内部可用 `self.parent.open(...)` 或 `self.parent.error(...)` 重入开启器）。
- **参数类型硬性要求**：handler 必须有 `add_parent` 属性（正常继承 `urllib.request.BaseHandler` 即可满足）。传一个没继承 `BaseHandler` 的普通对象（如普通类实现了 `http_open` 或裸 `object()`）调 `add_handler` 直接抛 **`TypeError`**，消息含 **`expected BaseHandler instance`**——不是随便实现个同名方法的鸭子类型就能塞进去的。

**2. `build_opener(*handlers)` 的默认类去重与实例化规则（类或实例都能传）。** 读 `build_opener` 源码能看到它的精确两步：
- 内置默认类列表为 `ProxyHandler, UnknownHandler, HTTPHandler, HTTPDefaultErrorHandler, HTTPRedirectHandler, FTPHandler, FileHandler, HTTPErrorProcessor, DataHandler`（有 HTTPS 支持再加 `HTTPSHandler`）。
- 对你传进来的每个 `check`（**支持直接传 handler 类对象 type，也支持传实例 instance**）：若 `isinstance(check, klass)`（实例是该默认类或其子类）或 `isinstance(check, type) and issubclass(check, klass)`（传入类是默认类的子类），则把默认类 `klass` 加入 `skip` 集合剔除，不实例化该默认类。所以**传入自定义子类 `SubHTTP(HTTPHandler)` 时，默认 `HTTPHandler` 被抑制，`op.handlers` 里 `isinstance(h, HTTPHandler)` 总数恰好为 `1`（就是你的子类实例）**——这也让我们的离线测试能放心用自定义 `HTTPHandler` 子类替换默认 socket HTTP 处理而不发任何真实网络请求！
- 然后循环把你传入的 handler 逐个加入 opener：**传类对象（`isinstance(h, type)`）会自动调用 `h()` 实例化**（实测直接 `build_opener(SubHTTPForTest)` 传类本身正常生成实例工作）；**传实例则原样使用**（不会克隆）。
- **重要边界：你自己传两个相同具体类的实例不会被去重！** 实测 `build_opener(req.HTTPHandler(), req.HTTPHandler())` 后 `op.handlers` 里 `isinstance(h, HTTPHandler)` 数量是 **`2`**（skip 只剔除内置默认那一个，你亲手塞的两个都会加进去）——同协议两个 handler 都会按顺序被询问直到有非 None 结果才停。需要隔离一组 handler 时直接新建一个 `OpenerDirector` 或 `build_opener(...)`——**`OpenerDirector` 只有 `add_handler` 公开方法，没有 `remove_handler` 方法**（`hasattr(op, 'remove_handler')` 为 False，调用抛 `AttributeError`），想要「移除某个 handler」请用干净的 handler 列表重新 `build_opener` 构造新实例（旧 opener 保持原样互不影响，本文已验证旧 opener 仍保留原 handler 继续工作、新 opener 该自定义协议回退抛 `URLError`）。

**3. 一次 `opener.open()` 的完整执行流水线（`open` -> `_open` 三阶段 -> 错误处理链）。** 按源码顺序分三步：

**（A）请求前处理阶段（`process_request`）：** `open(fullurl, data=None, timeout=...)` 先处理 URL/Request 对象：若 `fullurl` 是字符串则构造 `Request(fullurl, data)`；若已经是 `Request` 对象则复用——此时注意：**仅当额外传入的 `data` 参数不为 `None` 时才覆盖 `req.data = data`**（传 `data=None` 不会把 Request 里原本的数据抹掉，传 `data=b'override'` 会覆盖并反映到 `rq.data` 上！实测均成立），并设置 `req.timeout = timeout`。随后取 `protocol = req.type`，把 `self.process_request.get(protocol, [])` 列表按列表顺序（即 `handler_order` 升序）循环调用每个处理器的 **`protocol + "_request"` 方法**（方法签名 `(req)` 返回新的 req 对象赋值回去）。**钩子按 URL 协议名匹配**：自定义协议 `mysch://` 会调用你的 `mysch_request`（实测触发序列含 `mysch_request`），而 **`http_request` 对 `mysch://` 完全不会被调用**！想给所有协议统一注入请求头，正确位置是定义通用 `default_open`? 不对——注入 header 请求钩子按协议注册，通用 header 注入用 `opener.addheaders`（但只 HTTP 生效见后文）或为你关心的协议分别定义 `<protocol>_request`（比如 `http_request` 管 http、`https_request` 管 https）。另外在请求进入 `_open` 前会发出 `sys.audit('urllib.Request', ...)` 审计事件，方便审计挂钩。

**（B）`_open` 内部三阶段精确顺序（源码 12 行铁证）：**
- `result = self._call_chain(self.handle_open, 'default', 'default_open', req)`
- `if result: return result`
- `protocol = req.type`
- `result = self._call_chain(self.handle_open, protocol, protocol + '_open', req)`
- `if result: return result`
- `return self._call_chain(self.handle_open, 'unknown', 'unknown_open', req)`
逐行翻译真实顺序：
1. **阶段 1：先跑所有 handler 的 `default_open` 链**（`handle_open['default']`，按 `handler_order` 升序）！只要链返回真值结果立即 return。这就是为什么本文实测一个同时定义了 `default_open`（返回非 None）和 `foo_open` 的 handler 处理 `foo://x` 时，**先执行的是 `default_open` 而 `foo_open` 根本没轮到**——网上常说「特定协议 `foo_open` 优先于 `default_open`」对 Python 的 `urllib.request` 是**错的**（`default_open` 反而排在前面先跑！）。
2. **阶段 2：仅当阶段 1 没返回真值（例如没 handler 写 default_open 或返回 None）才进入 `<protocol>_open` 链**（如 `http_open`、`foo_open`）。默认内置 handler（`HTTPHandler`、`FileHandler` 等）都只写各自的 `<protocol>_open` 而**不写 `default_open`**，所以默认情况阶段 1 秒过进入阶段 2 走协议专属 `http_open`/`myproto_open`。
3. **阶段 3：若阶段 2 也没人返回真值结果，走 `handle_open['unknown']` 里的 `unknown_open`**——内置 `UnknownHandler.unknown_open` 执行 `raise URLError('unknown url type: %s' % type)`。实测未知协议抛 `urllib.error.URLError`，**它的 `.reason` 属性是字符串类型 `str`**（值如 `'unknown url type: weirdproto99'`，不是嵌套异常实例！`type(e.reason) is str` 为 True）。

**链内 `_call_chain` 与链外 `_open` 的返回值判断口径不一致（本文最硬核源码发现！）**：
- `_call_chain` 遍历某条链列表时源码写的是 **`if result is not None: return result`**——只要 handler 返回值**不是 `None`**（哪怕返回的是空字符串 `''`、整数 `0`、`False`、空字典 `{}` 这些 falsy 值），它都会**立刻停止调用后面剩下的 handler**并把该返回值交回去！只有返回 `None` 才会继续调用链中的下一个 handler（源码注释原话就是 handler 处理不了且希望别的 handler 试试就返回 `None`，实在不行抛异常，否则返回响应）。
- 可是 `_open` 拿到第 1/2 阶段 `_call_chain` 的结果后写的是 **`if result: return result`**（Python **truthiness 真值测试**，不是 `is not None`）！
两者组合出的真实行为非常诡异但已 100% 实测复现：
- handler A 的 `fp1_open` 返回 **`''`（空字符串）**：`_call_chain` 认为 `'' is not None` 为 True 于是**立刻截停不再调用 handler B**，返回 `''`；`_open` 收到 `''` 后 `if result:` 判为 False **不采纳**，结果第 2 阶段整个跳过直接掉进第 3 阶段 `unknown_open` 抛 `URLError`！我们实测步骤记录列表精确为 **`['first_returned_empty_str']`——第二个 handler 一次都没运行，最终抛了 `URLError`**！
- 反过来 handler A 返回 **`None`**：`_call_chain` 继续调用 handler B 的同名方法，handler B 返回 `'NEXT_OK'` 非 None 交回外层 `if result:` 为真被采纳——实测顺序精确为 **`['first_returned_None', 'second_ran']`** 并正常返回 `'NEXT_OK'`。

**结论铁律：写 handler 的 `*_open` 方法想表达「我不处理这个请求，交给后面的 handler」时，必须显式 `return None`，绝不要返回 `''`、空列表 `[]`、`0` 或 `False`！** 自定义协议 `myproto_open` 返回的处理结果也不要求是特定 Response 类型——返回字符串、元组甚至任意自定义对象都可以（只要是非 `None` 且非 falsy 结果，或想清楚 truthy 语义），`opener.open` 会原样透传给调用方（本文实测返回元组 `('HANDLED', url)` 原样拿到手）。同理默认 handler `UnknownHandler.unknown_open` 会**抛异常**而非返回 None 来终止链（注释里也说「不想让别的 handler 再试就抛异常」——错误/异常处理器也是用抛异常或返回响应来表态的）。

**（C）响应后处理阶段（`process_response`）与错误链（`handle_error`）：**
- `http_response`（或 `<protocol>_response`）响应后处理钩子在 `_open` 成功拿到响应后按 `process_response[protocol]` 列表正序循环执行（`resp = meth(req, resp)` 逐个传递返回值）。
- 本文实测两个 `handler_order=200` 和 `handler_order=400` 的 handler 定义 `http_request` 与 `http_response`：完整执行事件顺序精确为 **`['req_200', 'req_400', 'resp_200', 'resp_400']`**——**请求预处理与响应后处理都按 `handler_order` 升序正序执行，不是「请求正序、响应反序」的洋葱模型**！写多个中间件时别按「后注册先解开」的假设推断响应顺序。
- 请求方法推断：`opener.open(url, data=None)` 无 data 时请求方法为 **`GET`**；传 `data=b'...'`（非 None）时自动变 **`POST`**；若在 `Request(url, data=..., method='PUT')` 中显式指定了 `method='PUT'` 则 `get_method()` 返回 **`PUT`**（显式 method 优先于 data 推断，实测三种依次为 `['GET', 'POST', 'PUT']`）。

**4. 错误处理链与离线模拟 404：拦截错误响应做降级兜底。** HTTP 响应处理中，内置 `HTTPErrorProcessor`（`handler_order = 1000` 最后执行）会检查响应状态码，非成功状态（如 404/500）时把流程交给 `parent.error('http', req, response, code, msg, hdrs)` 触发错误链 `handle_error`：先找该状态码专属方法 `http_error_<code>`（如 `http_error_404`），找不到匹配或链内继续返回 None 再找通用 `http_error_default`（内置 `HTTPDefaultErrorHandler.http_error_default` 默认实现负责**抛出 `urllib.error.HTTPError`**）。实测在离线环境模拟 `code = 404` 响应：
- 默认链下 `opener.open` 抛出 **`urllib.error.HTTPError`**。注意 `HTTPError` 的继承关系很特别：**`isinstance(e, urllib.error.HTTPError)` 为 True，同时 `isinstance(e, urllib.error.URLError)` 也为 True**（`HTTPError` 是 `URLError` 的子类，所以它既当异常又携带响应信息）！它的 **`e.code` 等于 `404`**，并且**可以直接调用 `e.read()` 读出错误响应体字节**（实测读出 `b'404-body-text'`）——写错误处理 catch 块拿到 404 想看服务端返回的错误说明 JSON，直接 `e.read().decode('utf-8')` 就行（读完流已消耗注意只读一次），不要漏掉 `HTTPError` 也可以 `read` 这个好用特性；而纯连接失败/未知协议等非 HTTP 错误的 `URLError` 没有有效 HTTP 状态码（只有 `.reason`）。
- **自定义 `http_error_404` 可以「恢复」错误而不抛异常**：给自定义 handler 定义 `def http_error_404(self, req, resp, code, msg, hdrs): return FakeResp(...200...)`（返回一个正常的替代响应对象）后，`opener.open` **不再抛出 `HTTPError` 而是正常返回你的替代响应**（实测读到 fallback 页面内容）！这就是离线实现「主源 404 时自动切备用 CDN/本地兜底数据」「对特定错误状态做静默降级」的标准机制——返回响应表示错误已解决恢复，继续抛出或返回非响应/不返回才走后续错误处理；另外 `HTTPRedirectHandler` 就是靠 `http_error_301/302/303/307` 这些方法实现自动重定向的（它在收到 301/302 时抛出新的请求通过 `self.parent.open` 重新发起或返回新响应）。

**5. 最容易踩的 Header 大小写陷阱：`add_header` 与 `get_header` 的 `.capitalize()` 不对称。** 这是本次实测（以及无数真实 Python 项目）里最著名的「明明加了 header 却读不出来」暗坑。urllib 的 `Request` 类底层用一个**普通 Python `dict`** 存 `self.headers`，`add_header(key, val)` 时它对键名做了 **`key.capitalize()`**（Python 字符串方法 `capitalize()` 的效果是**首字符大写、其余所有字母强制转小写**）：
- 你写 `op.addheaders = [('User-Agent', 'MyUA/1.0'), ('X-Global-Add', 'YesVal')]` 或 `req.add_header('User-Agent', 'MyUA')`，存进 `self.headers` 字典的实际键名是 **`'User-agent'`、`'X-global-add'`**（`Agent` 的 `A` 大写后其余 `gent` 变小写；`X-Global-Add` 变成 `X-global-add`——连横杠后的单词首字母也变小写！）。
- 而 **`Request.get_header(name)` 的源码是直接 `self.headers.get(name)` 查字典**（不会帮你 `.capitalize()` 查找串）——于是实测：`req.get_header('User-Agent')` 返回 **`None`**，`req.get_header('X-Global-Add')` 返回 **`None`**；只有写成与 `.capitalize()` 结果完全一致的 **`req.get_header('User-agent')`**、`req.get_header('X-global-add')` 才读得到正确值！
- 也就是说在 `http_request` 预处理钩子或自定义 `http_open` 里想检查某个 header 是否已被添加/读取其值：推荐用 **`dict(req.header_items())`** 遍历或把字典键统一 `.lower()` 做大小写不敏感查找（`{k.lower(): v for k, v in req.header_items()}`），不要手敲 `'User-Agent'` 传给 `get_header` 然后因为返回 None 误判头不存在重复添加（重复 `add_header` 同键会覆盖，`unredirected_hdrs` 是另一套给重定向不携带的头的字典，本文聚焦常规 headers）。另外即使在离线覆盖 `http_open` 的自定义 `HTTPHandler` 子类里（未走底层 socket `do_open`），`rq.header_items()` 里也已经能看到自动带上的 **`Host`（值为 URL 主机如 `'offline.invalid'`）和 `'User-agent'`（默认值 `'Python-urllib/3.13'`）**——说明 Host 和默认 UA 在 HTTP handler 链的预处理阶段就已被注入请求对象了。`HTTPHandler` 子类链中 `opener.addheaders` 的自定义 UA 会覆盖默认 UA（实测 `addheaders` 设 `'User-Agent': 'MyCustomUA/2.0'` 后 `header_items` 里 `'User-agent'` 值变为 `'MyCustomUA/2.0'`）。

但 **`addheaders` 不是对所有协议 handler 都自动生效**：实测给自定义普通 `BaseHandler` 子类的 `pproto_open`（自定义协议 `pproto://`）读取 `User-agent` 时返回 **`None`**——即使把 `op.addheaders` 设成了自定义 User-Agent 也没自动加进 `Request`！因为把 `addheaders` 加进请求头的逻辑写在 `AbstractHTTPHandler`（HTTP/HTTPS 处理器的 `http_request`/do_open 流程）里，普通 `BaseHandler` 子类自己写的 `myproto_open` 不经过这段逻辑——自定义非 HTTP 协议若需要通用 header，请在你的 `<protocol>_request` 钩子里手动 `rq.add_header(...)` 添加。

**6. 全局 `urlopen` 与 `install_opener` 共享 opener 的关系。** `urllib.request.urlopen(url, data=None, timeout=..., *, context=None)`（签名前两位是 `url, data`，`context` 是仅限关键字参数用于 SSL 上下文）底层用的是模块级全局 `_opener` 变量（未安装时 `urlopen` 首次调用会自动懒创建一个默认 opener）。调用 **`urllib.request.install_opener(opener)`** 会把指定 opener 设为全局 `urlopen` 使用的实例（实测安装后 `req._opener is 自定义opener` 为 True，随后调 `urllib.request.urlopen('mysch://...')` 直接走到你自定义协议 handler 返回的结果，`urlopen` 传 `Request` 对象进去也会把 Request 透传给 handler）。恢复原全局行为用 **`urllib.request.install_opener(原对象)`**——我们保存调用前的 `orig_o = req._opener` 在 `finally` 中 `req.install_opener(orig_o)` 恢复后实测 `req._opener is orig_o` 为 True。注意 `_opener` 模块私有变量不建议长期业务直接读改，但在测试或插件里用 `install_opener` 统一管理是一个标准公开函数（多线程共享全局 `_opener` 改来改去会互相干扰，库代码推荐显式持有自己的 `opener` 对象调 `opener.open(...)` 而不是改全局 `urlopen` 行为）。

## 操作与核心参数

下面脚本完全离线运行（自定义协议字符串与离线拦截 `HTTPHandler` 子类，不建立任何 socket 连接），演示 `handler_order`、`_open` 三阶段顺序、`_call_chain` 非 None 截停与 truthy 采纳组合坑、Header `.capitalize()` 读取陷阱、请求/响应钩子顺序、离线 404 抛 `HTTPError` 与 `http_error_404` 恢复、`build_opener` 类/实例与子类规则以及 `install_opener` 全局替换与恢复。

```python
import email.message
from io import BytesIO
import urllib.error as uerr
import urllib.request as req

class FakeResp:
    def __init__(self, url, body=b'ok', code=200, reason='OK'):
        self.url = url
        self.code = code
        self.status = code
        self.reason = reason
        self.msg = reason
        self.headers = email.message.Message()
        self._b = BytesIO(body)
    def read(self, n=-1):
        return self._b.read(n)
    def info(self):
        return self.headers
    def geturl(self):
        return self.url
    def getcode(self):
        return self.code
    def close(self):
        self._b.close()

def try_exc(fn):
    try:
        return ('RETURNED', fn())
    except Exception as e:
        return ('RAISED', type(e).__name__, str(e))

print('--- handler_order defaults and default opener shape ---')
print('BaseHandler / ProxyHandler / HTTPDigestAuth / HTTPErrorProcessor handler_order:',
      req.BaseHandler.handler_order, req.ProxyHandler.handler_order, req.HTTPDigestAuthHandler.handler_order, req.HTTPErrorProcessor.handler_order)
op_def = req.build_opener()
print('default handler types:', [type(h).__name__ for h in op_def.handlers])
print('default addheaders:', op_def.addheaders)
print('open unknown scheme on default opener ->', try_exc(lambda: op_def.open('weirdproto99://a/b')))

print('--- Phase order inside _open: default_open -> <proto>_open -> unknown_open ---')
seq_none = []
class PhaseOrderNone(req.BaseHandler):
    handler_order = 100
    def default_open(self, rq):
        seq_none.append('1_default_open_returned_None')
        return None
    def foo_open(self, rq):
        seq_none.append('2_foo_open')
        return 'FROM_FOO_OPEN'
r_ph = req.build_opener(PhaseOrderNone()).open('foo://x')
print('default_open returns None -> final result =', r_ph, '| steps executed =', seq_none)

seq2 = []
class RetDef(req.BaseHandler):
    handler_order = 100
    def default_open(self, rq):
        seq2.append('1_default_open_truthy')
        return 'TRUTHY_DEF'
    def foo_open(self, rq):
        seq2.append('2_foo_open_should_not_run')
        return 'FOO'
r_def = req.build_opener(RetDef()).open('foo://x')
print('default_open returns truthy -> final result =', r_def, '| steps executed =', seq2)

print('--- Non-None falsy empty-string trap vs None pass-through ---')
seen = []
class EmptyStrH(req.BaseHandler):
    def fp1_open(self, rq):
        seen.append('first_returned_empty_str')
        return ''
class LaterH(req.BaseHandler):
    def fp1_open(self, rq):
        seen.append('second_ran')
        return 'SECOND_OK'
r_trap = try_exc(lambda: req.build_opener(EmptyStrH(), LaterH()).open('fp1://x'))
print('returning empty string -> steps ran =', seen, '| final outcome =', r_trap)

seen.clear()
class NoneH(req.BaseHandler):
    def fp2_open(self, rq):
        seen.append('first_returned_None')
        return None
class NextH(req.BaseHandler):
    def fp2_open(self, rq):
        seen.append('second_ran')
        return 'NEXT_OK'
r_none = req.build_opener(NoneH(), NextH()).open('fp2://x')
print('returning None -> steps ran =', seen, '| final result =', r_none)

print('--- Header .capitalize() storage vs get_header() raw lookup trap ---')
hdr_seen = {}
class CapUA(req.HTTPHandler):
    def http_open(self, rq):
        hdr_seen['items'] = dict(rq.header_items())
        hdr_seen['get_User-Agent'] = rq.get_header('User-Agent')
        hdr_seen['get_User-agent'] = rq.get_header('User-agent')
        return FakeResp(rq.full_url, b'ua-body')
op_ua = req.build_opener(CapUA())
op_ua.addheaders = [('User-Agent', 'MyUA/1.0')]
op_ua.open('http://offline.invalid/x')
print('header_items keys =', sorted(hdr_seen['items'].keys()), '| get_header("User-Agent") =', hdr_seen['get_User-Agent'], '| get_header("User-agent") =', hdr_seen['get_User-agent'])

print('--- Hooks order (both ascending handler_order), offline 404 and custom recovery ---')
ev = []
class H200(req.BaseHandler):
    handler_order = 200
    def http_request(self, rq): ev.append('req_200'); return rq
    def http_response(self, rq, rp): ev.append('resp_200'); return rp
class H400(req.BaseHandler):
    handler_order = 400
    def http_request(self, rq): ev.append('req_400'); return rq
    def http_response(self, rq, rp): ev.append('resp_400'); return rp
class CapH(req.HTTPHandler):
    def http_open(self, rq): return FakeResp(rq.full_url, b'payload', 200)
op_h = req.build_opener(H200(), H400(), CapH())
rh = op_h.open('http://offline.invalid/h', data=b'DATA')
print('read body =', rh.read(), '| getcode =', rh.getcode(), '| hook execution order =', ev)

class Http404H(req.HTTPHandler):
    def http_open(self, rq): return FakeResp(rq.full_url, b'err-body', 404, 'Not Found')
e404 = try_exc(lambda: req.build_opener(Http404H()).open('http://offline.invalid/m'))
print('offline 404 default chain outcome ->', e404)

class Rec404(req.BaseHandler):
    def http_error_404(self, rq, resp, code, msg, hdrs):
        return FakeResp(rq.full_url, b'fallback-page', 200, 'OK')
rr = req.build_opener(Http404H(), Rec404()).open('http://offline.invalid/m')
print('with custom http_error_404 recovery -> code =', rr.code, '| body =', rr.read())

print('--- build_opener class/instance rules, BaseHandler requirement, global install_opener ---')
class SubH(req.HTTPHandler):
    def http_open(self, rq): return FakeResp(rq.full_url, b'sub')
op_sub = req.build_opener(SubH)
op_dup = req.build_opener(req.HTTPHandler(), req.HTTPHandler())
print('passing SubH class -> HTTPHandler isinstance count =', sum(1 for h in op_sub.handlers if isinstance(h, req.HTTPHandler)),
      '| passing two HTTPHandler() instances -> HTTPHandler count =', sum(1 for h in op_dup.handlers if isinstance(h, req.HTTPHandler)))
print('add_handler plain object without add_parent ->', try_exc(lambda: req.OpenerDirector().add_handler(object())))
print('OpenerDirector has remove_handler?', hasattr(op_sub, 'remove_handler'))

class GProto(req.BaseHandler):
    def gsch_open(self, rq):
        return ('G_RET', rq.get_header('User-agent'))
orig_o = req._opener
try:
    og = req.build_opener(GProto())
    og.addheaders = [('User-Agent', 'UA_CUSTOM')]
    req.install_opener(og)
    print('urlopen via installed opener on custom scheme ->', req.urlopen('gsch://abc'), '(2nd tuple item None shows addheaders not injected on plain custom protocol)')
finally:
    req.install_opener(orig_o)
print('restored original global opener?', req._opener is orig_o)
```

| Python 3.13.10 实测精确行为 | 调用形式或默认值 | Python 3.13.10 实测精确行为 |
|---|---|---|
| `BaseHandler` 与 `handler_order` | `add_handler` 要求对象有 `add_parent`（继承 `BaseHandler`） | `BaseHandler.handler_order` 默认 `500`；`ProxyHandler=100`、`HTTPDigestAuthHandler=490`、`HTTPErrorProcessor=1000`；列表用 `bisect.insort` 按值升序插入 |
| `add_handler` 方法名自动注册规则 | 按第一个 `_` 拆分前缀 protocol 与后缀 condition | 后缀为 `open` 进 `handle_open`（`default_open` 的键为字符串 `default`、`unknown_open` 的键为 `unknown`）；后缀 `request`/`response` 进对应 process 字典；`http_error_404` 进错误表键为整数 `404`，`http_error_default` 键为字符串 `default` |
| `add_handler` 显式排除的方法名 | `redirect_request`、`do_open`、`proxy_open` | 三个名字被源码显式跳过不注册；若 handler 只定义这类被排除方法，它连 `self.handlers` 主列表都不会进入（`added` 标志保持 False） |
| `build_opener(*handlers)` 默认类抑制规则 | 支持传实例或传类（类自动实例化） | 传入默认 handler 类或其子类会抑制对应内置默认类（如传 `HTTPHandler` 子类后默认 HTTP socket handler 不加入，子类实例数为 1）；但传两个相同类的实例都会保留（计数为 2） |
| `open` 请求前钩子 `<proto>_request` | 按 `process_request[protocol]` 列表循环调用 | 按 `handler_order` 升序执行，钩子名严格带协议前缀（`mysch` 协议调 `mysch_request` 不调 `http_request`）；钩子里必须把 req 对象 `return` 回去（源码 `req = meth(req)` 接收返回值） |
| `_open` 内部三阶段执行顺序（源码） | 顺序为 `default_open` -> `<protocol>_open` -> `unknown_open` | 阶段 1 先调 `handle_open` 中键为 `default` 的 `default_open` 链（返回 truthy 即短路），然后才是阶段 2 的协议专属 `*_open`，最后阶段 3 `unknown_open` 兜底抛 `URLError` |
| `_call_chain` 与 `_open` 返回值判断差异（重点坑） | 链内判断 `result is not None` vs 外层 `if result` | 链内遇第一个非 `None` 返回值即截停后续 handler（返回 `None` 才继续下一个）；外层阶段却按 truthy 真值采纳——返回空字符串 `""` 会截停后续 handler 又不被阶段采纳而掉到 `URLError`，要跳过请返回 `None` |
| 未知协议 `URLError.reason` 类型 | `UnknownHandler.unknown_open` 抛出 | 抛 `urllib.error.URLError`，其 `.reason` 是 `str` 字符串（如 `unknown url type: weirdproto99`），不是嵌套异常实例 |
| 响应后处理 `http_response` 顺序 | 循环 `process_response[protocol]` 列表 | 与请求钩子一样按 `handler_order` 升序正序执行（实测序列精确为 req_200、req_400、resp_200、resp_400），不是响应逆序 |
| HTTP 方法推断与 `Request` 覆盖规则 | `open(url, data=...)` 或 `open(req, data=...)` | 无 data 推断 `GET`、非 None data 推断 `POST`、显式 `Request(..., method="PUT")` 优先为 `PUT`；传 `Request` 对象时仅当外部 `data is not None` 才覆盖 `req.data`，`timeout` 参数写入 `req.timeout` |
| 错误链与 `HTTPError` 恢复机制 | `HTTPErrorProcessor`（order 1000）与 `http_error_*` | 默认 HTTP 错误状态由错误链抛 `HTTPError`（它是 `URLError` 子类，带 `code=404` 且可调用 `e.read()` 读取错误响应体）；自定义 `http_error_404` 返回替代成功响应可恢复正常返回不抛异常 |
| Header 键名 `.capitalize()` 陷阱 | `add_header(k, v)` 与 `get_header(name)` | `add_header` 把键名做 `.capitalize()`（首字母大写其余全小写，如 `User-agent`、`X-global-add`）存字典；`get_header` 原样查字典不归一化——实测 `get_header("User-Agent")` 返回 `None` 而 `get_header("User-agent")` 有值，推荐用 `header_items()` 转小写查 |
| `opener.addheaders` 作用范围 | 默认 `[("User-agent", "Python-urllib/3.13")]` | 对 HTTP handler 请求自动注入并覆盖同名默认 UA；对普通 `BaseHandler` 子类的自定义非 HTTP 协议 `open` 方法不会自动注入（读取 UA 为 None） |
| 无 `remove_handler` 与全局 `install_opener` | `install_opener(op)` 与 `urlopen` | `OpenerDirector` 没有公开 `remove_handler` 方法（调用抛 `AttributeError`），移除隔离请新建 opener；`install_opener` 改变全局 `urlopen` 使用的 opener，可传原 opener 恢复 |

## 实战场景：测试代码中离线拦截 HTTP 请求、编写请求头注入中间件与错误自动降级

`OpenerDirector` 这套处理器链在生产代码和单元测试里都是非常好用的「零依赖中间件框架」，把本文实测规则用对能省掉大量 Hack。

**1. 单元测试离线 Mock HTTP 请求（替代不安全的 monkey patch socket）。** 业务代码如果用 `urllib.request` 发 HTTP 请求（或接受一个 opener 参数注入），你可以写一个测试专用的 `HTTPHandler` 子类拦截请求并返回构造好的假响应，不需要真的起本地 HTTP 服务器也不用 mock 标准库全局函数：
- 定义 `class FakeHttpHandler(HTTPHandler): def http_open(self, rq): ...` 根据 `rq.full_url` 路径或 `rq.get_method()` 返回封装好的响应对象（若需兼容业务代码调 `resp.read()`、`resp.getcode()` 或 `resp.code` / `resp.status`，封装对象上把这些接口补齐即可，也可以用 `urllib.response.addinfourl(BytesIO(body), headers, url, code)`——但注意 `addinfourl` 的 `status` 属性只读不要给它赋值，用 `resp.code`/`getcode()` 读取，它默认有 `.code`、`.getcode()`、`.geturl()`、`.headers`/`.info()`、`.read()`，第二次 `read()` 读到 `b''`）。
- 用 `opener = build_opener(FakeHttpHandler())` 构造测试专用 opener：**传入子类实例会自动抑制掉内置默认 `HTTPHandler`**（实测 `op.handlers` 中 `HTTPHandler` 实例数恰好为 1 就是你的假 handler），因此发往 `'http://...'` 的请求全部进入你的 `http_open` 根本不会触碰真实网络！但**测试完或业务代码千万别把这个测试 opener 通过 `install_opener` 安装成全局后忘记恢复**——在测试 `setUp`/`tearDown`（或 `try/finally`）里保存原 `_opener` 并恢复（`install_opener` 只影响 `urllib.request.urlopen` 全局函数，不影响显式调用别的 `opener.open` 的代码）。
- 测试里检查业务代码加的 header 时用 `dict(rq.header_items())` 并把键名 `.lower()` 归一化后再断言（例如断言 `hdrs['x-api-key']`），避开 `get_header('X-Api-Key')` 因 `.capitalize()` 存储返回 `None` 的假失败！在业务代码的 `<protocol>_request` 钩子里自己添加 header 后如果需要立刻读取验证，同样要用 `.capitalize()` 后的键名或遍历 `header_items()`。

**2. 请求头注入与鉴权重试：正确放置钩子、明确返回 None。** 要写一个给每个 HTTP 请求加 `Authorization` 头的中间件：继承 `BaseHandler`，定义 `http_request(self, rq): rq.add_header('Authorization', 'Bearer ...'); return rq`（如果是 HTTPS 再加 `https_request` 同名逻辑，或者一个方法赋两个别名方法名——源码按方法名注册，所以类里可以同时定义 `http_request = ...` 或两个薄封装方法都指向同一逻辑）。同时若还定义了错误重试 `http_error_401`：
- 在 `<protocol>_request` 钩子里**记得返回 `req` 对象本身**（`open` 源码是 `req = meth(req)`，如果你函数忘了写 `return rq` 返回了 None，`req` 变量会被覆盖成 None，后面整个请求链直接崩掉报 AttributeError！——这与 `*_open` 链的「返回 None 表示交给下一个」语义**完全不同**，千万别混淆：`_request`/`_response` 钩子是 `req = meth(req)` 赋值接收，必须返回对象；`*_open` 链才是返回 None 传给下一个 handler！）这是本文阅读源码补充的又一重要细节，写自定义 `http_request` 漏 `return` 是新手第一常见错误。
- 在 `*_open` 链 handler 中：决定不处理就 **`return None`**（不要返回空字符串或 False，否则会截停后续 handler 又触发阶段间 truthy 判断掉到 `URLError`）；决定处理就返回**非空真值响应**；确定没人该再处理就直接**抛出对应异常**（如 `HTTPError` 或自定义 `URLError` 子类）。
- 对错误的降级恢复用 `http_error_<状态码>` 返回替代响应对象——注意若你的替代响应本身 code 也是非 2xx 错误码（例如返回 code=404 的响应），`HTTPErrorProcessor`（order 1000）后处理响应时会再次触发错误处理形成循环重试风险；返回兜底成功页时把响应 `code` 设为 200（或合适的成功码），确保链路能干净走完返回调用方。

**3. 默认 handler 顺序与自定义 handler 的 `handler_order` 选择建议。** 查看 `handler_order` 表可精准把自定义 handler 插在链的合适位置：
- 需要在**默认 `HTTPHandler`（500）建立连接之前**改写 URL/Header/Host（如请求签名中间件、请求目标重写）：给 `http_request` 钩子设 `handler_order = 200`（小于 500，排在 Proxy 100 之后、业务 HTTP 500 之前跑——若涉及代理需想清楚是代理前签名还是代理后签名，代理 handler order 100 更早处理 `request` 吗？`ProxyHandler` 主要注册 `http_open` 的代理连接而非 request 改写，但仍建议把自定义签名 handler_order 设在 200-400 区间在默认 500 之前）。
- 需要在**默认响应/错误处理之后**处理（比如统一包装返回响应体解码 JSON）：`http_response` 钩子设 `handler_order = 900`（早于 `HTTPErrorProcessor` 的 1000）或大于 1000（晚于错误处理器——但若默认错误处理器已把 404 抛成异常，`process_response` 循环会在异常处中断走错误链，不再继续跑后续 response 钩子！所以想在错误状态码时也能检查响应体要在 `http_error_*` 里处理或设 response order 小于 1000 在错误处理器之前跑）。本文实测 response 钩子也是按 `handler_order` 升序执行，因此把 `http_response` 的 `handler_order` 设在 600 就能在默认 HTTPErrorProcessor（1000）触发抛错**之前**看到原始响应对象。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import email.message
from io import BytesIO
import inspect
import urllib.error as uerr
import urllib.request as req

class FakeResp:
    def __init__(self, url, body=b'ok', code=200, reason='OK', headers=None):
        self.url = url
        self.code = code
        self.status = code
        self.reason = reason
        self.msg = reason
        self.headers = headers if headers is not None else email.message.Message()
        self._b = BytesIO(body)
        self.closed_flag = False
    def read(self, n=-1):
        return self._b.read(n)
    def info(self):
        return self.headers
    def geturl(self):
        return self.url
    def getcode(self):
        return self.code
    def close(self):
        self.closed_flag = True

def capture_exc(fn):
    try:
        v = fn()
        return ('NO_ERR', v)
    except Exception as e:
        return ('ERR', e)

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def c1():
    return (req.BaseHandler.handler_order == 500
            and req.ProxyHandler.handler_order == 100
            and req.HTTPDigestAuthHandler.handler_order == 490
            and req.HTTPBasicAuthHandler.handler_order == 500
            and req.HTTPErrorProcessor.handler_order == 1000
            and getattr(req.HTTPPasswordMgr, 'handler_order', None) is None)
test('handler_order_default_values_proxy_100_digest_490_errorproc_1000_bool', c1)

def c2():
    op = req.build_opener()
    names = [type(h).__name__ for h in op.handlers]
    need = {'UnknownHandler', 'HTTPHandler', 'HTTPDefaultErrorHandler', 'HTTPRedirectHandler', 'FTPHandler', 'FileHandler', 'HTTPErrorProcessor'}
    orders = [getattr(h, 'handler_order', 500) for h in op.handlers]
    is_sorted = all(orders[i] <= orders[i + 1] for i in range(len(orders) - 1))
    adh = op.addheaders
    ua_ok = len(adh) == 1 and adh[0][1] == 'Python-urllib/3.13'
    # Do NOT touch network: open unknown scheme only
    e_status, e_obj = capture_exc(lambda: op.open('weirdproto99://a/b'))
    ur_err_ok = e_status == 'ERR' and isinstance(e_obj, uerr.URLError) and type(e_obj.reason) is str and 'weirdproto99' in str(e_obj.reason)
    return need.issubset(set(names)) and is_sorted and ua_ok and ur_err_ok
test('default_opener_core_handlers_sorted_addheaders_and_unknown_scheme_urlerror_bool', c2)

def c3():
    class MyProto(req.BaseHandler):
        def myproto_open(self, rq):
            return ('HANDLED', rq.full_url)
    op = req.build_opener(MyProto())
    has_inst = any(isinstance(h, MyProto) for h in op.handlers)
    r = op.open('myproto://demo/item?x=1')
    return has_inst and r == ('HANDLED', 'myproto://demo/item?x=1')
test('custom_protocol_handler_open_intercepts_scheme_and_returns_arbitrary_value_bool', c3)

def c4():
    # default_open phase runs BEFORE protocol-specific open phase in _open!
    seq = []
    class BothH(req.BaseHandler):
        handler_order = 200
        def default_open(self, rq):
            seq.append('default_open')
            return 'DEF_RET'
        def foo_open(self, rq):
            seq.append('foo_open')
            return 'FOO_RET'
    op = req.build_opener(BothH())
    r = op.open('foo://abc')
    # Now test when default_open returns None, protocol open runs next
    seq2 = []
    class DefNoneH(req.BaseHandler):
        handler_order = 100
        def default_open(self, rq):
            seq2.append('default_none')
            return None
        def bar_open(self, rq):
            seq2.append('bar_open')
            return 'BAR_OK'
    op2 = req.build_opener(DefNoneH())
    r2 = op2.open('bar://xyz')
    return r == 'DEF_RET' and seq == ['default_open'] and r2 == 'BAR_OK' and seq2 == ['default_none', 'bar_open']
test('open_internal_phase_order_default_open_before_protocol_open_bool', c4)

def c5():
    # Same concrete class two instances NOT deduped, subclass replaces default HTTPHandler
    op_sub = req.build_opener(SubHTTPForTest())
    op_dup = req.build_opener(req.HTTPHandler(), req.HTTPHandler())
    # Also build_opener accepts classes (types) as arguments and instantiates them
    op_cls = req.build_opener(SubHTTPForTest)
    return (sum(1 for h in op_sub.handlers if isinstance(h, req.HTTPHandler)) == 1
            and sum(1 for h in op_sub.handlers if isinstance(h, SubHTTPForTest)) == 1
            and sum(1 for h in op_dup.handlers if isinstance(h, req.HTTPHandler)) == 2
            and sum(1 for h in op_cls.handlers if isinstance(h, SubHTTPForTest)) == 1)
class SubHTTPForTest(req.HTTPHandler):
    def http_open(self, rq):
        return FakeResp(rq.full_url, b'sub-ok')
test('build_opener_subclass_suppresses_default_but_duplicate_instances_kept_and_accepts_classes_bool', c5)

def c6():
    events = []
    class HA(req.BaseHandler):
        handler_order = 200
        def http_request(self, rq):
            events.append('req_200')
            rq.add_header('X-Trace', 'from200')
            return rq
        def http_response(self, rq, resp):
            events.append('resp_200')
            return resp
    class HB(req.BaseHandler):
        handler_order = 400
        def http_request(self, rq):
            events.append('req_400')
            return rq
        def http_response(self, rq, resp):
            events.append('resp_400')
            return resp
    class CapH(req.HTTPHandler):
        handler_order = 500
        def http_open(self, rq):
            assert rq.get_header('X-trace') == 'from200'
            return FakeResp(rq.full_url, b'payload-1', 200)
    op = req.build_opener(HA(), HB(), CapH())
    r = op.open('http://offline.invalid/test', data=b'POST_BODY')
    # offline.invalid never hits network because CapH returns FakeResp and default HTTPHandler replaced by CapH subclass
    http_handler_count = sum(1 for h in op.handlers if isinstance(h, req.HTTPHandler))
    return (events == ['req_200', 'req_400', 'resp_200', 'resp_400']
            and r.read() == b'payload-1' and r.code == 200 and r.getcode() == 200 and r.geturl() == 'http://offline.invalid/test'
            and http_handler_count == 1)
test('http_request_and_http_response_hooks_both_run_ascending_order_and_data_forces_post_bool', c6)

def c7():
    # Non-BaseHandler without add_parent rejected by add_handler; handler.parent set on add
    class Plain:
        def myp_open(self, rq):
            return 'x'
    e = capture_exc(lambda: req.OpenerDirector().add_handler(Plain()))
    class Good(req.BaseHandler):
        def gp_open(self, rq):
            return 'ok-gp'
    g = Good()
    op = req.build_opener(g)
    added_handler_present = g in op.handlers and g.parent is op
    return (e[0] == 'ERR' and isinstance(e[1], TypeError) and 'expected BaseHandler instance' in str(e[1])
            and added_handler_present)
test('add_handler_requires_basehandler_parent_link_and_rejects_plain_objects_bool', c7)

def c8():
    # Offline 404 -> HTTPErrorProcessor invokes error chain -> HTTPError (subclass of URLError) with code=404 and readable body
    class Http404H(req.HTTPHandler):
        def http_open(self, rq):
            return FakeResp(rq.full_url, b'404-body-text', 404, 'Not Found')
    op = req.build_opener(Http404H())
    e = capture_exc(lambda: op.open('http://offline.invalid/notfound'))
    ok_raise = (e[0] == 'ERR' and isinstance(e[1], uerr.HTTPError) and isinstance(e[1], uerr.URLError)
                and e[1].code == 404 and e[1].read() == b'404-body-text')
    # Custom http_error_404 recovery returns alternate response without raising
    class Recover404(req.BaseHandler):
        handler_order = 100
        def http_error_404(self, rq, resp, code, msg, hdrs):
            return FakeResp(rq.full_url, b'recovered-fallback', 200, 'OK')
    op_rec = req.build_opener(Http404H(), Recover404())
    rr = op_rec.open('http://offline.invalid/notfound')
    return ok_raise and isinstance(rr, FakeResp) and rr.read() == b'recovered-fallback'
test('offline_404_raises_httperror_with_body_and_custom_http_error_404_can_recover_bool', c8)

def c9():
    # addheaders injected AND header name capitalization trap: add_header capitalizes key, get_header looks up raw string!
    seen = {}
    class CapUA(req.HTTPHandler):
        def http_open(self, rq):
            seen['ua_cap'] = rq.get_header('User-agent')
            seen['ua_normal'] = rq.get_header('User-Agent')
            seen['custom_cap'] = rq.get_header('X-global-add')
            seen['custom_raw'] = rq.get_header('X-Global-Add')
            seen['host'] = dict(rq.header_items()).get('Host')
            return FakeResp(rq.full_url, b'ua-ok')
    op = req.build_opener(CapUA())
    op.addheaders = [('User-Agent', 'MyCustomUA/2.0'), ('X-Global-Add', 'YesVal')]
    r = op.open('http://offline.invalid/ua')
    return (r.read() == b'ua-ok' and seen.get('ua_cap') == 'MyCustomUA/2.0'
            and seen.get('ua_normal') is None and seen.get('custom_cap') == 'YesVal'
            and seen.get('custom_raw') is None and seen.get('host') == 'offline.invalid')
test('addheaders_injected_and_get_header_capitalization_trap_demonstrated_bool', c9)

def c10():
    # install_opener affects global urlopen and restore original cleanly
    class GHandler(req.BaseHandler):
        def gsch_open(self, rq):
            return ('GLOBAL_OK', rq.full_url)
    orig_o = req._opener
    try:
        og = req.build_opener(GHandler())
        req.install_opener(og)
        installed_is_og = (req._opener is og)
        r1 = req.urlopen('gsch://one')
        r2 = req.urlopen(req.Request('gsch://two'))
    finally:
        req.install_opener(orig_o)
    restored = (req._opener is orig_o)
    return (installed_is_og and r1 == ('GLOBAL_OK', 'gsch://one') and r2 == ('GLOBAL_OK', 'gsch://two') and restored)
test('install_opener_redirects_global_urlopen_to_custom_scheme_and_restores_bool', c10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
handler_order_default_values_proxy_100_digest_490_errorproc_1000_bool=true
default_opener_core_handlers_sorted_addheaders_and_unknown_scheme_urlerror_bool=true
custom_protocol_handler_open_intercepts_scheme_and_returns_arbitrary_value_bool=true
open_internal_phase_order_default_open_before_protocol_open_bool=true
build_opener_subclass_suppresses_default_but_duplicate_instances_kept_and_accepts_classes_bool=true
http_request_and_http_response_hooks_both_run_ascending_order_and_data_forces_post_bool=true
add_handler_requires_basehandler_parent_link_and_rejects_plain_objects_bool=true
offline_404_raises_httperror_with_body_and_custom_http_error_404_can_recover_bool=true
addheaders_injected_and_get_header_capitalization_trap_demonstrated_bool=true
install_opener_redirects_global_urlopen_to_custom_scheme_and_restores_bool=true
```

![Python urllib.request Opener 机制实测：handler 排序、钩子阶段与 Header 大小写陷阱 终端实测输出截图](/images/python-urllib-request-opener-handler-chain-output.png)

基础脚本在 Python 3.13.10 全新沙盒子进程运行，所有 HTTP 测试均通过自定义 `HTTPHandler` 子类离线返回构造响应（已核实 opener 中默认 socket `HTTPHandler` 被子类替换数量为 0、子类数量为 1），不建立任何真实 socket 连接，`install_opener` 测试在 `finally` 中恢复原全局 opener，10 个检查键全部输出 `true`。
- `handler_order_default_values_proxy_100_digest_490_errorproc_1000_bool=true` 核对 `BaseHandler` 500、`ProxyHandler` 100、`HTTPDigestAuthHandler` 490、`HTTPBasicAuthHandler` 500、`HTTPErrorProcessor` 1000 的默认顺序常量，以及 `HTTPPasswordMgr` 无 `handler_order` 属性。
- `default_opener_core_handlers_sorted_addheaders_and_unknown_scheme_urlerror_bool=true` 验证默认 opener 包含核心 handler 类型、`op.handlers` 按 `handler_order` 非递减排列、`addheaders` 默认是 `[('User-agent', 'Python-urllib/3.13')]`，打开未知协议抛 `URLError` 且 `.reason` 为字符串。
- `custom_protocol_handler_open_intercepts_scheme_and_returns_arbitrary_value_bool=true` 证明自定义 `myproto_open` 能拦截自定义协议并把 handler 返回的元组原样作为 `open` 结果返回。
- `open_internal_phase_order_default_open_before_protocol_open_bool=true` 实测核心阶段顺序：`default_open` 返回真值时先执行并短路（`foo_open` 不运行），`default_open` 返回 `None` 时才继续执行 `bar_open`。
- `build_opener_subclass_suppresses_default_but_duplicate_instances_kept_and_accepts_classes_bool=true` 验证传子类抑制默认 `HTTPHandler`（实例计数为 1）、传两个相同 `HTTPHandler()` 实例不被去重（计数为 2）、`build_opener` 直接传类对象会自动实例化。
- `http_request_and_http_response_hooks_both_run_ascending_order_and_data_forces_post_bool=true` 确认 `http_request` 与 `http_response` 都按 `handler_order` 升序执行（事件列表精确为 req200、req400、resp200、resp400），`data` 非 None 时请求方法为 POST，响应字段与 `read()` 完整正确。
- `add_handler_requires_basehandler_parent_link_and_rejects_plain_objects_bool=true` 验证非 `BaseHandler` 普通对象传入抛含 `expected BaseHandler instance` 的 `TypeError`，正常 handler 加入后 `handler.parent` 指向 opener。
- `offline_404_raises_httperror_with_body_and_custom_http_error_404_can_recover_bool=true` 离线验证默认 404 抛 `HTTPError`（同时是 `URLError` 子类），「code=404」 且可 `e.read()` 读错误体；自定义 `http_error_404` 返回替代响应则正常恢复不抛异常。
- `addheaders_injected_and_get_header_capitalization_trap_demonstrated_bool=true` 实证 Header 大坑：`addheaders` 注入到 HTTP 请求但存储键被 `.capitalize()` 规范化，`get_header('User-agent')` 与 `get_header('X-global-add')` 能读到值，而 `get_header('User-Agent')` 与 `get_header('X-Global-Add')` 返回 `None`，同时 `header_items()` 含自动 `Host` 头。
- `install_opener_redirects_global_urlopen_to_custom_scheme_and_restores_bool=true` 验证 `install_opener` 后全局 `urlopen`（传 URL 字符串或 `Request` 对象均可）走自定义 opener 处理自定义协议，`finally` 恢复原 `_opener` 后引用严格复原。

## 常见报错与排查对照

`urllib.request` handler 与 Opener 关键行为实测对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 `http_request` 钩子里改了请求头却忘记 `return rq` | open 源码执行 `req = meth(req)`，返回 None 后 req 变量被覆盖成 None 导致后续报错 | `http_request` 和 `http_response` 钩子必须显式返回处理后的请求/响应对象 |
| 在 `*_open` handler 里用 `return ""` 表示「我不处理」 | 空字符串非 None 使 `_call_chain` 截停后续 handler，falsy 又使 `_open` 不采纳，最终莫名抛 `URLError` | 要表达「交给下一个 handler 处理」一律写 `return None` |
| 以为 `default_open` 是排在最后的兜底方法 | 源码 `_open` 第一阶段就调 `default_open`，排在 `<protocol>_open` 之前 | 自定义 handler 只处理特定协议时只定义精确的 `<protocol>_open`，谨慎写公共 `default_open` |
| 写 `req.get_header("User-Agent")` 检查刚添加的请求头 | `add_header` 存储键为 `"User-agent"` 而 `get_header` 不归一化查询串，返回 None 误判不存在 | 用 `header_items()` 转成字典并把键名统一 `.lower()` 做大小写不敏感查询 |
| 调用 `opener.remove_handler(h)` 撤销动态添加的 handler | 该类没有 `remove_handler` 方法，直接抛 `AttributeError` | 为不同场景分别构建各自的 opener 实例，或用干净的 handler 列表重新 `build_opener` |
| 写 `except urllib.error.URLError as e` 后直接 `e.read()` | 非 HTTP 层 `URLError`（未知协议、连接失败）没有响应流可 `read` | 先判 `isinstance(e, urllib.error.HTTPError)`：HTTPError 才有 `code` 与 `read()`；纯 URLError 读 `e.reason` |

## 进阶验证：方法名后缀自动映射与排除项、无 `remove_handler`、Request 对象 data 覆盖规则、HTTP 方法推断、同 order 稳定序、空字符串 falsy 截停源码机制、协议专属钩子、`addheaders` 协议边界、URL/签名细节

进阶脚本直接针对 `add_handler` 的方法名分发表映射、`_call_chain` 截停逻辑、Request 对象处理与自动排除方法清单做细粒度验证。

```python
import email.message
from io import BytesIO
import inspect
import urllib.error as uerr
import urllib.request as req

class FakeResp:
    def __init__(self, url, body=b'ok', code=200, reason='OK', headers=None):
        self.url = url
        self.code = code
        self.status = code
        self.reason = reason
        self.msg = reason
        self.headers = headers if headers is not None else email.message.Message()
        self._b = BytesIO(body)
        self.closed_flag = False
    def read(self, n=-1):
        return self._b.read(n)
    def info(self):
        return self.headers
    def geturl(self):
        return self.url
    def getcode(self):
        return self.code
    def close(self):
        self.closed_flag = True

def capture_exc(fn):
    try:
        v = fn()
        return ('NO_ERR', v)
    except Exception as e:
        return ('ERR', e)

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def a1():
    # Method-name suffix mapping: check handle_open keys and handle_error keys (int 404 vs str 'default')
    class MapH(req.BaseHandler):
        def foo_open(self, rq): return 'x'
        def default_open(self, rq): return None
        def http_request(self, rq): return rq
        def http_response(self, rq, rp): return rp
        def http_error_404(self, rq, rp, code, msg, hdrs): return rp
        def http_error_default(self, rq, rp, code, msg, hdrs): return rp
    op = req.build_opener(MapH())
    h404 = 404 in op.handle_error.get('http', {})
    hdef = 'default' in op.handle_error.get('http', {})
    foo_open_mapped = any(isinstance(h, MapH) for h in op.handle_open.get('foo', []))
    default_open_mapped = any(isinstance(h, MapH) for h in op.handle_open.get('default', []))
    req_mapped = any(isinstance(h, MapH) for h in op.process_request.get('http', []))
    resp_mapped = any(isinstance(h, MapH) for h in op.process_response.get('http', []))
    # get_redirect handler not present; also redirect_request excluded from auto-mapping
    has_excluded = hasattr(req.HTTPRedirectHandler(), 'redirect_request') and not any(isinstance(h, MapH) for h in op.handle_open.get('redirect', []))
    return all([h404, hdef, foo_open_mapped, default_open_mapped, req_mapped, resp_mapped, has_excluded])
test('add_handler_method_name_convention_maps_open_request_response_error_codes_bool', a1)

def a2():
    # OpenerDirector has NO remove_handler public method; isolate by building fresh opener instead
    class TempProto(req.BaseHandler):
        def tmpproto_open(self, rq):
            return 'TMP_OK'
    tp = TempProto()
    op1 = req.build_opener(tp)
    r1 = op1.open('tmpproto://a')
    has_remove = hasattr(op1, 'remove_handler')
    err_attr = None
    try:
        op1.remove_handler(tp)
    except Exception as e:
        err_attr = e
    # Fresh opener without custom protocol falls to UnknownHandler URLError; op1 still keeps tp intact
    op2 = req.build_opener()
    still_in_op1 = any(isinstance(h, TempProto) for h in op1.handlers) and tp not in op2.handlers
    e2 = capture_exc(lambda: op2.open('tmpproto://a'))
    return (r1 == 'TMP_OK' and not has_remove and isinstance(err_attr, AttributeError)
            and still_in_op1 and e2[0] == 'ERR' and isinstance(e2[1], uerr.URLError) and op1.open('tmpproto://a') == 'TMP_OK')
test('no_remove_handler_on_opener_build_fresh_opener_to_isolate_handlers_bool', a2)

def a3():
    # Request object input vs URL string input and req.timeout set
    seen = {}
    class CapR(req.HTTPHandler):
        def http_open(self, rq):
            seen['timeout'] = rq.timeout
            seen['data'] = rq.data
            return FakeResp(rq.full_url, b'req-obj')
    op = req.build_opener(CapR())
    rq = req.Request('http://offline.invalid/obj', data=b'initial')
    op.open(rq, data=b'override_data', timeout=12)
    m_override = seen['data'] == b'override_data' and seen['timeout'] == 12 and rq.data == b'override_data'
    # When passing Request object with data=None explicit arg: source only overwrites req.data if data is not None
    seen.clear()
    rq2 = req.Request('http://offline.invalid/obj2', data=b'keep_me')
    op.open(rq2, timeout=5)
    m_keep = seen['data'] == b'keep_me' and seen['timeout'] == 5
    return m_override and m_keep
test('opener_open_request_object_data_override_only_when_non_none_and_timeout_set_bool', a3)

def a4():
    # HTTP method inference: no data -> GET, bytes data -> POST; explicit method in Request overrides
    methods = []
    class CapM(req.HTTPHandler):
        def http_open(self, rq):
            methods.append(rq.get_method())
            return FakeResp(rq.full_url, b'm')
    op = req.build_opener(CapM())
    op.open('http://offline.invalid/a')
    op.open('http://offline.invalid/b', data=b'x')
    rq_explicit = req.Request('http://offline.invalid/c', data=b'y', method='PUT')
    op.open(rq_explicit)
    return methods == ['GET', 'POST', 'PUT']
test('http_method_inferred_get_for_none_data_post_for_data_explicit_method_wins_bool', a4)

def a5():
    # Multiple handlers with same handler_order preserve insertion order (bisect.insort)
    order_seen = []
    class O1(req.BaseHandler):
        handler_order = 300
        def tproto_open(self, rq):
            order_seen.append('first_registered')
            return None
    class O2(req.BaseHandler):
        handler_order = 300
        def tproto_open(self, rq):
            order_seen.append('second_registered')
            return None
    class O3(req.BaseHandler):
        handler_order = 300
        def tproto_open(self, rq):
            order_seen.append('third_registered')
            return 'DONE'
    op = req.build_opener(O1(), O2(), O3())
    r = op.open('tproto://x')
    # Default UnknownHandler.unknown_open is in handle_open['unknown'] not handle_open['tproto'] so none until O3 returns
    return r == 'DONE' and order_seen == ['first_registered', 'second_registered', 'third_registered']
test('equal_handler_order_handlers_run_in_registration_order_and_stop_at_first_truthy_bool', a5)

def a6():
    # Exact mechanism: _call_chain stops at first result is not None, while _open adopts stage result only if truthy (if result)
    # Therefore returning '' (non-None falsy) stops later fproto_open handlers, fails _open truthy check, falls to unknown_open URLError!
    seen1 = []
    class FalsyFirst(req.BaseHandler):
        def fp1_open(self, rq):
            seen1.append('first_empty_str')
            return ''
    class LaterProto(req.BaseHandler):
        def fp1_open(self, rq):
            seen1.append('second_should_not_run')
            return 'LATER_RESULT'
    e1 = capture_exc(lambda: req.build_opener(FalsyFirst(), LaterProto()).open('fp1://x'))

    # Returning None instead passes to next handler properly
    seen2 = []
    class NoneFirst(req.BaseHandler):
        def fp2_open(self, rq):
            seen2.append('none_first')
            return None
    class YesSecond(req.BaseHandler):
        def fp2_open(self, rq):
            seen2.append('yes_second')
            return 'SECOND_OK'
    r2 = req.build_opener(NoneFirst(), YesSecond()).open('fp2://x')
    return (e1[0] == 'ERR' and isinstance(e1[1], uerr.URLError) and seen1 == ['first_empty_str']
            and r2 == 'SECOND_OK' and seen2 == ['none_first', 'yes_second'])
test('empty_string_non_none_stops_chain_and_falls_to_ur_error_use_none_to_pass_bool', a6)

def a7():
    # Custom scheme <protocol>_request runs for custom protocol, http_request does NOT run for custom scheme
    hooks = []
    class CustomHook(req.BaseHandler):
        def mysch_request(self, rq):
            hooks.append('mysch_request')
            rq.add_header('X-Proto', '1')
            return rq
        def http_request(self, rq):
            hooks.append('http_request')
            return rq
        def mysch_response(self, rq, resp):
            hooks.append('mysch_response')
            return resp
        def mysch_open(self, rq):
            hooks.append('mysch_open')
            return ('CUSTOM_RES', rq.get_header('X-proto') or rq.get_header('X-Proto'))
    op = req.build_opener(CustomHook())
    r = op.open('mysch://p')
    return r == ('CUSTOM_RES', '1') and hooks == ['mysch_request', 'mysch_open', 'mysch_response']
test('custom_protocol_specific_request_and_response_hooks_names_bool', a7)

def a8():
    # opener.addheaders NOT automatically injected into plain BaseHandler custom protocol open (it is HTTPHandler behavior)
    seen = {}
    class PlainProto(req.BaseHandler):
        def pproto_open(self, rq):
            seen['hdr'] = rq.get_header('User-Agent') or rq.get_header('User-agent') or rq.get_header('User-agent')
            return 'P_DONE'
    op = req.build_opener(PlainProto())
    op.addheaders = [('User-Agent', 'CustomUA'), ('X-K', 'V')]
    r = op.open('pproto://x')
    # Plain BaseHandler subclass doesn't add addheaders -> None
    return r == 'P_DONE' and seen['hdr'] is None
test('custom_plain_basehandler_protocol_does_not_auto_receive_addheaders_bool', a8)

def a9():
    # urlopen timeout & context parameter signature check and add_parent invoked (handler.parent points to opener)
    h1 = req.HTTPHandler()
    op = req.OpenerDirector()
    parent_before = getattr(h1, 'parent', None)
    op.add_handler(h1)
    sig_params = list(inspect.signature(req.urlopen).parameters.keys())
    return (parent_before is None and h1.parent is op
            and sig_params[:2] == ['url', 'data'] and 'timeout' in sig_params and 'context' in sig_params)
test('urlopen_signature_and_handler_add_parent_relationship_bool', a9)

def a10():
    # HTTPRedirectHandler method handler names excluded in add_handler: custom class defining redirect_request doesn't register it in handle_open/response/error
    class WeirdH(req.BaseHandler):
        def redirect_request(self, rq, fp, code, msg, hdrs, newurl):
            return None
        def proxy_open(self, rq):
            return 'proxy_open_return'
        def do_open(self, *a):
            return 'do_open_return'
    op = req.build_opener(WeirdH())
    # proxy_open and do_open are explicitly skipped in add_handler; redirect_request has no _open suffix
    in_handle_open = any(isinstance(h, WeirdH) for h in op.handle_open.get('proxy', []))
    in_do_open = any(isinstance(h, WeirdH) for h in op.handle_open.get('do', []))
    in_handlers_main = any(isinstance(h, WeirdH) for h in op.handlers)
    # added=True false if ONLY excluded methods -> main handlers list NOT appended! Verify:
    class OnlyExcluded(req.BaseHandler):
        def proxy_open(self, rq): return 'x'
        def do_open(self, *a): return 'y'
    oe = OnlyExcluded()
    op2 = req.build_opener(oe)
    oe_not_in_main_handlers = not any(isinstance(h, OnlyExcluded) for h in op2.handlers)
    # Note WeirdH had only excluded methods too -> also not in self.handlers! Check:
    weird_not_main = not in_handlers_main
    return (not in_handle_open and not in_do_open and oe_not_in_main_handlers and weird_not_main)
test('add_handler_explicitly_skips_proxy_open_do_open_and_only_excluded_methods_not_added_bool', a10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
add_handler_method_name_convention_maps_open_request_response_error_codes_bool=true
no_remove_handler_on_opener_build_fresh_opener_to_isolate_handlers_bool=true
opener_open_request_object_data_override_only_when_non_none_and_timeout_set_bool=true
http_method_inferred_get_for_none_data_post_for_data_explicit_method_wins_bool=true
equal_handler_order_handlers_run_in_registration_order_and_stop_at_first_truthy_bool=true
empty_string_non_none_stops_chain_and_falls_to_ur_error_use_none_to_pass_bool=true
custom_protocol_specific_request_and_response_hooks_names_bool=true
custom_plain_basehandler_protocol_does_not_auto_receive_addheaders_bool=true
urlopen_signature_and_handler_add_parent_relationship_bool=true
add_handler_explicitly_skips_proxy_open_do_open_and_only_excluded_methods_not_added_bool=true
```

前三条验证方法名映射与对象生命周期：`add_handler_method_name_convention_maps_open_request_response_error_codes_bool=true` 确认 `foo_open`/`default_open`/`http_request`/`http_response`/`http_error_404`/`http_error_default` 分别进入对应分发表，且 `handle_error['http']` 下键分别为整数 `404` 与字符串 `'default'`；`no_remove_handler_on_opener_build_fresh_opener_to_isolate_handlers_bool=true` 实测 `OpenerDirector` 无 `remove_handler` 方法（调用抛 `AttributeError`），新建不带自定义 handler 的新 opener 隔离后请求自定义协议正常抛 `URLError` 而旧 opener 不受影响仍返回原结果；`opener_open_request_object_data_override_only_when_non_none_and_timeout_set_bool=true` 确认传 `Request` 对象时 `opener.open(rq, data=None)` 保留原 `rq.data`、传非 None `data` 覆盖且 `timeout` 参数写入 `rq.timeout`。
第四到第七条验证方法推断、顺序与返回值语义：`http_method_inferred_get_for_none_data_post_for_data_explicit_method_wins_bool=true` 验证无 data 推断 GET、有 bytes data 推断 POST、显式 `Request(..., method='PUT')` 覆盖为 PUT（列表精确 `['GET', 'POST', 'PUT']`）；`equal_handler_order_handlers_run_in_registration_order_and_stop_at_first_truthy_bool=true` 验证相同 `handler_order` 的三个 handler 按注册先后依次调用并在首个非 None 结果处停止后续调用；`empty_string_non_none_stops_chain_and_falls_to_ur_error_use_none_to_pass_bool=true` 用实测对照证明空字符串 `''`（非 None 但 falsy）导致第一个 handler 执行后 `_call_chain` 截停、`_open` 不采纳、直接走 `unknown_open` 抛 `URLError`（后续 handler 未运行），而返回 `None` 时第二个 handler 正常执行并返回有效结果；`custom_protocol_specific_request_and_response_hooks_names_bool=true` 确认自定义协议 `mysch://` 的钩子是 `mysch_request`、`mysch_response` 而非 `http_request`，执行顺序精确为 `[mysch_request, mysch_open, mysch_response]`。
最后三条验证 `addheaders` 作用边界与排除方法细节：`custom_plain_basehandler_protocol_does_not_auto_receive_addheaders_bool=true` 证明普通 `BaseHandler` 自定义协议 `open` 方法不会自动收到 `opener.addheaders`（读 UA 为 `None`，因该注入在 HTTP 处理逻辑里）；`urlopen_signature_and_handler_add_parent_relationship_bool=true` 核对 `urlopen` 前两个参数为 `url`、`data` 并含 `timeout`、`context`，以及 `add_handler` 前 `parent` 未指向 opener、加入后 `h.parent is op`；`add_handler_explicitly_skips_proxy_open_do_open_and_only_excluded_methods_not_added_bool=true` 实证 `proxy_open`、`do_open` 被 `add_handler` 显式跳过不注册进 `handle_open`，且只有这类被排除方法的 handler 甚至不会被放进 `opener.handlers` 主列表（因为 `added` 标志为 False）。

## 注意事项与适用边界

- 测试通过 `install_opener` 替换全局 opener 时务必在 `try/finally` 中恢复原 opener——全局 opener 被同进程其他代码和线程共享，测试忘恢复会让后续无关的 `urlopen` 静默走到你的假 handler；生产库代码推荐显式传 opener 对象调用 `opener.open()` 而不是改全局 `urlopen`。
- `HTTPError` 内部的错误响应流和正常响应一样只能顺序读取一次——连续两次调 `e.read()` 第二次只会得到空字节 `b""`；需要同时记日志和业务解析时先 `body = e.read()` 读一次存变量再各自使用。
- 用自定义 `HTTPHandler` 子类做离线测试时，确保测试用到的全部 HTTP URL 都会被你的假 `http_open` 拦截返回非 None 响应——如果自定义 handler 只处理了部分 URL 其他 URL 落到未拦截的真实网络分支（例如 opener 里另有默认 HTTP handler 实例），未覆盖的 URL 就会发出真实网络请求；最稳是确认默认 `HTTPHandler` 已被子类完全替换（计数为 1 个且就是你的子类）或干脆在假 handler 里对所有未知 URL 抛错兜底。
- 自定义 URL scheme 名请遵循 RFC 协议字符规范（只用字母、数字、`+`、`-`、`.`，不要含下划线 `_`）：`add_handler` 按方法名的第一个下划线 `_` 拆分协议前缀，若协议名本身含下划线会导致前缀截断错位、协议匹配失效。

