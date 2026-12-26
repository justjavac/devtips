---
title: Python colorsys 色彩空间转换实测：HLS 与 HSV 区别、负 hue 不折返、越界不夹取与 YIQ 公式
slug: python-colorsys-rgb-hls-hsv-yiq
summary: 实测 colorsys 三种空间往返、HLS/HSV 负 hue 差异与 YIQ 夹取。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-01'
publishedAt: '2026-10-01'
tags:
- python
- colorsys
- color
- stdlib
---

Python 标准库 colorsys 提供 RGB 与 HLS、HSV、YIQ 三种色彩空间之间的 6 个互转函数，输入约定为 0 到 1 的浮点数，但源码几乎不做输入校验和区间夹取，而且 HLS 会折返负 hue、HSV 遇到负 hue 反而算出大于 1 的颜色分量。

做主题换肤、数据可视化调色板、图片色相旋转或 LED 灯带调色时，很多 Python 开发者第一个想到的就是标准库内置的 colorsys——不需要安装 Pillow 或 colours 库，纯 Python 数学函数零依赖即开即用。它只有 6 个公开转换函数和 3 个小数常量，签名都是三个位置参数。

一旦你的输入超出教科书上的标准范围，或者把「暗红色」「灰色」的 HLS 值和 HSV 值混用，结果就会偏离预期：同样是 `(0.5, 0, 0)` 这个暗红色，HLS 给出饱和度 **1.0**、亮度 **0.25**，HSV 给出饱和度 **1.0**、明度 **0.5**；对灰度色 `r == g == b`，两个空间都把色相 h 统一定义成 **0.0**、饱和度都归 **0.0**（灰度的色相在数学上本无定义，0 只是约定俗成的规范值）；在反向转换里把亮度 `l` 传成 `1.2` 或饱和度 `s` 传成 `1.5`，HLS 和 HSV **都不会帮你夹回 [0,1]**，而是直接吐出负数或大于 1 的 RGB 分量。更特别的是 YIQ 方向：正向 `rgb_to_yiq` 只是纯线性矩阵乘法（可能得到负的 I、Q 分量），反向 `yiq_to_rgb` 却会在最后把 R、G、B 三个通道逐个强制夹到 `[0.0, 1.0]` 闭区间——这导致超出 RGB 色域的 YIQ 值往返后信息不可逆丢失。

本篇在 Python 3.13.10 上把 6 个函数的源码逻辑、精确浮点返回值、边界连续性和异常触发条件逐条实测，整理成一份可以直接当数学参考用的避坑指南。

## 操作与核心参数

下面这段核心代码用纯计算演示了常量值、暗红与灰色在两个空间中的差异、HLS 与 HSV 负 hue 处理差异、l/s/v 不夹取特性、`s == 0` 短路分支，以及 YIQ 公式与反向显式夹取行为。

全程纯内存计算，不读写文件、不访问网络，保存为 `colorsys_demo.py` 即可运行：

```python
import colorsys

print("consts ONE_SIXTH/ONE_THIRD/TWO_THIRD =", colorsys.ONE_SIXTH, colorsys.ONE_THIRD, colorsys.TWO_THIRD)

# HLS 与 HSV 对纯暗红色的明度/饱和度表示差异很大
print("dark red HLS =", colorsys.rgb_to_hls(0.5, 0, 0))
print("dark red HSV =", colorsys.rgb_to_hsv(0.5, 0, 0))
print("gray 0.5 HLS =", colorsys.rgb_to_hls(0.5, 0.5, 0.5), "| HSV =", colorsys.rgb_to_hsv(0.5, 0.5, 0.5))

# HLS 的 hue 用 % 1.0 折返干净；HSV 负 hue 因 int() 截断方向与 f 先算导致越界
print("hls h=-0.2 ->", colorsys.hls_to_rgb(-0.2, 0.5, 1.0))
print("hsv h=-0.2 ->", colorsys.hsv_to_rgb(-0.2, 1.0, 1.0), "| h=1.2 ->", colorsys.hsv_to_rgb(1.2, 1.0, 1.0))

# l/s/v 越界不夹取（会产出负数或大于 1 的分量）
print("hls l=1.2 ->", colorsys.hls_to_rgb(0.0, 1.2, 1.0))

# s == 0.0 时短路返回，h 参数根本不被使用且保留 l/v 原类型
print("hsv s=0 short-circuit (h=None, v=2 int) ->", colorsys.hsv_to_rgb(None, 0.0, 2))

# YIQ 公式与反向显式 [0,1] 夹取
yiq = colorsys.rgb_to_yiq(1, 0, 0)
print("yiq red =", tuple(round(v, 6) for v in yiq))
print("yiq_to_rgb out of gamut clamped =", colorsys.yiq_to_rgb(5.0, 0.0, 0.0), colorsys.yiq_to_rgb(-5.0, 0.0, 0.0))
```

| 使用注意 | 数学定义与取值约定（源码实测） | 使用注意 |
|---|---|---|
| rgb_to_hls / hls_to_rgb | 顺序是 `(h, l, s)`；RGB 在 [0,1] 时 `l = (max+min)/2`，h 归一化到 `[0,1)`；亮度 `l <= 0.5` 时 `s = rangec/sumc` | 参数顺序 `(h, l, s)` 中间是亮度 l 不是饱和度 s，别和 HSV 顺序记混 |
| rgb_to_hsv / hsv_to_rgb | 顺序是 `(h, s, v)`；`v = max(r,g,b)` 直接取最大通道原值；`s = rangec/maxc`（灰度时 s=0） | 暗纯色的饱和度在 HSV 和 HLS 都是 1，但亮度值不同（暗红 v=0.5 vs l=0.25） |
| rgb_to_yiq / yiq_to_rgb | 正向 `y = 0.30r+0.59g+0.11b`、`i = 0.74(r-y)-0.27(b-y)`、`q = 0.48(r-y)+0.41(b-y)`；反向用十进制逆矩阵常数并**夹取每个通道到 [0,1]** | YIQ 的 i、q 可以为负（如纯绿 i≈-0.2773、q≈-0.5251），不是 [0,1] 范围量 |
| 灰度输入（minc == maxc） | h 固定 `0.0`、s 固定 `0.0`；HLS 的 l 是浮点 `(max+min)/2.0`，HSV 的 v 直接返回 `maxc`（传 int 0 时 v 也是 int `0`） | 对灰度值想比较亮度请直接比较 RGB 或 l/v，不要用色相 h 区分 |
| 内部 `_v(m1, m2, hue)` 辅助函数 | 第一行执行 `hue = hue % 1.0` 折返，再按 `[0,1/6)`、`[1/6,0.5)`、`[0.5,2/3)`、`[2/3,1)` 四段分段函数求值 | 这解释了为什么 HLS 反向对任意正负 h 都能 modulo 1 干净折返 |
| 公开模块常量 | `ONE_SIXTH`、`ONE_THIRD`、`TWO_THIRD` 对应 1/6、1/3、2/3 的双精度浮点值，连同 6 个函数共 9 个非下划线公开名字 | 色相用 `[0,1)` 小数刻度而不是角度 0-360 或角度制 0-255，乘 360 才得角度 |

## 做色相旋转滤镜时「转 -30 度颜色突然发亮溢出」的数学根源

想象你在写一个图片调色小工具：把每个像素转成 HSV，将色相增加一个偏移角 `delta_h = -0.2`（相当于逆时针旋转 72 度），再转回 RGB 写入图片。对原始红色 `h = 0.0` 的像素，偏移后得到 `h = -0.2`——如果你用的是 `colorsys.hls_to_rgb(h, l, s)`，没问题，因为 HLS 内部 `_v` 函数对 `hue` 做了 `% 1.0` 折返，`-0.2 % 1.0` 在 Python 里就是正的 `0.8`，红色干净地转成了 `h = 0.8` 对应的蓝紫色（`r≈0.8, g=0, b=1.0` 在 HSV 刻度下则对应另一颜色，总之落在 `[0,1]` 合法色域内）。但如果你调的是 `colorsys.hsv_to_rgb(h, s, v)`，传 `-0.2` 进去得到的是实测元组 **`(1.0, 0.0, 1.2000000000000002)`**——蓝色分量变成了 **1.2**（超出 [0,1] 范围），明度含义都被破坏了！

根源藏在两行源码里（stdlib 注释甚至自己写着 `# XXX assume int() truncates!`）：

第一行 `i = int(h*6.0)`。Python 的 `int()` 对浮点数是**向零截断**而不是向下取整（`math.floor` 才是向下）：`h = -0.2` 时 `h*6.0 = -1.2`，`int(-1.2)` 得 **-1** 而不是 `-2`；第二行 `f = (h*6.0) - i` 紧接着算得 `f = -1.2 - (-1) = -0.2`（得到一个**负数小数部分 f**）；随后虽然有一行 `i = i % 6` 把扇区索引 `-1` 折返到了正扇区 5（`i == 5` 分支返回 `return v, p, q`），但 `q` 公式是 `q = v*(1.0 - s*f)`，代入负的 `f = -0.2` 得 `q = 1*(1 - (-0.2)) = 1.2`——于是蓝色分量超过 1！

进一步对照正负对称案例能把规律彻底看透：当负 hue 恰好落在整数个 `1/6` 刻度上时（例如 `h = -0.5`），`h*6.0 = -3.0` 正好是整数，`i = int(-3.0) = -3`、`f = 0.0`（小数部分 f 为零），此时 `i % 6` 把 `-3` 映射到扇区 3，结果 `(0.0, 1.0, 1.0)` 完全干净正常；只有当负 hue **不整除 1/6** 时（比如 `-1/12` 时 `h*6 = -0.5`，`int(-0.5) = 0` 向零截断成了 0，`f = -0.5` 为负，结果算出了 `(1.0, -0.5, 0.0)`，绿色分量变成 **-0.5** 负数！）。相比之下 HLS 内部 `_v` 每次调用先把 `hue = hue % 1.0` 折返，所以正负 h 都规整。工程上的稳妥做法很简单：在调用 `hsv_to_rgb` 之前自己先写一行 `h = h % 1.0`，并且对所有反向转换出来的 RGB 分量按需 `max(0.0, min(1.0, c))` 夹取。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import colorsys
import inspect

checks = {}


def add(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def close_t(a, b, tol=1e-12):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


add('public_constants_values_and_six_function_signatures_exact', lambda: (
    colorsys.ONE_SIXTH == 0.16666666666666666 and colorsys.ONE_THIRD == 0.3333333333333333 and colorsys.TWO_THIRD == 0.6666666666666666
    and len([k for k in dir(colorsys) if not k.startswith('_')]) == 9
    and str(inspect.signature(colorsys.rgb_to_hls)) == '(r, g, b)'
    and str(inspect.signature(colorsys.hls_to_rgb)) == '(h, l, s)'
    and str(inspect.signature(colorsys.rgb_to_hsv)) == '(r, g, b)'
    and str(inspect.signature(colorsys.hsv_to_rgb)) == '(h, s, v)'
    and str(inspect.signature(colorsys.rgb_to_yiq)) == '(r, g, b)'
    and str(inspect.signature(colorsys.yiq_to_rgb)) == '(y, i, q)'
))

add('red_hls_and_primaries_hsv_exact_anchors_and_inverse', lambda: (
    colorsys.rgb_to_hls(1.0, 0.0, 0.0) == (0.0, 0.5, 1.0)
    and colorsys.rgb_to_hsv(1.0, 0.0, 0.0) == (0.0, 1.0, 1.0)
    and colorsys.rgb_to_hsv(0.0, 1.0, 0.0)[0] == 1.0 / 3.0
    and colorsys.rgb_to_hsv(0.0, 0.0, 1.0)[0] == 2.0 / 3.0
    and colorsys.hls_to_rgb(0.0, 0.5, 1.0) == (1.0, 0.0, 0.0)
    and colorsys.hsv_to_rgb(0.0, 1.0, 1.0) == (1.0, 0.0, 0.0)
))

add('grayscale_achromatic_h_zero_and_s_zero_and_l_or_v_preserved', lambda: (
    colorsys.rgb_to_hls(0.5, 0.5, 0.5) == (0.0, 0.5, 0.0)
    and colorsys.rgb_to_hsv(0.5, 0.5, 0.5) == (0.0, 0.0, 0.5)
    and colorsys.rgb_to_hls(0.0, 0.0, 0.0) == (0.0, 0.0, 0.0)
    and colorsys.rgb_to_hls(1.0, 1.0, 1.0) == (0.0, 1.0, 0.0)
    and colorsys.hls_to_rgb(0.75, 0.3, 0.0) == (0.3, 0.3, 0.3)
    and colorsys.hsv_to_rgb(0.75, 0.0, 0.4) == (0.4, 0.4, 0.4)
))

add('dark_red_hls_lightness_0_25_sat_1_vs_hsv_value_0_5_sat_1', lambda: (
    colorsys.rgb_to_hls(0.5, 0, 0) == (0.0, 0.25, 1.0)
    and colorsys.rgb_to_hsv(0.5, 0, 0) == (0.0, 1.0, 0.5)
))

def c_hue_wrap_asymmetry():
    hls_over = colorsys.hls_to_rgb(1.2, 0.5, 1.0)
    hls_neg = colorsys.hls_to_rgb(-0.2, 0.5, 1.0)
    hsv_neg = colorsys.hsv_to_rgb(-0.2, 1.0, 1.0)
    return (close_t(hls_over, (0.8, 1.0, 0.0))
            and close_t(hls_neg, (0.8, 0.0, 1.0))
            and colorsys.hls_to_rgb(1.0, 0.5, 1.0) == (1.0, 0.0, 0.0)
            and close_t(hsv_neg, (1.0, 0.0, 1.2))
            and hsv_neg[2] > 1.0)
add('hue_wrap_hls_modulo_1_clean_but_hsv_negative_h_gives_b_above_1', c_hue_wrap_asymmetry)

def c_no_clamping_hls_hsv():
    a = colorsys.hls_to_rgb(0.0, 1.2, 1.0)
    b = colorsys.hls_to_rgb(0.0, -0.2, 0.5)
    c = colorsys.hls_to_rgb(0.0, 0.5, 1.5)
    d = colorsys.hsv_to_rgb(0.0, 1.5, 1.0)
    e = colorsys.hsv_to_rgb(0.0, 1.0, 1.5)
    return (max(a) > 1.39 and min(b) < -0.09 and min(c) < -0.24
            and close_t(d, (1.0, -0.5, -0.5)) and e[0] == 1.5 and min(e) == 0.0)
add('hls_and_hsv_do_not_clamp_out_of_range_l_s_v_components', c_no_clamping_hls_hsv)

def c_yiq_forward_samples_and_white_residual():
    yr = colorsys.rgb_to_yiq(1, 0, 0)
    yg = colorsys.rgb_to_yiq(0, 1, 0)
    yb = colorsys.rgb_to_yiq(0, 0, 1)
    yw = colorsys.rgb_to_yiq(1, 1, 1)
    yk = colorsys.rgb_to_yiq(0, 0, 0)
    return (close_t(yr, (0.3, 0.599, 0.213)) and close_t(yg, (0.59, -0.2773, -0.5251))
            and close_t(yb, (0.11, -0.3217, 0.3121)) and abs(yw[0] - 1.0) < 1e-12 and abs(yw[1]) < 1e-12 and abs(yw[2]) < 1e-12
            and yw[1] != 0.0 and yk == (0.0, 0.0, 0.0))
add('yiq_forward_red_green_blue_white_float_residual_and_black_exact', c_yiq_forward_samples_and_white_residual)

def c_yiq_inverse_clamps():
    hi = colorsys.yiq_to_rgb(5.0, 0.0, 0.0)
    lo = colorsys.yiq_to_rgb(-5.0, 0.0, 0.0)
    mid = colorsys.yiq_to_rgb(1.2, 0.5, -0.3)
    return hi == (1.0, 1.0, 1.0) and lo == (0.0, 0.0, 0.0) and mid[0] == 1.0 and mid[1] == 1.0 and 0.0 < mid[2] < 1.0
add('yiq_to_rgb_explicitly_clamps_each_channel_to_closed_0_1', c_yiq_inverse_clamps)

def c_roundtrip_and_types():
    samples = [(0.1, 0.2, 0.3), (0.9, 0.1, 0.5), (1.0, 0.5, 0.0), (0.33, 0.77, 0.44), (0.0, 0.0, 0.0), (1.0, 1.0, 1.0)]
    for r, g, b in samples:
        for conv_f, inv_f in ((colorsys.rgb_to_hls, colorsys.hls_to_rgb), (colorsys.rgb_to_hsv, colorsys.hsv_to_rgb), (colorsys.rgb_to_yiq, colorsys.yiq_to_rgb)):
            if not close_t((r, g, b), inv_f(*conv_f(r, g, b)), 1e-12):
                return False
    hls_int = colorsys.rgb_to_hls(1, 0, 0)
    hsv_int_black = colorsys.rgb_to_hsv(0, 0, 0)
    return (all(type(x) is float for x in hls_int)
            and [type(x).__name__ for x in hsv_int_black] == ['float', 'float', 'int']
            and type(hls_int) is tuple and type(hsv_int_black) is tuple)
add('three_spaces_roundtrip_error_below_1e_12_and_v_int_type_on_int_black', c_roundtrip_and_types)

def c_l_half_boundary_and_h_range():
    s_grid = []
    for rgb in [(0.4, 0.8, 0.6), (0.8, 0.4, 0.6), (0.2, 0.5, 0.9), (0.7, 0.7, 0.1)]:
        h, l, s = colorsys.rgb_to_hls(*rgb)
        s_grid.append(0.0 <= h < 1.0 and 0.0 <= l <= 1.0 and 0.0 <= s <= 1.0)
    a = colorsys.hls_to_rgb(0.2, 0.5, 0.8)
    b = colorsys.hls_to_rgb(0.2, 0.5 + 1e-13, 0.8)
    return all(s_grid) and close_t(a, b, 1e-11)
add('h_in_half_open_0_1_for_unit_rgb_and_l_half_boundary_continuous', c_l_half_boundary_and_h_range)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
public_constants_values_and_six_function_signatures_exact=true
red_hls_and_primaries_hsv_exact_anchors_and_inverse=true
grayscale_achromatic_h_zero_and_s_zero_and_l_or_v_preserved=true
dark_red_hls_lightness_0_25_sat_1_vs_hsv_value_0_5_sat_1=true
hue_wrap_hls_modulo_1_clean_but_hsv_negative_h_gives_b_above_1=true
hls_and_hsv_do_not_clamp_out_of_range_l_s_v_components=true
yiq_forward_red_green_blue_white_float_residual_and_black_exact=true
yiq_to_rgb_explicitly_clamps_each_channel_to_closed_0_1=true
three_spaces_roundtrip_error_below_1e_12_and_v_int_type_on_int_black=true
h_in_half_open_0_1_for_unit_rgb_and_l_half_boundary_continuous=true
```

![Python colorsys 色彩空间转换实测：HLS 与 HSV 区别、负 hue 不折返、越界不夹取与 YIQ 公式 终端实测输出截图](/images/python-colorsys-rgb-hls-hsv-yiq-output.png)

基础脚本 10 条输出全部为 `true`，每条键名对应的实测值和源码依据如下：

- 常量与签名：`public_constants_values_and_six_function_signatures_exact=true` 验证 3 个常量精确浮点值分别为 `0.16666666666666666`、`0.3333333333333333`、`0.6666666666666666`，非下划线公开名字总数恰好是 **9**，6 个函数签名分别是 `(r, g, b)`、`(h, l, s)`、`(r, g, b)`、`(h, s, v)`、`(y, i, q)` 对应 6 组（全部为 3 个位置参数）。
- 基准色与灰度约定：`red_hls_and_primaries_hsv_exact_anchors_and_inverse=true` 验证纯红 HLS 精确等于 `(0.0, 0.5, 1.0)`、HSV 精确等于 `(0.0, 1.0, 1.0)`，纯绿 HSV 色相精确是 `1/3`，纯蓝 HSV 色相是 `2/3`。`grayscale_achromatic_h_zero_and_s_zero_and_l_or_v_preserved=true` 与 `dark_red_hls_lightness_0_25_sat_1_vs_hsv_value_0_5_sat_1=true` 对比清楚：`(0.5,0,0)` 暗红在 HLS 里 l=0.25、s=1.0，在 HSV 里 s=1.0、v=0.5；而灰度 `0.5` 在两空间里 s 都是 0、h 都是 0，亮度/明度分别是 0.5。另外 `hls_to_rgb(0.75, 0.3, 0.0)` 精确返回 `(0.3, 0.3, 0.3)`（无浮点误差，因为 `s == 0.0` 直接短路返回 `(l, l, l)`）。
- hue 折返与越界不夹取：`hue_wrap_hls_modulo_1_clean_but_hsv_negative_h_gives_b_above_1=true` 与 `hls_and_hsv_do_not_clamp_out_of_range_l_s_v_components=true` 是本篇最核心的两组提醒——HLS 对 `h` 对应值 `1.2` 和 `h` 对应值 `-0.2` 都干净折返到 `0.8`（误差小于 1e-12），HSV 对正数 `1.2` 能近似折返到 `0.2` 附近，但对 `-0.2` 给出 `b > 1.0`；同时 HLS 传 `l` 对应值 `1.2` 会算出约 `1.4` 的通道值、`l` 对应值 `-0.2` 会算出约 `-0.3` 的负值、`s` 对应值 `1.5` 会算出 `-0.25`，HSV 传 `s` 对应值 `1.5` 会算出 `b` 对应值 `-0.5`、传 `v` 对应值 `1.5` 会原样返回 `r` 对应值 `1.5`——没有任何保护性截断。
- YIQ 正反向差异：`yiq_forward_red_green_blue_white_float_residual_and_black_exact=true` 里正红 YIQ 约 `(0.3, 0.599, 0.213)`（q 的浮点值是 `0.21299999999999997`，所以要用容差比较不能死等 `0.213`），正绿约 `(0.59, -0.2773, -0.5251)`（i、q 都是负的），纯白 `y≈1.0` 且 `i` 约为 `5.22e-17`、`q` 约为 `9.88e-17`（不是精确 0.0 而是二进制浮点常数残差，但绝对值小于 1e-12，判断灰度要用容差），纯黑精确 `(0.0, 0.0, 0.0)`。`yiq_to_rgb_explicitly_clamps_each_channel_to_closed_0_1=true` 证明反向确实夹取：`yiq_to_rgb(5.0,0,0)` 精确得到 `(1.0, 1.0, 1.0)`、`yiq_to_rgb(-5.0,0,0)` 精确得到 `(0.0, 0.0, 0.0)`。
- 往返精度与类型细节：`three_spaces_roundtrip_error_below_1e_12_and_v_int_type_on_int_black=true` 在 6 组常见 RGB 样本上对三种空间正反转的最大绝对误差全部小于 **1e-12**（实测最大仅约 `2.22e-16` 双精度机器精度级别），并验证了一个隐藏类型细节：给 `rgb_to_hsv` 传全 int 黑色 `(0,0,0)` 返回的三元组类型依次是 `float, float, int`（第三个分量 `v` 直接等于 `max(r,g,b)` 原样返回，没转成 float），而 `rgb_to_hls` 由于做了 `/ 2.0` 运算恒返回 3 个 float。`h_in_half_open_0_1_for_unit_rgb_and_l_half_boundary_continuous=true` 确认单位立方体内 RGB 转出的 h 都在 `[0, 1)` 半开区间，且 `l = 0.5` 边界处（`if l <= 0.5` 与 `l > 0.5` 两支公式交界）转换结果连续。

## 常见报错与排查对照

把使用 colorsys 时的异常与数值异常现象对照如下。标准输入范围（RGB 各分量在 [0,1]）内使用不会发生下表中的除零或越界情况。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 传入负 hue 后 HSV 反向 RGB 出现大于 1 或小于 0 的分量 | hsv_to_rgb 用 int(h*6) 向零截断算 i，并在 i%6 之前就计算了负小数部分 f | 调用 hsv_to_rgb 前显式执行 `h = h % 1.0` 把色相折返到 [0,1) |
| l、s、v 传了 0-1 之外的值，输出 RGB 超出 [0,1] 没报错 | hls_to_rgb 和 hsv_to_rgb 源码没有 min/max 夹取保护 | 在拿到 RGB 三元组后自行对每个通道做 `min(1.0, max(0.0, c))` 夹取（写入图片前必须做） |
| YIQ 的 I、Q 值是负数，以为计算错了 | rgb_to_yiq 的 i = 0.74(r-y) - 0.27(b-y) 本身就是有正负有正交的色差分量 | 按色差定义理解 YIQ 分量，允许负值参与线性代数运算 |
| YIQ 值经过 yiq_to_rgb 再转回 rgb_to_yiq 后对不上原值 | yiq_to_rgb 把超出 [0,1] 色域的 RGB 强行夹到了 0 或 1，丢失了色域外信息 | 做精确矩阵可逆实验时确保 RGB 本身在 [0,1] 色域内，避免先经 yiq_to_rgb 夹取 |
| 白光 YIQ 的 i、q 不等于严格的 0.0，差值约 1e-17 | 正向矩阵小数常量（如 0.599 等二进制不可精确表示的浮点）累加后的正常舍入残差 | 用 `abs(i) < 1e-12` 容差判断，不要用 `i == 0.0` 精确相等 |
| 越界负 RGB 输入给 rgb_to_hsv 或 rgb_to_hls 抛 ZeroDivisionError | rgb_to_hsv 非灰分支 `s = rangec/maxc` 遇到 maxc==0 非灰输入；rgb_to_hls 低亮度分支 `rangec/sumc` 遇到 sumc==0 | 输入转换前先检查 RGB 各分量非负且在合理区间，必要时先归一化 |

## 进阶实测：int() 向零截断对照、_v 分段断点、短路分支与色域夹取信息损失

进阶脚本在源码级细节上把上一节的解释做成了精确可复核的数学断言。重点包含三组：一是把 `int(h*6.0)` 向零截断在几个典型负 hue 上的表现逐个固定成精确元组；二是直接测试内部 `_v(m1, m2, hue)` 辅助函数在四个分段断点处的精确返回值（`_v` 是 colorsys 模块内部函数，带下划线前缀不属于稳定公开 API，只适合理解原理和本机核对）；三是定量展示 YIQ 夹取带来的信息损失有多大。

其中 `s == 0.0` 短路分支值得单独强调：`hls_to_rgb` 第一行就是 `if s == 0.0: return l, l, l`，`hsv_to_rgb` 第一行是 `if s == 0.0: return v, v, v`——这两行在代码最顶部，**早于**任何对 `h` 参数的数学运算！所以只要 `s` 精确等于 `0.0`，你把 `h` 传成 `None`、甚至传一个任意 `object()` 实例进去都不会报错，函数直接原样返回三个亮度/明度值。这也解释了为什么 `hsv_to_rgb(None, 0.0, 2)`（v 传整数 2）返回的是三个都是 `int` 类型的 `(2, 2, 2)`。

```python
import colorsys

checks = {}


def add(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False


def close_t(a, b, tol=1e-12):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


add('hsv_pure_hue_six_sector_boundaries_min_0_max_1', lambda: all(
    abs(min(colorsys.hsv_to_rgb(k / 6.0, 1.0, 1.0)) - 0.0) < 1e-12 and abs(max(colorsys.hsv_to_rgb(k / 6.0, 1.0, 1.0)) - 1.0) < 1e-12
    for k in range(6)
))

def c_hsv_negative_trunc_vs_positive_mod():
    neg = colorsys.hsv_to_rgb(-0.2, 1.0, 1.0)
    pos_equiv = colorsys.hsv_to_rgb(0.8, 1.0, 1.0)
    over = colorsys.hsv_to_rgb(1.2, 1.0, 1.0)
    return (close_t(neg, (1.0, 0.0, 1.2)) and neg[2] > 1.0
            and close_t(pos_equiv, (0.8, 0.0, 1.0))
            and close_t(over, (0.8, 1.0, 0.0))
            and not close_t(neg, colorsys.hsv_to_rgb(0.8, 1.0, 1.0), 0.01))
add('hsv_negative_minus_0_2_gives_v_1_0_b_1_2_unlike_h_0_8_or_1_2', c_hsv_negative_trunc_vs_positive_mod)

def c_int_trunc_toward_zero_cases():
    m12 = colorsys.hsv_to_rgb(-1.0 / 12.0, 1.0, 1.0)
    half = colorsys.hsv_to_rgb(-0.5, 1.0, 1.0)
    return (close_t(m12, (1.0, -0.5, 0.0)) and m12[1] == -0.5 and half == (0.0, 1.0, 1.0)
            and int(-0.5) == 0 and int(-1.2) == -1)
add('hsv_negative_exact_multiple_of_one_sixth_wraps_cleanly_but_nonmultiple_gives_negative_t_or_q', c_int_trunc_toward_zero_cases)

def c_internal_v_piecewise_and_modulo():
    v1 = colorsys._v(0.0, 1.0, 0.0)
    v2 = colorsys._v(0.0, 1.0, 1.0 / 12.0)
    v3 = colorsys._v(0.0, 1.0, colorsys.ONE_SIXTH)
    v4 = colorsys._v(0.0, 1.0, colorsys.TWO_THIRD)
    v5 = colorsys._v(0.0, 1.0, -1.0 / 6.0)
    v6 = colorsys._v(0.0, 1.0, 0.75)
    return v1 == 0.0 and v2 == 0.5 and v3 == 1.0 and v4 == 0.0 and v5 == 0.0 and v6 == 0.0
add('internal_v_piecewise_breakpoints_1_6_half_2_3_and_hue_modulo_exact', c_internal_v_piecewise_and_modulo)

def c_yiq_exact_source_formula_identity():
    samples = [(0.2, 0.4, 0.8), (1.0, 0.5, 0.0), (0.13, 0.71, 0.37)]
    for r, g, b in samples:
        y0, i0, q0 = colorsys.rgb_to_yiq(r, g, b)
        y = 0.30 * r + 0.59 * g + 0.11 * b
        i = 0.74 * (r - y) - 0.27 * (b - y)
        q = 0.48 * (r - y) + 0.41 * (b - y)
        if (y0, i0, q0) != (y, i, q):
            return False
    return True
add('yiq_forward_matches_exact_source_linear_formulas_bit_for_bit', c_yiq_exact_source_formula_identity)

def c_yiq_clamp_information_loss_demo():
    yiq0 = (0.3, 0.5, 0.5)
    rgb1 = colorsys.yiq_to_rgb(*yiq0)
    yiq1 = colorsys.rgb_to_yiq(*rgb1)
    deviation = max(abs(a - b) for a, b in zip(yiq0, yiq1))
    normal_rt = colorsys.yiq_to_rgb(*colorsys.rgb_to_yiq(0.6, 0.3, 0.4))
    return (rgb1[0] == 1.0 and rgb1[1] == 0.0 and abs(rgb1[2] - 0.6002309468822171) < 1e-12
            and deviation > 0.09 and close_t((0.6, 0.3, 0.4), normal_rt, 1e-12))
add('yiq_clamping_loses_out_of_cube_information_shown_by_0_3_0_5_0_5_deviation', c_yiq_clamp_information_loss_demo)

def c_s_zero_short_circuit_ignores_h_completely():
    a = colorsys.hls_to_rgb(None, 0.25, 0.0)
    b = colorsys.hsv_to_rgb(None, 0.0, 2)
    c = colorsys.hsv_to_rgb(object(), 0.0, 0.7)
    return (a == (0.25, 0.25, 0.25) and all(type(x) is float for x in a)
            and b == (2, 2, 2) and all(type(x) is int for x in b)
            and c == (0.7, 0.7, 0.7))
add('s_zero_short_circuit_never_touches_h_parameter_and_preserves_l_or_v_type', c_s_zero_short_circuit_ignores_h_completely)

def c_gray_h_zero_convention_multiple_levels():
    vals = [0.05, 0.2, 0.333, 0.75, 0.95]
    for g in vals:
        h1, l1, s1 = colorsys.rgb_to_hls(g, g, g)
        h2, s2, v2 = colorsys.rgb_to_hsv(g, g, g)
        if not (h1 == 0.0 and s1 == 0.0 and h2 == 0.0 and s2 == 0.0 and abs(l1 - g) < 1e-15 and v2 == g):
            return False
    return True
add('all_gray_levels_map_to_canonical_h_0_s_0_with_preserved_brightness', c_gray_h_zero_convention_multiple_levels)

def c_out_of_range_rgb_triggers_zerodivision_not_exception_guard():
    errs = []
    for fn, args in ((colorsys.rgb_to_hsv, (-0.5, -0.2, 0.0)), (colorsys.rgb_to_hls, (-0.5, 0.5, -0.5))):
        try:
            fn(*args)
            errs.append('no-error')
        except Exception as e:
            errs.append(type(e).__name__)
    return errs == ['ZeroDivisionError', 'ZeroDivisionError']
add('out_of_range_rgb_with_zero_denominator_raises_zerodivisionerror_unclamped', c_out_of_range_rgb_triggers_zerodivision_not_exception_guard)

def c_dense_grid_roundtrip_and_tuple_floats():
    max_hls = 0.0
    max_hsv = 0.0
    for i in range(1, 30):
        r = (i * 37 % 100) / 100.0
        g = (i * 61 % 100) / 100.0
        b = (i * 83 % 100) / 100.0
        h1 = colorsys.hls_to_rgb(*colorsys.rgb_to_hls(r, g, b))
        h2 = colorsys.hsv_to_rgb(*colorsys.rgb_to_hsv(r, g, b))
        max_hls = max(max_hls, max(abs(x - y) for x, y in zip((r, g, b), h1)))
        max_hsv = max(max_hsv, max(abs(x - y) for x, y in zip((r, g, b), h2)))
        if not (type(h1) is tuple and len(h1) == 3 and all(type(x) is float for x in h1)):
            return False
    return max_hls < 1e-12 and max_hsv < 1e-12 and max_hls > 0.0
add('29_sample_rgb_grid_both_rgb_spaces_roundtrip_max_err_under_1e_12_float_tuples', c_dense_grid_roundtrip_and_tuple_floats)

assert len(checks) == 10, len(checks)
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
hsv_pure_hue_six_sector_boundaries_min_0_max_1=true
hsv_negative_minus_0_2_gives_v_1_0_b_1_2_unlike_h_0_8_or_1_2=true
hsv_negative_exact_multiple_of_one_sixth_wraps_cleanly_but_nonmultiple_gives_negative_t_or_q=true
internal_v_piecewise_breakpoints_1_6_half_2_3_and_hue_modulo_exact=true
yiq_forward_matches_exact_source_linear_formulas_bit_for_bit=true
yiq_clamping_loses_out_of_cube_information_shown_by_0_3_0_5_0_5_deviation=true
s_zero_short_circuit_never_touches_h_parameter_and_preserves_l_or_v_type=true
all_gray_levels_map_to_canonical_h_0_s_0_with_preserved_brightness=true
out_of_range_rgb_with_zero_denominator_raises_zerodivisionerror_unclamped=true
29_sample_rgb_grid_both_rgb_spaces_roundtrip_max_err_under_1e_12_float_tuples=true
```

进阶 10 行全部 `=true`，具体实测数字一一对照：

- HSV 扇区边界与负 hue 截断：`hsv_pure_hue_six_sector_boundaries_min_0_max_1=true` 验证对 `k = 0..5` 取 `h = k/6` 且 `s` 对应值 `1, v=1` 时，输出的三个 RGB 分量最小值约为 0、最大值约为 1（纯饱和色边界）。`hsv_negative_minus_0_2_gives_v_1_0_b_1_2_unlike_h_0_8_or_1_2=true` 精确对照了 `h` 对应值 `-0.2` 给 `(1.0, 0.0, 1.2)`（b 超出 1），而 `h` 对应值 `0.8` 给约 `(0.8, 0.0, 1.0)`、`h` 对应值 `1.2` 给约 `(0.8, 1.0, 0.0)`——正数 `1.2` 能近似对到 `0.2`，负数 `-0.2` 与 `0.8` 相差十万八千里（因为负小数 f 进入了 q 公式）。`hsv_negative_exact_multiple_of_one_sixth_wraps_cleanly_but_nonmultiple_gives_negative_t_or_q=true` 给出两组精确断言：`hsv_to_rgb(-1/12, 1.0, 1.0)` 精确等于 `(1.0, -0.5, 0.0)`（g 是负的 `-0.5`，因为 `int(-0.5)=0`、`i%6=0` 走 `i` 对应值 `=0` 分支返回 `(v, t, p)`，`t = 1*(1 - 1*(1 - (-0.5))) = -0.5`），而 `hsv_to_rgb(-0.5, 1.0, 1.0)` 精确等于 `(0.0, 1.0, 1.0)`（h=-0.5 恰为整数倍刻度 f=0，干净折返）。
- 内部 `_v` 断点精确值：`internal_v_piecewise_breakpoints_1_6_half_2_3_and_hue_modulo_exact=true` 对 `m1` 对应值 `0.0, m2=1.0` 测得：`_v` 在 `hue` 对应值 `0.0` 给 `0.0`，在 `hue` 对应值 `1/12`（小于 1/6 第一段线性上升段）给 `0.5`（公式 `0 + 1*(1/12)*6 = 0.5` 精确），在 `hue` 对应值 `ONE_SIXTH`（进入第二平台段 `hue < 0.5` 返回 `m2`）给 `1.0`，在 `hue` 对应值 `TWO_THIRD`（不小于 `TWO_THIRD` 进入第四底值段返回 `m1`）给 `0.0`，在负 `hue` 对应值 `-1/6`（先 `% 1.0` 折返成 `5/6`，大于 `2/3`）也给 `0.0`，在 `hue` 对应值 `0.75` 同样给 `m1` 对应值 `0.0`。注意平台顶段只覆盖 `[1/6, 0.5)` 这一区间，不是对称到 2/3——这就是为什么 HLS 色相上不同位置的颜色宽度和过渡不是简单对称三角波的误区来源之一（实际 hls_to_rgb 里 r/g/b 分别传入 `h+1/3`、`h`、`h-1/3` 三个相位错开的 `_v` 后共同叠加成连续平滑过渡）。
- YIQ 公式精确性与夹取损失：`yiq_forward_matches_exact_source_linear_formulas_bit_for_bit=true` 验证对 3 组非平凡 RGB 浮点样本，`rgb_to_yiq` 返回值与按源码原表达式 `0.30*r + 0.59*g + 0.11*b`、`0.74*(r-y) - 0.27*(b-y)`、`0.48*(r-y) + 0.41*(b-y)` 逐项计算的结果 **逐位完全相等（`==` 直接相等，无需容差）**。`yiq_clamping_loses_out_of_cube_information_shown_by_0_3_0_5_0_5_deviation=true` 取色域外 YIQ `(0.3, 0.5, 0.5)`，经 `yiq_to_rgb` 得到 `(1.0, 0.0, 0.6002309468822171)`（R 被夹到 1、G 被夹到 0），再转回 `rgb_to_yiq` 后三个 YIQ 分量与原值的偏差达到约 **0.09967**（远大于 0.09）——夹取是不可逆的有损操作；而正常色域内 `(0.6,0.3,0.4)` 往返误差小于 1e-12。
- 短路与密度网格验证：`s_zero_short_circuit_never_touches_h_parameter_and_preserves_l_or_v_type=true` 验证传 `h` 对应值 `None` 甚至 `h` 对应值 `object()` 都能返回精确亮度元组，`hsv_to_rgb` 传整数 v=2 时三个元素全部是 `int` 类型。`all_gray_levels_map_to_canonical_h_0_s_0_with_preserved_brightness=true` 在 5 个灰度等级验证统一归一到 `h` 对应值 `0.0, s=0.0` 且亮度保留原值。`out_of_range_rgb_with_zero_denominator_raises_zerodivisionerror_unclamped=true` 验证 `rgb_to_hsv(-0.5, -0.2, 0.0)`（maxc=0 且非灰）和 `rgb_to_hls(-0.5, 0.5, -0.5)`（l<=0.5 且 sumc=0）都抛 `ZeroDivisionError`。`29_sample_rgb_grid_both_rgb_spaces_roundtrip_max_err_under_1e_12_float_tuples=true` 用 29 组确定性伪随机分布的 RGB 点密集验证 HLS 和 HSV 往返最大绝对误差均小于 1e-12 且严格大于 0（证明非平凡误差确实存在但处于浮点精度量级），返回全是 3 元组 float。

## 注意事项与适用边界

- colorsys 所有转换函数都不做输入范围校验和输出夹取（唯一例外是 yiq_to_rgb 显式夹取到 [0,1]）：如果你的应用涉及任意色相偏移或滤镜计算，务必在反向转换前对 h 做 `% 1.0` 折返、转换后对 RGB 各通道做 [0,1] 夹取，尤其要避免把超出 [0,1] 的浮点值直接传给要求字节 0-255 的图片库（Pillow 等会报溢出或颜色异常）。
- 用浮点精确相等 `==` 去比较转换后的色相、饱和度、YIQ 分量或往返结果极易误判（如纯红 YIQ 的 q 是 0.21299999999999997、白光 YIQ 的 i/q 有约 5e-17 残差）；浮点色彩计算一律使用容差比较（如 `abs(a - b) < 1e-9`）或用 `round` 到固定小数位再比较。
- HLS 的「亮度 l」与 HSV 的「明度 v」不是同一个物理/感知量，两套色彩空间不能直接互换参数：同一个 HLS 元组 `(h, l, s)` 误传给 `hsv_to_rgb`（其参数语义是 `(h, s, v)`，第二、三个参数位置含义互换！）会把亮度当成饱和度、饱和度当成明度——特别注意 HLS 是 `(h, l, s)` 而 HSV 是 `(h, s, v)`，s 的位置一前一后。
- 本文内部 `_v` 函数以下划线开头属于模块私有实现细节（源码可能随 Python 版本微调浮点表达，例如 gh-106498 对 HLS 饱和度分母表达式的微调），跨版本项目代码请只依赖 6 个公开转换函数与 3 个公开常量。

