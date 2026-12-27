---
title: random.randbytes 长度契约、参数报错与小端字节序实测
slug: python-random-randbytes-seed-length-endian
summary: randbytes(n) 给 n 字节而非 n 位，等于 getrandbits(8n) 的小端序列化，不用于密钥。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-21'
publishedAt: '2026-08-21'
tags:
- python
- random
- stdlib
---

本篇专攻 Python 标准库 random 模块中 randbytes 的字节长度契约、参数报错矩阵、与单次 getrandbits 的小端序列化对应关系以及伪随机与安全随机的用途红线，帮你避开尺寸单位、字节序与随机状态消耗上的隐形坑。

先划清相邻知识的边界：种子通用可复现原理、字节串作种子与抽样权重已有 python-random-seed-reproducibility 专文讲解，本篇不再重复 hash 随机化或权重抽样，全程只围绕 randbytes 展开。它只有一个形参 n，模块级 random.randbytes 与实例方法 random.Random(1).randbytes 的 inspect.signature 都精确为 (n)。新手最常见的误解是把 n 当成比特位数，以为 randbytes(8) 返回 8 位即 1 字节；实测恰恰相反，n 直接就是字节数，randbytes(8) 返回长度 8 的 bytes（共 64 位），n = 0 返回空 bytes b"" 且不报错。返回值类型始终是内置 bytes 而非 bytearray，传给要求不可变字节串的接口或做 hex 编码时都很直接。

randbytes 的行为之所以清晰，是因为它的实现极简。在 Python 3.13.10 中用 inspect.getsource 查看 Random.randbytes，核心只有一句 return self.getrandbits(n * 8).to_bytes(n, 'little')，文档字符串为 Generate n random bytes.。这一行解释了所有报错现象：它自身不写参数类型分支，而是先算 n * 8，再交给 getrandbits，最后调整数的 to_bytes。因此传 None 在乘法阶段就报 TypeError；传字符串 "3" 先变成重复 8 次的字符串再被 getrandbits 拒绝；传 -1 时位宽为 -8，在 getrandbits 内抛消息为 number of bits must be non-negative 的 ValueError。把报错还原到求值链上，比死记异常表牢固得多。

模块级函数与局部实例的关系也值得吃透：模块级 random.randbytes 是绑定在模块共享全局 Random 实例上的绑定方法（inspect.ismethod 为 True，__qualname__ 同为 Random.randbytes，__self__ 是同一个持久的 Random 实例），连续调用会从同一条全局伪随机流顺序消费状态。若在测试里用 random.seed 测模块级函数，务必先用 random.getstate() 保存状态并在 finally 里用 random.setstate() 恢复，避免污染同进程其他随机抽样。日常生成测试数据更推荐显式使用 random.Random(seed) 局部实例，实例之间状态完全独立。另外形参 n 是普通的位置或关键字参数，实测写成 randbytes(n=4) 与位置写法 randbytes(4) 结果完全一致；返回的 bytes 不可变，用切片截取子块不会改动原对象，适合直接放进共享的期望常量表。

## 操作与核心参数

核心代码演示长度边界（0 到 16 字节）、同种子双实例序列一致、randbytes(4) 与 getrandbits(32) 小端相等而大端不等、负数与浮点及 None 的异常捕获、randbytes(3) 与 getrandbits(24) 后续 random() 状态一致，以及与 secrets.token_bytes 的产出区分。输出全是固定 ASCII 行：第 5 行 big 端比较打印 False 是预期现象（n = 4 大于 1 字节能区分端序），其余布尔均为 True，可反复运行核对。

```python
import random
import secrets

r_len = random.Random(123)
lens = [len(r_len.randbytes(n)) for n in (0, 1, 3, 8, 16)]
print('lengths_0_1_3_8_16:', lens)
empty_ok = random.Random(1).randbytes(0) == b''
print('zero_returns_empty_bytes:', empty_ok)
a1 = random.Random(42)
a2 = random.Random(42)
seq_a = [a1.randbytes(7) for _ in range(2)]
seq_b = [a2.randbytes(7) for _ in range(2)]
print('independent_same_seed_seq_equal:', seq_a == seq_b and seq_a[0] != seq_a[1])
rb = random.Random(99).randbytes(4)
gb = random.Random(99).getrandbits(32).to_bytes(4, 'little')
print('equals_getrandbits32_little:', rb == gb)
big_gb = random.Random(99).getrandbits(32).to_bytes(4, 'big')
print('equals_getrandbits32_big_for_n4:', rb == big_gb)
for bad in (-1, 2.5, None):
    try:
        random.Random(1).randbytes(bad)
        print('unexpected_success')
    except (ValueError, TypeError) as exc:
        label = type(bad).__name__
        print('caught_for_' + label + ': ' + type(exc).__name__)
r_a = random.Random(5)
r_a.randbytes(3)
r_b = random.Random(5)
r_b.getrandbits(24)
print('next_random_same_after_24bits:', r_a.random() == r_b.random())
print('prng_not_for_secret_differs_from_secrets:', random.Random(7).randbytes(16) != secrets.token_bytes(16))
```

| 参数 / 成员 / 操作 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| 长度参数 `n`（按字节数计量） | 指定返回的字节数量而非比特数，签名仅一个参数 n 且无默认值 | n = 8 返回 8 字节而非 1 字节；n = 0 返回 b""；返回类型恒为不可变 bytes |
| 零长度 `0` 与负数边界值 | 0 为合法最小长度，负整数属于越界长度请求 | 整数 0 与 -0 均返回空 b""；n = -1 或 -5 抛 ValueError（消息含 non-negative） |
| 浮点与 `None` 类型长度值 | 不接受浮点数（含整数值浮点）或空值 None 作为长度 | 2.5、0.0、-0.0 均抛 TypeError；None 在 n * 8 乘法阶段即抛 TypeError |
| 布尔值与字符串类型实参 | 布尔按 int 子类处理；数字字符串不被隐式解析成整数 | True 产出 1 字节、False 产出 0 字节；字符串 "3" 经重复后抛 TypeError |
| `Random` 实例与模块级函数 | 实例方法隔离内部状态；模块级函数绑定共享全局实例 | 同种子实例序列一致且互相不干扰；模块函数连续调用消耗同一全局流 |
| 与 `getrandbits(8n)` 换算 | 位宽接口抽非负整数，需自行指定 to_bytes 字节序 | randbytes(n) 恒等于同种子 getrandbits(8n) 的 little 序列化，big 仅 n = 1 相等 |
| `getstate` 与 `setstate` 保护 | 保存与恢复模块全局伪随机状态的标准接口 | 测试模块级 randbytes 时用 try/finally 恢复原状态，避免污染后续抽样 |

## 批量构造确定性测试载荷与协议字节流时的尺寸对齐

设想你在维护一个二进制帧解析器，需要在 CI 里构造固定尺寸、每次运行完全一致的模拟负载（0、1、3、8、16 字节五种边界长度的填充区）做回归模糊测试。同事有的写逐字节 getrandbits(8) 循环，有的把 randbytes(8) 误解成 8 位只拿到 1 字节，还有人用 getrandbits(8n).to_bytes(n, "big") 按大端拼测试向量，结果同一批固定样本在不同脚本里字节长度和字节排列都对不上，解析器偏移计算随之出错，排查时却以为是被测代码有非确定性缺陷。把期望负载统一导出为固定长度的十六进制快照存进测试数据文件，也是快速发现这类分歧的好办法：hex 长度恒为字节数两倍，任何尺寸或端序改动都会在比对第一行就暴露出来。

规范的做法分四步走。第一步隔离随机源：普通测试夹具优先用局部实例 r = random.Random(固定种子)，避免改动全局状态；确实要测模块级 random.randbytes 时先保存 st = random.getstate()，在 finally 里执行 random.setstate(st)。第二步按字节契约调用并写断言：对每个目标尺寸检查 type(b) is bytes 和 len(b) == n，把 n = 0 的空负载纳入正向矩阵，把 -1、2.5、None、0.0 放进负例组确认分别抛出 ValueError 或 TypeError，防止错误长度被静默吞掉。第三步处理字节序：明确 randbytes 产出的是小端序列化字节，若协议需要大端表示同一个随机整数，先 int.from_bytes(rb, "little") 还原整数再按 big 序列化，或直接用独立同种子 getrandbits(8 * n).to_bytes(n, "big") 生成大端版本并注明它与 randbytes 原始小端结果不同（n = 1 除外）。

第四步核对后续随机状态消耗：如果生成定长块后还要用同一个实例继续调 random() 做抽样，不能凭直觉把 randbytes(3) 当成三次 getrandbits(8)。实测 randbytes(3) 只抽一次 getrandbits(24)，与后者后续 random() 完全一致，但与三次 8 位抽取后的 random() 不同；一旦把旧脚本的逐字节循环换成 randbytes 或者反过来，后续浮点序列都会整体偏移。重构基线生成代码时应当把「随机块内容 + 后续若干次抽样结果」一起固化断言。最后守住安全边界：固定种子字节只能用于模拟与测试填充，凡涉及密钥、口令盐、令牌、会话 ID 或重置链接的位置必须改用 secrets.token_bytes(n)，绝不能把可复现输出放进安全凭证链路。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import random


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def capture_err(fn):
    try:
        fn()
    except Exception as e:
        return (type(e).__name__, str(e))
    return None


def check_sig_and_binding():
    return (
        hasattr(random, 'randbytes')
        and callable(random.randbytes)
        and str(inspect.signature(random.randbytes)) == '(n)'
        and str(inspect.signature(random.Random(1).randbytes)) == '(n)'
        and random.randbytes.__module__ == 'random'
        and random.Random.randbytes.__module__ == 'random'
        and random.Random.randbytes.__qualname__ == 'Random.randbytes'
        and random.randbytes.__qualname__ == 'Random.randbytes'
        and inspect.ismethod(random.randbytes)
    )


def check_length_contract():
    r = random.Random(12345)
    flags = []
    for n in (0, 1, 2, 3, 4, 16, 17):
        b = r.randbytes(n)
        flags.append(type(b) is bytes and isinstance(b, bytes) and len(b) == n)
    b8 = random.Random(12345).randbytes(8)
    return (
        all(flags)
        and random.Random(12345).randbytes(0) == b''
        and len(b8) == 8
        and len(random.Random(12345).randbytes(1)) == 1
    )


def check_seed_repro_sequence():
    a1 = random.Random(42)
    a2 = random.Random(42)
    seq1 = [a1.randbytes(7) for _ in range(3)]
    seq2 = [a2.randbytes(7) for _ in range(3)]
    hex_lens_ok = all(len(b.hex()) == 14 and bytes.fromhex(b.hex()) == b for b in seq1)
    fresh1 = random.Random(42).randbytes(16)
    fresh2 = random.Random(42).randbytes(16)
    return (
        seq1 == seq2
        and all(type(b) is bytes and len(b) == 7 for b in seq1)
        and hex_lens_ok
        and fresh1 == fresh2
        and len(fresh1.hex()) == 32
    )


def check_instance_isolation():
    r_a = random.Random(1)
    r_b = random.Random(2)
    _ = r_a.randbytes(4)
    b_first = r_b.randbytes(4)
    _ = r_a.randbytes(8)
    b_second = r_b.randbytes(4)
    ref = random.Random(2)
    return (
        b_first == ref.randbytes(4)
        and b_second == ref.randbytes(4)
        and random.Random(1).randbytes(16) != random.Random(2).randbytes(16)
    )


def check_module_state_restore():
    st = random.getstate()
    m1 = m2 = None
    try:
        random.seed(2026)
        m1 = random.randbytes(12)
        random.seed(2026)
        m2 = random.randbytes(12)
    finally:
        random.setstate(st)
    return (
        m1 == m2
        and len(m1) == 12
        and random.getstate() == st
        and m1 == random.Random(2026).randbytes(12)
    )


def check_param_type_errors():
    r = random.Random(1)
    e_neg1 = capture_err(lambda: r.randbytes(-1))
    e_neg5 = capture_err(lambda: r.randbytes(-5))
    e_float = capture_err(lambda: r.randbytes(2.5))
    e_none = capture_err(lambda: r.randbytes(None))
    e_str = capture_err(lambda: r.randbytes('3'))
    return (
        e_neg1 == ('ValueError', 'number of bits must be non-negative')
        and e_neg5 == ('ValueError', 'number of bits must be non-negative')
        and e_float == ('TypeError', "'float' object cannot be interpreted as an integer")
        and e_none is not None and e_none[0] == 'TypeError'
        and e_str == ('TypeError', "'str' object cannot be interpreted as an integer")
    )


def check_bool_lengths():
    r1 = random.Random(1)
    r2 = random.Random(1)
    b_true = r1.randbytes(True)
    b_false = r1.randbytes(False)
    return (
        len(b_true) == 1
        and len(b_false) == 0
        and b_false == b''
        and b_true == r2.randbytes(1)
    )


def check_bits_width_bounds():
    ks = (0, 1, 8, 9, 16, 17)
    nbytes_list = [(k + 7) // 8 for k in ks]
    vals = [random.Random(7).getrandbits(k) for k in ks]
    fits = all(0 <= v < (1 << k) for k, v in zip(ks, vals))
    fits_bytes = all(
        len(v.to_bytes(max(nb, 1), 'little')) == max(nb, 1)
        for v, nb in zip(vals, nbytes_list)
    )
    return (
        fits
        and fits_bytes
        and nbytes_list == [0, 1, 1, 2, 2, 3]
        and vals[0] == 0
    )


def check_little_endian_match():
    little_flags = []
    big_flags = []
    inverse_ok = True
    for n in (1, 2, 3, 4, 8):
        r1 = random.Random(99)
        r2 = random.Random(99)
        rb = r1.randbytes(n)
        gb = r2.getrandbits(n * 8)
        little_flags.append(rb == gb.to_bytes(n, 'little'))
        big_flags.append(rb == gb.to_bytes(n, 'big'))
        inverse_ok = inverse_ok and (int.from_bytes(rb, 'little') == gb)
    return (
        little_flags == [True, True, True, True, True]
        and big_flags == [True, False, False, False, False]
        and inverse_ok
    )


def check_single_draw_state():
    r1 = random.Random(5)
    r1.randbytes(3)
    a = r1.random()
    r2 = random.Random(5)
    r2.getrandbits(24)
    b = r2.random()
    r3 = random.Random(5)
    for _ in range(3):
        r3.getrandbits(8)
    c = r3.random()
    return a == b and a != c and b != c


results = [
    ('sig_and_binding_ok', run_check(check_sig_and_binding)),
    ('length_contract_ok', run_check(check_length_contract)),
    ('seed_repro_sequence_ok', run_check(check_seed_repro_sequence)),
    ('instance_isolation_ok', run_check(check_instance_isolation)),
    ('module_state_restore_ok', run_check(check_module_state_restore)),
    ('param_type_errors_ok', run_check(check_param_type_errors)),
    ('bool_lengths_ok', run_check(check_bool_lengths)),
    ('bits_width_bounds_ok', run_check(check_bits_width_bounds)),
    ('little_endian_match_ok', run_check(check_little_endian_match)),
    ('single_draw_state_ok', run_check(check_single_draw_state)),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
sig_and_binding_ok=true
length_contract_ok=true
seed_repro_sequence_ok=true
instance_isolation_ok=true
module_state_restore_ok=true
param_type_errors_ok=true
bool_lengths_ok=true
bits_width_bounds_ok=true
little_endian_match_ok=true
single_draw_state_ok=true
```

![random.randbytes 长度契约、参数报错与小端字节序实测 终端实测输出截图](/images/python-random-randbytes-seed-length-endian-output.png)

basic 十项检查全绿，前两行 `sig_and_binding_ok=true` 与 `length_contract_ok=true` 奠定接口契约。前者核对模块函数与实例方法签名都是 (n)、__module__ 都是 random、__qualname__ 都是 Random.randbytes，并用 inspect.ismethod 确认模块级函数是绑定方法。后者用固定种子实例请求 0、1、2、3、4、16、17 字节，逐个验证 type(b) is bytes 且 len(b) == n，并断言 randbytes(0) 等于 b""、randbytes(8) 长度精确为 8。这直接澄清两个高频误解：参数 n 是字节数不是位数，8 字节就是 64 位；零长度是合法请求而非参数错误。第 3 行 `seed_repro_sequence_ok=true` 验证两个独立 Random(42) 各连抽三次 7 字节的序列完全相等，每个字节 hex 长度是 14（字节数两倍）且能用 bytes.fromhex 还原；两个全新 Random(42) 各抽一次 16 字节也相等且 hex 长 32。可见可复现性来自实例内部的 Mersenne Twister 状态，与是否复用实例无关。

第 4 行 `instance_isolation_ok=true` 与第 5 行 `module_state_restore_ok=true` 对照局部实例隔离与全局状态管理。前者让 Random(1) 与 Random(2) 交替运行：r_a 抽 4 字节后读 r_b 的首次 4 字节，r_a 再抽 8 字节后读 r_b 的第二次 4 字节，r_b 的两次结果都与全新 Random(2) 连抽两次完全一致，证明操作 r_a 不会消耗 r_b 的内部状态；脚本同时确认种子 1 与种子 2 的前 16 字节不相等。后者演示模块级函数的安全测试姿势：保存 random.getstate() 后在 try 内两次 random.seed(2026) 各取 12 字节验证 m1 == m2 且长度 12，在 finally 里 setstate 恢复，返回后断言全局状态与保存值完全一致；还验证了固定种子 2026 下模块级首次 12 字节与全新 Random(2026) 首次 12 字节相等，印证它们共享同一套种子初始化逻辑。这里用局部 Random 实例还有一个隐性好处：返回的 bytes 是不可变值对象，测试用例之间传递、切片或放进缓存字典做键值对比都不会发生就地改写，也不会因为外部修改了 bytearray 缓冲而破坏基线。

第 6 行 `param_type_errors_ok=true` 与第 7 行 `bool_lengths_ok=true` 把参数类型矩阵钉死。脚本硬断言 n = -1 和 -5 都抛 ValueError 且消息精确为 number of bits must be non-negative；n = 2.5 抛 TypeError 且消息精确指向 float 不能解释为整数（含引号的完整字符串已逐字比对）；n = None 抛 TypeError；n = "3" 抛 TypeError 且消息指向 str 不能解释为整数。三者的报错位置不同：None * 8 在乘法阶段就失败，"3" * 8 先合法拼出 8 字符字符串再被 getrandbits 拒绝。第 7 行利用 bool 是 int 子类的规则：randbytes(True) 与 randbytes(1) 在同种子下字节完全相等（长度 1），randbytes(False) 返回长度 0 的 b""。注意工程代码里误把布尔开关传给 n 不会抛 TypeError，而是静默产出 1 或 0 字节，参数入口最好自行排除非预期布尔值。

末三行聚焦位宽与端序。第 8 行 `bits_width_bounds_ok=true` 对 k = 0、1、8、9、16、17 验证 getrandbits(k) 值域恒在 0 到 2 的 k 次方减一之间（k = 0 时返回整数 0），(k + 7) // 8 向上取整的字节数列表精确为 [0, 1, 1, 2, 2, 3]，且每个值放进对应字节数的小端 to_bytes 都不溢出。这反衬出 randbytes 的设计简洁处：位宽固定为 8n，是 8 的整数倍，随机整数必然恰好装进 n 个字节，不存在非整字节位宽的舍入歧义。第 9 行 `little_endian_match_ok=true` 在 n = 1、2、3、4、8 上比较同种子抽取：randbytes(n) 与 getrandbits(8n).to_bytes(n, little) 相等的列表全为 True，换成 big 则得到 [True, False, False, False, False]——只有单字节没有端序概念才碰巧相等。第 10 行 `single_draw_state_ok=true` 验证 randbytes(3) 后的 random() 等于单次 getrandbits(24) 后的 random()，却不等于三次 getrandbits(8) 后的 random()，说明单次位宽抽取与多次窄位抽取消耗的底层状态位置不同。

## 常见报错与排查对照

下面这张对照表汇总 randbytes 在长度边界、参数类型、模块状态管理、字节序解释和安全用途上的高频异常与误判现象，第一列保留本机实测异常类名或精确报错特征，便于直接按日志检索定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ValueError: number of bits must be non-negative | 传入负数长度（如 -1），乘 8 后作为负位宽传给 getrandbits | 长度参数限定为非负整数；明确 0 返回空字节串而负数报错，勿用异常吞掉后当空块 |
| TypeError: float object cannot be interpreted as an integer | 把 2.5、0.0 等浮点值传给 n，即使数值恰好是整数也被拒 | 调用前显式做整型校验与转换（如 operator.index 或 int 前检查整数性），收敛类型 |
| TypeError: NoneType 不支持与 int 相乘 | 把 n 设为 None 期望使用默认长度，触发 n * 8 乘法错误 | randbytes 无默认长度；在业务封装层先决定好明确的整数字节数再调用 |
| 生成块长度只有预期的一半或八分之一 | 把参数 n 误当比特数，例如要 8 字节却以为要换算位宽 | 牢记 n 就是字节数；在单元测试里对目标尺寸逐一断言 len(b) == n |
| 协议端解析数值颠倒、大小端测试向量不匹配 | 按网络大端直接解读 randbytes 的小端字节排列 | 用 int.from_bytes(rb, little) 还原整数；需大端字节流时显式 to_bytes(n, big) |
| 同进程其他测试随机结果随执行顺序漂移 | 用模块级 random.seed 测 randbytes 后未恢复原全局状态 | 优先用 random.Random(seed) 局部实例；测全局函数时 getstate 配合 finally setstate |
| 固定种子下每次生成的令牌完全相同 | 把可复现 PRNG 的 randbytes 用于安全密钥或会话令牌 | 安全场景改用 secrets.token_bytes(n)；randbytes 只保留给模拟与测试负载 |

## 从 MT 32 位字打包模型推导分块抽取与后续状态位置

进阶脚本用公开接口 getrandbits(32) 与 getrandbits(rem) 搭建独立的 32 位字打包参考模型，与真实 getrandbits 在 19 种位宽上交叉比对，并推导 randbytes(n) 实际消耗的 MT 字数、1 到 4 字节为何后续浮点状态相同、4 + 4 分块为何能拼出 8 字节而 3 + 3 + 2 却不能，以及模块级共享流与安全随机边界。

```python
import enum
import inspect
import random
import secrets


def run_check(fn):
    try:
        return fn() is True
    except Exception:
        return False


def capture_err(fn):
    try:
        fn()
    except Exception as e:
        return (type(e).__name__, str(e))
    return None


def ref_getrandbits(rng, k):
    if k < 0:
        raise ValueError('number of bits must be non-negative')
    if k == 0:
        return 0
    q, rem = divmod(k, 32)
    val = 0
    for i in range(q):
        val |= rng.getrandbits(32) << (32 * i)
    if rem:
        val |= rng.getrandbits(rem) << (32 * q)
    return val


def ref_randbytes(rng, n):
    return ref_getrandbits(rng, n * 8).to_bytes(n, 'little')


def check_ref_bit_model_all_k():
    ks = (0, 1, 2, 7, 8, 9, 16, 24, 31, 32, 33, 40, 48, 63, 64, 65, 80, 100, 128)
    for seed in (0, 1, 7, 12345, 99991):
        for k in ks:
            actual = random.Random(seed).getrandbits(k)
            expect = ref_getrandbits(random.Random(seed), k)
            if actual != expect:
                return False
    src = inspect.getsource(random.Random.randbytes)
    return 'return self.getrandbits(n * 8).to_bytes(n, \'little\')' in src and src.count('self.getrandbits(') == 1


def check_word_consumption_state():
    for n in range(0, 20):
        r1 = random.Random(777)
        b = r1.randbytes(n)
        nxt1 = r1.random()
        bits = 8 * n
        words = 0 if bits == 0 else (bits + 31) // 32
        r2 = random.Random(777)
        for _ in range(words):
            r2.getrandbits(32)
        nxt2 = r2.random()
        if nxt1 != nxt2 or len(b) != n:
            return False
    return True


def check_small_n_single_word():
    states_match = []
    for n in (1, 2, 3, 4):
        r1 = random.Random(5)
        r1.randbytes(n)
        r2 = random.Random(5)
        r2.randbytes(4)
        states_match.append(r1.random() == r2.random())
    top_byte_match = random.Random(5).randbytes(1)[0] == random.Random(5).randbytes(4)[3]
    return all(states_match) and top_byte_match


def check_chunk_concat_word_align():
    flags4 = []
    flags332 = []
    for s in (5, 42, 99):
        ra = random.Random(s)
        whole = ra.randbytes(8)
        rb = random.Random(s)
        c4 = rb.randbytes(4) + rb.randbytes(4)
        rc = random.Random(s)
        c332 = rc.randbytes(3) + rc.randbytes(3) + rc.randbytes(2)
        flags4.append(whole == c4)
        flags332.append(whole != c332)
    return all(flags4) and all(flags332)


def check_mul_eval_order_errors():
    e_neg = capture_err(lambda: random.Random(1).randbytes(-1))
    e_neg_g = capture_err(lambda: random.Random(1).getrandbits(-8))
    e_flt = capture_err(lambda: random.Random(1).randbytes(2.5))
    e_flt_g = capture_err(lambda: random.Random(1).getrandbits(20.0))
    e_non = capture_err(lambda: random.Random(1).randbytes(None))
    e_str = capture_err(lambda: random.Random(1).randbytes('3'))
    e_str_g = capture_err(lambda: random.Random(1).getrandbits('33333333'))
    return (
        e_neg == e_neg_g == ('ValueError', 'number of bits must be non-negative')
        and e_flt == e_flt_g
        and e_non == capture_err(lambda: None * 8)
        and e_str == e_str_g == ('TypeError', "'str' object cannot be interpreted as an integer")
        and ('3' * 8) == '33333333'
    )


def check_float_zero_rejected():
    e_f0 = capture_err(lambda: random.Random(1).randbytes(0.0))
    e_fm0 = capture_err(lambda: random.Random(1).randbytes(-0.0))
    return (
        e_f0 is not None and e_f0[0] == 'TypeError'
        and e_fm0 is not None and e_fm0[0] == 'TypeError'
        and random.Random(1).randbytes(0) == b''
        and random.Random(1).randbytes(-0) == b''
        and random.Random(1).randbytes(False) == b''
        and random.Random(9).randbytes(True) == random.Random(9).randbytes(1)
    )


def check_index_protocol_boundary():
    class BN(enum.IntEnum):
        N4 = 4

    class OnlyIndex:
        def __index__(self):
            return 4

    e_only = capture_err(lambda: random.Random(1).randbytes(OnlyIndex()))
    gb_only = random.Random(1).getrandbits(OnlyIndex())
    b_enum = random.Random(1).randbytes(BN.N4)
    return (
        e_only is not None and e_only[0] == 'TypeError'
        and e_only[1] == "unsupported operand type(s) for *: 'OnlyIndex' and 'int'"
        and isinstance(gb_only, int) and 0 <= gb_only < 16
        and len(b_enum) == 4 and type(b_enum) is bytes
    )


def check_nonbyte_width_overflow():
    v = random.Random(2).getrandbits(9)
    e_ovf = capture_err(lambda: v.to_bytes(1, 'little'))
    v2 = v.to_bytes(2, 'little')
    rb2 = random.Random(2).randbytes(2)
    return (
        v == 489 and v > 255 and v < 512
        and e_ovf == ('OverflowError', 'int too big to convert')
        and len(v2) == 2 and int.from_bytes(v2, 'little') == v
        and rb2 == random.Random(2).getrandbits(16).to_bytes(2, 'little')
    )


def check_module_global_stream():
    st = random.getstate()
    ok = False
    try:
        bound_inst = random.randbytes.__self__
        is_rand = isinstance(bound_inst, random.Random)
        same_inst = random.randbytes.__self__ is random.randbytes.__self__
        random.seed(31415)
        got = [random.randbytes(5) for _ in range(3)]
        ref = random.Random(31415)
        exp = [ref.randbytes(5) for _ in range(3)]
        ok = (
            is_rand
            and same_inst
            and got == exp
            and got[0] != got[1]
            and all(len(x) == 5 for x in got)
        )
    finally:
        random.setstate(st)
    return ok and random.getstate() == st


def check_prng_csprng_redline():
    r_a = random.Random(2026).randbytes(16)
    r_b = random.Random(2026).randbytes(16)
    s1 = secrets.token_bytes(16)
    s2 = secrets.token_bytes(16)
    b4096 = random.Random(2024).randbytes(4096)
    return (
        r_a == r_b and len(r_a) == 16
        and s1 != s2 and type(s1) is bytes and len(s1) == 16 and len(s2) == 16
        and secrets.token_bytes(0) == b''
        and len(b4096) == 4096 and len(set(b4096)) > 200
        and random.randbytes.__doc__ == 'Generate n random bytes.'
    )


results = [
    ('ref_bit_model_all_k_ok', run_check(check_ref_bit_model_all_k)),
    ('word_consumption_state_ok', run_check(check_word_consumption_state)),
    ('small_n_single_word_ok', run_check(check_small_n_single_word)),
    ('chunk_concat_word_align_ok', run_check(check_chunk_concat_word_align)),
    ('mul_eval_order_errors_ok', run_check(check_mul_eval_order_errors)),
    ('float_zero_rejected_ok', run_check(check_float_zero_rejected)),
    ('index_protocol_boundary_ok', run_check(check_index_protocol_boundary)),
    ('nonbyte_width_overflow_ok', run_check(check_nonbyte_width_overflow)),
    ('module_global_stream_ok', run_check(check_module_global_stream)),
    ('prng_csprng_redline_ok', run_check(check_prng_csprng_redline)),
]
assert len(results) == 10 and len({k for k, _ in results}) == 10
assert all(v is True for _, v in results), [k for k, v in results if not v]
for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ref_bit_model_all_k_ok=true
word_consumption_state_ok=true
small_n_single_word_ok=true
chunk_concat_word_align_ok=true
mul_eval_order_errors_ok=true
float_zero_rejected_ok=true
index_protocol_boundary_ok=true
nonbyte_width_overflow_ok=true
module_global_stream_ok=true
prng_csprng_redline_ok=true
```

前三行是位流模型的核心闭环。第 1 行 `ref_bit_model_all_k_ok=true` 用公开方法搭出参考模型：对 k 取 divmod(k, 32) 得整字数 q 和余数 rem，用 q 次 getrandbits(32) 依次放在 32 * i 位移的槽位上，若 rem 非零再调一次 getrandbits(rem) 放到第 32 * q 位槽。该模型与真实 getrandbits 在 5 个种子乘 19 种位宽（0、1、2、7、8、9、16、24、31、32、33、40、48、63、64、65、80、100、128）上全部相等，同时核对 randbytes 源码只调一次 getrandbits。底层规律是：1 <= k <= 32 时只消耗一个 32 位 MT 字并右移 32 - k 位取高 k 位（低位的掩码取法不等价）；k 超过 32 时完整字从低 32 位起依次向上排，末尾余数取下一字高 rem 位放最高槽。第 2 行 `word_consumption_state_ok=true` 据此对 n = 0 到 19 全部验证：randbytes(n) 后的 random() 与同种子先空抽 (8n + 31) // 32 次 getrandbits(32) 再 random() 相等（n = 0 时消耗 0 个字）。第 3 行 `small_n_single_word_ok=true` 展示单字粒度效应：n = 1、2、3、4 的 8n 都不超过 32，各耗 1 个 MT 字，所以它们之后的 random() 状态全同；且 randbytes(1) 取该字最高 8 位（w >> 24），恰好等于 randbytes(4) 小端四字节的最高字节（索引 3），脚本断言两者相等。

第 4 行 `chunk_concat_word_align_ok=true` 和第 5 行 `mul_eval_order_errors_ok=true` 分别讲拼接与报错顺序。前者对种子 5、42、99 验证两次 randbytes(4) 相加等于一次 randbytes(8)，但 randbytes(3) + randbytes(3) + randbytes(2) 不等于一次 randbytes(8)：3 字节块每次独占一个新 MT 字且只取高 24 位，三块共耗 3 个字，而 randbytes(8) 只耗 2 个字，比特来源完全不同。因此只有块长为 4 的倍数时，分块拼接才与整块抽取共享同一字流；非 4 倍数块长替换写法必然改变后续随机序列，迁移基线数据前必须把后续抽样一起纳入回归断言。第 5 行用异常类名加消息元组逐项比对证明求值顺序：randbytes(-1) 与 getrandbits(-8) 完全一致；randbytes(2.5) 与 getrandbits(20.0) 完全一致；randbytes(None) 与直接计算 None * 8 的 TypeError 完全一致；randbytes("3") 与 getrandbits("33333333") 完全一致且 "3" * 8 精确为 8 个字符 3——没有任何一条报错是 randbytes 自己额外写的类型分支抛出的。

接下来三行把边界协议与非整字位宽讲透。第 6 行 `float_zero_rejected_ok=true` 验证浮点零值 0.0 与 -0.0 都抛 TypeError，而整数 0、-0 与 False 都返回 b""，且同种子 randbytes(True) 与 randbytes(1) 字节相等。第 7 行 `index_protocol_boundary_ok=true` 揭示 `__index__` 协议的差异：getrandbits 内部按 __index__ 取整数，所以只定义 __index__ 方法的自定义对象能直接传给 getrandbits 成功抽到 4 位以内的整数；但 randbytes 先在外面做 n * 8 乘法，这种只实现 __index__ 没实现 __mul__ 的对象会在乘法处抛消息为 OnlyIndex 对象不能与 int 相乘的 TypeError。相反继承自 int 的 IntEnum 枚举成员支持整数乘法，传给 randbytes 能正常返回对应字节数的 bytes。第 8 行 `nonbyte_width_overflow_ok=true` 用种子 2 抽到 9 位整数 489（大于 255 小于 512），证明把它放进 to_bytes(1, little) 会抛 OverflowError 且消息为 int too big to convert，而同种子 randbytes(2) 等于 getrandbits(16) 的小端字节且绝不溢出——这正是 randbytes 把位宽固定为 8 的倍数换来的天然安全性。

最后两行把全局共享流、恢复语义与安全红线合并核对。第 9 行 `module_global_stream_ok=true` 确认 random.randbytes.__self__ 是同一个 Random 实例，在保存全局状态后用 random.seed(31415) 连抽三次 5 字节，结果与全新 Random(31415) 连抽三次相等、相邻块不同且长度都是 5，finally 恢复 setstate 后全局状态与先前完全一致。第 10 行 `prng_csprng_redline_ok=true` 对比伪随机与密码学随机：两个全新 Random(2026) 的 16 字节输出相等，而两次 secrets.token_bytes(16) 不相等且均为 16 字节 bytes，secrets.token_bytes(0) 返回空字节串；固定种子 2024 抽 4096 字节时长度精确为 4096 且不同字节值种数大于 200（固定种子下完全确定的分布检查），并断言 randbytes 文档字符串精确为 Generate n random bytes.。这组对照提醒开发者：可复现性与抗预测性在设计目标上恰好相反，模拟测试要的是前者，安全凭证要的只能是后者。

## 注意事项与适用边界

- 安全红线：randbytes 属于 Mersenne Twister 伪随机算法，固定种子输出完全可复现，绝不能用于密钥、令牌、密码盐或会话 ID；安全字节一律改用 secrets.token_bytes。
- 参数 n 是字节数不是位数，randbytes(8) 给 8 字节；n = 0 合法返回空字节串，负数抛 ValueError，连 0.0 这类整数值浮点也会抛 TypeError。
- randbytes 输出是同种子 getrandbits(8n) 的小端序列化，与网络协议常见大端序相反；跨系统拼二进制协议时显式确认字节序再转换。
- 分块抽取仅在块长为 4 的倍数时与整块抽取对齐 MT 字流；测试模块级 random.randbytes 会改动全局状态，务必用 getstate 与 finally setstate 恢复。

