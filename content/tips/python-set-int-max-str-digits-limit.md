---
title: set_int_max_str_digits 位数限制边界与进制豁免实测
slug: python-set-int-max-str-digits-limit
summary: 十进制双向转换受位数限制，幂次进制与字节编码豁免，调参必须在 finally 恢复原值。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-05'
publishedAt: '2026-09-05'
tags:
- python
- int
- sys
- security
---

sys.set_int_max_str_digits 是 Python 3.11 起引入的大整数十进制字符串转换护栏，本篇在 Python 3.13.10 上实测它的精确闭区间边界、报错类型、进制豁免范围与恢复全局限制的规范写法。

这个限制源于 CVE-2020-10735 的拒绝服务防护：在底层 C 实现里，非 2 的幂次进制字符串与整数互转的最坏时间复杂度是平方级的，如果服务端不加护栏地解析攻击者提交的几万位十进制数字，单次解析就可能长时间占满 CPU 核心。Python 因此默认把十进制转换位数卡在 4300 位，同时在 sys.int_info 里公开 default_max_str_digits（实测 4300）与 str_digits_check_threshold（实测 640）两个关键常量。很多人第一次接触这个 API 是因为线上日志里突然抛出 ValueError，却忽略了它是双向护栏：不仅 int 解析超长字符串会被拦，对一个本来通过位移合法构造出来的超大整数调用 str 或 repr 同样会被拦下。

实测中最容易被误解的是「哪些进制和格式受限」。护栏只针对非 2 的幂次进制与默认十进制语境，base 2、4、8、16、32 全部豁免：默认限制 4300 不变时，int 解析一万个八进制数字 7、一万个二进制数字 1 或一万个十六进制数字 f 都能瞬间成功，而 base 3、base 7、base 10、base 36 哪怕传足合法数字字符也会抛 ValueError。这也解释了为什么处理可信超大整数的标准姿势是 hex、to_bytes 与 int.from_bytes：hex(1 左移 20000) 得到 5003 个字符（含 0x 前缀），在默认限制下轻松往返，转成十进制字符串反而立刻报错。另外数字字符计数并不只看字符串长度：正负号与首尾空白不占位数、数字之间的下划线不占位数，但前导零全部计入 4300 的额度，Unicode 十进制数字如阿拉伯文数字 ٩ 也一样计入。

调参接口本身的契约也值得逐条核对。set_int_max_str_digits 成功时返回 None，合法非零最小值是 640，传 639、负数甚至布尔值 True（作为整数等于 1）都会抛 ValueError，报文固定为 maxdigits must be 0 or larger than 640，尽管文案写的是 larger than，实测恰好等于 640 是合法通过的；传字符串、浮点数或 None 则抛 TypeError。特殊值 0 不是「限制为 0 位」而是彻底关闭护栏，布尔 False 因为等于 0 也会把限制设为 0。修改失败时原限制保持不变，且该设置是解释器进程全局状态、对线程同样全局可见，sys.flags.int_max_str_digits 只记录启动时的快照不会跟随动态调用变化。所以任何临时调参都必须包在 try 与 finally 中恢复保存的原值。

## 操作与核心参数

下面代码在默认限制下依次演示默认阈值与 4300、4301 位边界、位移构造大整数后转字符串受限、十六进制与字节往返豁免、base 8 与 base 3 对照、JSON 整数解析拦截、640 阈值下限校验报错、0 关闭限制的效果，并在 finally 中恢复原限制。所有报错都在内部捕获为简短标签打印，不输出异常堆栈。

```python
import sys
import json

orig = sys.get_int_max_str_digits()

def err_kind(fn):
    try:
        fn()
        return 'OK'
    except ValueError as e:
        msg = str(e).lower()
        if 'limit' in msg:
            return 'ValueError(digit_limit)'
        if 'maxdigits' in msg:
            return 'ValueError(maxdigits)'
        return 'ValueError(other)'
    except TypeError:
        return 'TypeError'

try:
    cur = sys.get_int_max_str_digits()
    ok_4300 = len(str(int('9' * 4300))) == 4300
    print(f'default={cur} int_4300_ok={ok_4300}')
    print('int_4301:', err_kind(lambda: int('9' * 4301)))
    huge = 1 << 20000
    print(f'shift_bitlen={huge.bit_length()} str_huge:', err_kind(lambda: str(huge)))
    hx = hex(huge)
    raw = huge.to_bytes(2501, 'big')
    back = int.from_bytes(raw, 'big') == huge
    print(f'hex_len={len(hx)} hex_rt={int(hx, 16) == huge} bytes_rt={back}')
    print('base8_10k:', err_kind(lambda: int('7' * 10000, 8)), 'base3_5k:', err_kind(lambda: int('1' * 5000, 3)))
    print('json_4301:', err_kind(lambda: json.loads('9' * 4301)))
    thr = sys.int_info.str_digits_check_threshold
    sys.set_int_max_str_digits(thr)
    print('set_639:', err_kind(lambda: sys.set_int_max_str_digits(639)), 'still=', sys.get_int_max_str_digits())
    print('set_str:', err_kind(lambda: sys.set_int_max_str_digits('x')))
    sys.set_int_max_str_digits(0)
    n10k = len(str(int('9' * 10000)))
    print(f'after_set_0 get={sys.get_int_max_str_digits()} str10k_len={n10k}')
finally:
    sys.set_int_max_str_digits(orig)
print(f'final_restored={sys.get_int_max_str_digits() == orig}')
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| sys.get_int_max_str_digits() | 读取当前解释器生效的十进制转换位数上限，默认返回 4300。 | 本机初始返回值等于 sys.int_info.default_max_str_digits，即 4300；动态调参后它立即反映新值。 |
| sys.set_int_max_str_digits(n) | 设置新的位数上限，合法取值为 0 或大于等于 640 的整数，成功返回 None。 | 实测传 640 成功，传 639、负数或 True 抛 ValueError 且原限制不变，传字符串或浮点抛 TypeError。 |
| sys.int_info 只读常量元组属性 | 提供 default_max_str_digits 与 str_digits_check_threshold 等编译期常量。 | 实测 bits_per_digit 为 30、sizeof_digit 为 4、默认上限 4300、最小阈值 640。 |
| int(s) 与 int(s, base) | 从字符串或字节序列解析整数；base 省略时为 10，传 0 表示按前缀推断。 | 十进制输入严格允许 1 到上限个数字字符；base 2、4、8、16、32 豁免，base 3、7、36 和 base 0 的纯十进制受限。 |
| str、repr 与 format 十进制格式化 | 把已有整数格式化为十进制字符串，包含千分位或下划线格式规格。 | 左移 20000 位得到的大整数可正常构造，但 str、repr 与 format 加逗号规格在 4300 限制下全部抛 ValueError。 |
| hex、oct 与 to_bytes 路径 | 以 2 的幂次进制字符串或二进制字节序列表示整数，供无损往返使用。 | hex、format 的 x、o、b 规格与 to_bytes、from_bytes 均不受十进制位数上限约束，字节序列按十六进制解析同样豁免。 |
| json.loads 与 json.dumps | 标准库 JSON 编解码器，整数分支内部复用 int 解析与整数格式化路径。 | 纯整数 JSON 字面量 4301 位会触发 ValueError，但带小数点或指数的形式走浮点转换，超出范围时静默得到正无穷 inf。 |
| sys.flags.int_max_str_digits | 解释器启动时确定的初始位数限制快照字段，只读记录。 | 本机实测启动值是 4300；运行中调用 set_int_max_str_digits 改成 640 后，该 flags 字段仍保持 4300 不变。 |

## 外部接口大整数解析拦截与可信报表导出调参实战

假设你在维护一个接收第三方回调 JSON 的 Python 服务，回调体里有一个字段 amountRaw 按字符串或裸 JSON 数字传金额。某天网关侧出现异常流量，单请求体里混入四千三百多位连续十进制数字，服务端在 json.loads 阶段就直接抛 ValueError，堆栈提示 integer string conversion 超出 4300 位限制。排查时第一步不是急着把限制全局改成 0，而是先确认业务到底需不需要这么大的整数：金额、订单号、数据库自增 ID 通常远小于 4300 位十进制数，继续让默认护栏拦截并返回参数错误，才是最安全的响应。可以在接口边界记录 type(e) is ValueError 与错误消息中是否含 limit 字样，把「位数超限」与「普通语法错误 invalid literal」区分成不同的监控指标。

另一个常见场景出现在内部离线数据管道：上游系统用 Python 位移运算做模运算或位域编码，产出 bit_length 达到两万位的中间整数，落盘时有人顺手写了 str(value) 或 json.dumps(value)，结果在写出阶段集体报 ValueError。此时正确的修复方向是换编码而不是关护栏：对内部可信大整数统一改用十六进制文本加明确前缀再存，例如调用 hex 后用 int(text, 16) 读回，或者直接 to_bytes 存二进制字段、读侧用 int.from_bytes。实测在默认 4300 限制保持不动的情况下，五千位十六进制字符串与两千五百多字节的二进制序列都能完整往返，转换耗时是微秒级，也没有平方级十进制除法的性能隐患。

确实遇到必须输出超长十进制文本的可信旧格式文件时，规范做法是「读取当前值、局部放开、finally 恢复」三步：先 orig = sys.get_int_max_str_digits()，在 try 块里 set_int_max_str_digits(0) 完成转换与文件写入，在 finally 块里无条件执行 set_int_max_str_digits(orig) 并断言读回值等于 orig。绝对不要在 Web  worker 启动时全局设 0 后常驻，也不要在函数里调小限制做实验而不恢复：本机线程实测表明 A 线程里把限制改成 640，B 线程里立即读到 640，B 线程改回 800 后主线程跟着变成 800。如果某个子进程需要启动即带非默认阈值，优先用启动参数或环境变量传入固定整数值，而不是在业务代码深处散落全局修改。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
import json
import math

orig = sys.get_int_max_str_digits()


def capture(fn):
    try:
        val = fn()
        return None, val, ''
    except Exception as e:
        return type(e), None, str(e)


ok_01 = ok_02 = ok_03 = ok_04 = ok_05 = False
ok_06 = ok_07 = ok_08 = ok_09 = ok_10 = False

try:
    try:
        info = sys.int_info
        ok_01 = (
            info.bits_per_digit == 30
            and info.sizeof_digit == 4
            and info.default_max_str_digits == 4300
            and info.str_digits_check_threshold == 640
            and orig == info.default_max_str_digits
            and sys.get_int_max_str_digits() == orig
        )
    except Exception:
        ok_01 = False

    try:
        v_ok = int('9' * 4300)
        t1, r1, m1 = capture(lambda: int('9' * 4301))
        ok_02 = (
            isinstance(v_ok, int)
            and v_ok.bit_length() > 0
            and len(str(v_ok)) == 4300
            and t1 is ValueError
            and r1 is None
            and 'limit' in m1.lower()
            and '4301 digits' in m1
        )
    except Exception:
        ok_02 = False

    try:
        huge = 1 << 20000
        t_s, _, m_s = capture(lambda: str(huge))
        t_r, _, _ = capture(lambda: repr(huge))
        t_f, _, _ = capture(lambda: format(huge, ','))
        ok_03 = (
            huge.bit_length() == 20001
            and t_s is ValueError
            and 'limit' in m_s.lower()
            and 'conversion; use' in m_s
            and 'value has' not in m_s
            and t_r is ValueError
            and t_f is ValueError
        )
    except Exception:
        ok_03 = False

    try:
        tj, _, mj = capture(lambda: json.loads('9' * 4301))
        jf = json.loads('9' * 4301 + '.0')
        ff = float('9' * 5000)
        ok_04 = (
            tj is ValueError
            and 'limit' in mj.lower()
            and isinstance(jf, float)
            and math.isinf(jf)
            and jf > 0
            and math.isinf(ff)
        )
    except Exception:
        ok_04 = False

    try:
        huge = 1 << 20000
        hx = hex(huge)
        raw = huge.to_bytes(2501, 'big')
        ok_05 = (
            hx.startswith('0x')
            and len(hx) == 5003
            and int(hx, 16) == huge
            and len(raw) == 2501
            and int.from_bytes(raw, 'big') == huge
            and len(format(huge, 'x')) == 5001
            and format(huge, 'b').count('1') == 1
        )
    except Exception:
        ok_05 = False

    try:
        p2_ok = (
            int('1' * 10000, 2).bit_length() == 10000
            and int('3' * 10000, 4).bit_length() == 20000
            and int('7' * 10000, 8).bit_length() == 30000
            and int('f' * 10000, 16).bit_length() == 40000
            and int('0x' + 'f' * 5000, 0) == int('f' * 5000, 16)
        )
        np2_checks = [
            lambda: int('1' * 5000, 3),
            lambda: int('6' * 5000, 7),
            lambda: int('9' * 5000, 10),
            lambda: int('z' * 5000, 36),
            lambda: int('9' * 4301, 0),
            lambda: int(b'9' * 5000),
        ]
        np2_ok = all(
            capture(fn)[0] is ValueError and 'limit' in capture(fn)[2].lower()
            for fn in np2_checks
        )
        ok_06 = p2_ok and np2_ok
    except Exception:
        ok_06 = False

    try:
        _, v_z1, _ = capture(lambda: int('0' * 4300))
        t_z2, _, _ = capture(lambda: int('0' * 4301))
        s_a = '0' * 4000 + '1' * 300
        s_b = '0' * 4000 + '1' * 301
        s_u = '_'.join(['9' * 43 for _ in range(100)])
        _, v_a, _ = capture(lambda: int(s_a))
        t_b, _, _ = capture(lambda: int(s_b))
        ok_07 = (
            v_z1 == 0
            and t_z2 is ValueError
            and v_a == int('1' * 300)
            and t_b is ValueError
            and len(s_u) == 4399
            and int(s_u) == int('9' * 4300)
            and int('+' + '9' * 4300) == int('9' * 4300)
            and int('  ' + '9' * 4300 + '\n') == int('9' * 4300)
        )
    except Exception:
        ok_07 = False

    try:
        thr = sys.int_info.str_digits_check_threshold
        ret = sys.set_int_max_str_digits(thr)
        ok_640 = len(str(int('9' * 640))) == 640
        t_641, _, _ = capture(lambda: int('9' * 641))
        t_639, _, m_639 = capture(lambda: sys.set_int_max_str_digits(639))
        g_after_639 = sys.get_int_max_str_digits()
        t_neg, _, _ = capture(lambda: sys.set_int_max_str_digits(-1))
        g_after_neg = sys.get_int_max_str_digits()
        t_str, _, ms = capture(lambda: sys.set_int_max_str_digits('x'))
        g_after_str = sys.get_int_max_str_digits()
        t_flt, _, _ = capture(lambda: sys.set_int_max_str_digits(1.5))
        ok_08 = (
            ret is None
            and sys.get_int_max_str_digits() == thr
            and ok_640
            and t_641 is ValueError
            and t_639 is ValueError
            and 'maxdigits' in m_639
            and g_after_639 == thr
            and t_neg is ValueError
            and g_after_neg == thr
            and t_str is TypeError
            and 'integer' in ms
            and g_after_str == thr
            and t_flt is TypeError
            and sys.flags.int_max_str_digits == 4300
        )
    except Exception:
        ok_08 = False

    try:
        huge = 1 << 20000
        sys.set_int_max_str_digits(0)
        s10k = int('9' * 10000)
        s_huge = str(huge)
        during_ok = (
            sys.get_int_max_str_digits() == 0
            and len(str(s10k)) == 10000
            and len(s_huge) == 6021
        )
        sys.set_int_max_str_digits(4300)
        t_re, _, _ = capture(lambda: int('9' * 4301))
        ok_09 = during_ok and t_re is ValueError
    except Exception:
        ok_09 = False

    try:
        sys.set_int_max_str_digits(orig)
        t_end, _, _ = capture(lambda: int('9' * 4301))
        ok_10 = sys.get_int_max_str_digits() == orig and t_end is ValueError
    except Exception:
        ok_10 = False
finally:
    sys.set_int_max_str_digits(orig)

results = [
    ('int_info_defaults_match', ok_01),
    ('boundary_4300_ok_4301_valueerror', ok_02),
    ('huge_shift_ok_but_str_blocked', ok_03),
    ('json_int_blocked_float_inf', ok_04),
    ('hex_and_bytes_bypass_limit', ok_05),
    ('pow2_bases_exempt_nonpow2_blocked', ok_06),
    ('leading_zeros_count_underscores_exempt', ok_07),
    ('setter_validation_and_unchanged_on_error', ok_08),
    ('zero_disables_limit_completely', ok_09),
    ('restored_original_limit_exact', ok_10),
]

if len(results) != 10 or not all(v is True for _, v in results):
    bad = ','.join(k for k, v in results if v is not True)
    raise RuntimeError('failed checks: ' + bad)

for k, _ in results:
    print(f'{k}=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
int_info_defaults_match=true
boundary_4300_ok_4301_valueerror=true
huge_shift_ok_but_str_blocked=true
json_int_blocked_float_inf=true
hex_and_bytes_bypass_limit=true
pow2_bases_exempt_nonpow2_blocked=true
leading_zeros_count_underscores_exempt=true
setter_validation_and_unchanged_on_error=true
zero_disables_limit_completely=true
restored_original_limit_exact=true
```

![set_int_max_str_digits 位数限制边界与进制豁免实测 终端实测输出截图](/images/python-set-int-max-str-digits-limit-output.png)

basic 输出的第一组结果 `int_info_defaults_match=true` 与 `boundary_4300_ok_4301_valueerror=true` 钉死了默认环境的基准。sys.int_info 的 bits_per_digit 实测为 30、sizeof_digit 为 4，意味着每个内部 digit 用 30 个二进制位承载、占 4 字节存储；default_max_str_digits 为 4300，str_digits_check_threshold 为 640。限制区间是闭区间：默认 4300 下，恰好 4300 个 9 组成的字符串经 int 转换后正常返回，转回字符串长度仍是 4300；4301 个 9 立刻抛出类型精确为 ValueError 的异常。报错原文是 Exceeds the limit (4300 digits) for integer string conversion: value has 4301 digits; use sys.set_int_max_str_digits() to increase the limit，包含 limit 字样和实际位数 4301，排查时建议断言消息含 limit 而不是只捕获裸 ValueError。

紧接着 `huge_shift_ok_but_str_blocked=true`、`json_int_blocked_float_inf=true` 与 `hex_and_bytes_bypass_limit=true` 把双向限制与非十进制豁免讲透。huge 用 1 左移 20000 位直接构造，bit_length 精确为 20001，构造过程本身不受任何字符串位数约束；但随后对它调 str、repr 以及带逗号规格的 format 全部抛 ValueError。注意输出侧报文与输入侧略有差别：输出侧是 conversion 后直接跟分号再接 use，即 conversion; use sys.set_int_max_str_digits() to increase the limit，没有输入侧那段 value has N digits，basic 专门断言了这一点。JSON 侧同样分化明显：json.loads 解析 4301 位纯数字字面量走底层 int 路径被拦下抛 ValueError，但同一串数字末尾加小数点再走浮点解析，或直接把 5000 位数字交给 float，结果都是正常返回正无穷 inf，float 转换不受整数位数护栏约束。而十六进制输出 hex(huge) 长度为 5003（含 0x 前缀，数字部分 5001 位），用 int(hx, 16) 读回与 huge 完全相等；to_bytes 按 2501 字节大端编码再经 int.from_bytes 读回也完全相等，format 的二进制与十六进制规格同样畅通。

第四、第五行 `pow2_bases_exempt_nonpow2_blocked=true` 与 `leading_zeros_count_underscores_exempt=true` 揭示了两个极少有人讲准的细节。第一，豁免判据是进制基数是否为 2 的幂次而不是「进制大不大」：实测 base 2 的一万个 1、base 4 的一万个 3、base 8 的一万个 7、base 16 的一万个 f 全部成功，连传 base 0 加 0x 前缀的五千位十六进制字符串也成功；反观 base 3 的五千个合法数字 1、base 7 的合法数字 6、base 10 的 9、base 36 的 z，以及 base 0 不带前缀的十进制超长串，全部抛出带 limit 字样的 ValueError，十进制内容的 bytes 对象传给 int 也同样被限。第二，位数计数统计的是数字字符个数而不是字符串总长：四千个前导零加三百个 1 共 4300 个数字字符正常通过，再加一个 1 变成 4301 个数字就报错；一万个纯零字符同样超 4300 而报错，尽管数值等于零。反过来，九十九个下划线夹在 4300 个数字之间使字符串长度达到 4399 个字符仍能通过，正负号与首尾空白也不占额度。

最后三行 `setter_validation_and_unchanged_on_error=true`、`zero_disables_limit_completely=true` 与 `restored_original_limit_exact=true` 验证了动态调参的安全契约。把限制设为 str_digits_check_threshold（640）后，640 位数字正常解析而 641 位报错；此时再尝试设 639 或 -1 抛 ValueError，报文为 maxdigits must be 0 or larger than 640，设字符串或 1.5 抛 TypeError，且每次失败后用 get 读回都仍是 640，证明非法参数不会污染现有状态，同时 sys.flags.int_max_str_digits 仍是启动快照 4300。设为 0 后 get 返回 0，一万位十进制数字解析并转回字符串长度仍是 10000，str(huge) 也得到精确 6021 位的十进制文本；重新设回 4300 后 4301 位解析立即恢复抛错，脚本退出前再次确认全局值精确还原为 orig。

## 常见报错与排查对照

遇到大整数转换报错时，先按异常类型、消息关键词与触发方向对照下表定位，避免把护栏拦截误判成数据损坏，也避免在排查时顺手把全局限制永久关掉。表中涉及的报错文本与边界数值均在 Python 3.13.10 上实跑取得，建议在接入重试或告警前先用类型与关键词双层过滤。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ValueError: Exceeds the limit (4300 digits) for integer string conversion | 十进制输入或输出数字位数超过当前上限，触发防拒绝服务护栏。 | 非十进制改用 hex 或 to_bytes 往返；可信场景临时用 try 与 finally 调参并恢复。 |
| ValueError 但消息为 invalid literal for int() with base 10 | 字符串本身不是合法十进制字面量，例如把带 0x 的串交给默认 base 10。 | 检查进制参数是否匹配前缀；十六进制文本显式传 base 16，或 base 0 配合标准前缀。 |
| ValueError: maxdigits must be 0 or larger than 640 | 调用 set_int_max_str_digits 传入正整数但小于 640，或传了负数、True。 | 非零阈值最小用 str_digits_check_threshold 即 640；只有彻底关闭护栏才显式传整数 0。 |
| TypeError: 'str' object cannot be interpreted as an integer | 给 set_int_max_str_digits 传了字符串形式的数字、浮点数或 None。 | 先把配置值经 int 显式解析并校验范围，确认是非布尔整数后再传给设置函数。 |
| json.loads 在超长整数上报 ValueError，小数形式却返回 inf | 纯整数 JSON 走 int 受限路径，带小数点或指数走 float 溢出得 inf。 | 大整数 ID 在接口契约中改用 JSON 字符串或十六进制表示，并校验字段类型与长度。 |
| str 或 json.dumps 在大整数上抛 ValueError 而构造正常 | 整数经位移或运算构造不受限，但转十进制文本的输出方向同样受限。 | 序列化前改存 hex 或字节编码；确需十进制文本时在局部临时设 0 并于 finally 恢复。 |
| 以为前导零或 Unicode 数字不占位数导致边界判断偏差 | 限制按实际十进制数字字符个数计，前导零与阿拉伯文数字等都计入。 | 边界测试同时覆盖纯前导零、混合前导零与下划线分隔用例，按数字字符数核对。 |
| 调小限制后在其他线程或模块中出现莫名转换失败 | set_int_max_str_digits 修改的是解释器全局设置，对所有线程立即生效。 | 只在隔离子进程内做长期非默认配置；主进程内短期实验必须 finally 恢复原值。 |

## 跨线程全局性、Unicode 数字与错误消息形态深挖

进阶脚本进一步验证三个容易被表层结论掩盖的问题：非十进制解析、字面量语法错误与进制参数非法这三类 ValueError 在消息形态上如何区分、set_int_max_str_digits 的修改在线程之间是否立即可见、以及 Unicode 十进制数字和布尔参数在这套护栏里的真实归类。测试全程保存并在 finally 恢复初始限制，子线程通过 join 设置超时上限确保退出干净。

```python
import sys
import json
import math
import threading

orig = sys.get_int_max_str_digits()


def capture(fn):
    try:
        val = fn()
        return None, val, ''
    except Exception as e:
        return type(e), None, str(e)


ok_01 = ok_02 = ok_03 = ok_04 = ok_05 = False
ok_06 = ok_07 = ok_08 = ok_09 = ok_10 = False

try:
    try:
        b1 = int('0b' + '1' * 10000, 0)
        o1 = int('0o' + '7' * 10000, 0)
        x1 = int('0x' + 'f' * 5000, 0)
        t_bad, _, m_bad = capture(lambda: int('0b' + '1' * 10000))
        t_lim, _, m_lim = capture(lambda: int('1' * 5000, 3))
        ok_01 = (
            b1 == (1 << 10000) - 1
            and o1 == int('7' * 10000, 8)
            and x1 == int('f' * 5000, 16)
            and t_bad is ValueError
            and 'invalid literal' in m_bad
            and 'limit' not in m_bad.lower()
            and t_lim is ValueError
            and 'limit' in m_lim.lower()
        )
    except Exception:
        ok_01 = False

    try:
        huge = 1 << 20000
        hx = hex(huge)
        t_def, _, m_def = capture(lambda: int(hx))
        t_hex16, v_hex16, _ = capture(lambda: int(hx, 16))
        ok_02 = (
            t_def is ValueError
            and 'invalid literal' in m_def
            and 'limit' not in m_def.lower()
            and t_hex16 is None
            and v_hex16 == huge
        )
    except Exception:
        ok_02 = False

    try:
        t_ba, _, _ = capture(lambda: int(bytearray(b'9' * 5000)))
        t_bs, _, m_bs = capture(lambda: int(b'9' * 5000))
        _, v_hb, _ = capture(lambda: int(b'0x' + b'f' * 5000, 16))
        ok_03 = (
            t_ba is ValueError
            and t_bs is ValueError
            and 'limit' in m_bs.lower()
            and v_hb == int('f' * 5000, 16)
        )
    except Exception:
        ok_03 = False

    try:
        sys.set_int_max_str_digits(640)
        h_mid = 1 << 3000
        t_mid_str, _, _ = capture(lambda: str(h_mid))
        s_mid_hex = hex(h_mid)
        mid_hex_ok = int(s_mid_hex, 16) == h_mid
        s_u = '_'.join(['9' * 32 for _ in range(20)])
        u_ok = int(s_u) == int('9' * 640) and len(s_u) == 659
        z640 = int('0' * 640) == 0
        t_z641, _, _ = capture(lambda: int('0' * 641))
        ok_04 = (
            h_mid.bit_length() == 3001
            and t_mid_str is ValueError
            and mid_hex_ok
            and u_ok
            and z640
            and t_z641 is ValueError
        )
    except Exception:
        ok_04 = False
    finally:
        sys.set_int_max_str_digits(orig)

    try:
        sys.set_int_max_str_digits(640)
        t_true, _, _ = capture(lambda: sys.set_int_max_str_digits(True))
        g_after_true = sys.get_int_max_str_digits()
        r_false = sys.set_int_max_str_digits(False)
        g_after_false = sys.get_int_max_str_digits()
        sys.set_int_max_str_digits(640)
        t_none, _, _ = capture(lambda: sys.set_int_max_str_digits(None))
        t_snum, _, _ = capture(lambda: sys.set_int_max_str_digits('640'))
        g_end = sys.get_int_max_str_digits()
        ok_05 = (
            t_true is ValueError
            and g_after_true == 640
            and r_false is None
            and g_after_false == 0
            and t_none is TypeError
            and t_snum is TypeError
            and g_end == 640
        )
    except Exception:
        ok_05 = False
    finally:
        sys.set_int_max_str_digits(orig)

    try:
        huge = 1 << 20000
        t_jd, _, m_jd = capture(lambda: json.dumps(huge))
        small_rt = json.loads(json.dumps(10 ** 100)) == 10 ** 100
        j_inf = json.loads('9' * 4301 + '.0')
        j_exp_inf = json.loads('1e400')
        ok_06 = (
            t_jd is ValueError
            and 'limit' in m_jd.lower()
            and small_rt
            and math.isinf(j_inf)
            and math.isinf(j_exp_inf)
        )
    except Exception:
        ok_06 = False

    try:
        t1, _, m1 = capture(lambda: int('9' * 4301))
        t2, _, m2 = capture(lambda: int('12ab'))
        t3, _, m3 = capture(lambda: int('10', 1))
        t4, _, _ = capture(lambda: int('10', 16.0))
        ok_07 = (
            t1 is ValueError and 'limit' in m1.lower()
            and t2 is ValueError and 'invalid literal' in m2 and 'limit' not in m2.lower()
            and t3 is ValueError and 'base' in m3.lower() and 'limit' not in m3.lower()
            and t4 is TypeError
        )
    except Exception:
        ok_07 = False

    try:
        seen = []

        def worker():
            seen.append(sys.get_int_max_str_digits())
            sys.set_int_max_str_digits(800)

        sys.set_int_max_str_digits(640)
        t = threading.Thread(target=worker)
        t.start()
        t.join(timeout=10)
        ok_08 = (
            not t.is_alive()
            and seen == [640]
            and sys.get_int_max_str_digits() == 800
        )
    except Exception:
        ok_08 = False
    finally:
        sys.set_int_max_str_digits(orig)

    try:
        v_a = int('\u0669' * 4300)
        t_b, _, m_b = capture(lambda: int('\u0669' * 4301))
        ok_09 = v_a == int('9' * 4300) and t_b is ValueError and 'limit' in m_b.lower()
    except Exception:
        ok_09 = False

    try:
        sys.set_int_max_str_digits(orig)
        t_now, _, _ = capture(lambda: int('9' * 4301))
        ok_10 = (
            sys.get_int_max_str_digits() == orig
            and sys.flags.int_max_str_digits == 4300
            and sys.int_info.str_digits_check_threshold == 640
            and sys.int_info.default_max_str_digits == 4300
            and t_now is ValueError
        )
    except Exception:
        ok_10 = False
finally:
    sys.set_int_max_str_digits(orig)

results = [
    ('adv_base_prefix_zero_routing', ok_01),
    ('adv_hex_prefix_default_base_error_kind', ok_02),
    ('adv_bytearray_decimal_limited_hex_exempt', ok_03),
    ('adv_limit_640_mid_int_and_underscores', ok_04),
    ('adv_bool_and_non_int_setter_args', ok_05),
    ('adv_json_dumps_loads_asymmetry', ok_06),
    ('adv_valueerror_and_typeerror_causes', ok_07),
    ('adv_limit_setting_is_thread_global', ok_08),
    ('adv_unicode_decimal_digits_counted', ok_09),
    ('adv_restored_limit_and_flag_snapshot', ok_10),
]

if len(results) != 10 or not all(v is True for _, v in results):
    bad = ','.join(k for k, v in results if v is not True)
    raise RuntimeError('failed checks: ' + bad)

for k, _ in results:
    print(f'{k}=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_base_prefix_zero_routing=true
adv_hex_prefix_default_base_error_kind=true
adv_bytearray_decimal_limited_hex_exempt=true
adv_limit_640_mid_int_and_underscores=true
adv_bool_and_non_int_setter_args=true
adv_json_dumps_loads_asymmetry=true
adv_valueerror_and_typeerror_causes=true
adv_limit_setting_is_thread_global=true
adv_unicode_decimal_digits_counted=true
adv_restored_limit_and_flag_snapshot=true
```

adv 前两行 `adv_base_prefix_zero_routing=true` 与 `adv_hex_prefix_default_base_error_kind=true` 给出了排查报错时最实用的一组判别依据。同样是 ValueError，成因至少有三类：第一类是位数超限，消息含 limit，例如合法 base 3 字符组成的五千位串或默认十进制超长串；第二类是字面量语法不合法，消息含 invalid literal 而不含 limit，例如把以 0b 开头的超长二进制串省略 base 参数交给默认 base 10，或把 hex(huge) 得到的 0x 前缀串直接交给 int 默认十进制解析；第三类是进制参数本身越界，例如 base 传 1 时消息含 base。base 0 的行为则完全遵循前缀路由规则：传 0b 加一万个 1、0o 加一万个 7、0x 加五千个 f 全部豁免通过，因为它们的基数被识别为 2 的幂次；一旦没有前缀，base 0 就退回十进制语义并受 4300 约束。第三行 `adv_bytearray_decimal_limited_hex_exempt=true` 补全了输入容器类型：十进制内容的 bytearray 和 bytes 一样走受限解析，而带 0x 前缀的十六进制 bytes 在 base 16 下正常转换成功。

第 4、5 行 `adv_limit_640_mid_int_and_underscores=true` 与 `adv_bool_and_non_int_setter_args=true` 揭示了参数类型判断上的两个 Python 特性坑。先把限制调到 640，用位移构造 bit_length 为 3001 的整数（十进制约九百余位，超过 640 但低于默认 4300），此时 str 转换抛 ValueError 而 hex 正常往返；二十组每段 32 个数字用下划线连接，字符串总长 659 个字符但数字恰好 640 个，转换依然成功，纯前导零则严格卡在 640 通过、641 报错。参数校验里，Python 的 bool 是 int 子类：传 True 相当于传整数 1，因为小于 640 被 ValueError 拒绝；传 False 相当于传整数 0，反而成功执行并把当前限制变成 0，这一步如果不恢复后果不堪设想。传 None 和字符串形式的数字 640 则都属于类型错误抛 TypeError，绝不帮你自动转字符串数字。

第 6、7 行 `adv_json_dumps_loads_asymmetry=true` 与 `adv_valueerror_and_typeerror_causes=true` 把 JSON 与异常分类边界画清楚。json.dumps 对超过十进制位数限制的整数直接抛带 limit 的 ValueError，因为底层序列化整数时同样调用十进制格式化；而小整数 10 的 100 次方可以正常 dumps 与 loads 往返。不可信输入侧如果攻击者把超长数字写成带 .0 的小数形式或科学计数法 1e400，json.loads 与 float 都不会触发 int 位数护栏，而是得到浮点正无穷 inf。这意味着位数护栏保护的是整数解析与格式化路径，并不能防止 JSON 浮点字段溢出成 inf 带来的业务语义异常，涉及金额或阈值的接口仍需自行校验 isfinite。异常类型上，int 的第二参数传浮点 16.0 抛 TypeError，传整数但非法的 base 1 抛 ValueError 且报文提 base 而非 limit。

最后三行 `adv_limit_setting_is_thread_global=true`、`adv_unicode_decimal_digits_counted=true` 与 `adv_restored_limit_and_flag_snapshot=true` 补齐了并发、字符编码与恢复验证。我们在主线程设限制为 640 后启动新线程，线程内第一次 get 立即读到 640，随后线程内改成 800，主线程 join 后读回也是 800，证明该配置属于解释器级全局状态而非线程局部变量——这也是为什么多线程服务里任何临时改限制都必须极其克制，优先用子进程隔离而非全局开关。字符编码方面，Unicode 类别 Nd 的阿拉伯文数字 ٩ 重复 4300 次能被 int 正常解析成与 4300 个 9 相等的整数，重复 4301 次同样触发 ValueError 且消息含 limit，说明限制统计的是解码后的十进制数字字符数。结尾验证恢复后 get 等于初始 orig、flags 快照保持启动时的 4300、默认常量和阈值常量不变，并再次确认 4301 位十进制输入恢复被拦截。这套收尾断言在生产代码里同样值得照搬：凡是在上下文管理器或临时任务里动过全局解释器参数，退出时都做一次读回比对，能比事后在无关模块里排查诡异报错省下大量时间。若团队确实需要在容器镜像层面统一调整阈值，应在启动命令里显式传入固定数值并写入环境文档，让 sys.flags 里的启动快照与 get 读到的当前值在启动之初就保持一致，方便值班人员一眼判断运行时是否被人为改过。

## 注意事项与适用边界

- set_int_max_str_digits 修改的是解释器全局设置而非线程局部变量，多线程服务内临时调整会波及其他并发请求，长期非默认需求优先放进独立子进程处理。
- 传 0 表示彻底关闭十进制位数限制而不是禁止转换，布尔 False 因等于 0 也会产生同样效果；生产服务面对外部输入时不要常驻设为 0。
- 位数限制只作用于十进制与非 2 幂次进制字符串，不约束 float 与 JSON 浮点字面量溢出为 inf，也不约束 hex、to_bytes 等幂次进制路径。
- 报错文本里 lower than 类描述与实测边界以实测为准：本机 640 恰好合法而 639 抛 ValueError，跨版本升级后应重跑边界断言不要硬编码消息全文。

