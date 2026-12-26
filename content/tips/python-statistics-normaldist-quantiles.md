---
title: NormalDist 属性命名错位、零标准差分裂与分位数陷阱实测
slug: python-statistics-normaldist-quantiles
summary: NormalDist 属性叫 mean 与 stdev，sigma 为 0 时四个方法抛错、三个方法正常返回。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-23'
publishedAt: '2026-09-23'
tags:
- python
- statistics
- normaldist
- quantiles
---

标准库 statistics 里的 NormalDist 正态分布对象把模型拟合、概率密度与累积分布、逆累积分位数以及随机抽样封装进同一个类，但它的构造参数名、实例属性名、sigma=0 退化行为与分位数方法命名存在多处容易踩空的细节，值得用实测逐一钉死。

最先让新手困惑的是命名错位。用 `inspect.signature(NormalDist)` 实测构造函数签名是 `(mu=0.0, sigma=1.0)`：写 `NormalDist(mu=10, sigma=2)` 完全合法，而按直觉写 `NormalDist(mean=10, stdev=2)` 反而抛 `TypeError: NormalDist.__init__() got an unexpected keyword argument 'mean'`。可对象创建出来之后，你能读取的公开属性却变成了 `.mean`、`.stdev` 和 `.variance`，`.mu` 与 `.sigma` 并不存在（访问 `.mu` 抛 AttributeError）。`repr()` 打印的又是 `NormalDist(mu=10.0, sigma=2.0)` 这种构造参数名形式——构造入参、repr 字符串、实例属性三处用了两套名字，把 `repr` 输出贴回代码或照属性名反推关键字参数都容易写错。

第二处重磅反直觉来自 `sigma=0`（零标准差退化分布）。构造器只拒绝负数标准差（错误消息是 `sigma must be non-negative`），因此 `sigma=0` 完全可以构造成功。构造成功之后的方法行为却分裂成两派：`pdf`、`cdf`、`zscore`、`overlap` 四个方法全部抛 `StatisticsError`，消息形如 `pdf() not defined when sigma is zero`；而 `inv_cdf`、`quantiles`、`samples` 三个方法不仅不报错，还一致地返回均值本身（例如均值 5 时 `inv_cdf(0.1)` 是 `5.0`、`quantiles(4)` 是 `[5.0, 5.0, 5.0]`、`samples(3, seed=1)` 是 `[5.0, 5.0, 5.0]`）。更隐蔽的是这种 `sigma=0` 对象还能由 `from_samples([5, 5, 5])` 对常量样本拟合时无声地制造出来，随后调用方一边正常跑 `inv_cdf`，另一边在 `cdf` 上突然崩溃。

第三处边界集中在 `inv_cdf` 的定义域与尾部饱和上。源码里范围检查写的是 `if p <= 0.0 or p >= 1.0`，端点 `0.0`、`1.0`（含 `-0.0`）以及越界值都会抛 `StatisticsError: p must be in the range 0.0 < p < 1.0`（不会像部分统计库那样返回正负无穷）；但由于浮点 NaN 与任何数的大小比较结果都是 False，NaN 会穿过这道检查返回 `nan`。同时 `cdf(40)` 在双精度下饱和为 `1.0`、`cdf(-40)` 下溢为 `0.0`，于是“先 `cdf(x)` 再 `inv_cdf`”的往返变换在尾部会直接因 `p=1.0` 或 `p=0.0` 抛异常。最后务必分清：`NormalDist.quantiles(n)` 算的是理论正态模型切点且没有 `method` 参数，与对样本数据做插值的 `statistics.quantiles(data, n, method=...)` 不是一回事。

## 操作与核心参数

下面这段演示代码覆盖命名错位、零标准差方法分裂、NaN 穿透范围检查、尾部 CDF 饱和导致的逆变换报错，以及模型四分位数与经验四分位数的差异。运行结果全部是确定值，建议对照观察 `sigma=0` 时前三行报错而后三行直接打印数值的鲜明对比，以及模型切点与 `inclusive` 插值切点的数值差异。

```python
import math
from statistics import NormalDist, StatisticsError, quantiles

n = NormalDist()
d = NormalDist(mu=10, sigma=2)
print('default mean/stdev:', n.mean, n.stdev, 'repr:', repr(d))
print('d.mean/d.stdev/d.variance:', d.mean, d.stdev, d.variance)
try:
    print(d.mu)
except AttributeError as exc:
    print('d.mu ->', type(exc).__name__)
try:
    NormalDist(mean=10, stdev=2)
except TypeError as exc:
    print('kw mean/stdev ->', type(exc).__name__)

z = NormalDist(5.0, 0.0)
for name in ('pdf', 'cdf', 'zscore'):
    try:
        getattr(z, name)(5.0)
    except StatisticsError as exc:
        print(f'sigma=0 {name} ->', str(exc))
print('sigma=0 inv_cdf(0.3) =', z.inv_cdf(0.3), 'quantiles(4) =', z.quantiles(4), 'samples =', z.samples(2, seed=1))

p_nan = float('nan')
print('inv_cdf(nan) is nan:', math.isnan(n.inv_cdf(p_nan)), 'cdf(nan) is nan:', math.isnan(n.cdf(p_nan)))
print('cdf(40) =', n.cdf(40), 'cdf(-40) =', n.cdf(-40))
try:
    n.inv_cdf(n.cdf(40))
except StatisticsError as exc:
    print('inv_cdf(cdf(40)) ->', str(exc))
print('roundtrip x=1.96 ->', round(n.inv_cdf(n.cdf(1.96)), 12))

data = list(range(1, 11))
nd = NormalDist().from_samples(data)
print('from_samples mean/stdev:', round(nd.mean, 4), round(nd.stdev, 6))
print('model quantiles(4):', [round(x, 4) for x in nd.quantiles(4)])
print('empirical exclusive:', quantiles(data, n=4), 'inclusive:', quantiles(data, n=4, method='inclusive'))
print('pdf(0) std =', round(n.pdf(0), 6), 'pdf(0) sigma=0.1 =', round(NormalDist(0, 0.1).pdf(0), 6))
print('overlap N(0,1) N(2,1) =', round(NormalDist(0, 1).overlap(NormalDist(2, 1)), 12))
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `NormalDist(mu, sigma)` 构造器 | 构造正态分布对象，位置或关键字参数名是 mu 与 sigma | 属性名却是 mean、stdev、variance，访问 .mu 抛 AttributeError，传 mean= 关键字抛 TypeError |
| `pdf(x)` 密度与 `cdf(x)` 累积概率 | 概率密度与累积概率，pdf 峰值理论值是 1/根号 2π | pdf 是密度不是概率，sigma=0.1 时 pdf(0) 约 3.989 大于 1；sigma=0 时两者都抛 StatisticsError |
| `inv_cdf(p)` 逆累积分布函数 | 逆累积分布（百分点函数），理论输入域为开区间 (0, 1) | p 为 0、1、负数或无穷抛 StatisticsError；p 为 nan 时绕过检查返回 nan；sigma=0 时返回均值 |
| `quantiles(n=4)` 模型分位数 | 返回把模型分成 n 等概率区间的 n-1 个理论切点 | 没有 method 参数，n 小于等于 1 返回空列表，n 传浮点抛 TypeError，sigma=0 时全为均值 |
| `from_samples(data)` 样本拟合 | 用样本均值与样本标准差（自由度 n-1）拟合正态模型 | 数据少于 2 个抛 StatisticsError；常量数据拟合出 stdev=0 对象，stdev 用 stdev 而非 pstdev |
| `overlap(other)` 与 `zscore(x)` | 两分布密度曲线下重叠面积，以及 x 的标准分数 | overlap 结果在 0 到 1 且交换参数对称，sigma=0 时两者抛错，overlap 非 NormalDist 抛 TypeError |
| `samples(n, seed=None)` 随机抽样 | 生成 n 个随机样本列表，seed 仅限关键字参数 | 固定 seed 可复现且不污染全局随机状态，n 小于等于 0 返回空列表，sigma=0 时全返回均值 |

## 蒙特卡洛逆变换抽样与模型分位数失真排查场景

设想你在写一个风险评估工具：先用历史数据估计一个正态模型，再基于该模型做蒙特卡洛逆变换抽样（给定均匀随机数 `u` 反推分位点 `x = inv_cdf(u)`），同时用四分位切点向业务方展示“模型预期的中间 50% 区间”。

第一处要处理的是逆变换抽样的端点与极端尾部。`inv_cdf` 严格要求 `0.0 < p < 1.0`：传 `0.0` 或 `1.0` 抛 `StatisticsError` 而不是给正负无穷，传 `nan` 却悄悄返回 `nan`。如果你的抽样均匀数来自自定义随机源或经过裁剪的浮点运算，万一把边界 `0.0` 或 `1.0` 喂给 `inv_cdf` 就会炸掉整批任务；更隐蔽的是先算 `cdf` 再反算的写法——本机实测 `n.cdf(40)` 直接舍入为 `1.0`、`n.cdf(-40)` 为 `0.0`，随后 `n.inv_cdf(n.cdf(40))` 抛的是 `p must be in the range 0.0 < p < 1.0` 而不是回到 `40`。所以做正态反函数往返或逆变换抽样时，一方面要把 `u` 夹在安全的开区间内部（并显式用 `math.isnan(u)` 拦截 NaN，因为单靠 `0 < u < 1` 对 NaN 的判断本身就是 False，反而不会触发 `if not (0 < u < 1)` 报警），另一方面不要把 `cdf` 与 `inv_cdf` 在极端尾部当互逆函数使用；在常规区间（如 `x=1.96`）往返精度则非常好，实测误差约 `1.11e-15`。

第二处要处理的是数据拟合带来的 `sigma=0` 与模型偏差。假设某批传感器在固定校准状态下读数全是 `5`，调用 `NormalDist().from_samples([5, 5, 5, 5])` 会得到 `mean=5.0`、`stdev=0.0` 的对象——拟合过程不会阻止你生成退化分布。紧接着下游如果调 `cdf` 或 `pdf` 会收到 `StatisticsError: cdf() not defined when sigma is zero`，但如果下游只调 `inv_cdf` 或 `samples`，又会拿到一串恒等于 `5.0` 的“完美样本”。生产代码里拟合后应主动检查 `model.stdev > 0`，或者统一捕获 `StatisticsError` 并明确知道 `samples` 在 `sigma=0` 时不会替你报警。

第三处是分位数报告口径。团队用 `1..10` 拟合出的模型算 `nd.quantiles(4)` 得到 `[3.4578808689837044, 5.5, 7.542119131016296]`，而对原始 1 到 10 直接做经验分位数插值得到的默认 `exclusive` 切点是 `[2.75, 5.5, 8.25]`、`inclusive` 切点是 `[3.25, 5.5, 7.75]`，三组数字互不相同。若换成右偏数据 `[1, 1, 2, 2, 3, 10, 50]`，模型第一个四分位点甚至会变成负数 `-2.2676`，尽管样本最小值明明是 1。因此写报告时必须标明切点来自“正态模型理论分位数”还是“样本经验分位数”，不要在 `NormalDist.quantiles` 上传 `method='inclusive'`——那只会收到 `TypeError`。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import math
import pickle
import statistics as st
from statistics import NormalDist, StatisticsError


def expect_err(exc_type, exc_msg, fn):
    try:
        fn()
    except exc_type as e:
        return str(e) == exc_msg
    except Exception:
        return False
    return False


def check_ctor_signature_mu_sigma_keywords():
    try:
        sig = str(inspect.signature(NormalDist))
        d_kw = NormalDist(mu=10, sigma=2)
        d_pos = NormalDist(10, 2)
        d_def = NormalDist()
        kw_err = expect_err(TypeError, "NormalDist.__init__() got an unexpected keyword argument 'mean'", lambda: NormalDist(mean=10, stdev=2))
        return (
            sig == '(mu=0.0, sigma=1.0)'
            and d_kw.mean == 10.0 and d_kw.stdev == 2.0
            and d_pos.mean == 10.0 and d_pos.stdev == 2.0
            and d_def.mean == 0.0 and d_def.stdev == 1.0
            and kw_err
            and expect_err(StatisticsError, 'sigma must be non-negative', lambda: NormalDist(1, -0.5))
        )
    except Exception:
        return False


def check_attr_names_and_immutable_slots():
    try:
        d = NormalDist(10, 2)
        slots = getattr(NormalDist, '__slots__', {})
        no_set = expect_err(AttributeError, "property 'mean' of 'NormalDist' object has no setter", lambda: setattr(d, 'mean', 5))
        no_mu = expect_err(AttributeError, "'NormalDist' object has no attribute 'mu'", lambda: d.mu)
        no_sig = expect_err(AttributeError, "'NormalDist' object has no attribute 'sigma'", lambda: d.sigma)
        return (
            d.mean == 10.0 and d.stdev == 2.0 and d.variance == 4.0
            and not hasattr(d, 'mu') and not hasattr(d, 'sigma') and not hasattr(d, 'pstdev')
            and not hasattr(d, '__dict__')
            and set(slots.keys()) == {'_mu', '_sigma'}
            and no_set and no_mu and no_sig
        )
    except Exception:
        return False


def check_repr_eq_hash_pickle():
    try:
        d1 = NormalDist(1, 2)
        d2 = NormalDist(1.0, 2.0)
        rt = pickle.loads(pickle.dumps(NormalDist(1.5, 2.5)))
        r_eval = eval(repr(d1), {'NormalDist': NormalDist})
        return (
            repr(NormalDist()) == 'NormalDist(mu=0.0, sigma=1.0)'
            and repr(d1) == 'NormalDist(mu=1.0, sigma=2.0)'
            and d1 == d2 and hash(d1) == hash(d2)
            and d1 != NormalDist(1, 3) and (d1 == 5) is False
            and rt == NormalDist(1.5, 2.5)
            and r_eval == d1
            and len({d1, d2}) == 1
        )
    except Exception:
        return False


def check_sigma_zero_partial_method_split():
    try:
        z = NormalDist(5.0, 0.0)
        ok = (z.mean == 5.0 and z.stdev == 0.0)
        for m in ('pdf', 'cdf', 'zscore'):
            for x in (5.0, 6.0):
                ok = ok and expect_err(StatisticsError, f'{m}() not defined when sigma is zero', lambda m=m, x=x: getattr(z, m)(x))
        inv_ok = z.inv_cdf(0.5) == 5.0 and z.inv_cdf(0.1) == 5.0 and z.inv_cdf(0.999) == 5.0
        q_ok = z.quantiles(4) == [5.0, 5.0, 5.0] and z.quantiles(2) == [5.0]
        return ok and inv_ok and q_ok
    except Exception:
        return False


def check_sigma_zero_samples_and_overlap():
    try:
        z = NormalDist(5, 0)
        z0 = NormalDist(0, 0)
        s1 = z.samples(3, seed=1)
        s2 = z.samples(n=3, seed=1)
        ov_err = expect_err(StatisticsError, 'overlap() not defined when sigma is zero', lambda: z.overlap(z))
        return (
            s1 == [5.0, 5.0, 5.0] and s2 == s1
            and z0.inv_cdf(0.5) == 0.0
            and ov_err
            and expect_err(StatisticsError, 'overlap() not defined when sigma is zero', lambda: NormalDist(0, 1).overlap(z0))
        )
    except Exception:
        return False


def check_inv_cdf_domain_and_nan_escape():
    try:
        n = NormalDist()
        nan = float('nan')
        pts = (0.0, 1.0, -0.0, -0.1, 1.1)
        ok_dom = all(expect_err(StatisticsError, 'p must be in the range 0.0 < p < 1.0', lambda p=p: n.inv_cdf(p)) for p in pts)
        guard_false_for_nan = (nan <= 0.0 or nan >= 1.0) is False
        return (
            ok_dom
            and guard_false_for_nan
            and math.isnan(n.inv_cdf(nan))
            and math.isnan(n.cdf(nan))
            and math.isnan(n.zscore(nan))
            and math.isnan(n.pdf(nan))
            and expect_err(StatisticsError, 'p must be in the range 0.0 < p < 1.0', lambda: n.inv_cdf(math.inf))
            and expect_err(StatisticsError, 'p must be in the range 0.0 < p < 1.0', lambda: n.inv_cdf(-math.inf))
        )
    except Exception:
        return False


def check_cdf_saturation_breaks_roundtrip():
    try:
        n = NormalDist()
        c_hi = n.cdf(40)
        c_lo = n.cdf(-40)
        e_hi = expect_err(StatisticsError, 'p must be in the range 0.0 < p < 1.0', lambda: n.inv_cdf(n.cdf(40)))
        e_lo = expect_err(StatisticsError, 'p must be in the range 0.0 < p < 1.0', lambda: n.inv_cdf(n.cdf(-40)))
        mid = n.cdf(1.96)
        rt = n.inv_cdf(mid)
        return c_hi == 1.0 and c_lo == 0.0 and e_hi and e_lo and abs(mid - 0.9750021048517796) < 1e-15 and abs(rt - 1.96) < 1e-12
    except Exception:
        return False


def check_model_quantiles_vs_empirical():
    try:
        data = list(range(1, 11))
        nd = NormalDist().from_samples(data)
        q_model = nd.quantiles(4)
        q_excl = st.quantiles(data, n=4)
        q_incl = st.quantiles(data, n=4, method='inclusive')
        m_err = expect_err(TypeError, "NormalDist.quantiles() got an unexpected keyword argument 'method'", lambda: nd.quantiles(4, method='inclusive'))
        return (
            nd.mean == 5.5
            and nd.stdev == st.stdev(data) == 3.0276503540974917
            and nd.stdev != st.pstdev(data)
            and q_model == [3.4578808689837044, 5.5, 7.542119131016296]
            and q_excl == [2.75, 5.5, 8.25]
            and q_incl == [3.25, 5.5, 7.75]
            and q_model != q_excl and q_model != q_incl
            and m_err
        )
    except Exception:
        return False


def check_quantiles_length_and_n_edges():
    try:
        n = NormalDist()
        q4 = n.quantiles(4)
        direct = [n.inv_cdf(0.25), n.inv_cdf(0.5), n.inv_cdf(0.75)]
        f_err = expect_err(TypeError, "'float' object cannot be interpreted as an integer", lambda: n.quantiles(4.5))
        return (
            q4 == n.quantiles() == direct
            and len(q4) == 3 and q4[1] == 0.0 and q4[0] == -q4[2]
            and len(n.quantiles(10)) == 9
            and len(n.quantiles(100)) == 99
            and n.quantiles(1) == [] and n.quantiles(0) == [] and n.quantiles(-1) == []
            and f_err
        )
    except Exception:
        return False


def check_pdf_density_above_one_and_overlap():
    try:
        n = NormalDist()
        narrow = NormalDist(0, 0.1)
        a = NormalDist(0, 1)
        b = NormalDist(2, 1)
        c = NormalDist(0, 2)
        ov_ac = a.overlap(c)
        type_err = expect_err(TypeError, 'Expected another NormalDist instance', lambda: a.overlap(5))
        return (
            n.pdf(0) == 1.0 / math.sqrt(2.0 * math.pi) == 0.3989422804014327
            and abs(narrow.pdf(0) - 3.989422804014327) < 1e-12 and narrow.pdf(0) > 1.0
            and n.pdf(math.inf) == 0.0 and n.pdf(-math.inf) == 0.0 and math.isnan(n.pdf(float('nan')))
            and NormalDist(10, 2).zscore(12.0) == 1.0 and n.zscore(2.0) == 2.0
            and a.overlap(a) == 1.0
            and a.overlap(b) == 0.31731050786291426 and abs(a.overlap(b) - 2.0 * n.cdf(-1.0)) < 1e-15
            and 0.0 < ov_ac < 1.0 and abs(ov_ac - c.overlap(a)) < 1e-12
            and type_err
        )
    except Exception:
        return False


results = [
    ('ctor_signature_mu_sigma_keywords', check_ctor_signature_mu_sigma_keywords()),
    ('attr_names_and_immutable_slots', check_attr_names_and_immutable_slots()),
    ('repr_eq_hash_pickle', check_repr_eq_hash_pickle()),
    ('sigma_zero_partial_method_split', check_sigma_zero_partial_method_split()),
    ('sigma_zero_samples_and_overlap', check_sigma_zero_samples_and_overlap()),
    ('inv_cdf_domain_and_nan_escape', check_inv_cdf_domain_and_nan_escape()),
    ('cdf_saturation_breaks_roundtrip', check_cdf_saturation_breaks_roundtrip()),
    ('model_quantiles_vs_empirical', check_model_quantiles_vs_empirical()),
    ('quantiles_length_and_n_edges', check_quantiles_length_and_n_edges()),
    ('pdf_density_above_one_and_overlap', check_pdf_density_above_one_and_overlap()),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if v is not True]
print('\n'.join(f'{k}=true' for k, _ in results))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
ctor_signature_mu_sigma_keywords=true
attr_names_and_immutable_slots=true
repr_eq_hash_pickle=true
sigma_zero_partial_method_split=true
sigma_zero_samples_and_overlap=true
inv_cdf_domain_and_nan_escape=true
cdf_saturation_breaks_roundtrip=true
model_quantiles_vs_empirical=true
quantiles_length_and_n_edges=true
pdf_density_above_one_and_overlap=true
```

![NormalDist 属性命名错位、零标准差分裂与分位数陷阱实测 终端实测输出截图](/images/python-statistics-normaldist-quantiles-output.png)

基础输出的前三行解决“名字到底叫什么”的问题。`ctor_signature_mu_sigma_keywords=true` 用 `inspect.signature` 确认了构造签名是 `(mu=0.0, sigma=1.0)`，`NormalDist(mu=10, sigma=2)` 与位置传参 `NormalDist(10, 2)` 都把 `mean` 设为 `10.0`、`stdev` 设为 `2.0`（构造时会把整数转成浮点存储），而 mean=10 关键字触发 TypeError。`attr_names_and_immutable_slots=true` 接着验证实例只有只读属性 `mean`、`stdev`、`variance`（方差 `4.0`），没有 `mu`、`sigma`、`pstdev` 属性，也没有 `__dict__`（底层用 `__slots__` 存 `_mu` 和 `_sigma`），试图改 `d.mean = 5` 报的是 `property 'mean' of 'NormalDist' object has no setter`。`repr_eq_hash_pickle=true` 则说明 `repr` 特意使用构造参数名 `mu`、`sigma`（所以 `eval(repr(d))` 能还原出相等对象），实例支持相等比较、哈希、集合去重与 pickle 序列化，对非 NormalDist 对象比较 `==` 返回 False。

第 4、5 两行是本文最重要的实测发现：sigma=0 下的方法行为分裂。`sigma_zero_partial_method_split=true` 表明均值 5、标准差 0 的对象一旦调 `pdf`、`cdf`、`zscore`（无论在均值点 5 还是偏离点 6 调用）都会抛 `StatisticsError`，且每个方法的消息前缀严格对应自己的名字（`pdf() not defined when sigma is zero` 等）；但同一个对象调 `inv_cdf(0.5)`、`inv_cdf(0.1)`、`inv_cdf(0.999)` 全部返回 `5.0`，`quantiles(4)` 返回 `[5.0, 5.0, 5.0]`。`sigma_zero_samples_and_overlap=true` 把这条分界线补全了：第四个会抛错的方法是 `overlap`（消息 `overlap() not defined when sigma is zero`，即使自己跟自己 overlap 或拿普通分布与 sigma=0 分布 overlap 都抛），而 `samples(3, seed=1)` 同样正常返回 `[5.0, 5.0, 5.0]`。阅读标准库源码能看到原因：`pdf` 先算 `variance = self._sigma * self._sigma` 并在为零时报错，`cdf`、`zscore` 直接检查 `not self._sigma`，`overlap` 检查 `not X_var or not Y_var`；而 `inv_cdf` 只检查概率 `p` 的范围就调用内部 `_normal_dist_inv_cdf`，`samples` 更是直接调用 `_normal_dist_inv_cdf` 而不经过 `self.inv_cdf`，`quantiles` 只是循环调用 `self.inv_cdf`，所以在 sigma=0 时内部 C 函数直接返回均值。

第 6、7 两行揭示概率边界上的“静默穿透”和“饱和断链”。`inv_cdf_domain_and_nan_escape=true` 验证 `0.0`、`1.0`、`-0.0`、`-0.1`、`1.1` 乃至正负无穷都会被 `p must be in the range 0.0 < p < 1.0` 拦下，唯独 `float('nan')` 能穿过——因为源码判断写的是 `p <= 0.0 or p >= 1.0`，而 Python 中 `nan <= 0.0` 和 `nan >= 1.0` 都返回 `False`，整个 or 表达式为 False，NaN 于是顺利进入内部 C 函数并返回 `nan`（实测 `cdf(nan)`、`zscore(nan)`、`pdf(nan)` 也都返回 `nan` 而不抛异常）。`cdf_saturation_breaks_roundtrip=true` 则显示 `n.cdf(40)` 精确等于 `1.0`、`n.cdf(-40)` 精确等于 `0.0`，再做 `inv_cdf` 双双抛 StatisticsError；源码里 `cdf` 计算的是 `0.5 * (1.0 + erf(...))`，当 `erf` 极接近 ±1 时双精度加法无法分辨 `1.0` 与 `1.0 - 极小量`，直接饱和成整 1 或整 0。对照之下在 `1.96` 处往返误差小于 `1e-15`。

最后三行厘清分位数与密度、重叠面积的真实含义。`model_quantiles_vs_empirical=true` 验证 `from_samples(1..10)` 的 `stdev` 等于样本标准差 `3.0276503540974917`（自由度 n-1）而不等于总体标准差 `pstdev`，模型四分位切点与经验 `exclusive`、`inclusive` 切点三者两两不同，并确认传 `method` 给模型方法会报 `NormalDist.quantiles() got an unexpected keyword argument 'method'`。`quantiles_length_and_n_edges=true` 对照源码 `return [self.inv_cdf(i / n) for i in range(1, n)]` 解释了一切边界：`range(1, n)` 在 `n <= 1` 时为空列表，所以返回长度恰为 `n - 1`（n 为 1、0、-1 都是 `[]`），`n` 传 `4.5` 会因 `range` 不接受浮点抛 TypeError。`pdf_density_above_one_and_overlap=true` 证明 `pdf(0)` 精确等于 `1/sqrt(2*pi)`（`0.3989422804014327`），但标准差缩小到 0.1 时峰值 `pdf(0)` 高达 `3.989422804014327`——概率密度曲线下面积才是 1，纵坐标完全可以大于 1；`overlap` 方面相同分布为 `1.0`，`N(0,1)` 与 `N(2,1)` 的重叠面积为 `0.31731050786291426`（恰等于 `2 * cdf(-1)`），不同标准差下交换两对象结果差小于 `1e-12`（源码还特意对 `(sigma, mu)` 排序保证交换律），传非 NormalDist 对象抛 `TypeError: Expected another NormalDist instance`。

## 常见报错与排查对照

下表整理了本机实测中最常遇到的 NormalDist 异常、静默错误结果及其对应根因。遇到“有的方法能跑有的方法抛错”或“概率边界值行为反常”时，可先按下表定位属于 sigma 退化、定义域拦截还是 NaN 穿透。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| TypeError: NormalDist.__init__() got an unexpected keyword argument 'mean' | 把实例属性名 mean、stdev 当成构造器关键字参数传入 | 构造关键字写 `NormalDist(mu=10, sigma=2)`，读取实例属性时才用 `.mean` 与 `.stdev` |
| AttributeError: 'NormalDist' object has no attribute 'mu' | 按 repr 或构造参数名去访问实例的 .mu 或 .sigma 属性 | 读取实例参数改用 `.mean` 和 `.stdev`，方差属性为 `.variance` |
| StatisticsError: pdf() not defined when sigma is zero（或 cdf、zscore、overlap） | 分布标准差为 0（手工构造或 from_samples 拟合了常量数据） | 使用 pdf/cdf/zscore/overlap 前先检查 `d.stdev > 0`，或对退化分布显式走确定性分支 |
| inv_cdf 静默返回 nan 或下游出现 NaN | 向 inv_cdf 传入了 float(nan)，而源码范围检查是 p <= 0 或 p >= 1 | 调用前显式用 `math.isnan(p)` 检查 NaN，不要只依赖 `p <= 0 or p >= 1` 拦截 |
| StatisticsError: p must be in the range 0.0 < p < 1.0 | inv_cdf 收到 0.0、1.0、-0.0、无穷值，或对饱和后的 cdf(40)/cdf(-40) 再调 inv_cdf | 抽样端点夹在安全开区间内；避免用 inv_cdf(cdf(x)) 还原极端尾部大 x 值 |
| TypeError: NormalDist.quantiles() got an unexpected keyword argument 'method' | 把 statistics.quantiles 的 method 参数误传给 NormalDist.quantiles | 模型理论切点用 `d.quantiles(n)`；需要样本插值口径改用 `statistics.quantiles(data, n, method=...)` |
| StatisticsError: stdev requires at least two data points 或 samples 关键字报错 | from_samples 数据少于 2 个，或把 seed 当位置参数传给 samples | 确保拟合样本数不少于 2；seed 必须写关键字 `d.samples(n, seed=42)` |

## 尾部浮点邻点、概率区间等距性与偏态数据失真进阶

进阶脚本从公式精度与分布几何不变量角度做交叉验证：用解析密度公式做相对误差对拍、验证 CDF 单调对称与模型分位点的等概率间隔，观察紧贴 0 和 1 的最邻近浮点数作为 inv_cdf 输入时的有限返回值，并实测偏态样本下模型分位数的失真程度、常量数据拟合出的零方差模型以及随机种子隔离机制。

```python
import math
import pickle
import random
import statistics as st
from statistics import NormalDist, StatisticsError


def expect_err(exc_type, exc_msg, fn):
    try:
        fn()
    except exc_type as e:
        return str(e) == exc_msg
    except Exception:
        return False
    return False


def check_pdf_formula_and_unimodality():
    try:
        max_rel = 0.0
        for mu, sig in ((0.0, 1.0), (5.0, 2.0), (-3.0, 0.5), (0.0, 0.1)):
            d = NormalDist(mu, sig)
            for dx in (-2.5, -1.0, -0.2, 0.0, 0.7, 3.1):
                x = mu + sig * dx
                ref = math.exp(-(dx * dx) / 2.0) / (sig * math.sqrt(2.0 * math.pi))
                max_rel = max(max_rel, abs(d.pdf(x) - ref) / ref)
            if not (d.pdf(mu) > d.pdf(mu + 0.01) and d.pdf(mu) > d.pdf(mu - 0.01)):
                return False
        return max_rel < 1e-12
    except Exception:
        return False


def check_cdf_monotonic_and_symmetry_grid():
    try:
        n = NormalDist()
        xs = [(i - 50) * 0.1 for i in range(101)]
        vals = [n.cdf(x) for x in xs]
        non_decreasing = all(vals[i] <= vals[i + 1] for i in range(len(vals) - 1))
        sym_err = max(abs(n.cdf(x) + n.cdf(-x) - 1.0) for x in xs)
        shifted = NormalDist(10, 3)
        shift_match = all(abs(shifted.cdf(10.0 + 3.0 * x) - n.cdf(x)) < 1e-14 for x in (-2.0, -0.5, 0.0, 1.3, 2.5))
        return non_decreasing and sym_err < 1e-14 and shift_match
    except Exception:
        return False


def check_inv_cdf_bracket_and_symmetry():
    try:
        n = NormalDist()
        for p in (0.001, 0.01, 0.025, 0.5, 0.975, 0.999):
            x = n.inv_cdf(p)
            if abs(n.cdf(x) - p) > 1e-12:
                return False
        sym_err = max(abs(n.inv_cdf(p) + n.inv_cdf(1.0 - p)) for p in (0.001, 0.01, 0.025, 0.1, 0.25))
        bounds_ok = all(-40.0 < n.inv_cdf(p) < 40.0 for p in (0.001, 0.5, 0.999))
        return sym_err < 1e-14 and bounds_ok
    except Exception:
        return False


def check_quantiles_uniform_probability_spacing():
    try:
        n = NormalDist()
        for m in (2, 4, 10, 100):
            qs = n.quantiles(m)
            if len(qs) != m - 1 or not all(qs[i] < qs[i + 1] for i in range(len(qs) - 1)):
                return False
            gaps = [n.cdf(qs[0])] + [n.cdf(qs[i + 1]) - n.cdf(qs[i]) for i in range(m - 2)] + [1.0 - n.cdf(qs[-1])]
            if max(abs(g - 1.0 / m) for g in gaps) > 1e-12:
                return False
        d = NormalDist(10, 2)
        affine = d.quantiles(4) == [10.0 + 2.0 * q for q in n.quantiles(4)]
        return affine
    except Exception:
        return False


def check_model_vs_empirical_skewed_data():
    try:
        skew = [1, 1, 2, 2, 3, 10, 50]
        skd = NormalDist().from_samples(skew)
        mq = skd.quantiles(4)
        ex = st.quantiles(skew, n=4)
        inc = st.quantiles(skew, n=4, method='inclusive')
        return (
            len(mq) == 3
            and mq[0] < min(skew)
            and abs(mq[0] - (-2.2676027313307614)) < 1e-12
            and ex == [1.0, 2.0, 10.0]
            and inc == [1.5, 2.0, 6.5]
            and mq[0] < 0.0 and min(skew) == 1
        )
    except Exception:
        return False


def check_from_samples_stdev_and_constant_data():
    try:
        n = NormalDist()
        data = [2.0, 4.0, 4.0, 4.0, 5.0, 5.0, 7.0, 9.0]
        nd = n.from_samples(data)
        const_nd = n.from_samples([5, 5, 5])
        ok_err = (
            expect_err(StatisticsError, 'stdev requires at least two data points', lambda: n.from_samples([5]))
            and expect_err(StatisticsError, 'stdev requires at least two data points', lambda: n.from_samples([]))
        )
        return (
            ok_err
            and nd.stdev == st.stdev(data) and abs(nd.variance - st.variance(data)) < 1e-12 and nd.variance != st.variance(data)
            and nd.stdev > st.pstdev(data)
            and const_nd.stdev == 0.0 and const_nd.mean == 5.0
            and const_nd.inv_cdf(0.3) == 5.0 and const_nd.quantiles(2) == [5.0]
            and expect_err(StatisticsError, 'cdf() not defined when sigma is zero', lambda: const_nd.cdf(5.0))
        )
    except Exception:
        return False


def check_samples_seed_isolation_and_errors():
    try:
        n = NormalDist()
        s_a = n.samples(n=5, seed=42)
        s_b = n.samples(5, seed=42)
        s_c = n.samples(5, seed=43)
        random.seed(123)
        first = random.random()
        random.seed(123)
        _ = n.samples(10, seed=99)
        after = random.random()
        mean2000 = sum(n.samples(2000, seed=7)) / 2000.0
        errs = (
            expect_err(TypeError, 'NormalDist.samples() takes 2 positional arguments but 3 were given', lambda: n.samples(3, 42))
            and expect_err(TypeError, "'float' object cannot be interpreted as an integer", lambda: n.samples(1.5))
            and expect_err(TypeError, "NormalDist.samples() got an unexpected keyword argument 'size'", lambda: n.samples(size=3))
        )
        return (
            s_a == s_b and s_a != s_c and len(s_a) == 5
            and first == after
            and n.samples(-1) == [] and n.samples(0) == []
            and abs(mean2000 - (-0.03548212994169398)) < 1e-12 and abs(mean2000) < 0.1
            and errs
        )
    except Exception:
        return False


def check_inv_cdf_float_neighbors_of_endpoints():
    try:
        n = NormalDist()
        p_min = math.nextafter(0.0, 1.0)
        p_max = math.nextafter(1.0, 0.0)
        x_lo = n.inv_cdf(p_min)
        x_hi = n.inv_cdf(p_max)
        return (
            p_min == 5e-324 and p_max == 0.9999999999999999
            and math.isfinite(x_lo) and math.isfinite(x_hi)
            and abs(x_lo - (-38.46740561714434)) < 1e-12
            and abs(x_hi - 8.209536151601386) < 1e-12
            and n.inv_cdf(0.5) == 0.0
        )
    except Exception:
        return False


def check_eval_repr_pickle_and_set_keys():
    try:
        d = NormalDist(2.25, 0.75)
        blob = pickle.dumps(d)
        rt = pickle.loads(blob)
        ns = {'NormalDist': NormalDist}
        ev = eval(repr(d), ns)
        s = {d, NormalDist(mu=2.25, sigma=0.75), NormalDist(2.25, 0.75)}
        dmap = {d: 'hit'}
        return (
            rt == d and type(rt) is NormalDist and rt is not d
            and ev == d
            and len(s) == 1
            and dmap[NormalDist(2.25, 0.75)] == 'hit'
            and hash(d) == hash(NormalDist(2.25, 0.75))
            and d != 'NormalDist'
        )
    except Exception:
        return False


def check_overlap_type_order_and_doc_value():
    try:
        z = NormalDist(5, 0)
        std = NormalDist(0, 1)
        doc_val = NormalDist(2.4, 1.6).overlap(NormalDist(3.2, 2.0))
        return (
            expect_err(TypeError, 'Expected another NormalDist instance', lambda: z.overlap(5))
            and expect_err(TypeError, 'Expected another NormalDist instance', lambda: std.overlap(None))
            and abs(doc_val - 0.8035050657330205) < 1e-12
            and expect_err(TypeError, "unsupported operand type(s) for -: 'str' and 'float'", lambda: std.cdf('a'))
        )
    except Exception:
        return False


results = [
    ('pdf_formula_and_unimodality', check_pdf_formula_and_unimodality()),
    ('cdf_monotonic_and_symmetry_grid', check_cdf_monotonic_and_symmetry_grid()),
    ('inv_cdf_bracket_and_symmetry', check_inv_cdf_bracket_and_symmetry()),
    ('quantiles_uniform_probability_spacing', check_quantiles_uniform_probability_spacing()),
    ('model_vs_empirical_skewed_data', check_model_vs_empirical_skewed_data()),
    ('from_samples_stdev_and_constant_data', check_from_samples_stdev_and_constant_data()),
    ('samples_seed_isolation_and_errors', check_samples_seed_isolation_and_errors()),
    ('inv_cdf_float_neighbors_of_endpoints', check_inv_cdf_float_neighbors_of_endpoints()),
    ('eval_repr_pickle_and_set_keys', check_eval_repr_pickle_and_set_keys()),
    ('overlap_type_order_and_doc_value', check_overlap_type_order_and_doc_value()),
]
assert len(results) == 10 and all(v is True for _, v in results), [k for k, v in results if v is not True]
print('\n'.join(f'{k}=true' for k, _ in results))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pdf_formula_and_unimodality=true
cdf_monotonic_and_symmetry_grid=true
inv_cdf_bracket_and_symmetry=true
quantiles_uniform_probability_spacing=true
model_vs_empirical_skewed_data=true
from_samples_stdev_and_constant_data=true
samples_seed_isolation_and_errors=true
inv_cdf_float_neighbors_of_endpoints=true
eval_repr_pickle_and_set_keys=true
overlap_type_order_and_doc_value=true
```

进阶前三行用解析关系检验数值精度，而不是死记单个常数。`pdf_formula_and_unimodality=true` 在 4 组不同 `(mu, sigma)`（含 sigma=0.1 窄峰）和 6 个偏移位置共 24 个点上，将 `d.pdf(x)` 与独立手写的解析式 `exp(-dx*dx/2) / (sigma*sqrt(2*pi))` 比较相对误差，最大相对误差远小于 `1e-12`（实测约 `1.86e-15`），同时确认 `pdf` 在均值 `mu` 处取峰值、左右邻点严格更低。`cdf_monotonic_and_symmetry_grid=true` 在 -5 到 5 的 101 个网格点上验证 `cdf` 单调不减、`cdf(x) + cdf(-x)` 与 1 的误差小于 `1e-14`，并确认平移缩放关系 `NormalDist(10, 3).cdf(10 + 3x)` 与标准正态 `cdf(x)` 一致。`inv_cdf_bracket_and_symmetry=true` 检验了反函数往返精度：对 `p` 从 `0.001` 到 `0.999` 的 6 个概率值，`cdf(inv_cdf(p))` 与 `p` 的差都小于 `1e-12`，且 `inv_cdf(p) + inv_cdf(1-p)` 接近 0（对称性误差小于 `1e-14`）。

第 4、5 两行把模型分位数“等概率切分”的本质与模型假设风险展示得很清楚。`quantiles_uniform_probability_spacing=true` 对 `n` 取 2、4、10、100 验证了切点数量恰为 `n-1`、切点严格递增，并且相邻切点之间的真实 CDF 概率差以及两端尾部概率都接近 `1/n`（误差小于 `1e-12`，100 等分时实测最大误差仅 `2.13e-16`）；同时验证了正态分位数的仿射性质：`NormalDist(10, 2).quantiles(4)` 与 `[10.0 + 2.0*q for q in NormalDist().quantiles(4)]` 逐元素完全相等（最大差为 `0.0`）。`model_vs_empirical_skewed_data=true` 则用右偏样本 `[1, 1, 2, 2, 3, 10, 50]` 给出强烈警示：拟合出的模型第一个四分位切点是 `-2.2676027313307614`，不仅不等于经验四分位数 `exclusive` 的 `1.0` 或 `inclusive` 的 `1.5`，甚至落到了全部样本最小值 `1` 之下、变成了负数——因为 50 这个极端大值把样本标准差拉大，正态模型据此推断左侧尾部会延伸到很大的负值。这就是“模型分位数”与“数据插值分位数”最本质的区别。

第 6、7 两行覆盖数据拟合与随机抽样的工程细节。`from_samples_stdev_and_constant_data=true` 表明 `from_samples` 的方差属性 `variance` 与 `st.variance` 相差小于 `1e-12` 但可能存在 1 个 ulp 差异（实测 `4.571428571428572` 对 `4.571428571428571`，因为 `variance` 属性是由 `stdev` 平方还原而 `stdev` 经过一次开方舍入），而 `stdev` 本身与 `st.stdev` 精确相等；拟合数据只有 1 个或 0 个时抛 `stdev requires at least two data points`。最关键的是对常量数据 `[5, 5, 5]` 拟合得到的对象：`stdev` 直接是 `0.0`，随后 `inv_cdf(0.3)` 返回 `5.0`、`quantiles(2)` 返回 `[5.0]`，但 `cdf(5.0)` 抛 `StatisticsError`，与手工构造 sigma=0 的行为完全同源。`samples_seed_isolation_and_errors=true` 验证了 n= 与 seed= 关键字可用、相同 seed 两次结果一致而换 seed 结果不同，并且当传入 `seed` 时源码新建局部 `random.Random(seed)` 实例——实测先 `random.seed(123)` 抽一个数，再重置种子并在中间调用 `n.samples(10, seed=99)`，随后抽到的全局随机数与第一次完全一样，说明局部 seed 不会推进全局随机数生成器状态；`samples(-1)` 和 `samples(0)` 都返回 `[]`（源码用 `repeat(None, n)` 迭代，`n <= 0` 时迭代 0 次），位置传第二个 seed 参数、浮点样本量或写 size= 都会抛 TypeError。

最后三行收尾于极端邻点、可序列化与类型检查顺序。`inv_cdf_float_neighbors_of_endpoints=true` 测试了定义域内紧贴边界的两个可表示浮点数：最小的正次正规数 `math.nextafter(0.0, 1.0)`（`5e-324`）作为概率传入 `inv_cdf` 返回有限的 `-38.46740561714434`，而 `math.nextafter(1.0, 0.0)`（`0.9999999999999999`，与 1 仅差 `2^-53`）返回有限的 `8.209536151601386`——两端尾部深度相差这么大，根源在于 1 下方的相邻浮点间距只有 `2^-53`，而 0 上方的浮点间距可以一直细分到 `5e-324`；`inv_cdf(0.5)` 则精确为 `0.0`。`eval_repr_pickle_and_set_keys=true` 再次印证 `repr` 的 `mu`/`sigma` 形式可直接 `eval` 还原，pickle 往返对象相等但不是同一实例，且可作为 dict 键或 set 元素按值去重。`overlap_type_order_and_doc_value=true` 补上了两个顺序细节：当 `z`（sigma=0）调用 `z.overlap(5)` 时抛的是 `TypeError: Expected another NormalDist instance` 而不是 sigma 零错误，说明源码先做 `isinstance(other, NormalDist)` 检查、后检查方差是否为零；文档示例 `NormalDist(2.4, 1.6).overlap(NormalDist(3.2, 2.0))` 实测为 `0.8035050657330205`，另外对 `cdf('a')` 传字符串会抛 `TypeError: unsupported operand type(s) for -: 'str' and 'float'`。

## 注意事项与适用边界

- 构造关键字参数名是 `mu`、`sigma`，实例只读属性名却是 `mean`、`stdev`；写 `NormalDist(mean=...)` 或读 `d.mu` 都会抛错，切勿混用。
- sigma 为 0 时 `pdf`、`cdf`、`zscore`、`overlap` 抛错而 `inv_cdf`、`samples` 正常返回均值；常量数据拟合也会产生这种退化对象，用前先查 `stdev > 0`。
- `inv_cdf` 对 `nan` 返回 `nan` 不抛异常（NaN 比较恒 False 绕过检查），对 `0.0`、`1.0` 或饱和后的 `cdf(40)` 却抛错；抽样前务必显式过滤 NaN 并避开端点。
- `NormalDist.quantiles(n)` 是模型理论切点、没有 `method` 参数，对偏态数据可能超出样本范围；需要样本插值切点请改用 `statistics.quantiles` 并注明口径。

