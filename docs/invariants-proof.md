# 形式化验证与不变量证明

本文档记录弹幕阅片项目（`danmu-yuepian`）的关键不变量的形式化论证，覆盖 HTTP、媒体流水线、弹幕排布、本地缓存、项目锁安全与前端的核心并发/状态机子系统。

## 1. 验证体系概述

项目采用三层互补验证，全部零 npm 第三方依赖：

1. **演绎证明**：本文第 2 节对 5 个核心算法/安全性质给出前置条件、后置条件与数学证明。
2. **零依赖属性测试（PBT）**：21 组 `test/pbt-*.test.js`，用确定性随机生成器检验代数不变量、输入健壮性与往返一致性。
3. **有界 BFS 模型检验**：`test/formal/model-check.test.js` 的 4 个状态机模型，穷举全部可达状态并检查 Safety / Liveness，一旦发现反例自动回溯最短操作路径。
4. **真实反例回归**：`test/formal/counterexamples.test.js` 保留 22 个曾经真实出现过的缺陷（INV-B1~B12、INV-F1~F10），先复现旧缺陷再验证修复后变绿。

验证范围是应用层确定性逻辑；按 README 声明，局域网明文抓包、能接触服务器磁盘的人以及浏览器索引缓存被手动清理不在密码锁的防护承诺内。

## 2. 五大核心定理的演绎证明

### 2.0 记号与推理约定

- $N$：文件字节长度，非负整数；$\mathbb{N}$ 含 0。
- $s,e$：Range 的闭区间起止字节下标；$g$：弹幕气泡垂直间距。
- $B$：波形桶数（默认 220）；$D$：PCM 原始字节流；$\Vert$：字节串拼接。
- $\delta(s,c)$：累加器状态 $s$ 吸收字节块 $c$ 的单步迁移函数。
- $U$：观察者；$S$：服务全状态；$\pi_U(S)$：观察者可见投影。
- 证明策略：对分支做完备划分，对递归/循环找不变量（base + step），对安全性质做归约与反证。

### 定理 1（HTTP Range 边界完备性）

**命题**：设文件长度 $N = \text{stat.size} \in \mathbb{N}$，请求头为 $h$。`lib/api.js` 的 `parseRange(h, N)` 返回 `null`、`{ invalid: true }` 或 `{ start, end }`；对任何有效返回，必有

$$0 \le \text{start} \le \text{end} < N.$$

**证明**：正则 `/^bytes=(\d*)-(\d*)$/` 将所有被接受的输入划分为互斥且完备的 5 种情形：

| 情形 | 前置条件 | 处理与后置条件 |
| --- | --- | --- |
| 1. 语法不匹配 | `match == null`（非 `bytes=`、含多段或非法字符） | 返回 `null`，视为未带 Range，调用方走完整文件 200 响应。 |
| 2. 双空 `bytes=-` | 正则匹配且 `rawStart=''`、`rawEnd=''` | 返回 `null`，不产生区间。 |
| 3. 后缀 `bytes=-k` | `rawStart=''`，`rawEnd=k` 为非空数字串 | 若 `k` 非有限或 `k<=0` 返回 `{invalid}`；否则 `s=max(0,N-k)`、`e=N-1`。若 $N=0$，则 $s=0>e=-1$ 或 $s\ge N$，落入无效分支；若 $N>0$，显然 $0\le s\le N-1=e<N$。 |
| 4. 开放前缀 `bytes=a-` | `rawStart=a` 非空，`rawEnd=''` | `s=a`、`e=N-1`。正则保证 $a\ge0$；若 $N=0$ 或 $a$ 溢出为 Infinity，则被有限性或 $s\ge N$ 校验拒绝；否则 $0\le s\le e<N$。 |
| 5. 闭区间 `bytes=a-b` | `rawStart=a`、`rawEnd=b` 均非空 | `s=a`、`e=min(b,N-1)`。若 $N=0$，$e=-1$ 触发非法；若通过 `finite/start<=end/start<N` 检查，则 $s\ge0$ 且 $s\le e\le N-1$。 |

五类情形覆盖正则接受与拒绝的全部输入；所有 `invalid` 分支均在构造下载流之前拦截并在 `streamVideo` 中返回 416（`Content-Range: bytes */N`）。因此任何进入 `fs.createReadStream(file,{start,end})` 的区间都满足 $0\le s\le e<N$，不会越界读取或产生负数长度。∎

### 定理 2（PCM 流式峰值幺半群同态 / 分块边界无关性）

**命题**：固定 `expectedSamples` 与 `barCount=B`，对任意字节流 $D$ 与任意分块 $D=c_1\Vert c_2$，`createPeaksAccumulator` 满足

$$\delta(s_0, c_1\Vert c_2)=\delta(\delta(s_0,c_1),c_2),$$

且 `finish()` 的输出只依赖最终累加器状态，与分块边界完全无关。

**证明**：累加器状态可写为 $s=(r,t,P,Q,C)$，其中：

- $r$ 为长度 $<4$ 的未对齐余字节；$t$ 为已消耗的全局样本号；
- $B$ 个桶分别保存 `barPeak`（最大值）、`barSumSq`（平方和）、`barCount`（计数）。

**引理（单步字节语义）**：`push(c)` 先拼接缓冲区 $b=r\Vert c$，取 $u=\lfloor |b|/4\rfloor$ 个完整 32-bit little-endian float 样本，余下 $|b|\bmod 4$ 字节存入新 $r$。对齐时用 `Float32Array`，非对齐时用 `DataView.getFloat32(..., true)`；两条路径对相同 4 字节均按 little-endian IEEE-754 float32 解码，字节到样本的映射一致。

设 $r$ 长 $q\in\{0,1,2,3\}$，$c_1$ 长 $m$。处理 $c_1$ 后丢弃的是末尾 $(q+m)\bmod4$ 字节；再处理 $c_2$ 时，两次拼接得到的样本序列与一次性拼接 $r\Vert c_1\Vert c_2$ 完全相同：样本总数、每个样本的字节位置以及全局样本号 $t$ 的递增都一致（即使样本为 NaN/Inf，$t$ 仍递增，只是不更新桶）。

每个样本按固定公式计算桶号 $\min(B-1,\lfloor t\cdot B/\text{total}\rfloor)$ 与幅值 $|x|$；对桶的更新是 $(\max,\ +,\ +)$ 三种可交换、可结合的幺半群运算，与处理先后和分块方式无关。最终余字节 $r$ 都是总字节串末尾 $|D|\bmod4$ 字节。故 $\delta$ 满足结合律：

$$\delta(\delta(s,c_1),c_2)=(r\Vert c_1\Vert c_2\text{ 的最终余数},t+n,\ P\oplus P',\ Q+Q',\ C+C')=\delta(s,c_1\Vert c_2).$$

对任意分块序列 $c_1,\dots,c_k$ 归纳即得所有划分结果一致。`finish()` 是 $(P,Q,C)$ 的纯函数（仅含逐桶算术与最大值归一化），因此输出与分块边界无关；额外内存仅 $O(B)$。∎

### 定理 3（弹幕无重叠布局归纳证明）

**命题**：对 `public/js/danmaku.js` 的 `computeDanmakuLayout`，设排序后条目为 $0,\dots,n-1$，$h_i=\max(0,\text{Number}(\text{height}_i)\|0)$，间距 $g=\text{gap}\ ??\ \text{laneGap}\ge0$，$\text{ideal}_i=\text{laneTop}+\text{lane}_i\cdot\text{laneHeight}_i$。若返回的顶部坐标为 $\text{top}_i$，则

$$\forall i\ge1:\quad \text{top}_i\ge \text{top}_{i-1}+h_{i-1}+g \quad\land\quad \forall i\ge0:\ \text{top}_i\ge \text{ideal}_i.$$

**证明**：算法维护循环不变量 `bottom`$= \text{top}_{i-1}+h_{i-1}=\text{bottom}_i$，初始为 $-\infty$。对 $i$ 归纳：

- 基础 $i=0$：$\text{top}_0=\max(\text{ideal}_0,-\infty+g)=\text{ideal}_0\ge\text{ideal}_0$。
- 归纳步：假设第 $i-1$ 步后 `bottom` 为 $b_{i-1}=\text{top}_{i-1}+h_{i-1}$。第 $i$ 步取 $\text{top}_i=\max(\text{ideal}_i,b_{i-1}+g)$，故同时有 $\text{top}_i\ge\text{ideal}_i$ 与 $\text{top}_i\ge\text{top}_{i-1}+h_{i-1}+g$。

因为 $h_i\ge0$ 且 $g\ge0$，任意相邻条目满足前一气泡底边不超过后一气泡顶边减 $g$，区间零重叠；新 `bottom` 仍为 $\text{top}_i+h_i$，归纳继续。入参数组通过 `[...entries]` 排序复制，不被修改。∎

### 定理 4（2GB LRU 本地缓存硬上限循环不变量）

**命题**：对修复后的 `public/js/video-cache.js`，设 `MAX = 2 GiB`，`metaIndex` 中所有已提交完整条目的尺寸和为 $U=\sum_{e\in\text{complete}} e.\text{size}$，`protectedSet` 为本次写入的受保护集合。在 `commitRecord` 与 `ensureSpace` 的全部路径上恒有

$$U \le \text{MAX},$$

且 `ensureSpace` / `evictOldest` 不会淘汰 `protectedSet` 中的条目。

**证明**：`ensureSpace(needed, P)` 的循环条件为 $U+\text{needed}>\text{MAX}$。每轮调用 `evictOldest(P)`：若返回 false 立即结束；若返回受害者 $v$，按实现 $v.\text{id}\notin P$，删除后 $U'=U-v.\text{size}\le U$ 且条目数严格减 1，故循环必有限终止。返回 true 时必有 $U+\text{needed}\le\text{MAX}$；返回 false 时 $U+\text{needed}>\text{MAX}$。

`commitRecord` 在 `withCommitLock` 串行化下先调用 `ensureSpace(record.size, protect)`：若返回 false，函数直接返回 false 且不写 `metaIndex`（调用方随后仅 `cleanup`，只会减少占用）；若返回 true，写入数据库后再执行 `metaIndex.set`，新占用至多 $U+\text{record.size}\le\text{MAX}$（同 id 替换时还要减去旧尺寸，更小）。`cacheVideo` / `seedFromFile` 在开始前拒绝 `size > MAX`，并在流式读取中再次用 `ensureSpace` 守卫；失败路径 `abort + cleanup` 不提交完整记录。其余操作中 `remove`、`clearAll` 只减少 $U$；`touchLastUsed`、`getStats` 不改变尺寸；未完成记录 `complete:false,size:0` 不计入配额。因此循环不变量在初始空缓存成立，并在所有迁移后保持；若受保护条目已占满缓存，`ensureSpace` 找不到可淘汰对象而返回 false，提交被拒绝，从而避免 INV-F1 的 2GB 超限。∎

### 定理 5（项目锁密码指纹非干扰安全性）

**定义**：完整服务状态 $S$ 包含项目列表、视频/弹幕/标注/私有总结、锁记录、限速桶与 SSE 连接。对未解锁观察者 $U$，可见状态投影 $\pi_U(S)$ 包含：锁项目卡片公开字段（名称、`hasPassword`、`locked`、`hint`、封面策略等）、$U$ 自身获准访问的公开视频及其内容、当前 Cookie 对应的锁/解锁标志、实际推送给 $U$ 的 SSE 帧；**不包含**锁项目的双栏总结正文、未授权视频元数据/内容/评论/标注、在线审片人名单与项目内部私有状态。封面策略（锁卡片仍展示从视频截取的封面、`coverVideoId`/`hasCover`）是明确声明的公开降级通道，已包含在 $\pi_U$ 中。

**命题**：在 INV-B1（Cookie 带密码指纹）、INV-B2（SSE 事件携带 `projectId` 并按 `canSee` 过滤）、INV-B3（限速桶防清空）与 INV-B6（`allowVideo` 对不存在视频返回 404）落地后，任取两个仅在被锁项目私有内容上不同的状态 $S,S'$，未解锁观察者满足 $\pi_U(S)=\pi_U(S')$。

**证明**（按接口诱导）：

1. **通行证与指纹（INV-B1）**：`lib/lock.js` 的 `unlocked(req)` 先校验 Cookie 的 HMAC 签名，再逐项目检查 `passFp(rec.password)` 是否与票内指纹一致，并检查过期时间。改密使 `rec.password` 改变，从而旧指纹票被丢弃；伪造或旧票无法取得项目票。`patchProject` 的响应、`withLock` 在 `locked` 时把 `summary/summaryPitfalls/summaryTips/summaryUpdatedAt/summaryUpdatedBy` 置空；`getVideos` 过滤 `hasPassword && !ticket.has(projectId)` 的视频；`allowProject/allowVideo` 对无票请求返回 403。
2. **SSE 过滤（INV-B2）**：`eventsRoute` 先校验视频存在与 `allowVideo`，再把 `canSeeFactory(req)`（基于连接时票快照）注入 `hub.handle`。`hub.visible(client,data)` 对任何 `data.projectId` 且 `!client.canSee(projectId)` 的帧返回 false；`presence`、`video:updated`、`comment:new` 等广播均带 `projectId`。因此锁项目内操作不会向未解锁连接投递帧。
3. **限速桶（INV-B3）**：`fails` 映射在达到 2000 项时调用 `pruneFails`，优先删除 `until <= now` 的过期项，否则仅淘汰一条最老记录，绝不清空整个映射。攻击者用大量伪造 `projectId` 每项计数少于 `FREE_TRIES` 时 `until=0` 属于过期项，只会淘汰这些填充项；正处在冷却期（`until>now`）的真实项目记录保留，`throttle` 仍返回 blocked，无法靠刷键绕过 429 或重置剩余次数。
4. **404 完备化（INV-B6）**：`allowVideo` 对 `!video` 立即发送 404 并返回 false，`eventsRoute` 在调用 `hub.handle` 前即返回，不会把缺失视频注册成悬挂 SSE 连接；锁项目未授权视频返回 403。两条拒绝路径都不执行后续写操作，也不泄露私有字段。

并行/分支缓存键 `responseKey` 将当前票集合纳入 key，避免不同权限的响应混用；`patchVideo`/`patchProject` 等写接口在修改前统一经过 `allowProject/allowVideo`。综上，锁项目内部对总结、视频、弹幕/标注及 presence 的变更均不改变 $\pi_U(S)$，即未解锁观察者无法在应用层区分两种私有状态。∎

## 3. 22 个历史代码真实反例总表

| 编号 | 不变量 | 旧代码反例定位 | 修复机制 | 对应验证测试 |
| --- | --- | --- | --- | --- |
| INV-B1 | 改密即吊销旧通行证 | `lib/lock.js` 票只校过期，不校密码 | 票内加入密码 SHA-256 指纹并校验，改密后旧 Cookie 失效 | `counterexamples.test.js` INV-B1 / `pbt-lock-events` PBT-05 |
| INV-B2 | 锁项目事件不泄漏 | `lib/events.js` 广播无 `projectId` 可见性判断 | `visible()` 按连接票的 `canSee(projectId)` 过滤；SSE 连接先过 `allowVideo` | `counterexamples.test.js` INV-B2 |
| INV-B3 | 限速冷却不可被洪水清空 | `lib/lock.js` 失败桶无界/被整体清理 | 上限 2000，优先淘汰过期填充键，保留活跃冷却 | `counterexamples.test.js` INV-B3 / PBT-06 |
| INV-B4 | 视频改名同步 SSE | `lib/api.js` `patchVideo` 仅在项目变更时广播 | 标题变化同样广播 `video:updated` | `counterexamples.test.js` INV-B4 |
| INV-B5 | 标注列表按时间升序 | `lib/store.js` `listAnnotations` 直接插入序 | 返回前按 `start` 升序排序 | `counterexamples.test.js` INV-B5 |
| INV-B6 | 缺失视频 SSE 立即 404 | `lib/api.js` `eventsRoute` 把 `null` 视频传给 hub 挂起 | `allowVideo` 对不存在视频立即 404，路由提前返回 | `counterexamples.test.js` INV-B6 |
| INV-B7 | 标注区间不越出视频时长 | `lib/api.js` `validateAnnotationRange` 只查跨度 | 以 `duration + 0.5` 为上限并拒绝 `end > limit` | `counterexamples.test.js` INV-B7 / PBT-19 |
| INV-B8 | 定稿总结类型错误不清空旧值 | `lib/api.js` `patchProject` 校验前清洗/局部覆盖 | 先做类型与门槛校验再原子写，非法请求 400 且字段原样保留 | `counterexamples.test.js` INV-B8 / PBT-02 |
| INV-B9 | store 插入不可覆盖服务端字段 | `lib/store.js` 展开调用方对象覆盖 `id`/`done` | 服务端生成 `id`、强制 `done=false`，仅白名单拷贝输入 | `counterexamples.test.js` INV-B9 |
| INV-B10 | 坏 SSE socket 不影响其他人 | `lib/events.js` `res.write` 异常打断广播循环 | 每客户端 `try/catch`，失败移除该连接后继续广播 | `counterexamples.test.js` INV-B10 |
| INV-B11 | 删片后 worker 不再写产物 | `lib/media.js` 异步提取返回后未复核视频存在/取消 | 写每个产物前复核 `canWrite`，`cancel` 杀进程并清理 | `counterexamples.test.js` INV-B11 |
| INV-B12 | 瞬时写盘失败不丢脏状态 | `lib/store.js` `flush` 失败后丢脏标记 | 保留 dirty 并定时重试，原子写失败时回退直写 | `counterexamples.test.js` INV-B12 / PBT-01 |
| INV-F1 | 本地缓存硬上限 2GB | `public/js/video-cache.js` 受保护项占满仍可提交超额记录 | `commitRecord` 在锁内先 `ensureSpace`，失败返回 false 并清理 | `counterexamples.test.js` INV-F1 / `pbt-frontend` PBT-11 |
| INV-F2 | LRU 淘汰序与保护集合 | `public/js/video-cache.js` 淘汰选择未严格按 `lastUsedAt` | 选最小 `lastUsedAt` 且跳过 `protectedSet`，读取时更新使用时间 | `pbt-frontend.test.js` PBT-11 |
| INV-F3 | Esc 只关最上层弹窗 | 旧全局键盘处理一次关闭多个 `.modal` | `public/js/dialogs.js` 单一状态栈，`closeTop()` + `stopPropagation()` | `model-check.test.js` Model D / `dialogs.js` |
| INV-F4 | 弹窗开合通知一致 | 弹窗开关未统一通知外部或重复触发 | `begin()` 空栈打开时 `onOpenChange(true)`；仅栈清空时 `onOpenChange(false)` | `model-check.test.js` Model D / `dialogs.js` |
| INV-F5 | 切视频清 Blob 与画笔 | `public/app.js` 切片遗留旧 Blob/笔迹或异步回写 | `leaveVideo` 先清理 Blob/画笔/定时器，再递增 epoch 进新视频 | `model-check.test.js` Model D |
| INV-F6 | 热切回调按 epoch 隔离 | `public/app.js` 旧缓存回调覆盖新视频 src | 记录 `hotSwapEpoch`/epoch，回调必须二者一致才换源，否则丢弃并释放 | `model-check.test.js` Model D |
| INV-F7 | 弹幕排布零重叠 | `public/js/danmaku.js` 只按车道顶定位忽略气泡高度 | `computeDanmakuLayout` 用累计 `bottom+gap` 下推，高度非负清洗 | `pbt-frontend.test.js` PBT-12 / 定理 3 |
| INV-F8 | 画框不越界且宽高比守恒 | `public/js/dom.js` `computeFit` 整数取整/对比堆叠失真 | 约束在舞台内、按分屏/上下堆叠计算并控制比例误差 <1px | `pbt-frontend.test.js` PBT-18 |
| INV-F9 | 署名配色与格式化健壮 | `public/js/format.js` 配色随加载顺序变、极端值出 NaN | 名册映射保证同名同色/置换不变；格式化对非法值给安全输出 | `pbt-frontend.test.js` PBT-15 |
| INV-F10 | 打印隔离、安全区与无模糊 | `public/styles.css` 打印后 max-width 覆盖、窄屏丢 safe-area，`skin-film.css` 弹幕毛玻璃 | 打印媒体隔离、窄屏保留 `env(safe-area-inset-top)`、移除 `.dm` `backdrop-filter` | `counterexamples.test.js` INV-F10 / PBT-20 |

## 4. 4 个有界状态空间模型检验说明

`test/formal/model-check.test.js` 实现通用 `bfsCheck({ initial, encode, transitions, invariants, liveness, accepting, maxStates=50000 })`：

- 从 `initial` 做完整 BFS，`visited` 记录规范编码状态，统计 `states`（可达状态数）与 `edges`（探索迁移边数）；
- 每个可达状态检查全部安全不变量 `invariants` 与逐态活性规则 `liveness`；`accepting` 验证至少一个目标状态可达；
- 反例错误包含不变量名、反例状态以及从初始状态到反例的最短操作路径；超过 `maxStates` 直接抛「截断」错误，不允许静默截断；
- 4 个模型全部完整穷举、0 反例，状态上限均低于 50000 且总耗时 <1 秒。

| 模型 | 状态空间（上限） | 迁移 | 不变量 | 活性目标 |
| --- | --- | --- | --- | --- |
| Model A 锁与密码代次 | `lock(3) × owner(2) × tickets(3²) × sec(2) × presence(2) = 216` | 上锁 gen1、改密 gen2 签新票、取消密码、两名观察者解锁、视频进出、改私有总结、推送 presence | `Revocation`、`NonInterference` | 可达 gen2 + 视频在项目 + 私有总结/presence 变化后的状态 |
| Model B 定稿与总结门槛 | `pExists(2) × v1(3) × v2(3) × finalId(3) × pitfalls(4) × tips(4) = 864` | 上传/移出/删视频、编辑双栏（`/free` 豁免）、受门槛与归属校验定稿、取消定稿、删项目退未分类 | `ReferentialIntegrity`、`SummaryGate`、`DeletePreservesVideos` | 可达已定稿在项目内的版本 |
| Model C 媒体并发取消 | `videoExists(2) × job(4) × imgOnDisk(2) × metaOnDisk(2) = 32` | 入队、开始、并发删片取消并清盘、复核后写图、仅在有图且有效时写元数据、结束 | `NoOrphanAfterDelete`、`AtomicMetaImpliesImage` | 可达完整产物（图+元数据）状态 |
| Model D 导航/热切/Esc | `vid(3) × epoch(4) × blobOwner(3) × hotSwapEpoch(5) × drawing(2) × strokes(2) × 有序弹窗栈(16) = 11520` | 切视频（清 Blob/画笔、epoch+1）、发起热切、回调校验 epoch、进/退画笔、落墨、打开弹窗、Esc 单层出栈 | `NoDanglingBlob`、`StaleHotSwapIgnored`、`EscSinglePopPreservesStrokes` | 可达当前视频已热切且带笔迹状态 |

**复现命令**：

```bash
npm test                                    # 运行全部 PBT、反例回归与模型检验
node --test test/formal/model-check.test.js # 只运行 4 个模型
npm run check                               # 语法检查全部源码
```

模型检验与定理 1~5 相互印证：定理给出对所有输入的符号论证，PBT 在随机输入上寻找边界反例，模型检验穷举有限状态机的所有交错，真实反例回归锁定历史缺陷不再复现。

补充说明：

- Safety（安全性）不变量回答“坏状态是否可达”，每个可达状态都必须满足；
- Liveness（活性）通过逐态规则与 `accepting` 可达性共同检查，确认关键成功路径确实能走到；
- 模型 D 的弹窗栈使用有序去重序列（`lock`/`help`/`report` 的全部排列共 16 种），因此能精确表达“最顶层”与单次 Esc 只弹出一层；
- 四个模型的状态空间上界分别为 216、864、32、11520，均远低于默认 `maxStates=50000`，BFS 会完整闭包穷举而不会截断。
