# dsh-session-eval

[English](README.md) | 中文

[![npm](https://img.shields.io/npm/v/dsh-session-eval)](https://www.npmjs.com/package/dsh-session-eval)
[![npm downloads](https://img.shields.io/npm/dw/dsh-session-eval)](https://www.npmjs.com/package/dsh-session-eval)
[![tests](https://github.com/kittimzhe/dsh-session-eval/actions/workflows/test.yml/badge.svg)](https://github.com/kittimzhe/dsh-session-eval/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**DeepSeek Harness 会话的回溯式评测**：对已经发生的会话做确定性等级评定，跨会话回归对比，回答"换了插件 / prompt / 模型之后，我的 agent 是变好了还是变差了？"

不需要编写基准测试集，没有 LLM 裁判，不需要跑新任务。所有等级 = 持久化会话日志上的固定公开阈值——完全可复现。

## 安装

**环境要求**：Node.js 20 或 22 · 挂载了 `commands` 与 `sessionQuery` 服务的 DeepSeek Harness profile（官方 `web` / `agent` profile 均满足）。

```bash
dsh plugin --profile web add dsh-session-eval
```

或从 GitHub：

```bash
dsh plugin --profile web add github:kittimzhe/dsh-session-eval
```

bundle 覆盖层会挂上 `/eval`、`/eval-diff`、`/eval-history`、`/eval-baseline`。若你维护自己的 `cordis.patch.yml`，请保留这一行：

```yaml
- insert:
    - id: session-eval
      name: 'dsh-session-eval'
```

## 试一次

在 DeepSeek Harness 里：

```text
/eval
```

```text
Session eval — a1b2c3d4… (dsh-session-eval v0.6.0)
Overall: A
  Reliability    A    2/87 tool results errored (2.3%)
  Re-ask         A    1 re-ask signal(s) over 23 turns (0.4/10 turns)
  Tool load      B    3.8 tool calls per turn
  Evidence order A    1/18 turns answered before evidence (5.6%)
Notes:
  • Wall time 41.2 min over 23 turns.
```

## 会话工具链的评测层

> 用上这套工具链了？给旗舰 [`dsh-session-export`](https://github.com/kittimzhe/dsh-session-export) 点个 ⭐，能让更多 DSH 用户发现它。

| 插件 | 层 | 回答的问题 |
|---|---|---|
| [`dsh-session-export`](https://www.npmjs.com/package/dsh-session-export) | 证据层 | "这个会话到底发生了什么？" |
| [`dsh-session-recall`](https://www.npmjs.com/package/dsh-session-recall) | 记忆层 | "我以前做过什么，在哪？" |
| **`dsh-session-eval`** | **评测层** | **"刚才的会话好不好？趋势在变好吗？"** |

三者都通过同一个可信的 `ctx.sessionQuery` 缝读取，JSONL / SQLite 等任何持久化后端均可使用。

### 证据联动闭环（#8）

`/eval --report` 直接从 `dsh-session-export` 已写出的产物评分——不用抄会话 id，会话从存储中删除后依然可评：

```
recall "resume template font"
→ session session-ca62e005-… · report /proj/dsh-transcripts/bundle-ca62e005-20261104-120000.zip

/eval --report /proj/dsh-transcripts/bundle-ca62e005-20261104-120000.zip
```

接受 bundle ZIP（内嵌 `archive.zip` 原始 JSONL）与裸 `/archive` ZIP。里面的 JSONL 就是权威事件日志——与 `readSession` 返回的是同一份字节——所以 `--report` 与 `/eval --id` **评分完全一致**（用真实 `dsh-session-export` 写入器做过往返测试）。`--id` 与 `--report` 互斥。

## 基线与格式护栏

`/eval-baseline` 把等级卡按工作区固化下来，供之后的会话对照：

```
/eval-baseline set            # 评当前会话，存为基线
/eval-baseline compare        # 评当前会话，与最新基线做噪声带对比
/eval-baseline list 10        # 倒序列出已存记录（默认 5 条）
/eval-baseline clear          # 删除存储（报告删除了多少条记录）
```

`set` 与 `compare` 接受 `--id <会话ID>`，默认评当前会话——与 `/eval` 的默认语义一致。记录存在 `<会话cwd>/.dsh-evals/baseline.jsonl`，一行一条 JSON，只追加。每条记录携带时间戳、会话 id、完整指标、完整等级卡、生成器版本（`dsh-session-eval v…`）、会话格式版本，以及写入时生效的等级阈值指纹（对版本 + 阈值做 sha256，截 16 位十六进制——因此 `gradeBands` 配置变更对 `compare` 可见）。存储读取是防御式的：无法解析的行跳过并计数，绝不整体报错。

`compare` 复用 `/eval-diff` 的噪声带对比逻辑——±2pp 的错误率抖动会判为 `flat` 而非回归；每个维度给出判定与相对基线的带符号差值（Reliability 用百分点，其余用指标原单位）。

三道护栏让数字保持诚实：

- **版本戳**：`/eval --json` 与 `--id` 输出带顶层 `sessionFormatVersion` 字段，从会话 header 读取（拿不到时为 null——包括所有 `--report` 评分，因为归档 JSONL 没有 header）。
- **零投影警告**：原始日志非空但没有任何事件投影进评测词表时，卡片会明说——*"Projected 0 events from a non-empty log; session format may have drifted from what this version understands"*——而不是默默评出全零。
- **跨版本对比警告**：当记录中的生成器版本、阈值指纹或会话格式版本与当前运行不一致时，`/eval-baseline compare` 在给出结论前先打印 *"baseline recorded under …, current …; comparison crosses versions"*——对比照常进行，但你不会误以为这是一次同类同版的对比。

## 互操作与导出

等级可以以三种形态离开终端。`/eval --out <path>` 把单次评级落盘——扩展名决定格式，终端输出不变（仍是文本卡，或 `--json` 时的 JSON）：

| 扩展名 | 文件内容 |
|---|---|
| `.json` | 与 `--json` 完全相同的对象——`generator`、`sessionFormatVersion`、`metrics`、`card` |
| `.md` | 文本等级卡的 fenced Markdown 块，风格与 `/eval-history --out … .md` 一致 |
| `.jsonl` | 一行 baseline-record 同 schema 的记录——稳定的互操作契约，字段见下 |

`.jsonl` 是对外承诺：这一行与 `/eval-baseline set` 追加到 `<cwd>/.dsh-evals/baseline.jsonl` 的记录逐字段同构，导出的行可以并入 store、用同一个读取器读回，任何能读 JSON lines 的工具都能直接解析。

| 字段 | 含义 |
|---|---|
| `at` | 本次评级时刻，ISO-8601 时间戳 |
| `sessionId` | 被评级的会话 |
| `generator` | `dsh-session-eval v<版本>`——记录的写入者 |
| `sessionFormatVersion` | 会话 header 格式版本，拿不到时为 `null`（`--report` 评级恒为 null） |
| `metrics` | 完整的确定性指标对象 |
| `card` | 完整等级卡——Overall、每个维度、notes |
| `bandsFingerprint` | 版本 + 生效等级阈值的 sha256 指纹（16 位十六进制） |
| `source` | `/eval --out` 写的行是 `"out"`，`/eval-baseline set` 写的是 `"set"` |

不支持的扩展名在评级开始前即被拒绝；相对路径基于当前会话工作目录解析；父目录必须已存在；已存在的文件会被覆盖——全部沿用 `/eval-history --out` 一直以来的规则。`--out` 可与 `--id`、`--report`、`--json`、`--attach` 组合。

`/eval --attach` 在磁盘上闭环。评级完成后（当前会话，或 `--id` 指定的会话），定位该会话自己 `<cwd>/dsh-transcripts/` 里最新的 dsh-session-export 产物——`transcript-<id8>-YYYYMMDD-HHMMSS.(md|json|html)` 或 `bundle-<id8>-YYYYMMDD-HHMMSS.zip`，时间戳 slug 最新者胜出——并在其旁边原子地写入伴生文件 `<产物>.grade.json`（临时文件 + rename，读者永远不会看到半张卡）。伴生文件携带 `generator`、`sessionFormatVersion`、`sessionId`、`metrics`、`card`、`bandsFingerprint`、`at`：证据报告与等级卡并排躺在 `dsh-transcripts/` 里。会话从未导出过时，评级照常完成，输出会提示先跑 `/transcript` 而不是报错。`--attach` 可与 `--id`、`--out`、`--json` 组合（JSON 模式以 `attach` 字段回报伴生文件路径）；不能与 `--report` 组合——产物评分没有会话 header 可定位工作区。

`/eval-history --out <path.csv>` 把历史写成 CSV 矩阵——一行一会话、UTF-8、RFC-4180 转义（逗号、引号、换行）、恒有 header 行——电子表格与 `pandas.read_csv` 直接可用：

| 列 | 内容 |
|---|---|
| `sessionId` | 会话 id |
| `at` | 会话创建时间，ISO-8601 UTC（未知时为空） |
| `overall`、`reliability`、`reask`、`toolLoad`、`evidenceOrder` | 档位字母——`A`–`E` 或 `n/a` |
| `toolErrorRate` | 工具错误率，0–1 小数 |
| `correctionRate` | 每 10 个用户轮次的纠正信号数 |
| `toolLoadValue` | 每轮工具调用数（`toolLoad` 的*数值*；裸名已是档位列） |
| `answerBeforeEvidenceRate` | 先答后查轮次占比，0–1 小数 |

`.csv` 路径无论是否 `--json` 都输出矩阵（`--json` 仍只决定终端输出）。`/eval-diff` 刻意不加 `--out`：其结论是拿来当场读的，是否固化另做设计（随时可以复制 `--json` 输出）。

### 在评测工具版图中的位置

| | [deepeval](https://github.com/confident-ai/deepeval) | [promptfoo](https://www.promptfoo.dev/) | [Inspect](https://inspect.aisi.org.uk/) | `dsh-session-eval` |
|---|---|---|---|---|
| 评什么 | 作者编写的测试用例/数据集 | prompt×provider 矩阵（自编用例） | 构造的任务：数据集、agent、scorer | 已经发生的真实会话 |
| 准备成本 | 编写用例、选指标 | 编写 prompt、变量、断言 | 编写 task、solver、scorer、沙箱 | 零——直接读存量日志 |
| 裁判 | 以 LLM-as-judge 为主 | 确定性断言，可选模型评分 | 模型评分与程序化 scorer | 固定阈值，确定性 |
| 擅长 | 上线前对 LLM 应用做单元测试 | 上线前比较 prompt/模型 | 上线前能力与 agent 评测 | 真实工作的回溯式回归追踪 |

一句话：它们跑的是作者构造的用例、在部署之前；本插件回看的是已经跑过的真实会话——零边际成本、零编写、永远可复现。工具互补：基准套件抓你预测到的，这里抓实际发生的。

## 贡献

- **本地开发**：`npm ci && npm run typecheck && npm test && npm run bundle`（Node 20 或 22）。
- **源码入口**：[`src/grade.ts`](src/grade.ts)（阈值与等级卡）、[`src/metrics.ts`](src/metrics.ts)（指标提取）、[`src/trend.ts`](src/trend.ts)（`/eval-history` 趋势逻辑）。源码地图与第一次 PR 建议见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- **当前缺口**：[#1](https://github.com/kittimzhe/dsh-session-eval/issues/1)（阈值可配置）与 [#2](https://github.com/kittimzhe/dsh-session-eval/issues/2)（`/eval-history --since`）已在 v0.3.0 落地——或浏览 [`good first issue` 标签](https://github.com/kittimzhe/dsh-session-eval/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)。
- **规矩**：行为变更必须带测试；文档必须 `README.md` 与 `README.zh.md` 同步改；版本发布由维护者执行。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 与基准式评测（dsh-eval）的区别

| | `dsh-eval`（基准） | `dsh-session-eval`（本插件） |
|---|---|---|
| 评什么 | 预先发起的运行 | 已经发生的会话 |
| 准备 | 编写基准 YAML + 用例 | 零——直接读存量日志 |
| 裁判 | 跨 trial 的指标折叠 | 固定阈值，确定性 |
| 擅长 | 上线前基准 | 真实工作的回归追踪 |

两者互补而非竞争：基准测你*预测到*的场景，回溯评测看*实际发生*的工作。

## 命令

| Command | 效果 |
|---|---|
| `/eval` | 当前会话等级卡 |
| `/eval --id <会话ID>` | 指定会话 |
| `/eval --report <bundle-or-archive.zip>` | 从导出产物评分（会话从存储中删除后依然可评） |
| `/eval --json` | 机器可读指标 + 等级卡，含 `sessionFormatVersion` |
| `/eval --out <path.(json\|md\|jsonl)>` | 评级落盘——JSON 对象 / Markdown 卡 / 一行 jsonl 记录；终端输出不变 |
| `/eval --attach` | 同时在会话最新的 `dsh-transcripts` 产物旁写伴生等级卡 |
| `/eval-diff <前ID> <后ID>` | 回归对比（带噪声带） |
| `/eval-diff … --json` | 机器可读趋势报告 |
| `/eval-history [N]` | 本工作区最近 N 个会话成绩单 + 首末趋势 |
| `/eval-history … --json` | 机器可读历史报告 |
| `/eval-history --since 7d` | 只评窗口内有活动的会话（也支持 `24h`、`30d`） |
| `/eval-history --out report.csv` | 历史矩阵写为 CSV——一行一会话，档位 + 关键指标（见[互操作与导出](#互操作与导出)） |
| `/eval-baseline set [--id <会话ID>]` | 把当前（或指定）会话的等级卡存为本工作区基线 |
| `/eval-baseline compare [--id <会话ID>]` | 当前（或指定）会话与最新基线对比，输出带符号差值 |
| `/eval-baseline list [N]` | 倒序列出最近 N 条基线记录（默认 5） |
| `/eval-baseline clear` | 删除基线存储，报告删除了多少条记录 |

`--since` 按**最新活动时间**过滤，而非创建时间：很久前打开但一小时前还活跃的会话留在窗口内；刚创建但一直沉默的会被排除。`--since 7d` 下趋势对比的是窗口内首末两个会话；窗口为空时打印明确提示而不是崩溃。不加该参数时行为与从前完全一致（最近 N 个）。

使用 `/eval-history --out report.md` 将终端卡片保存为 Markdown，添加 `--json` 则保存 JSON，`.csv` 路径则保存一行一会话的矩阵（列说明见[互操作与导出](#互操作与导出)）。相对路径基于当前会话工作目录（缺失时使用进程工作目录）。父目录必须已存在；写入失败会返回错误，不会创建目录。已存在的输出文件会被覆盖。

`/eval-history` 通过与 `/archive` 相同的 `sessionQuery` 接缝自动找到会话（按当前工作区 `cwd` 过滤），逐个评级，并把首尾两个会话做趋势对比——不用再手动挑 id。已经知道两个关键 id 时用 `/eval-diff`。

典型用法：换插件或 prompt 前后各评十个会话；`Reliability` 持续回归 = 改动伤害了真实工作的早期预警。

## 配置等级阈值

阈值是默认值而非铁律。在插件配置节点下（天然按 profile 区分）加 `gradeBands` 块即可覆盖任意维度——值为 A–D 各档上限、升序：

```yaml
session-eval:
  gradeBands:
    reliability: [4, 8, 15, 30]     # 工具错误率百分比
    reask: [0, 2, 4, 8]             # 每 10 个用户轮次的纠错次数
    toolLoad: [0.1, 0.5, 8, 20]     # 每轮工具调用数：[lowC, lowB, highC, highD]
    evidenceOrder: [10, 30, 50, 70] # 先答后查轮次占比百分比
```

可只覆盖部分维度；未列出的保持文档默认值。未知键、元素个数不对、非数字、负数或非升序，都会在插件加载时以可读错误快速失败——绝不会对着没人选过的阈值评级。

## 维度与阈值（确定性，无裁判）

| 维度 | 指标 | A | B | C | D | E |
|---|---|---|---|---|---|---|
| Reliability | 工具错误率 | ≤5% | ≤10% | ≤20% | ≤35% | >35% |
| Re-ask | 每 10 轮纠正信号¹ | 0 | ≤1 | ≤2 | ≤4 | >4 |
| Tool load | 每轮工具调用 | 0.5–8 | 0.1–0.5 | <0.1 或 8–20 | >20 | — |
| Evidence order | 先答后查轮次占比² | ≤10% | ≤30% | ≤50% | ≤70% | >70% |

¹ 纠正信号 = 连续用户消息中多出的那条（agent 还没回复用户就重问）——"第一次没做对"的行为学代理指标。

² 见 [为什么只看答案不够](#为什么只看答案不够)。

总评 = 最差维度（保守设计）。阈值是 [`src/grade.ts`](src/grade.ts) 中的常量；可配置化在路线图上（见 issue）。

Diff 判定带噪声带（错误率 ±2pp、Re-ask ±0.5、工具负载 ±1、Evidence order ±10pp），微小抖动不会误报回归。

## 为什么只看答案不够

一个会话可以**走错路径却给出正确终答**：模型先开口回答，再去取恰好佐证它的证据。Reliability、Re-ask、Tool load 都是聚合统计——只看工具流量"有多少"，从来看"发生在答案之前还是之后"。轮次数、工具数、错误率、终答完全相同的两个会话，答案是否有据可依仍可能天差地别。

Evidence order 度量的正是这一点，纯确定性：

- *轮次* = 一条用户消息到下一条之间的全部事件。
- *证据轮* = 轮内至少有一条 assistant 消息且至少一条**非错误** tool result——没有工具的轮无法判断，出错的结果证明不了任何事。
- *答案消息* = 该轮可见文本最长的 assistant 消息（平局取较后者，因为终答倾向出现在后面）。"让我查一下"之类的插话天然更短，不会盖住真正的回答。
- 答案消息早于该轮首条非错误 tool result 时，该轮计入"先答后查"——agent 在看证据之前就下了结论。
- adapter 读不懂的 assistant 内容的轮次被排除并记 note，绝不瞎猜。

默认阈值故意宽松（>70% 才 E），因为"先猜后验"有合法场景——用户可能主动要求先给假设再验证。工作流明确禁止时，在配置里收紧 `evidenceOrder`。

这与 [agent-inspect](https://github.com/rajudandigam/agent-inspect) 为 TypeScript agent 提供的插桩式轨迹检查同属一类——包括其 [`broken-agent-debugging` starter](https://github.com/rajudandigam/agent-inspect/tree/main/examples/starters/broken-agent-debugging) 的同答案/错路径 fixture 和类型化步骤顺序关系（[e65e944](https://github.com/rajudandigam/agent-inspect/commit/e65e94452fe784908565144b95c63366bfca96f6)、[d9ab3e9](https://github.com/rajudandigam/agent-inspect/commit/d9ab3e981ba1cbac635924b8f9585469a20ece47)），本维度与之同构。区别在于：**无需插桩**——直接对已存在的会话日志做事后计算，昨天的会话今天就能补评路径纪律。

## 确定性保证

同样的日志进 → 同样的等级出。没有模型在环、没有采样、指标不含时钟依赖（wall time 只报告不评级）。这是 `/eval-diff` 能作为回归信号被信任的原因。

## 开发

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm test            # vitest run
npm run bundle      # tsdown → lib/
```

## 许可

[MIT](LICENSE)

## 社区

- [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md)
