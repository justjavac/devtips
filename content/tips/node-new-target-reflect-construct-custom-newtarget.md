---
title: new.target 与 Reflect.construct 第三参原型语义
slug: node-new-target-reflect-construct-custom-newtarget
summary: Reflect.construct 第三参只定原型与 new.target，不执行其函数体。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-09-06'
publishedAt: '2026-09-06'
tags:
- javascript
- nodejs
- reflection
---

本篇在 Node.js 原生 ESM 严格模式下实测 new.target 元属性与 Reflect.construct(target, argsList, newTarget) 的精确语义，讲清普通 new、继承 super、bind 解包、箭头函数词法捕获以及自定义构造目标第三参之间的协作边界。

很多人第一次用 Reflect.construct 只把它当成换了个写法的 new，其实第三参 newTarget 会把「执行谁的函数体」和「用谁的原型与 new.target 值」彻底拆开。实测第一参传 Foo、第三参传 Other 时，实例跑的是 Foo 的初始化代码，但原型挂的是 Other.prototype：instanceof Other 为真而 instanceof Foo 为假，Foo 内读到的 new.target 等于 Other，而 Other 函数体一次都没执行。

new.target 本身也有几处反直觉点：普通函数不带 new 调用时它是 undefined，即使 call 显式传了 thisArg 也不变；派生类经 super() 调基类时，基类里读到的却是子类而非基类。箭头函数没有自己的 new.target 绑定，只词法捕获外层值——构造体内存的箭头事后普通调用仍返回当初那个类，而裸调外层普通函数里的箭头返回 undefined。

本篇还区分 bind 函数在 new 和 Reflect.construct 下何时把 new.target 解包回原始函数、何时保留显式第三参，并验证箭头、async 函数和普通对象的 IsConstructor 校验及 argsList 类型门槛。最后用对照实验证明：判断构造调用应写 new.target 是否 undefined 的守卫，而不是老式 this instanceof 判断——后者在自定义 newTarget 下会被原型位置误导并改变最终实例原型。

## 操作与核心参数

核心代码在纯内存中对照裸调用与普通 new 下的 new.target，演示继承 super 传递子类目标、构造体内箭头词法捕获，以及 bind 绑定函数 new 解包回原函数的行为。

随后用带调用计数的 Other 函数作为第三参执行 Reflect.construct，打印原型归属、instanceof 结果和 Other 函数体未执行的次数，并捕获非构造器参数抛出的 TypeError 与工厂模式结果。

```javascript
function Foo(a) {
  if (new.target === undefined) return { noNew: true };
  this.a = a;
  this.nt = new.target;
  this.arrowNt = () => new.target;
}

class Sub extends Foo {
  constructor() {
    super(11);
  }
}

const BoundFoo = Foo.bind(null);
function Other() {
  Other.calls = (Other.calls || 0) + 1;
}
Other.calls = 0;
Other.prototype.tag = 'other-proto';

const aNew = new Foo(7);
const aPlain = Foo(7);
const s = new Sub();
const b = new BoundFoo(5);
const rc = Reflect.construct(Foo, [43], Other);

console.log('plain_call_guard_noNew=' + aPlain.noNew);
console.log('new_call_nt_is_Foo=' + (aNew.nt === Foo && aNew instanceof Foo));
console.log('super_new_target_is_Sub=' + (s.nt === Sub && s.nt !== Foo));
console.log('arrow_lexical_nt_is_Foo=' + (aNew.arrowNt() === Foo));
console.log('bound_new_target_is_Foo=' + (b.nt === Foo && b.a === 5));
console.log('reflect: nt_is_Other=' + (rc.nt === Other) + ' proto_is_Other=' + (Object.getPrototypeOf(rc) === Other.prototype) + ' inst_Other=' + (rc instanceof Other) + ' inst_Foo=' + (rc instanceof Foo) + ' other_body_calls=' + Other.calls);

for (const [label, fn] of [
  ['arrow_target', () => Reflect.construct(() => {}, [])],
  ['arrow_newtarget', () => Reflect.construct(Foo, [], () => {})],
]) {
  try {
    fn();
    console.log(label + '=NO_ERR');
  } catch (e) {
    console.log(label + '=' + e.name + ' instanceofTypeError=' + (e instanceof TypeError));
  }
}

function Box(v) {
  if (new.target === undefined) return new Box(v);
  this.v = v;
}
console.log('factory_Box(9)_and_new_Box(9)=' + (Box(9) instanceof Box && new Box(9).v === 9));
```

| 实测行为与边界 | 作用与默认行为 | 实测行为与边界 |
|---|---|---|
| `new.target` 元属性：追踪构造目标 | 在构造调用中返回最初触发 new 的构造目标，普通调用或 call 调用时为 undefined | 派生类 super() 调基类时基类里读到的是子类而非基类；箭头函数词法捕获外层绑定 |
| Reflect.construct 第一参 target | 指定实际要执行函数体完成属性初始化的目标构造函数，参数需满足 IsConstructor | 箭头函数、async 函数、普通对象都不是构造器，作第一参传入会抛 TypeError |
| Reflect.construct 第二参 argsList | 传给 target 构造体的实参列表来源，支持数组或带 length 的类数组普通对象 | 实测传 null 或数字 123 抛 TypeError；普通对象给下标 0 和 length 即可正常传参 |
| Reflect.construct 第三参 newTarget | 可选构造目标，省略时默认为第一参 target，决定 new.target 值与新实例原型 | 只提供 new.target 值和 .prototype 起点，不执行 newTarget 自身的函数体代码 |
| Reflect.construct 原型回退规则 | 新对象的内部原型取自 newTarget.prototype 对象引用 | 若 newTarget.prototype 被改成数字等非对象值，实例原型回退到默认 Object.prototype |
| Function.prototype.bind 与构造 | 绑定函数被 new 构造时执行原始目标函数体并解包绑定包装层 | new 绑定函数时 new.target 解包为原始函数；显式传不同第三参给 construct 时保留第三参 |
| instanceof 操作符与原型链判断 | 沿实例原型链查找构造器 prototype 属性对象以判断归属关系 | instanceof 不证明对应构造函数体执行过；若右操作数 prototype 非对象会抛 TypeError |

## 跨基类复用构造逻辑并定制原型链

设想你在实现一个框架里的模型基类 BaseModel，基类构造函数负责根据子类定义的配置字段初始化数据属性，但你不希望每个子类都复制粘贴这段初始化代码，更不想在基类里硬编码子类名字做 if 分支。同时项目里还有一处特殊需求：对象需要经过基类的初始化函数创建，却要挂上另一个子类或包装类的原型方法集，例如做协议代理、混合类型实例拼装或者在不调用子类有副作用构造函数的前提下构造测试替身。这正是 new.target 与 Reflect.construct 第三参配合发力的典型场景。

实现时先把两类职责分开。基类构造函数里读取多态配置不要写死类名，而是读 new.target：用 new.target.kind 拿子类构造器上的静态字段，或者读 new.target.prototype.tag 拿子类原型上的默认属性。因为继承链执行 super() 时引擎会把最初 new 的那个类作为 newTarget 一路传进基类构造函数，所以直接 new Sub() 时基类拿到的 new.target 就是 Sub，静态配置和原型配置都会自动选中子类版本。同理，如果类里提供静态工厂方法返回 new this()，实例初始化仍然靠 new.target 识别最终子类，静态 this 与子类实例 new.target 两套多态通道可以配合得天衣无缝。

需要「只借基类初始化函数、但挂子类方法原型」时，调用 Reflect.construct(BaseClass, [arg1], SubClass)：第二参传基类初始化需要的参数列表（数组或带 length 的类数组对象），第三参传 SubClass。运行后实例的字段由 BaseClass 函数体写入，但 Object.getPrototypeOf 拿到的原型是 SubClass.prototype，因此调用原型方法会优先派发到子类重写版本，instanceof SubClass 与 instanceof BaseClass 都为真，而 SubClass 自己的构造函数体不会执行。最后写可带可不带 new 的工厂函数时，守卫条件写 if (new.target === undefined) 再递归 return new 自身，既支持裸调用自动包装也支持正常 new，还不受自定义 newTarget 或原型替换干扰，不要用老式的 this instanceof 判断把「原型链位置」和「调用方式」混为一谈。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
function Foo(a) {
  if (new.target === undefined) return { withoutNew: true, ntUndef: true };
  this.a = a;
  this.nt = new.target;
}

function safe(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function cNewCall() {
  const a1 = new Foo(7);
  return a1.nt === Foo && a1.a === 7 && a1 instanceof Foo && Object.getPrototypeOf(a1) === Foo.prototype;
}

function cPlainCall() {
  const r1 = Foo(7);
  const r2 = Foo.call({}, 8);
  return (
    JSON.stringify(r1) === '{"withoutNew":true,"ntUndef":true}' &&
    JSON.stringify(r2) === '{"withoutNew":true,"ntUndef":true}' &&
    !('a' in r1)
  );
}

function cSubclassSuper() {
  class Sub extends Foo {
    constructor() {
      super(11);
    }
  }
  const s1 = new Sub();
  return s1.nt === Sub && s1.nt !== Foo && s1 instanceof Sub && s1 instanceof Foo && s1.a === 11;
}

function cStaticKindPoly() {
  class Base {
    static kind = 'base-kind';
    constructor() {
      this.tag = new.target.kind;
    }
    static make() {
      return new this();
    }
  }
  class SubK extends Base {
    static kind = 'sub-kind';
  }
  const bs = new Base();
  const ss = new SubK();
  return (
    bs.tag === 'base-kind' &&
    ss.tag === 'sub-kind' &&
    Base.make().tag === 'base-kind' &&
    SubK.make().tag === 'sub-kind' &&
    ss instanceof Base
  );
}

function cArrowLexical() {
  function WithArrow() {
    this.nt = new.target;
    this.arrow = () => new.target;
  }
  const inst = new WithArrow();
  const detached = inst.arrow;
  function plainOuter() {
    const f = () => new.target;
    return f();
  }
  return inst.arrow() === WithArrow && detached() === WithArrow && plainOuter() === undefined;
}

function cReturnedArrowCtor() {
  const OuterFn = function Outer() {
    return () => new.target;
  };
  const f = new OuterFn();
  return typeof f === 'function' && f() === OuterFn && f.name === '' && Object.getPrototypeOf(f) === Function.prototype;
}

function cBoundNew() {
  const BoundFoo = Foo.bind(null);
  const bInst = new BoundFoo(5);
  return bInst.nt === Foo && bInst.nt.name === 'Foo' && bInst instanceof Foo && bInst.a === 5;
}

function cReflectDefault() {
  const rc1 = Reflect.construct(Foo, [42]);
  return (
    rc1.nt === Foo &&
    rc1.a === 42 &&
    rc1 instanceof Foo &&
    Object.getPrototypeOf(rc1) === Foo.prototype &&
    rc1.constructor === Foo
  );
}

function cReflectCustomNT() {
  function Other() {
    Other.calls = (Other.calls || 0) + 1;
  }
  Other.calls = 0;
  const rc2 = Reflect.construct(Foo, [43], Other);
  return (
    rc2.a === 43 &&
    rc2.nt === Other &&
    Object.getPrototypeOf(rc2) === Other.prototype &&
    rc2 instanceof Other === true &&
    rc2 instanceof Foo === false &&
    Other.calls === 0
  );
}

function cTypeErrors() {
  const checks = [
    () => Reflect.construct(() => {}, []),
    () => Reflect.construct(Foo, [], () => {}),
    () => Reflect.construct(Foo, [], {}),
  ];
  for (const fn of checks) {
    let ok = false;
    try {
      fn();
    } catch (e) {
      ok = e instanceof TypeError && e.name === 'TypeError';
    }
    if (!ok) return false;
  }
  return true;
}

const results = [
  ['new_call_nt_is_foo_instance_ok', safe(cNewCall)],
  ['plain_call_nt_undefined_guard_obj', safe(cPlainCall)],
  ['subclass_super_nt_is_sub_not_foo', safe(cSubclassSuper)],
  ['static_kind_newtarget_polymorphism', safe(cStaticKindPoly)],
  ['arrow_lexical_captures_outer_nt', safe(cArrowLexical)],
  ['ctor_return_arrow_nt_is_outer', safe(cReturnedArrowCtor)],
  ['bound_new_unwraps_nt_to_foo', safe(cBoundNew)],
  ['reflect_construct_default_nt_target', safe(cReflectDefault)],
  ['reflect_custom_nt_proto_no_other_body', safe(cReflectCustomNT)],
  ['non_constructor_arg_throws_typeerror', safe(cTypeErrors)],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  if (process.env.DT_DEBUG === '1') {
    for (const [k, v] of results) console.error(`${k}=${v}`);
  }
  process.exit(1);
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
new_call_nt_is_foo_instance_ok=true
plain_call_nt_undefined_guard_obj=true
subclass_super_nt_is_sub_not_foo=true
static_kind_newtarget_polymorphism=true
arrow_lexical_captures_outer_nt=true
ctor_return_arrow_nt_is_outer=true
bound_new_unwraps_nt_to_foo=true
reflect_construct_default_nt_target=true
reflect_custom_nt_proto_no_other_body=true
non_constructor_arg_throws_typeerror=true
```

![new.target 与 Reflect.construct 第三参原型语义 终端实测输出截图](/images/node-new-target-reflect-construct-custom-newtarget-output.png)

basic 前三项把 new.target 在三种基本调用形态下的值钉死。`new_call_nt_is_foo_instance_ok=true` 验证用 new Foo(7) 调用构造函数时，函数体第一行读到的 new.target 严格等于 Foo 本身，赋给实例的属性 a 为 7，实例 instanceof Foo 为 true 且原型精确是 Foo.prototype。`plain_call_nt_undefined_guard_obj=true` 对比了不带 new 的调用：在 ESM 严格模式下直接执行 Foo(7) 时函数内 new.target 精确为 undefined，脚本里的守卫分支随即返回一个固定对象，JSON.stringify 结果精确为 {"withoutNew":true,"ntUndef":true}，且对象上没有写入业务字段 a；更细致的是对 Foo 执行 Foo.call 并显式传一个普通对象作为 thisArg 时，得到的守卫结果依然完全相同——因为 new.target 只追踪是否处于 new 构造调用链，跟 this 被谁指定毫无关系。严格模式下裸调函数里 this 本身就是 undefined，所以这种工厂守卫必须放在给 this 赋值之前，否则会先因为往 undefined 上写属性抛 TypeError。`subclass_super_nt_is_sub_not_foo=true` 验证继承链：定义 Sub 继承 Foo 且构造函数调用 super(11)，new Sub() 执行到 Foo 构造函数体内部时读到的 new.target 严格等于 Sub 而不等于 Foo，实例的 a 为 11，同时 instanceof Sub 与 instanceof Foo 都为 true。这符合语言规范里派生构造器把外部收到的 newTarget 原样转发给 super() 构造调用（OrdinaryConstruct 的第三参）的设计：无论继承链有多深，基类看到的 new.target 永远是最初被 new 的那个最底层子类，这正是基类能实现子类定制行为的基础。

第 4、5 两项展示了利用这一传递机制做多态配置和词法捕获的两种姿势。`static_kind_newtarget_polymorphism=true` 定义基类 Base 的静态字段 kind 为 base-kind，构造函数里执行 this.tag 取值为 new.target.kind，同时提供静态工厂方法返回 new this()；子类 SubK 继承 Base 并把静态 kind 覆盖为 sub-kind。实测直接 new Base() 得到的 tag 是 base-kind，直接 new SubK() 得到的 tag 是 sub-kind；再调用 Base 的静态工厂得到 tag 为 base-kind，调用 SubK 继承来的同一个静态工厂方法得到的 tag 却是 sub-kind（因为静态方法里的 this 动态绑定到了调用它的 SubK，new this() 的构造目标随之变成 SubK，基类构造器里读 new.target.kind 自然拿到子类静态值），且子类实例 instanceof Base 依然为真。`arrow_lexical_captures_outer_nt=true` 则验证了箭头函数对 new.target 的词法作用域规则：在构造函数 WithArrow 里定义箭头函数并存到实例属性上，对象构造完成后无论在实例上直接调用这个箭头，还是把它取出来赋给局部变量后不带任何接收者普通调用，它返回的 new.target 依然精确等于当初构造它的 WithArrow——箭头函数本身不产生新的 new.target 环境记录，而是闭包引用外层构造环境的绑定，与后续怎么调用它无关。反过来看另一个普通函数 plainOuter：它不经过 new 调用时自身的 new.target 是 undefined，函数体内定义的箭头函数词法捕获的就是这个 undefined，因此 plainOuter 的返回值精确等于 undefined。理解「箭头跟随外层普通函数的调用方式」，就能把回调里该用箭头还是普通函数判断得很准。

第 6 到第 8 项分别测试构造器显式返回对象、bind 包装与默认第三参。`ctor_return_arrow_nt_is_outer=true` 用常量 OuterFn 保存一个具名函数表达式 Outer，函数体只返回读取 new.target 的箭头函数；执行 new OuterFn() 时构造器显式返回了函数对象（函数也是对象），JS 的 new 规则优先采用返回对象替代默认实例。对该结果箭头普通调用 f() 返回值精确等于 OuterFn，f 的 name 为空字符串，原型为 Function.prototype。原因仍是词法捕获：Outer 作为构造器执行时内部 new.target 是 Outer（即 OuterFn），箭头在 Outer 体内创建就把这个绑定封存带走。`bound_new_unwraps_nt_to_foo=true` 用 Foo.bind(null) 生成 BoundFoo 后执行 new BoundFoo(5)：函数体跑在 Foo 上，实例 a 为 5、instanceof Foo 为真，而实例记录的 new.target 严格等于原始函数 Foo（其 name 为 Foo）。规范里绑定函数构造内部方法会解包绑定目标，并在 newTarget 恰好等于绑定函数自身时把它替换为解包后的原始函数，因此 Foo 看到的是干净的 Foo。`reflect_construct_default_nt_target=true` 说明省略第三参时 Reflect.construct(Foo, [42]) 的实例 nt 为 Foo、a 为 42、原型是 Foo.prototype、instanceof Foo 与 constructor 指向 Foo 均为真，与 new Foo(42) 等价——规范在省略第三参时把 newTarget 默认设为 target。

最后两项进入本篇核心的「自定义第三参」与构造器校验。`reflect_custom_nt_proto_no_other_body=true` 定义另一个构造函数 Other（函数体只把静态计数器 Other.calls 加一，事先把计数器置为 0），执行 rc2 等于 Reflect.construct(Foo, [43], Other) 后逐项核对六个事实：rc2 的业务字段 a 精确等于 43（说明 Foo 函数体确实执行并初始化了 this）；Foo 内读取并挂在实例上的 nt 严格等于 Other（说明构造期间 new.target 元属性是 Other）；Object.getPrototypeOf(rc2) 严格等于 Other.prototype（说明新实例的内部原型挂的是第三参原型）；因此 rc2 instanceof Other 为 true，同时 rc2 instanceof Foo 为 false（因为原型链上挂的是 Other.prototype 而不是 Foo.prototype）；最后检查 Other.calls 精确为 0，证明 Other 的函数体从头到尾一次都没跑过。把这一结果与默认构造画成四行分工矩阵就一目了然：执行谁的函数体由第一参 target 决定（普通 new 时 target 与 newTarget 都是同一个类）；实例原型取自谁的 prototype 由第三参 newTarget 决定；构造函数内读到的 new.target 也是 newTarget；而参数列表 argsList 只负责传给 target 执行。`non_constructor_arg_throws_typeerror=true` 验证参数合法性校验同样严格：分别让第一参 target 为箭头函数、第三参 newTarget 为箭头函数、第三参 newTarget 为普通空对象 {}，三种写法都在构造前同步抛出异常，捕获到的对象 instanceof TypeError 为 true 且 e.name 精确为 TypeError。箭头函数和普通对象都不满足 IsConstructor 抽象操作要求，所以引擎在创建任何实例、执行任何函数体之前就会拒绝这次调用。

## 常见报错与排查对照

下表整理在 new.target 与 Reflect.construct 使用过程中最容易踩坑的七类现象或 TypeError 报错，给出对应机制解释与修改方案。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 裸调用构造函数往 this 写属性报 TypeError | 严格模式下非 new 调用 this 为 undefined 且 new.target 未提前判断 | 在函数首行判断 new.target 为 undefined 时直接返回工厂实例或抛出清晰提示 |
| 子类 super 后在基类里拿错静态配置 | 代码写死了基类名读静态字段而不是读动态的 new.target | 改用 new.target 上的静态属性或 new.target.prototype 上的原型属性做配置 |
| Reflect.construct 后 instanceof 判断与预期相反 | 误以为执行了 target 函数体实例就该属于 target 原型链 | 实例原型只由第三参 newTarget.prototype 决定；要 instanceof target 需省略第三参或对齐原型 |
| 以为传了第三参 Other 会先跑 Other 构造函数 | 把自定义 newTarget 当成继承链 super 调用，其实它只贡献原型与元属性 | 需要执行其初始化逻辑应在 target 函数体内自行调用或改用正确 target 传入 |
| 箭头函数或 async 函数作构造目标报 TypeError | 箭头与 async 函数没有构造器内部方法，IsConstructor 校验不通过 | 改用普通 function 函数或 class 类作为 target 与 newTarget，绑定函数需目标可构造 |
| Reflect.construct 第二参传 null 报 TypeError | argsList 必须是对象（数组或类数组对象），不能是原始值或 null | 把参数包装成数组字面量或带 length 属性的对象再作为第二参传入 |
| instanceof 检查原型非对象的构造器报 TypeError | 右操作数的 prototype 属性被改成了数字等非对象值，原型遍历失败 | 恢复构造器合法的 prototype 对象；检查实例真实原型用 Object.getPrototypeOf |

## 原型链拼装、非构造器边界与守卫分叉

进阶脚本把实例字段初始化与原型方法来源拆开组合，对比 new Sub 与 Reflect.construct 第三参指向 Sub 的差异，并验证 bind 解包、async 不可构造、argsList 校验与原型回退。

最后通过原型 getter 调用时机、工厂模式在多目标构造下的表现，以及老式 instanceof 守卫与新式 new.target 守卫的对比，说明各机制背后的规范逻辑。

```javascript
function safe(fn) {
  try {
    return fn() === true;
  } catch {
    return false;
  }
}

function Foo(a) {
  this.a = a;
  this.nt = new.target;
}

const BoundFoo = Foo.bind(null);

function Other() {
  Other.calls = (Other.calls || 0) + 1;
}
Other.prototype.tag = 'other-proto';

function isTE(fn) {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof TypeError && e.name === 'TypeError';
  }
}

function cNewSubVsReflectSub() {
  class Sub extends Foo {
    constructor() {
      super(20);
      this.subRan = true;
    }
  }
  const n1 = new Sub();
  const r1 = Reflect.construct(Foo, [21], Sub);
  return (
    n1.subRan === true &&
    r1.subRan === undefined &&
    r1.nt === Sub &&
    r1.a === 21 &&
    Object.getPrototypeOf(r1) === Sub.prototype &&
    r1 instanceof Sub === true &&
    r1 instanceof Foo === true
  );
}

function cMixPrototypeOverride() {
  class BaseC {
    constructor(x) {
      this.x = x;
    }
    greet() {
      return 'base';
    }
  }
  class MixC extends BaseC {
    constructor(x) {
      super(x);
      this.mixCtorRan = true;
    }
    greet() {
      return 'mix:' + this.x;
    }
  }
  const m = Reflect.construct(BaseC, [8], MixC);
  return (
    m.x === 8 &&
    m.greet() === 'mix:8' &&
    m.mixCtorRan === undefined &&
    m instanceof MixC === true &&
    m instanceof BaseC === true
  );
}

function cBoundDefaultVsExplicit() {
  Other.calls = 0;
  const r1 = Reflect.construct(BoundFoo, [5]);
  const r2 = Reflect.construct(BoundFoo, [6], Other);
  return (
    r1.nt === Foo &&
    r1.a === 5 &&
    r1 instanceof Foo &&
    r2.nt === Other &&
    r2.a === 6 &&
    Object.getPrototypeOf(r2) === Other.prototype &&
    r2 instanceof Other === true &&
    Other.calls === 0
  );
}

function cAsyncNeverConstructor() {
  async function AF() {}
  const asyncArrow = async () => {};
  return (
    AF.prototype === undefined &&
    asyncArrow.prototype === undefined &&
    isTE(() => Reflect.construct(AF, [])) &&
    isTE(() => Reflect.construct(Foo, [], AF)) &&
    isTE(() => Reflect.construct(Foo, [], asyncArrow))
  );
}

function cArgsListValidation() {
  const okPrim = isTE(() => Reflect.construct(Foo, null)) && isTE(() => Reflect.construct(Foo, 123));
  const rObj = Reflect.construct(Foo, { 0: 77, length: 1 });
  const rEmpty = Reflect.construct(Foo, []);
  return okPrim && rObj.a === 77 && rObj.nt === Foo && rEmpty.a === undefined && rEmpty.nt === Foo;
}

function cPrimitiveProtoFallback() {
  function WeirdNT() {}
  WeirdNT.prototype = 12345;
  const w = Reflect.construct(Foo, [9], WeirdNT);
  const instThrows = isTE(() => w instanceof WeirdNT);
  return (
    Object.getPrototypeOf(w) === Object.prototype &&
    w.nt === WeirdNT &&
    w.a === 9 &&
    instThrows &&
    (() => {
      try {
        void (w instanceof WeirdNT);
        return false;
      } catch (e) {
        return e instanceof TypeError && e.message.includes('non-object prototype');
      }
    })()
  );
}

function cNewTargetPrototypeFieldPoly() {
  function BaseP() {
    this.protoTag = new.target.prototype.tag;
  }
  function Alt() {}
  Alt.prototype.tag = 'alt-tag';
  const b1 = new BaseP();
  const b2 = Reflect.construct(BaseP, [], Alt);
  return (
    b1.protoTag === undefined &&
    b2.protoTag === 'alt-tag' &&
    b2 instanceof Alt === true &&
    b2 instanceof BaseP === false
  );
}

function cConstructOnlyReadsProtoRef() {
  let getterCalls = 0;
  function ProtoGetterNT() {}
  Object.defineProperty(ProtoGetterNT.prototype, 'dummy', {
    get() {
      getterCalls += 1;
      return 1;
    },
    configurable: true,
  });
  const pg = Reflect.construct(Foo, [3], ProtoGetterNT);
  const beforeRead = getterCalls;
  const val = pg.dummy;
  return beforeRead === 0 && val === 1 && getterCalls === 1 && Object.getPrototypeOf(pg) === ProtoGetterNT.prototype;
}

function cBoxFactoryBothStyles() {
  function Box(v) {
    if (new.target === undefined) return new Box(v);
    this.v = v;
  }
  function OtherBox() {}
  const bx1 = Box(9);
  const bx2 = new Box(9);
  const rc = Reflect.construct(Box, [10], OtherBox);
  return (
    bx1.v === 9 &&
    bx2.v === 9 &&
    bx1 instanceof Box === true &&
    bx2 instanceof Box === true &&
    rc.v === 10 &&
    Object.getPrototypeOf(rc) === OtherBox.prototype &&
    rc instanceof Box === false
  );
}

function cInstanceofGuardDivergence() {
  function OldBox(v) {
    if (!(this instanceof OldBox)) return new OldBox(v);
    this.v = v;
    this.tag = 'old-this';
  }
  function NewBox(v) {
    if (new.target === undefined) return new NewBox(v);
    this.v = v;
    this.tag = 'new-this';
  }
  function Unrelated() {}
  const ro = Reflect.construct(OldBox, [5], Unrelated);
  const rn = Reflect.construct(NewBox, [5], Unrelated);
  return (
    Object.getPrototypeOf(ro) === OldBox.prototype &&
    Object.getPrototypeOf(ro) !== Unrelated.prototype &&
    ro.tag === 'old-this' &&
    Object.getPrototypeOf(rn) === Unrelated.prototype &&
    rn.v === 5 &&
    rn.tag === 'new-this'
  );
}

const results = [
  ['adv_new_sub_vs_reflect_sub_nt_proto', safe(cNewSubVsReflectSub)],
  ['adv_mix_method_override_no_mix_ctor', safe(cMixPrototypeOverride)],
  ['adv_bound_default_vs_custom_nt', safe(cBoundDefaultVsExplicit)],
  ['adv_async_target_and_nt_typeerror', safe(cAsyncNeverConstructor)],
  ['adv_argslist_arraylike_primitive_checks', safe(cArgsListValidation)],
  ['adv_primitive_nt_proto_fallback_err', safe(cPrimitiveProtoFallback)],
  ['adv_newtarget_proto_field_polymorph', safe(cNewTargetPrototypeFieldPoly)],
  ['adv_proto_ref_read_no_getter_during_new', safe(cConstructOnlyReadsProtoRef)],
  ['adv_box_factory_and_reflect_sub_target', safe(cBoxFactoryBothStyles)],
  ['adv_instanceof_guard_vs_newtarget_guard', safe(cInstanceofGuardDivergence)],
];

if (results.length !== 10 || !results.every(([, v]) => v === true)) {
  if (process.env.DT_DEBUG === '1') {
    for (const [k, v] of results) console.error(`${k}=${v}`);
  }
  process.exit(1);
}
for (const [k] of results) {
  console.log(`${k}=true`);
}
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
adv_new_sub_vs_reflect_sub_nt_proto=true
adv_mix_method_override_no_mix_ctor=true
adv_bound_default_vs_custom_nt=true
adv_async_target_and_nt_typeerror=true
adv_argslist_arraylike_primitive_checks=true
adv_primitive_nt_proto_fallback_err=true
adv_newtarget_proto_field_polymorph=true
adv_proto_ref_read_no_getter_during_new=true
adv_box_factory_and_reflect_sub_target=true
adv_instanceof_guard_vs_newtarget_guard=true
```

前两项把「字段由谁初始化」和「方法由谁提供」拆开对比。`adv_new_sub_vs_reflect_sub_nt_proto=true` 先定义 Sub 继承 Foo 并在子类构造器 super 后设置标记 subRan 为 true：普通 new Sub() 得到的对象 subRan 为 true（子类函数体执行了）；但执行 Reflect.construct(Foo, [21], Sub) 得到的 r1 其 subRan 为 undefined——Sub 构造体根本没跑，然而 Foo 写入的 a 为 21，Foo 内读到的 new.target 等于 Sub，原型是 Sub.prototype，且 r1 对 Sub 和 Foo 的 instanceof 双双为 true。关键点在于 instanceof 只看右边 prototype 是否在实例原型链上，不证明构造函数体执行过：Sub.prototype 继承自 Foo.prototype，所以只挂 Sub.prototype 就同时满足两者。`adv_mix_method_override_no_mix_ctor=true` 进一步验证方法派发：BaseC 写字段 x 并提供返回 base 的 greet，子类 MixC 重写 greet 返回 mix 前缀加 this.x 并在自身构造器里写 mixCtorRan 标记。用 Reflect.construct(BaseC, [8], MixC) 得到的 m 字段 x 为 8、mixCtorRan 为 undefined（子类构造器没跑），但 m.greet() 返回精确字符串 mix:8（原型链命中子类重写方法），对 MixC 与 BaseC 的 instanceof 也都为 true。这正是自定义 Error 子类、跨 realm 构造或 polyfill 底层能拼装基类初始化与子类方法视图的原理。

第 3 到第 5 项覆盖 bind 解包边界、async 不可构造性与第二参校验。`adv_bound_default_vs_custom_nt=true` 对照绑定函数 BoundFoo（Foo.bind 生成）省略与提供第三参的差别：省略第三参时实例 nt 等于原始函数 Foo（不是 BoundFoo）、a 为 5 且 instanceof Foo 为真，因为默认 newTarget 取 BoundFoo 本身，绑定构造检测到 newTarget 是自己就把它解包替换成原始目标；显式传第三参 Other 时，实例 nt 等于 Other、原型是 Other.prototype、instanceof Other 为真且 Other.calls 仍为 0，a 来自 Foo 为 6——只有 newTarget 等于绑定函数自身才替换，显式第三参原样保留。`adv_async_target_and_nt_typeerror=true` 验证 async 的 prototype 精确为 undefined（async 箭头同样没有 prototype）；把 async function 放第一参、第三参或把 async 箭头放第三参，三种调用全部抛 TypeError（它们与箭头和普通对象一样不满足 IsConstructor，而普通函数、类及目标可构造的绑定函数满足）。`adv_argslist_arraylike_primitive_checks=true` 单测第二参：传 null 或数字 123 抛 TypeError（必须是对象才能读 length），传下标 0 为 77 且 length 为 1 的普通对象构造出 a 为 77、nt 为 Foo 的实例，传空数组也构造出 a 为 undefined 的实例——第二参接受类数组对象，但与构造器校验是独立门槛。

第 6、7 两项测试非对象原型回退与原型字段多态。`adv_primitive_nt_proto_fallback_err=true` 定义 WeirdNT 后把它的 prototype 改成数字 12345（非对象原始值），执行 Reflect.construct(Foo, [9], WeirdNT) 得到 w 后：w.nt 仍严格等于函数 WeirdNT 本身、字段 a 为 9（new.target 元属性值不受 prototype 属性异常影响），但 Object.getPrototypeOf(w) 返回的是默认 Object.prototype——引擎取 newTarget.prototype 发现不是对象时按规范规则回退到内建 Object.prototype 兜底，而不是把数字塞进原型链。紧接着执行 w instanceof WeirdNT 并没有返回 false，而是抛出 TypeError，且消息包含 non-object prototype 字样（instanceof 在检查右操作数原型时要求 prototype 必须为对象，遇到原始值直接抛错）。`adv_newtarget_proto_field_polymorph=true` 展示基类读子类原型字段的配置法：BaseP 构造体把 this.protoTag 设为 new.target.prototype.tag，直接 new BaseP() 得到的 protoTag 是 undefined（基类原型上没写 tag）；把 Alt.prototype.tag 设为 alt-tag 后执行 Reflect.construct(BaseP, [], Alt)，得到的 b2.protoTag 精确为 alt-tag，且 b2 instanceof Alt 为 true、b2 instanceof BaseP 为 false。这与 basic 读 new.target.kind 静态字段互补：静态配置挂类上，原型配置挂原型上，基类都经 new.target 统一取到子类或第三参对象读取。

最后三项看属性访问时机与工厂守卫分叉。`adv_proto_ref_read_no_getter_during_new=true` 在 ProtoGetterNT.prototype 上用 defineProperty 定义 getter dummy（每读一次计数器加一并返回 1）：Reflect.construct 构造出 pg 后、未读 dummy 前计数器精确为 0——构造只取 prototype 对象引用设为实例原型，不触发原型上的 getter；随后读一次 pg.dummy 返回 1 且计数器变 1。`adv_box_factory_and_reflect_sub_target=true` 验证工厂 Box（new.target 为 undefined 才递归 new）：裸调与带 new 调 .v 都为 9 且 instanceof Box 为真；以 OtherBox 为第三参 construct 时内部读到 new.target 是 OtherBox 不触发递归，直接在 OtherBox.prototype 原型的实例上写入 v 为 10（原型是 OtherBox.prototype、instanceof Box 为 false）。`adv_instanceof_guard_vs_newtarget_guard=true` 对比 OldBox（非实例就返回 new OldBox）与 NewBox（new.target 未定义才递归），分别以无关函数 Unrelated 为第三参 construct：OldBox 得到的 ro 原型竟是 OldBox.prototype 而非 Unrelated.prototype——新 this 挂 Unrelated.prototype 使 instanceof 为假，OldBox 误判裸调并返回内部 new OldBox(5) 的对象覆盖了外部 this（tag 为 old-this）；NewBox 因 new.target 是 Unrelated 直接在当前 this 上初始化，rn 原型精确是 Unrelated.prototype、v 为 5、tag 为 new-this。这就是该用 new.target 而非 instanceof 判断调用方式的直接证据。

## 注意事项与适用边界

- 在 ESM 严格模式下不带 new 调用普通函数时 this 为 undefined，用 new.target === undefined 做守卫必须在访问 this 之前先执行并返回结果，避免先抛 TypeError。
- Reflect.construct 返回实例的 instanceof 结果只由第三参 newTarget.prototype 的原型链决定，与 target 函数体执行过或 newTarget 构造体执行过没有必然对应关系。
- 不要把构造器的 prototype 属性改成原始值：虽然实例原型会回退到 Object.prototype，但随后对该构造器做 instanceof 判断会直接抛出 non-object prototype 的 TypeError。
- 箭头函数、async 函数与普通对象都不满足 IsConstructor，不能作 Reflect.construct 的 target 或 newTarget；第二参 argsList 也不能传 null 或原始数字。

