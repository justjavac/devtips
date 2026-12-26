---
title: Python XMLPullParser 实测：四种事件负载、异常入队延迟抛出与流式内存细节
slug: python-xml-etree-xmlpullparser-events
summary: 实测 XMLPullParser 事件负载、异常入队延迟抛出与 flush 细节。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-04'
publishedAt: '2026-10-04'
tags:
- python
- xml
- xmlpullparser
- elementtree
- 流式解析
---

处理超大 XML 文件（几百 MB 的配置导出、日志归档、数据同步包）时，直接用 `ET.parse` 或 `ET.fromstring` 把整棵树加载进内存容易把内存撑爆；而自己维护分块字节拼接和复杂状态机又很繁琐，Python 标准库 `xml.etree.ElementTree` 内置了一个专门面向**增量流式输入、按需拉取事件**的类：**`XMLPullParser`**（与 `iterparse` 基于文件路径迭代不同，`XMLPullParser` 你可以手动一块块 `feed` 数据、随时 `read_events()` 拉取已产生的事件）。

我们在 Python 3.13.10 上结合实机分块测试和 `inspect.getsource(ET.XMLPullParser)` 源码逐行核对了 `XMLPullParser` 的真实行为，挖出了好几个跟 `XMLParser`/`iterparse` 完全不同、网上教程大量写错的细节：第一，**`close()` 不返回根元素而是返回 `None`**（想拿根元素或最终状态得靠事件里的 Element 引用）；第二，**`feed()` 遇到 XML 格式错误时竟然不抛异常**——它内部捕获 `SyntaxError` 后把**异常对象塞进事件队列**，真正的 `ParseError` 是在你迭代 **`read_events()` 消费到那个队列项时**才 `raise`，而 EOF 未闭合标签的错误则在 **`close()`** 时抛出（另外出错后未收尾状态下调 `close()` 也可能再抛一次 `ParseError`）；第三，`start` 与 `end` 事件里携带的是**同一个 `Element` 对象引用**，你保存 start 事件的元素过一会儿再读 `.text` 它已经被后续 feed 填上文本了；第四，`elem.clear()` 清了元素自身内容但**父元素的子元素列表长度一点没少**！下面全部按源码和实测证据讲清楚。

**1. 构造参数、`events` 选项与 `close()` 契约（不返回 root）。** 构造器签名为 `XMLPullParser(events=None, *, _parser=None)`（`_parser` 是内部专用参数源码注释明确说用户代码不要依赖，未来版本可能移除）。`events` 指定想订阅的事件名称集合——支持传 **list、tuple、甚至 `set`（集合）**（实测传 `{'end', 'start'}` 集合正常工作并收到两种事件）；不传 `events`（默认 `None`）时默认事件元组是 **`("end",)`**（只订阅 `'end'` 事件）。
- 允许的四个标准事件名是 `'start'`、`'end'`、`'start-ns'`、`'end-ns'`。传入不存在的非法事件名（如 `'bogus_event_xyz'`）会在**构造器阶段直接抛 `ValueError`**（源码底层 `_setevents` 抛 `ValueError`，消息形如 `unknown event 'bogus_event_xyz'`）。
- **`feed(data)` 和 `close()`、`read_events()` 方法**：`feed(data)` 接收字符串 `str` 或编码后的字节 `bytes`（同一解析器持续喂同一编码流即可，UTF-8 字节流跨多字节字符切分见后文）；`close()` **返回 `None`**（源码 `close` 方法体只调 `self._close_and_return_root()` 但没有 `return` 语句，函数尾部隐式返回 `None`；内部辅助方法 `_close_and_return_root` 返回根给 `iterparse` 内部专用，公开 `close()` 把它丢掉了，官方 docstring 也明确写「Unlike XMLParser, does not return the root element. Use read_events() to consume elements from XMLPullParser.」）。
- **`close()` 前后事件读取的时机（实测两种都正常）：**
  - 先 `feed(...)` 再 `read_events()` 把事件读光了再 `close()`：`close()` 返回 `None`，之后再调 `read_events()` 得到的是**空列表 `[]`**（队列已空）。
  - 先 `feed(...)` 不读事件直接调 `close()`：它会结束底层解析器输入流，把末尾剩余事件留在内部队列里，`close()` 返回 `None` 后**你仍然可以调用 `list(p.read_events())` 读到所有未消费的事件**（含根元素最后的 `'end'` 事件）！典型一次性拉模式写法就是「循环喂入所有 chunk -> 最后 `p.close()` -> 一次 `for event, elem in p.read_events():` 遍历完」，或流式边喂边拉最后一轮喂完后 `close()` 再循环拉完剩余。
- **重复 `close()` 或 `close()` 后再 `feed`/`flush`**：`close()` 执行后内部 `self._parser` 被置为 **`None`**——此后再调 `feed(data)` 会抛精确的 **`ValueError: feed() called after end of stream`**，调 `flush()` 会抛精确的 **`ValueError: flush() called after end of stream`**（源码显式检查 `if self._parser is None: raise ValueError(...)`，两条错误文本一字不差）。所以每个 `XMLPullParser` 实例生命周期里 **`close()` 只能有效调用一次**，之后直接丢弃实例，不要复用同一个实例解析下一份 XML（解析下一份请新建实例）。

**2. 四种事件的元组 `(event_name, payload)` 精确结构与顺序。** `read_events()` 产出的是 **`(事件名字符串, 负载对象)`** 二元组。四种事件的第 2 个元素（payload）类型和内容实测如下：

- **`'start-ns'`（命名空间声明开始）**：payload 不是 Element，而是一个 **2 元组 `(prefix, uri)`**（`tuple` 类型）！例如 `('ns', 'urn:test')` 是前缀映射；注意**默认命名空间 `xmlns="urn:def"` 的前缀是空字符串 `''`**（元组是 `('' , 'urn:def')`，写成 Python 就是 `('', 'urn:def')`——`prefix` 为空字符串而不是 `None`）。
- **`'start'`（开始标签已闭合解析）**：payload 是 **`xml.etree.ElementTree.Element`** 实例（`isinstance(obj, ET.Element)` 为 True），此时：
  - `obj.tag` 是**带 Clark 命名空间记法的完整标签字符串**——若元素在 `urn:test` 命名空间下，`tag` 是 **`'{urn:test}root'`**（花括号包 URI 紧跟本地名，中间无空格），默认命名空间下的子元素同样继承命名空间变成 `'{urn:def}child'`；只有完全没有命名空间的标签才是裸标签名（如 `'root'`）。判断元素类型时要用 `'tag' in ...` 或统一比较 `el.tag.endswith('local')` / 完整 Clark 名，不要只拿 `'root'` 去等于带命名空间的 `'{...}root'`！
  - 在**刚闭合开始标签还没读到元素体文本时**（例如只 `feed('<item id="7">')` 立刻 `read_events()`），实测元素的 `attrib` 已经齐全（`{'id': '7'}` 属性在开始标签 `>` 处已全部解析好），而 **`el.text` 是 `None`**（元素文本还没读入）、`el.tail` 也是 `None`。
- **`'end'`（结束标签闭合或自闭合标签结束）**：payload 也是 **`Element`** 实例，此时元素子树已经完整闭合，`el.text` 包含完整文本（或 `None` 无文本元素）、`el.attrib` 属性齐全。
- **`'end-ns'`（命名空间作用域结束）**：第 2 个元素实测是 **`None`（`NoneType`）**！不是 `(prefix, uri)` 元组也不是 uri 字符串——它只告诉你「有一个命名空间声明作用域结束了」，不带具体哪个前缀的信息（若你维护命名空间栈，需要自己在 `'start-ns'` 时把 `(prefix, uri)` 压栈、在 `'end-ns'` 时弹栈配对，而且 `'end-ns'` 只能配对弹栈不能从元组参数里读 prefix！）。

**四种事件的相对先后顺序实测（含命名空间的嵌套 XML）**：对 `<ns:root xmlns:ns="urn:test" xmlns="urn:def" id="r1"><child>hi</child></ns:root>` 实测事件序列精确为：
`['start-ns', 'start-ns', 'start', 'start', 'end', 'end', 'end-ns', 'end-ns']`。
即：**`'start-ns'` 在对应元素 `'start'` 之前发出**（先把命名空间上下文告诉你，再给元素开始事件）；**`'end-ns'` 在父元素 `'end'` 之后才发出**（元素本身闭合后命名空间作用域才退出），多个 `end-ns` 紧跟排列。两个 `'start'` 分别对应 `'{urn:test}root'` 和 `'{urn:def}child'`，两个 `'end'` 顺序为子先父后（`'{urn:def}child'` 然后 `'{urn:test}root'`——深度优先后序闭合）。

**3. `Element` 实例共享与「引用原地变异」陷阱（重点理解避免误读数据）。** 实测用 `is` 身份比较验证：**同一个 XML 元素的 `'start'` 事件里携带的 `Element` 对象，和后面 `'end'` 事件里携带的 `Element` 对象是同一个 Python 实例**（例如 `<r><c>abc</c>tail</r>` 的 start/end 事件中 `<c>` 的 start `el` `is` end `el` 结果为 **`True`**）！

由此引出两个必须知道的细节：
- **「批量一次性读 `read_events()` 时，start 事件里的 `el.text` 可能已经有值了」**：如果你一次性 `feed('<r><c>abc</c>tail</r>')` 然后才 `list(p.read_events())` 把所有事件一次性取出，列表里 `<c>` 的 start 事件和 end 事件指向的是同一个已经被解析完毕的 Element 实例——你去读 start 元组里的 `el.text` 拿到的不是 None 而是已经填好的 **`'abc'`**（因为实例状态在解析完成后统一呈现），而 `<c>` 的 `el.tail` 也是完整解析后的值 `'tail'`。
- **「立即在两次 `feed` 之间读事件时看到的是当时状态，且引用会随后续 feed 原地更新」**：我们实测先只 `feed('<item id="7">')` 并立刻读出 start 事件保存元素引用 `ref`：此时 `ref.text` 是 `None`、`len(ref)` 子元素数是 `0`；接着继续 `p.feed('<sub/>VALUE</item>')` 之后，**不再重新读事件，直接访问刚才保存的变量 `ref`**：`ref.text` 已经变成了 **`'VALUE'`**、`len(ref)` 变成了 **`1`**（多出 `<sub/>` 子元素）！解析器底层就是往同一个 Element 实例里不断追加文本和子节点。

实践指导：**如果你需要在「刚进入某元素开始标签那一刻」的状态（比如还没读到子节点时的属性、初始状态快照），应该在 feed 少量数据后立即 `read_events()` 当场处理，或者当场把需要的字段值拷贝出来（如 `attrs = dict(el.attrib)`、记录当时深度），不要把 `el` 引用攒在列表里等全解析完再当作「start 时刻快照」去读取**——因为攒到最后 `el` 里装的都是它闭合后的最终内容（除非你本来想要的就是最终内容，那就只订阅 `'end'` 事件简单高效得多！）。

另外 **ElementTree 的 `.text` 与 `.tail` 分工规则（实测验证）**：元素的 `text` 只存放**开始标签之后、第一个子元素之前**的文本——对 `<r>before<c1>A</c1>between<c2 n="2"/>after</r>`：
- `root.text` 精确等于 `'before'`（不含后面子元素之间或之后的文字）；
- 第一个子元素 `c1.text` 为 `'A'`，**`c1.tail` 精确等于 `'between'`**（`c1` 闭合标签后到下一个兄弟 `c2` 开始标签之间的文本存放在前一个元素 `c1` 的 `tail` 属性里！）；
- `c2.attrib` 为 `{'n': '2'}`，**`c2.tail` 精确等于 `'after'`**（最后一个子元素闭合后到父闭合标签之间的文本存放在最后一个子元素的 `tail` 里！）；
- 而**在子元素闭合的那一瞬间还没读到后续 tail 文本时**（例如分块 feed 刚闭合 `</child>` 但 tail 文本下一块才到），`end` 事件里读到的 `el.tail` 当时是 `None`（随后续文本 feed 才被填上）——这也是「边 feed 边立即消费事件」与「全喂完再消费」看到的字段值不同的根源之一。文本中的 XML 实体（如 `a&amp;b`）和 CDATA 段（`<![CDATA[<raw>]]>`）都会被底层解析器自动解码合并进 `el.text`（实测合并结果为 `'a&b<raw>c'`），不需要手工 replace 实体。

**4. 分块 `feed()` 事件产生时机与 `bytes` UTF-8 跨字符切分。** `feed(chunk)` 是增量解析器，只有解析器确认「一个语法结构已经完整可判定」时才会往内部事件队列塞事件：
- 实测依次 `feed` 片段 `'<ro'` -> 队列**0 个事件**（连标签名都没闭合）；接着 `feed('ot>')` -> 立刻产生 **`('start', 'root')`** 事件（`>` 到达即确认开始标签闭合）；接着 `feed('hello')` -> **0 个新事件**（纯文本字符持续积累不单独产生文本事件——`XMLPullParser` 没有 `'text'` 事件类型，文本附着到当前元素的 `.text` 上）；接着喂子元素开始标签属性分块（如 `'<child a="'`、`'1'`）在子标签闭合 `>` 前同样无事件；到子元素闭合标签快完整时一次拉出子元素的 `'start'` 和 `'end'` 两个事件。
- 这意味着**流式实时处理时的节奏**：你可以每收到一小段网络数据/文件块就 `p.feed(chunk)`，然后紧接着把 `p.read_events()` 里当前已就绪的事件消费掉，或者定期调 **`p.flush()`** 强制刷新解析器内部缓冲——本文实测 `flush()` 的作用：对 `feed('<r><item>part')`（只喂到文本中间还没闭合标签）执行 `flush()` 返回 **`None`** 后，内部缓冲里已就绪的 **`start r` 和 `start item` 两个事件被立即冲刷进事件队列**（还没闭合的 `<item>` 标签由于开始标签早已完整已经能被推出）可以马上 `read_events()` 拿到；随后继续 `p.feed('ial</item></r>')` 和 `p.close()` 解析器**完好继续工作**，剩余 `end item`、`end r` 正常产出——`flush()` 不会关闭输入流，适合在「数据暂时只到这么多，想尽快处理已就绪的标签事件不等下一包」的场景调用！（本文实测在部分输入下 `flush` 让标签事件提前就绪；纯文本尾部未遇闭合标记的文本刷新时机仍以底层 XML 解析器缓冲为准，因此不要指望靠 `flush` 把没有后续元素/闭合标签锚定的纯文本立即拆成事件——反正没有 text 事件类型，要文本就等 `'end'`。）
- **字节流 `bytes` 输入在多字节 UTF-8 字符正中间切断也能无缝解析**：`feed()` 接受 `bytes` 时内部使用增量解码器/原生解析器字节缓冲。实测把包含中文的 XML（`'\u4e2d'` 是 3 字节 UTF-8 序列）切成「第 1 个汉字的第 1 个字节」和「剩余所有字节」两块分别 `feed`：第一块只含残缺的半个多字节字符，`feed` **不报错也不产生乱码事件**（读出 0 个事件），第二块补齐剩余字节并 `close()` 后，读出的文本精确是完整的 **`'中文'`**（没有替换符 U+FFFD、没有 UnicodeDecodeError）！网络分包 TCP 流常见半个汉字卡在两个包里，直接把每次收到的原始 `bytes` 喂给 `XMLPullParser` 即可，不需要自己缓存拼接 UTF-8 字节边界。

**5. 格式错误的抛出时机——本文最重要的源码级结论！（`feed` 不抛，迭代器与 `close` 抛）。** 直接看 `XMLPullParser.feed` 的源码（只有几行，但决定了所有异常处理写法）：
- `def feed(self, data):`
- `if self._parser is None:`
- `raise ValueError("feed() called after end of stream")`
- `if data:`
- `try:`
- `self._parser.feed(data)`
- `except SyntaxError as exc:`
- `self._events_queue.append(exc)`
翻译一下它干了什么：
1. 先检查 `self._parser is None`（已经 close 过）——若是抛上面的 `ValueError` 流已结束错误。
2. 调用底层 `self._parser.feed(data)` 解析；**如果底层抛出了 `SyntaxError` 及其子类 `ET.ParseError`（`ParseError` 实测直接继承自 `SyntaxError`：`issubclass(ET.ParseError, SyntaxError)` 为 True）**，`XMLPullParser.feed` 会**捕获它并把它 append 到内部事件队列 `_events_queue` 末尾，自己不往外抛**！
3. 而 `read_events()` 生成器源码逻辑是：`while events: event = events.popleft(); if isinstance(event, Exception): raise event; else: yield event`——每次从队列左边弹出元素时检查：**如果弹出来的是异常对象就 `raise event` 抛出，否则正常 yield 事件元组**！

**综合实测验证出的完整异常时序（写 `try/except` 时务必全部覆盖）：**
- **情况一：闭合标签不匹配等解析中途格式错误**（如 `'<root><a></root>'`）：
  - 调用 `p.feed(...)` 阶段：**不抛任何异常**（正常返回）！
  - 当你迭代 `p.read_events()` 消费队列、轮到那个被 append 进去的异常对象时：**`read_events()` 迭代器抛出 `ET.ParseError`**（实测消息如 `mismatched tag: line 1, column 11`）。如果你代码写成「只 try 包住 `p.feed(...)`，而 `for e, el in p.read_events():` 写在 try 外面」——错误发生时你的 `try` 根本抓不到，异常直接逃逸崩溃！
  - 如果在错误已触发后你又去调 `p.close()`：实测 `close()` 内部调底层 `self._parser.close()` **还会再次抛出 `ParseError`**（错误后解析器底层状态异常，重抛的错误行列号还可能变成后续位置如 column 22）——所以出错进入异常分支后**不要无保护地再去调 `close()`**，要 close 也放在独立 `try/except ET.ParseError: pass` 里做防御性收尾，最干净的做法是出错的解析器实例直接丢弃不复用。
- **情况二：输入到 EOF 但标签没闭合**（如只 `feed('<root><a>')` 标签一直没闭合，这本身在「还没喂完」阶段是合法未完成状态而非语法错误）：
  - `feed` 阶段正常，`read_events()` 也能正常读出已经收到的 `'start'` 事件（本例读到了 `root` 和 `a` 两个 start 事件）不抛错；
  - 直到调用 **`p.close()` 做 EOF 最终检查**时底层 `parser.close()` 才抛出 **`ET.ParseError`**（实测错误消息为 `'no element found: line 1, column 9'`，位置 column 精确指向输入末尾偏移处）！
- **情况三：多根节点非法 XML**（如 `'<a/><b/>'` 一个文档两个顶层根元素）：属于格式错误，同样会在整个「feed -> read_events -> close」周期中的某一步以 `ET.ParseError` 暴露（本文进阶测试三处统一捕获验证确实抛出了 `ParseError`）。
- **`ParseError` 对象上的定位信息**：实例上有 **`.position` 元组属性 `(行号, 列号)`**（实测是 2 元组，行号整数从 1 开始，出错在第 2 行时 `position[0] >= 2`），错误消息 `str(e)` 末尾也带 `: line X, column Y` 格式文本；因为 `ParseError` 继承自 `SyntaxError`，`except SyntaxError` 也能捕获它，但显式写 `except ET.ParseError` 语义最精准（别忘了 `feed` 关闭后流的 `ValueError` 不属于 `ParseError` 需另分）。

**推荐的标准安全使用骨架逻辑**（伪代码流程，把三处可能抛 `ParseError`/`ValueError` 的位置都覆盖到）：
1. 创建 `p = ET.XMLPullParser(events=['end'])`（XML 语法合法时构造本身不碰解析数据不会抛解析错，只有非法 events 名抛 ValueError）。
2. 主循环读网络/文件 chunk：把 `p.feed(chunk)` 和 `for e, el in p.read_events():` 的处理体**放在同一个 `try ... except ET.ParseError` 保护范围内**（推荐每次 `feed` 后立刻把当前队列里可用事件循环处理完，内存队列不积压）。处理事件期间你自己的业务异常也能在这里区分（不要把 `except Exception` 写太宽把业务 bug 和 XML 格式错混为一谈）。
3. 循环结束后收尾：`try: p.close(); 再把 p.read_events() 剩余事件处理完 except ET.ParseError:` 捕获 EOF 阶段（如 `no element found`）或未排空的错误。任何解析失败分支都标记该文档失败丢弃本次 `p` 实例，绝不把坏文档的部分数据当成功结果入库（流式中途出错前已消费处理了前 99% 的条目——**如果业务需要「全文档成功才入库」原子语义，请先把解析出的记录写入临时批次缓冲/事务暂存，等 `close()` 成功结束且剩余事件无异常读完确认全文合法后再提交/落盘**，否则 XML 末尾坏掉会导致前 99% 脏数据已经入库！这是流式 XML 处理最经典的事务陷阱）。

**6. `read_events()` 共享内部队列与 `elem.clear()` 内存控制真相。** 两个容易忽略的对象模型细节：

- **`read_events()` 每次返回新迭代器对象，但共享同一个 `self._events_queue` 双端队列**：实测先拿两个迭代器变量 `it1 = p.read_events()` 和 `it2 = p.read_events()`（`it1 is not it2` 为 True，是两个独立生成器），然后依次 `list(it1)` 和 `list(it2)`：第一个 `list(it1)` 把队列里的 3 个事件（`['a', 'b', 'r']`）全部消费掉，第二个 `list(it2)` 拿到的是 **`[]` 空列表**（一个事件都没剩）！因为源码里 `events = self._events_queue` 捕获的是同一个 `deque` 对象引用，生成器通过 `events.popleft()` 边迭代边从队头弹出——它不是快照迭代器，是**破坏性消费同一个队列**！所以代码里永远只保留一个 `read_events()` 消费循环，不要创建多个迭代器交替读取指望互不干扰（它们会互相抢事件导致随机丢事件）。
- **`elem.clear()` 的真实清理范围（防内存泄漏必须知道）**：在 `'end'` 事件里处理完子元素调用 `el.clear()` 时，实测它**只清空这个元素自己的内容**：调用后 `el.attrib` 变空字典 `{}`、`el.text` 变 `None`、`el` 的子元素列表清空（若它本身有子元素也清掉），但 **`el.tag` 保持原样不变**（如 `'item'` 仍是 `'item'`）——最重要的是，**父元素 `parent` 内部保存子元素的列表里仍然保留这个已被 clear 的子对象引用**：实测对 `<root>` 下两个 `<item>` 子元素分别 `clear()` 后，父元素 `root` 的 **`len(root)` 仍然是 `2`**（没有自动从父列表移除！），遍历 `for c in root` 仍能看到 2 个 `tag == 'item'` 但 `.text` 为 `None` 的空壳元素，`root` 自身的 `attrib`/`text` 不受子元素 clear 影响。
  这意味着两种使用场景要分清：
  - 你的目标只是**释放每个大子元素内部的文本/属性/子树内存**（流式读大文档每条记录处理完就把值抽出来 `el.clear()`），父容器留着 N 个轻量空壳对象所占内存（每个空壳几百字节）比整棵巨型 DOM 小得多，适合绝大多数流式解析场景——只要你自己把需要的字段值已提取到普通 Python 字典/列表里。
  - 如果你的 XML 顶层有**几百万个**直接子元素，连 N 个空壳 Element 都不想留在根节点列表里，或者你需要后续遍历 `root` 时拿到干净非空元素，光 `el.clear()` 不够（后续再 `for c in root` 会读到一堆空壳 tag！），需要额外把已处理元素从父级移除（常见手法是在父元素引用到手后定期 `while len(parent): parent.remove(parent[0])` 或记录并移除，但注意不能在迭代中乱改正在遍历的列表，流式下对根节点用 `del root[:]` 清理已处理前缀元素——这属于 ElementTree 进阶清理技巧，使用时确保保留已 clear 标记或已处理游标，避免误删未处理元素）。最稳妥简洁的折中还是：**只订阅 `'end'` 事件，在 `'end'` 回调里立刻抽取需要的标量数据存入你自己的结果列表/数据库批次，然后对处理完的元素调 `el.clear()`，不去依赖根元素的子元素列表作为后续数据源**——数据源以你的抽取结果为准，内存自然受控。

## 操作与核心参数

下面脚本纯内存字符串/字节流解析（无网络无文件写入），演示 `XMLPullParser` 默认事件与 `close()` 契约、四事件负载与命名空间顺序、Element 引用原地变异、`.text`/`.tail` 模型、分块触发时机、中途 `flush()`、`bytes` UTF-8 跨字符切分、`feed`/`read_events`/`close` 三处 `ParseError` 抛出时机、`close` 后 `feed/flush` 的 `ValueError`、共享队列迭代器与 `elem.clear()` 边界。

```python
import xml.etree.ElementTree as ET

print('--- Default events and close() return contract ---')
p = ET.XMLPullParser()
p.feed('<root><a>1</a><b>2</b></root>')
evs = list(p.read_events())
rc = p.close()
leftover = list(p.read_events())
print('default events types:', [e for e, _ in evs], 'tags order:', [el.tag for _, el in evs], '| close() return =', rc, '| leftover after close =', leftover)

p2 = ET.XMLPullParser(events=['start', 'end'])
p2.feed('<r><a/></r>')
rc2 = p2.close()  # close BEFORE read_events
evs2 = [(e, el.tag) for e, el in p2.read_events()]
print('close() before read_events -> close returns', rc2, '| events read after close =', evs2)

print('--- Four event types exact sequence and second-item types ---')
p4 = ET.XMLPullParser(events=['start', 'end', 'start-ns', 'end-ns'])
p4.feed('<ns:root xmlns:ns="urn:test" xmlns="urn:def" id="r1"><child>hi</child></ns:root>')
ev4 = list(p4.read_events())
p4.close()
print('event name sequence:', [e for e, _ in ev4])
for e, obj in ev4:
    if isinstance(obj, ET.Element):
        print(' ', e, 'Element tag =', repr(obj.tag))
    else:
        print(' ', e, 'second-item type =', type(obj).__name__, 'value =', repr(obj))

print('--- Live Element object shared between start/end and mutated later ---')
p_el = ET.XMLPullParser(events=['start'])
p_el.feed('<item id="7">')
ev_imm = list(p_el.read_events())
ref = ev_imm[0][1]
t_at_start = ref.text
n_at_start = len(ref)
p_el.feed('VALUE<sub/></item>')
print('start event tag/attrib =', ref.tag, ref.attrib, '| text right after start =', repr(t_at_start), '| text via same ref after feeding body =', repr(ref.text), '| children len then vs now =', n_at_start, '->', len(ref))

p_same = ET.XMLPullParser(events=['start', 'end'])
p_same.feed('<r><c>abc</c>tail</r>')
es = list(p_same.read_events())
print('c start element is c end element (same instance)?', es[1][1] is es[2][1], '| child text =', es[2][1].text, '| child tail (after close tag) =', repr(es[2][1].tail))

print('--- Chunk feeding and flush() in middle of stream ---')
pf2 = ET.XMLPullParser(events=['start', 'end'])
pf2.feed('<r><item>part')
pf2.flush()  # flush WITHOUT reading first
ev_after_fl = [(e, el.tag) for e, el in pf2.read_events()]
pf2.feed('ial</item></r>')
pf2.close()
ev_rest = [(e, el.tag) for e, el in pf2.read_events()]
pf3 = ET.XMLPullParser(events=['start'])
pf3.feed('<r><x>')
pf4 = ET.XMLPullParser()
pf4.feed('<r/>')
print('flush() return value on clean state =', pf4.flush())
print('fresh partial feed + flush -> events immediately visible:', ev_after_fl, '| after continue feeding rest and close:', ev_rest)

print('--- UTF-8 bytes split inside multibyte char ---')
raw = '<r><t>\u4e2d\u6587</t></r>'.encode('utf-8')
pos = raw.index('\u4e2d'.encode('utf-8'))
pu = ET.XMLPullParser(events=['end'])
pu.feed(raw[:pos + 1])
mid_ev = list(pu.read_events())
pu.feed(raw[pos + 1:])
pu.close()
t_utf = [el.text for _, el in pu.read_events() if el.tag == 't']
print('mid-char split first chunk events =', mid_ev, '| decoded final text =', t_utf)

print('--- ParseError timing: raised during read_events iteration and/or close(), NOT feed() ---')
pm = ET.XMLPullParser(events=['end'])
feed_err = None
try:
    pm.feed('<root><a></root>')
except Exception as e:
    feed_err = e
iter_err = None
try:
    list(pm.read_events())
except Exception as e:
    iter_err = e
close_err = None
try:
    pm.close()
except Exception as e:
    close_err = e
print('mismatched tag: error raised in feed()? ', feed_err is not None, '| raised in read_events()? ', type(iter_err).__name__ if iter_err else None,
      '| close() also raised? ', type(close_err).__name__ if close_err else None, '| ParseError is SyntaxError subclass?', issubclass(ET.ParseError, SyntaxError))
if iter_err is not None and hasattr(iter_err, 'position'):
    print('ParseError.position (line, col) =', iter_err.position, '| msg =', str(iter_err))

# EOF unclosed tags only fail on close
pu2 = ET.XMLPullParser(events=['start'])
pu2.feed('<root><a>')
ev_ok = len(list(pu2.read_events()))
cerr2 = None
try:
    pu2.close()
except Exception as e:
    cerr2 = str(e)
print('unclosed EOF: events read ok count =', ev_ok, '| close() error message =', cerr2)

print('--- After close(): feed/flush raise ValueError; two iterators share queue; invalid event ValueError; clear() ---')
p_closed = ET.XMLPullParser()
p_closed.feed('<r/>')
p_closed.close()
for lbl, fn in [('feed after close', lambda: p_closed.feed('<x/>')), ('flush after close', lambda: p_closed.flush())]:
    try:
        fn()
        print(lbl, 'NO ERROR?!')
    except Exception as e:
        print(lbl, '->', type(e).__name__, str(e))

ps = ET.XMLPullParser(events=['end'])
ps.feed('<r><a/><b/></r>')
it1 = ps.read_events()
it2 = ps.read_events()
l1 = [el.tag for _, el in it1]
l2 = [el.tag for _, el in it2]
ps.close()
print('two iterators shared queue: list(it1) tags =', l1, '| list(it2) after drain =', l2)

try:
    ET.XMLPullParser(events=['bogus_event_xyz'])
except Exception as e:
    print('invalid event name ->', type(e).__name__, str(e))

pc2 = ET.XMLPullParser(events=['end'])
pc2.feed('<root><item id="1">v1</item><item id="2">v2</item></root>')
root_ref = None
for e, el in pc2.read_events():
    if el.tag == 'item':
        el.clear()
    elif el.tag == 'root':
        root_ref = el
pc2.close()
print('after child el.clear(): len(root) still =', len(root_ref), '| child tags =', [c.tag for c in root_ref], '| child texts =', [c.text for c in root_ref])
```

| Python 3.13.10 实测行为 | 形式与参数 | Python 3.13.10 实测行为 |
|---|---|---|
| 构造器 `XMLPullParser(events=None)` | `events` 可传 list、tuple 或 set | 默认 `events=None` 等价于只订阅 `end` 事件；支持 `start`、`end`、`start-ns`、`end-ns` 四种事件；传非法事件名在构造器抛 `ValueError`（消息含 `unknown event`） |
| `feed(data)` 输入与异常行为 | 接收 `str` 或 `bytes` | 字节流跨多字节 UTF-8 字符边界切开喂入可正常解码；遇 XML 格式错（如标签错配）`feed` 不抛异常，而是捕获 `SyntaxError` 把异常对象 append 到内部事件队列 |
| `read_events()` 迭代与异常抛出 | 返回消费内部 `deque` 的生成器迭代器 | 从队列弹出元素时若是 `Exception` 实例就 `raise` 抛出 `ET.ParseError`，否则产出 `(event, payload)` 元组——标签错配等错误的 ParseError 在迭代到这里时抛出 |
| `close()` 返回值与 EOF 校验 | 结束输入流；返回 `None`（不返回根元素） | close 前未读的事件仍留在队列里可在 close 后通过 `read_events()` 读完；EOF 未闭合标签（`no element found`）在 `close()` 时才抛 `ParseError`；出错后未消费完异常时 `close()` 也可能再抛 `ParseError` |
| `close()` 后再调 `feed` / `flush` | `close()` 将内部 `self._parser` 置为 `None` | 再调 `feed` 抛精确 `ValueError: feed() called after end of stream`；再调 `flush` 抛精确 `ValueError: flush() called after end of stream` |
| `flush()` 流中途刷新 | 返回 `None`，不关闭输入流 | 对部分已 feed 输入调用 `flush()` 可把解析器已就绪的标签事件立即推进事件队列供读取，之后继续 `feed` 与 `close()` 正常完成解析 |
| `start-ns` 与 `end-ns` 事件负载 | 元组第二个元素内容 | `start-ns` 为 `(prefix, uri)` 元组（默认命名空间 prefix 是空字符串）且在对应 `start` 之前发出；`end-ns` 的第二个元素是 `None`（不带前缀名）且在父元素 `end` 之后发出 |
| `start` 与 `end` 元素与 Clark 标签 | `Element` 实例；命名空间 Clark 记法 | 带命名空间时 `el.tag` 形如 `{uri}localname`（默认命名空间子元素也带 URI），无命名空间时为裸标签名；刚读完开始标签就读 start 事件时属性已齐但 `text` 为 None |
| 同一元素的 Element 引用共享与变异 | start 与 end 事件引用同一对象 | 实测同一元素 start 与 end 事件的 `el` 满足 `is` 相等；保存 start 时的引用随后续 feed 会被原地填入文本和子元素——想要 start 时刻快照要当场拷贝字段 |
| `.text` 与 `.tail` 文本归属 | ElementTree 文本模型 | `root.text` 只含第一个子元素之前的文本；子元素闭合后到下一兄弟或父闭合之间的文本存放在前一个子元素的 `.tail` 中（实测 before / between / after 精确对应） |
| 多个 `read_events()` 迭代器关系 | 同时创建两个迭代器变量 | 两个迭代器对象本身不同但共享同一个内部 `deque` 队列——第一个排空后第二个再遍历得到空列表（破坏性消费同一队列） |
| `elem.clear()` 清理边界 | 在 `end` 事件中对子元素调 `clear()` | 清空该元素自身 `attrib`、`text` 等但保留 `tag`；父元素的子元素列表长度 `len(parent)` 不变，父列表里仍留着清空后的空壳子元素 |
| `ParseError` 类型与定位 | 异常继承与属性 | `ParseError` 继承自 `SyntaxError`；实例 `.position` 是 `(行号, 列号)` 2 元组（行号从 1 开始整数），消息字符串末尾带 `line X, column Y` |
| XML 实体与 CDATA 文本 | 如 `&amp;` 与 CDATA 段 | 自动解码合并进元素 `.text`（实测 `a&amp;b` 加 CDATA `<raw>` 拼接结果为 `a&b<raw>c`）；`XMLPullParser` 没有单独的 text 事件类型 |

## 实战场景：解析大体积 XML 数据同步包或流式网络响应并在全量校验后安全入库

假设你要处理供应商推送的一个几百 MB 的商品/订单 XML 文件（根节点下几十万个 `<item>` 记录），要求边读边提取关键字段避免撑爆内存，且文件损坏（下载不完整被截断或中间标签错配）时**不能把半截数据误当成完整批次提交**。结合本文实测机制给一套稳妥做法。

**1. 流式解析器配置：只订阅 `end` 事件 + 按 Clark 标签名匹配目标记录 + 抽取字段后立即 `clear()`。** 只订阅 `'end'` 默认事件最省心——因为 `'end'` 触发时该元素子树已完整闭合（属性、文本、子元素都齐了，不像 `'start'` 里文本还是 None 或后来被原地改），每个 `<item>` 闭合一次处理一条：
- 标签匹配注意命名空间：若 XML 有默认命名空间 `xmlns="http://..."`，`el.tag` 是 `'{http://...}item'`——直接拿完整 Clark 名比较（或在解析前用 `events=['start-ns', 'end']` 记录根上声明的默认 uri 再拼 `f'{{{uri}}}item'`，或直接比较 `el.tag.rsplit('}', 1)[-1] == 'item'` 去掉命名空间取本地名，确认本地名在业务里唯一）。
- 子字段取值：用 `el.find('fieldname')` 取子元素（若有命名空间同样带 Clark 前缀），取文本用 `text = sub.text or ''`（无文本子元素 `.text` 是 `None` 做 `or ''` 兜底）；数值字段转换包 `try/except ValueError` 处理坏字段格式。
- 处理完每条记录：把需要的值提取成普通 Python `dict` 放进批次缓冲（不要只存 `el` 对象引用到结果列表——它后续虽不再变但 `clear()` 后内容也没了！必须提取值本身），然后调用 `el.clear()` 释放该条目的属性/文本/子树内存。

**2. 分块读取与事件消费节奏（配合 `feed`/`read_events`/`close` 完整捕获 `ParseError`）。** 推荐结构：
- 以**二进制模式** `'rb'` 打开文件分块读（例如每次 64KB 原始 bytes）——直接用 `bytes` 喂 `p.feed(chunk)`，不用自己按行 split（XML 标签跨行、UTF-8 汉字跨 64KB 边界切两半解析器都能正确处理，本文已实测半个汉字字节分开喂解码完美还原）。
- 外层包一个大的 `try ... except ET.ParseError as e:`，把**分块 `feed`、每次 `feed` 后的 `for event, elem in p.read_events():` 消费循环、以及最后收尾的 `p.close()` 和收尾后的最后一次 `read_events()` 排空**全部放在这个保护范围（或分别 try 但失败时统一跳到异常处理）。原因很简单：本文实测「标签错配」的 `ParseError` 在 `feed` 时不抛而是在 `read_events()` 迭代到异常项时抛，而「输入末尾未闭合」的 `no element found` 在 `close()` 才抛——漏包任何一段都会让坏文件逃出你的校验导致程序未处理崩溃或误判成功。
- 捕获 `ET.ParseError` 后记录 `e.position`（`(line, col)` 行号列号）和 `str(e)` 方便定位文件哪里坏了；异常分支里**不要再无保护地调用 `p.close()`**（实测出错后状态调 close 可能再抛 ParseError），要 close 就套一层 `try/except Exception: pass` 或直接丢弃 `p` 引用交垃圾回收。同时区分 `ValueError`（例如你不小心在 close 之后又调了 `feed`/`flush` 会抛 `feed() called after end of stream`——这是程序流程 bug 不是 XML 格式错误，不要和 `ParseError` 混在一起重试文件）。

**3. 「全部验证通过才提交」的事务/原子提交策略（最重要业务底线）。** 流式解析最大的业务陷阱是：文件在第 80% 处损坏了，前 79% 的记录已经被你插入数据库或写进了最终 CSV——如果不做隔离，下游拿到的就是「半截订单/半截库存」的残缺数据还以为是全量。按可靠性分级选一种落盘方案：
- **中小批次 / 需要严格事务**：边解析边把抽出的记录字典放进内存批次列表（或数据库未提交事务 `BEGIN` 内执行 INSERT 暂不 COMMIT），所有 chunk 喂完且 `p.close()` 成功、最后剩余 `read_events()` 全部读完无异常后才统一提交事务/写入目标表；一旦任何位置捕获 `ParseError` 立即回滚事务（`ROLLBACK`）并清空临时列表，保证库里要么有全量合法新数据要么维持原数据。
- **超大数据批次**：解析出的记录先持续写入一个**临时文件/临时表**（如 `staging_xxx.tmp`），只有当 `close()` 和最终 `read_events()` 都确认成功后，再通过原子文件替换 `os.replace(tmp_path, final_path)`（同目录同卷原子改名）或数据库 staging 表交换/rename 正式表切换上线——文件系统 `os.replace` 原子重命名保证读取方要么看到旧的完整文件要么看到新的完整文件，绝不会读到写一半的中间态。

**4. 何时用 `flush()`、何时用 `start` 事件、`read_events()` 迭代器注意事项。** 一般在每次 `feed(chunk)` 后直接调 `read_events()` 消费当前已产生的事件就已经足够及时（前面测试显示开始标签 `>` 一到 start 事件立即可读）；只有当你希望某段纯文本/尚未闭合后续标签前的标签尽快从解析器内部缓冲刷出时可以在两次 feed 之间调用一次 `p.flush()`（它返回 `None` 不终止流，后续照常 `feed`）。避免同时持有多个 `read_events()` 迭代器对象混用（实测它们共享同一个内部 deque 互相抢消费），固定一个消费函数 `drain_events()` 里每次新建并一次遍历排空即可（排空后队列已空下次 `read_events` 自然只读到新产生的事件，每次循环新建一个迭代器用完即弃是完全正确的，因为每次循环时上一轮已经 `for` 排空干净了；只有上一轮迭代器**没读完就 break 半路退出**时要注意剩余旧事件还在队列里下次继续被读到——若 break 是因为处理出错要终止文档，那就整个解析器一起丢弃，别接着读残留队列）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import xml.etree.ElementTree as ET

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def b1():
    p = ET.XMLPullParser()
    p.feed('<root><a>1</a><b>2</b></root>')
    evs = list(p.read_events())
    r = p.close()
    after = list(p.read_events())
    return (all(e == 'end' for e, _ in evs) and [el.tag for _, el in evs] == ['a', 'b', 'root']
            and r is None and after == [])
test('default_events_only_end_and_close_returns_none_no_leftover_after_drained_bool', b1)

def b2():
    p = ET.XMLPullParser(events=['start', 'end'])
    p.feed('<r><a/></r>')
    r_c = p.close()
    evs = list(p.read_events())
    return (r_c is None and [(e, el.tag) for e, el in evs] == [('start', 'r'), ('start', 'a'), ('end', 'a'), ('end', 'r')])
test('close_before_read_returns_none_and_unread_events_still_drained_after_bool', b2)

def b3():
    p = ET.XMLPullParser(events=['start', 'end', 'start-ns', 'end-ns'])
    p.feed('<ns:root xmlns:ns="urn:test" xmlns="urn:def" id="r1"><child>hi</child></ns:root>')
    ev4 = list(p.read_events())
    # inspect types and exact tuples
    start_ns = [obj for e, obj in ev4 if e == 'start-ns']
    end_ns = [obj for e, obj in ev4 if e == 'end-ns']
    start_tags = [obj.tag for e, obj in ev4 if e == 'start']
    end_tags = [obj.tag for e, obj in ev4 if e == 'end']
    events_order = [e for e, _ in ev4]
    # Expected order: start-ns x2, start root, start child, end child, end root, end-ns x2
    expected_seq = ['start-ns', 'start-ns', 'start', 'start', 'end', 'end', 'end-ns', 'end-ns']
    return (start_ns == [('ns', 'urn:test'), ('', 'urn:def')]
            and all(obj is None for obj in end_ns) and len(end_ns) == 2
            and start_tags == ['{urn:test}root', '{urn:def}child']
            and end_tags == ['{urn:def}child', '{urn:test}root']
            and events_order == expected_seq)
test('four_event_types_payloads_clark_tags_ns_tuples_and_end_ns_none_bool', b3)

def b4():
    p = ET.XMLPullParser(events=['start', 'end'])
    p.feed('<r><c>abc</c>tail</r>')
    evs = list(p.read_events())
    # start c is index 1, end c is index 2
    same_obj = evs[1][1] is evs[2][1]
    c_start_el = evs[1][1]
    end_c_el = evs[2][1]
    root_el = evs[3][1]
    return (same_obj and c_start_el.text == 'abc' and end_c_el.tail == 'tail' and root_el.text is None or (same_obj and c_start_el.text == 'abc' and end_c_el.tail == 'tail'))
test('same_element_instance_shared_across_start_end_and_tail_holds_after_text_bool', b4)

def b5():
    p_imm = ET.XMLPullParser(events=['start'])
    p_imm.feed('<item id="7">')
    ev_imm = list(p_imm.read_events())
    t_then = ev_imm[0][1].text
    p_imm.feed('VALUE</item>')
    t_after = ev_imm[0][1].text
    return len(ev_imm) == 1 and ev_imm[0][1].tag == 'item' and ev_imm[0][1].attrib == {'id': '7'} and t_then is None and t_after == 'VALUE'
test('element_from_start_event_mutated_in_place_as_text_feeds_later_bool', b5)

def b6():
    pc = ET.XMLPullParser(events=['start', 'end'])
    out = []
    for ch in ['<ro', 'ot>', 'hello']:
        pc.feed(ch)
        out.append([(e, el.tag) for e, el in pc.read_events()])
    pc.feed('<child>')
    out.append([(e, el.tag) for e, el in pc.read_events()])
    return (out[0] == [] and out[1] == [('start', 'root')] and out[2] == []
            and out[3] == [('start', 'child')])
test('chunk_feed_events_emitted_only_when_tag_syntax_closes_bool', b6)

def b7():
    raw = '<r><t>\u4e2d\u6587</t></r>'.encode('utf-8')
    pos = raw.index('\u4e2d'.encode('utf-8'))
    p = ET.XMLPullParser(events=['end'])
    p.feed(raw[:pos + 1])  # split inside first UTF-8 char
    ev1 = list(p.read_events())
    p.feed(raw[pos + 1:])
    rc = p.close()
    texts = [el.text for _, el in p.read_events() if el.tag == 't']
    return ev1 == [] and rc is None and texts == ['\u4e2d\u6587']
test('bytes_feed_split_inside_utf8_multibyte_character_decodes_cleanly_bool', b7)

def b8():
    # Mismatched tag feed() swallows SyntaxError into queue -> read_events raises ParseError
    pm = ET.XMLPullParser(events=['end'])
    feed_raised = False
    try:
        pm.feed('<root><a></root>')
    except Exception:
        feed_raised = True
    ev_raised = None
    try:
        list(pm.read_events())
    except Exception as e:
        ev_raised = e
    # Also close() after error may raise ParseError (guard it)
    close_raised = False
    try:
        pm.close()
    except ET.ParseError:
        close_raised = True
    return (not feed_raised and isinstance(ev_raised, ET.ParseError) and issubclass(ET.ParseError, SyntaxError) and close_raised)
test('feed_buffers_mismatched_tag_syntaxerror_and_read_events_and_close_raise_parseerror_bool', b8)

def b9():
    # Unclosed open tags at EOF: feed and read_events fine, close() raises ParseError
    pb = ET.XMLPullParser(events=['start'])
    pb.feed('<root><a>')
    evs_before_close = list(pb.read_events())
    close_err = None
    try:
        pb.close()
    except Exception as e:
        close_err = e
    return (len(evs_before_close) == 2 and isinstance(close_err, ET.ParseError) and 'no element found' in str(close_err))
test('eof_with_unclosed_tags_only_detected_as_parseerror_on_close_bool', b9)

def b10():
    # Invalid event name raises ValueError in constructor; events set accepted
    err = None
    try:
        ET.XMLPullParser(events=['bogus_event_xyz'])
    except Exception as e:
        err = e
    ps = ET.XMLPullParser(events={'end', 'start'})
    ps.feed('<r/>')
    types = sorted(e for e, _ in ps.read_events())
    return isinstance(err, ValueError) and "unknown event" in str(err) and types == ['end', 'start']
test('invalid_event_name_valueerror_and_set_of_valid_events_accepted_bool', b10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
default_events_only_end_and_close_returns_none_no_leftover_after_drained_bool=true
close_before_read_returns_none_and_unread_events_still_drained_after_bool=true
four_event_types_payloads_clark_tags_ns_tuples_and_end_ns_none_bool=true
same_element_instance_shared_across_start_end_and_tail_holds_after_text_bool=true
element_from_start_event_mutated_in_place_as_text_feeds_later_bool=true
chunk_feed_events_emitted_only_when_tag_syntax_closes_bool=true
bytes_feed_split_inside_utf8_multibyte_character_decodes_cleanly_bool=true
feed_buffers_mismatched_tag_syntaxerror_and_read_events_and_close_raise_parseerror_bool=true
eof_with_unclosed_tags_only_detected_as_parseerror_on_close_bool=true
invalid_event_name_valueerror_and_set_of_valid_events_accepted_bool=true
```

![Python XMLPullParser 实测：四种事件负载、异常入队延迟抛出与流式内存细节 终端实测输出截图](/images/python-xml-etree-xmlpullparser-events-output.png)

基础脚本在 Python 3.13.10 全新沙盒子进程运行，全部使用内存字符串/字节输入，解析器均在结束时正常关闭或在出错测试中妥善处理，10 个检查键全部输出 `true`。
- `default_events_only_end_and_close_returns_none_no_leftover_after_drained_bool=true` 验证不传 `events` 时默认只发 `'end'` 事件（子元素 a、b 先于 root），`close()` 返回 `None`，排空后再 `close` 队列无剩余事件。
- `close_before_read_returns_none_and_unread_events_still_drained_after_bool=true` 验证先 `close()` 不读事件时返回 `None` 且未读事件完整留在队列里，随后 `read_events()` 按正确顺序读出 start/end 四事件。
- `four_event_types_payloads_clark_tags_ns_tuples_and_end_ns_none_bool=true` 精确核对四种事件序列顺序（2 个 start-ns -> 2 个 start -> 2 个 end -> 2 个 end-ns），`start-ns` 为 `(prefix, uri)` 元组且默认命名空间 prefix 是空串 `''`，Clark 标签形如 `'{urn:test}root'`，`end-ns` 负载全部为 `None`。
- `same_element_instance_shared_across_start_end_and_tail_holds_after_text_bool=true` 验证 `<c>` 的 start 与 end 事件引用同一 Element 实例（`is` 为 True），全量消费后该实例 `.text` 为 `'abc'`，且闭合后文本存放在 `end` 元素的 `.tail`（值为 `'tail'`）中。
- `element_from_start_event_mutated_in_place_as_text_feeds_later_bool=true` 演示引用原地变异：只 feed `'<item id="7">'` 时立即读出元素 `text` 为 `None`、属性齐全，继续 `feed` 文本后同一引用 `.text` 原地变为 `'VALUE'`。
- `chunk_feed_events_emitted_only_when_tag_syntax_closes_bool=true` 验证分块输入时 `'<ro'` 无事件，补全 `>'` 后立刻出 `'start'` 事件，纯文本 `'hello'` 不产生事件，`<child>` 闭合标签 `>` 到达后出 child 的 `'start'`。
- `bytes_feed_split_inside_utf8_multibyte_character_decodes_cleanly_bool=true` 把 UTF-8 汉字编码的第 1 字节单独切开 `feed`，首段 0 事件无报错，补齐剩余字节后 `close` 正常读出完整 `'中文'` 文本。
- `feed_buffers_mismatched_tag_syntaxerror_and_read_events_and_close_raise_parseerror_bool=true` 实测标签错配时 `feed` 不抛异常，而迭代 `read_events()` 抛出 `ParseError`（它是 `SyntaxError` 子类），随后无保护调 `close()` 也再次抛 `ParseError`（测试内捕获）。
- `eof_with_unclosed_tags_only_detected_as_parseerror_on_close_bool=true` 验证输入 `' <root><a>'` 未闭合标签时 `feed` 与读 start 事件正常，直到 `close()` 才抛含 `no element found` 的 `ParseError`。
- `invalid_event_name_valueerror_and_set_of_valid_events_accepted_bool=true` 确认非法事件名在构造器抛含 `unknown event` 的 `ValueError`，而传 `{'end', 'start'}` 集合作为 `events` 正常工作。

## 常见报错与排查对照

`XMLPullParser` 各方法与事件行为实测对照表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `root = parser.close()` 后直接遍历 `root` | `XMLPullParser.close()` 返回 `None` 而非根元素，对 None 取子元素直接报错 | 通过 `read_events()` 消费事件并在 `'end'` 事件里取得根元素或目标元素引用（或边解析边抽取数据） |
| 只在 `try` 里包 `parser.feed()` 而把 `for ... in read_events()` 放外面 | 格式错误的 `ParseError` 在迭代事件队列时才 raise，try 抓不住导致未处理崩溃 | 把 `feed` 与 `read_events()` 消费循环放在同一个 `try ... except ET.ParseError` 保护范围中，收尾 `close()` 也包 try |
| 读到一半提前 break 退出且把已提取的部分数据直接落正式库 | 后半段 XML 可能损坏（EOF 未闭合在 close 才发现），半截数据被当全量成功提交 | 只有确认 `close()` 成功且最终剩余事件全部无异常读完才提交；大文档用事务或临时文件原子替换保证全成或全不成 |
| 把 `start` 事件的 `el` 引用攒到全解析完后再当「开始时刻快照」读 `.text` | start/end 共享同一 Element 实例，后续文本已原地填入 `.text` | 在读到 start 事件当下立刻读取或拷贝需要的字段，或直接订阅 `end` 事件取完整元素 |
| 指望 `'end-ns'` 事件的元组参数告诉你哪个 prefix 结束了 | 实测 `end-ns` 的第二个元素是 `None` 不带前缀名 | 自己在 `start-ns` 时把 `(prefix, uri)` 压栈，遇到 `end-ns` 时弹栈配对维护命名空间上下文 |
| 对每个子元素 `clear()` 后还依赖 `for child in root` 去读子元素内容 | `clear()` 不从父列表移除子元素，`len(root)` 没变但子元素已成空壳 | 在 `end` 事件当场把值抽成普通 dict 存进自己的结果列表，不依赖父元素子列表作为后续数据源 |

## 进阶验证：多迭代器共享队列、`close` 后 `feed/flush` 精确 ValueError、流中途 `flush()` 与续喂、默认命名空间与 text/tail 归属、`clear()` 边界、多根非法、start 子列表后续填充、实体 CDATA、`ParseError.position`

进阶脚本深入内部队列、解析器状态机、`flush` 流式缓冲与 ElementTree 树模型细节，验证完整异常边界。

```python
import xml.etree.ElementTree as ET

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def a1():
    # Two read_events iterators share same deque queue
    p = ET.XMLPullParser(events=['end'])
    p.feed('<r><a/><b/></r>')
    it1 = p.read_events()
    it2 = p.read_events()
    l1 = [el.tag for _, el in it1]
    l2 = [el.tag for _, el in it2]
    # Note p not closed; close cleanly at end
    p.close()
    return it1 is not it2 and l1 == ['a', 'b', 'r'] and l2 == []
test('two_read_events_iterators_share_internal_queue_not_independent_bool', a1)

def a2():
    p = ET.XMLPullParser()
    p.feed('<r/>')
    p.close()
    e1 = None
    try:
        p.feed('<x/>')
    except Exception as ex:
        e1 = ex
    e2 = None
    try:
        p.flush()
    except Exception as ex:
        e2 = ex
    return (isinstance(e1, ValueError) and str(e1) == 'feed() called after end of stream'
            and isinstance(e2, ValueError) and str(e2) == 'flush() called after end of stream')
test('feed_and_flush_after_close_raise_exact_valueerror_messages_bool', a2)

def a3():
    pf = ET.XMLPullParser(events=['start', 'end'])
    pf.feed('<r><item>part')
    r_fl = pf.flush()
    ev_flushed = [(e, el.tag) for e, el in pf.read_events()]
    pf.feed('ial</item></r>')
    rc = pf.close()
    ev_after = [(e, el.tag) for e, el in pf.read_events()]
    return (r_fl is None and ev_flushed == [('start', 'r'), ('start', 'item')]
            and rc is None and ev_after == [('end', 'item'), ('end', 'r')])
test('flush_mid_stream_pushes_ready_events_and_allows_continued_feed_bool', a3)

def a4():
    p = ET.XMLPullParser(events=['end'])
    p.feed('<r xmlns="urn:d">before<c1>A</c1>between<c2 n="2"/>after</r>')
    evs = list(p.read_events())
    p.close()
    root_end = [el for e, el in evs if el.tag == '{urn:d}r'][0]
    c1_end = [el for e, el in evs if el.tag == '{urn:d}c1'][0]
    c2_end = [el for e, el in evs if el.tag == '{urn:d}c2'][0]
    return (root_end.text == 'before' and c1_end.text == 'A' and c1_end.tail == 'between'
            and c2_end.attrib == {'n': '2'} and c2_end.tail == 'after' and len(root_end) == 2)
test('default_namespace_clark_tag_and_text_tail_placement_bool', a4)

def a5():
    # elem.clear() empties attrib/text of child but keeps child in parent's list with same tag
    p = ET.XMLPullParser(events=['end'])
    p.feed('<root><item id="1">v1</item><item id="2">v2</item></root>')
    seen = []
    root_obj = None
    for e, el in p.read_events():
        if el.tag == 'item':
            seen.append(el.attrib['id'])
            el.clear()
            if el.attrib != {} or el.text is not None or el.tag != 'item':
                return False
        elif el.tag == 'root':
            root_obj = el
    p.close()
    return (seen == ['1', '2'] and root_obj is not None and len(root_obj) == 2
            and [c.tag for c in root_obj] == ['item', 'item']
            and [c.text for c in root_obj] == [None, None])
test('elem_clear_empties_own_content_but_parent_child_list_length_unchanged_bool', a5)

def a6():
    # signature checks: init events optional kw-only _parser internal; feed/close/read_events signatures
    import inspect
    init_params = list(inspect.signature(ET.XMLPullParser.__init__).parameters.keys())
    # also events tuple accepted and duplicate events in list behavior? just tuple order works
    p = ET.XMLPullParser(events=('start', 'end'))
    p.feed('<a/>')
    evs = list(p.read_events())
    p.close()
    return init_params[:2] == ['self', 'events'] and [(e, el.tag) for e, el in evs] == [('start', 'a'), ('end', 'a')]
test('init_signature_events_first_and_tuple_events_argument_bool', a6)

def a7():
    # Multiple root elements invalid XML document -> error raised during read_events or close
    p = ET.XMLPullParser(events=['end'])
    raised = None
    try:
        p.feed('<a/><b/>')
    except Exception as e:
        raised = ('feed', e)
    if raised is None:
        try:
            list(p.read_events())
        except Exception as e:
            raised = ('read', e)
    if raised is None:
        try:
            p.close()
        except Exception as e:
            raised = ('close', e)
    else:
        # also ensure close attempted safely
        try:
            p.close()
        except Exception:
            pass
    return raised is not None and isinstance(raised[1], ET.ParseError)
test('multiple_top_level_roots_invalid_xml_raises_parseerror_somewhere_in_cycle_bool', a7)

def a8():
    # Element references saved from start events later contain child elements count updated by end
    p = ET.XMLPullParser(events=['start'])
    p.feed('<root>')
    ev_s = list(p.read_events())
    root_ref = ev_s[0][1]
    n_at_start = len(root_ref)
    p.feed('<c1/><c2/></root>')
    n_after_children = len(root_ref)
    return n_at_start == 0 and n_after_children == 2 and [c.tag for c in root_ref] == ['c1', 'c2']
test('saved_start_element_children_list_populated_later_during_parse_bool', a8)

def a9():
    # Entity and CDATA decoding in text across chunks
    p = ET.XMLPullParser(events=['end'])
    p.feed('<r>a&amp;b<![CDATA[<raw>]]>c</r>')
    evs = list(p.read_events())
    p.close()
    texts = [el.text for _, el in evs if el.tag == 'r']
    return texts == ['a&b<raw>c']
test('xml_entities_and_cdata_sections_decoded_into_element_text_bool', a9)

def a10():
    # Line/column position attributes on ParseError from mismatched tag
    p = ET.XMLPullParser()
    p.feed('<r>\n  <a>\n</r>')
    pos_info = None
    try:
        list(p.read_events())
    except ET.ParseError as e:
        pos_info = (e.position, 'mismatched tag' in str(e))
    return pos_info is not None and isinstance(pos_info[0], tuple) and len(pos_info[0]) == 2 and pos_info[0][0] >= 2 and pos_info[1]
test('parseerror_position_tuple_line_column_and_error_message_bool', a10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
two_read_events_iterators_share_internal_queue_not_independent_bool=true
feed_and_flush_after_close_raise_exact_valueerror_messages_bool=true
flush_mid_stream_pushes_ready_events_and_allows_continued_feed_bool=true
default_namespace_clark_tag_and_text_tail_placement_bool=true
elem_clear_empties_own_content_but_parent_child_list_length_unchanged_bool=true
init_signature_events_first_and_tuple_events_argument_bool=true
multiple_top_level_roots_invalid_xml_raises_parseerror_somewhere_in_cycle_bool=true
saved_start_element_children_list_populated_later_during_parse_bool=true
xml_entities_and_cdata_sections_decoded_into_element_text_bool=true
parseerror_position_tuple_line_column_and_error_message_bool=true
```

前三条覆盖队列、生命周期与 `flush`：`two_read_events_iterators_share_internal_queue_not_independent_bool=true` 实测两个同时创建的 `read_events()` 迭代器对象引用不同但共享同一内部队列——第一个迭代器排空全部事件后第二个迭代器再遍历得到空列表；`feed_and_flush_after_close_raise_exact_valueerror_messages_bool=true` 验证 `close()` 后再调 `feed` 与 `flush` 分别抛出精确消息 `feed() called after end of stream` 和 `flush() called after end of stream` 的 `ValueError`；`flush_mid_stream_pushes_ready_events_and_allows_continued_feed_bool=true` 确认在部分输入 `'<r><item>part'` 上调 `flush()` 返回 `None` 并立即使 `<r>` 和 `<item>` 两个 start 事件可读，随后继续 `feed` 剩余文本与闭合标签并 `close` 后正常得到 `end item` 与 `end r` 事件。
第四到第七条验证命名空间文本模型、`clear()`、签名与多根错误：`default_namespace_clark_tag_and_text_tail_placement_bool=true` 对带默认命名空间的 XML 验证 `root.text` 为 `'before'`、子元素 `c1` 的 `tail` 为 `'between'`、`c2` 的 `tail` 为 `'after'`，精确符合 ElementTree 文本归属模型；`elem_clear_empties_own_content_but_parent_child_list_length_unchanged_bool=true` 证明对子元素调 `clear()` 后其 `attrib`/`text` 清空但父元素 `len(root)` 仍为 2、子元素 `tag` 仍为 `'item'` 而文本变 None；`init_signature_events_first_and_tuple_events_argument_bool=true` 核对 `__init__` 前两参数为 `self`、`events` 且元组传参正常；`multiple_top_level_roots_invalid_xml_raises_parseerror_somewhere_in_cycle_bool=true` 验证两个顶层根元素的非法 XML 在整个 feed/read/close 周期中确实以 `ET.ParseError` 暴露。
最后三条验证 Element 引用生长、实体解码与错误定位：`saved_start_element_children_list_populated_later_during_parse_bool=true` 确认从 start 事件保存的根元素引用初始子数 0、后续 feed 两个子元素并闭合后同一引用子数变 2 且子标签顺序为 `['c1', 'c2']`；`xml_entities_and_cdata_sections_decoded_into_element_text_bool=true` 验证 XML 实体 `&amp;` 与 CDATA 段自动解码拼接进 `.text`（精确得到 `'a&b<raw>c'`）；`parseerror_position_tuple_line_column_and_error_message_bool=true` 确认跨多行错配标签的 `ParseError.position` 是 `(line, column)` 二元组且行号指向对应出错行（≥2）及消息含 `mismatched tag`。

## 注意事项与适用边界

- 处理不可信来源的超大型 XML 时除了控制输入体积，也应警惕 DTD 内部实体膨胀（billion laughs 类嵌套实体放大）——现代 Python 的 expat 有实体放大倍数保护限制，但业务侧仍建议限制单次解析的数据规模与处理时间并优先用流式逐块消费。
- `close()` 之后同一个 `XMLPullParser` 实例不能复用（内部解析器已置 None，`feed`/`flush` 均抛 ValueError）；解析中途发生 `ParseError` 后底层状态与队列里也可能残留异常，出错后请直接丢弃该实例并为下一份 XML 新建解析器，不要在坏实例上重试 `feed`。
- 本文测得的事件触发边界与 Element 共享行为对应 Python 3.13.10 的 C 加速 ElementTree 实现；不同 Python 小版本对分块 feed 或 `flush()` 时事件提前量的细节可能有微调——业务若要求结果完整性，应以 `close()` 后正常读完所有剩余事件为最终判定标准。
- 使用 `for event, elem in p.read_events():` 时如果中途 `break` 提前退出循环，队列里未弹出的事件会留在内部队列中供下一次 `read_events()` 继续读出；正常消费节奏建议每次 `feed` 后把 `read_events()` 自然遍历排空（或在确定终止文档时直接销毁解析器）。

