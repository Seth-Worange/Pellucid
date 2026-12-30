# Pellucid 的检索与 Agent 评测（第一阶段）

本页保留第一阶段相对 v0.2.25 的实验记录。后续工作见[第二阶段的混合检索与工具恢复](agent-retrieval.md)、[第三阶段的补充检索、缓存与最终答案](agent-adaptive.md)和[第四阶段的离线检索与回归分析](agent-offline.md)。

长会话的历史选择、旧引用隔离和离线回放见[会话上下文与章节定位](agent-memory.md)。

这份报告把三个问题分开衡量。检索能否找到原文，Agent 拿到证据后会不会重复工作，最终答案是否正确且引用了正确的页面。前两项有离线对照数据，第三项在第一阶段提供可重复运行的本机模型评测入口。

## 设计取舍

短文能放入当前证据预算时，直接提供带位置的原文。长文先定位页、章节和段落，模型可以按需读相邻页或在授权范围内检索其他资料。这样既保留精确引用，又能限制每步输入量。[长上下文与检索的成本对照](https://aclanthology.org/2024.emnlp-industry.66/)和[保留文档结构的检索实验](https://aclanthology.org/2025.emnlp-main.1656/)说明，具体选择应结合任务、可用上下文和召回效果。

| 环节 | 代码和约束 |
| --- | --- |
| 证据选择 | [上下文组装](../apps/hub/ai.ts)按资料类型、选区、页码和预算构造证据。整理笔记时，[对话筛选](../apps/hub/note-dialogue.ts)使用词集重合度和 MMR 式多样性选择。这个策略只用于部分路径。 |
| 检索 | [切段与分词](../apps/hub/evidence-text.ts)保留页码、技术标识符和超长段落的尾部。[SQLite FTS5 的 trigram 限制](https://www.sqlite.org/fts5.html#the_trigram_tokenizer)使双字词无法直接命中全文索引。[PDF 候选生成](../apps/hub/store.ts)对双字词补查，先按词项覆盖数排序，再截取候选页。 |
| 排序 | [候选集内的 BM25 变体](../apps/hub/passage-ranking.ts)按文档频率、词频饱和、长度、词项覆盖和短语匹配打分。长度按 UTF-16 单元计算，参数 k1 = 1.2、b = 0.75。稳定保留前 K 段。同一个函数在不同的候选集上会得到不同的分数。 |
| 执行 | [会话](../apps/hub/agent-session.ts)按本轮权限开放最多 11 个工具。原生工具协议和文本协议共用[进度控制](../apps/hub/agent-loop.ts)。模型负责选择动作，宿主检查权限、预算和返回的证据。 |
| 引用 | 同页不同片段、同网址的搜索摘要与正文分别编号。重复文档片段复用已给出的引用。[跨资料阅读](../apps/hub/agent-library.ts)只允许打开本轮检索到的来源，并核对版本。[合集](../apps/hub/collection-research.ts)隔离历史引用编号。 |

没有增加每轮规划模型调用、向量服务或常驻推理进程。这里优化的是检索和推理时的工具执行，未训练或微调基础模型。

## 检索对照

基线为 `v0.2.25`（`3a51ad3`），实验组为本次修改。Windows、Node.js 24.13.0。两组使用同一套评测脚本与标注。开发中查看过结果，因此按开发对照解读，不能用作独立盲测成绩。

### 公开英文语料

[BEIR SciFact](https://github.com/beir-cellar/beir) 测试集有 300 个查询和 5,183 篇摘要。每题以全部标题和摘要为候选，调用生产分词与排序函数，文档 ID 只用于计分。这个实验隔离排序层，未经过 SQL 初筛、PDF 解析或模型生成。基线是旧版 Pellucid，没有和其他检索系统做横向排名。

| 指标 | v0.2.25 | 本次 | 差值的 95% 区间 |
| --- | ---: | ---: | ---: |
| nDCG@10 | 0.59539 | 0.65368 | [+0.03512, +0.08214] |
| Recall@10 | 72.57% | 77.34% | [+1.44, +8.11] 个百分点 |
| MRR@10 | 0.55969 | 0.62205 | — |
| 找全标注证据的题数 | 213 / 300 | 229 / 300 | [+2.00, +8.67] 个百分点 |

按未取整数据计算，nDCG@10 相对提高约 9.8%，72 题改善、29 题退步、199 题持平。Recall@10 提高 4.78 个百分点。检索分数不衡量模型是否理解了证据。

### 分词与排序的消融实验

| 查询分词 | 排序器 | nDCG@10 | Recall@10 |
| --- | --- | ---: | ---: |
| 旧 | 旧 | 0.59539 | 72.57% |
| 新 | 旧 | 0.63101 | 74.51% |
| 旧 | 新 | 0.64139 | 77.23% |
| 新 | 新 | 0.65368 | 77.34% |

固定旧分词，替换排序器的 nDCG@10 增量为 +0.04600，固定新分词则为 +0.02267。两个配对区间均高于零。固定新排序器后再换分词，增量为 +0.01229，区间 [−0.00622, +0.03093] 包含零。两个单独改动的收益有重叠，不能直接相加，也无法据此认定某个参数单独贡献了全部提升。

### 中英 PDF 页级检索

[合成样例](../scripts/agent-eval/corpus.json)含 80 页、56 题，中英文各 28 题。[临时资料库](../scripts/agent-eval/fixture.mjs)写入已提取页文本，再经过 SQLite、页范围筛选、段落排序与页锚点校验。未测 OCR 或 PDF 文件解析。40 道单页题、8 道多页题参与排序计分，8 道缺少答案的题单独统计。

| 指标 | v0.2.25 | 本次 |
| --- | ---: | ---: |
| nDCG@5 | 0.80936 | 0.85613 |
| MRR@5 | 0.80069 | 0.84549 |
| Recall@5 | 89.58% | 89.58% |
| 至少命中一页 | 44 / 48 | 43 / 48 |
| 找全所有标注页 | 42 / 48 | 43 / 48 |
| 多页题找全 | 6 / 8 | 8 / 8 |
| 换说法提问命中 | 5 / 8 | 4 / 8 |

多页证据覆盖改善，但改写提问退步。nDCG@5 差值区间为 [−0.00874, +0.11353]，包含零。两版都为 8 道缺少答案的题找到了相关候选，返回候选不保证有答案。后续应优先在未参与调试的同义改写、跨语言和无答案问题上比较词法检索与混合检索，同时记录新增的索引体积、延迟和内存。[BEIR 研究](https://arxiv.org/abs/2104.08663)也指出，重排收益需要和计算开销一起比较。

[评分器](../scripts/agent-eval/metrics.mjs)使用二元相关性，按唯一页或文档取前 K，再对有答案的问题等权平均。nDCG 衡量相关结果是否靠前，MRR 取首个命中名次的倒数，Recall 衡量找回的标注证据比例。[比较脚本](../scripts/agent-eval/compare.mjs)检查数据指纹、问题 ID 与 K，对问题成对重采样 5,000 次，种子 2026，取差值的百分位区间。区间只描述当前语料下的问题抽样差异。

## Agent 工具轨迹

[18 项轨迹测试](../apps/hub/agent-trajectory.test.ts)使用固定的模型响应，执行真实的工具调度与序列化。交叠读页脚本依次读取 1–3、2–4、3–5、4–6 页，每页两段。三种方式均保留 24 次命中、12 个独立引用和 5 次模型请求。工具返回的完整段落由 24 段减少至 12 段，重复段落只返回引用。

| 协议 | 旧版累计工具结果字节 | 本次 | 减少 |
| --- | ---: | ---: | ---: |
| 原生工具调用 | 35,730 | 22,553 | 36.9% |
| 无状态文本协议 | 36,126 | 22,949 | 36.5% |
| 保留会话的文本协议 | 14,452 | 7,863 | 45.6% |

仅统计各次请求携带的 UTF-8 工具结果，包括重发历史。不包含系统提示、用户问题和其他消息，不能换算为账单、Token 或实际响应速度降幅。

- 换词重搜同一证据时，先提示核对信息缺口。连续两批只返回已有证据且后一批没有新增引用时收尾。固定脚本中检索由 4 次减少到 3 次，模型请求由 5 次减少到 4 次。
- 换策略读新页、批内有新证据、工具出错或仍需执行授权的笔记追加时，保留继续执行的机会。相同工具和参数、总步数和总检索次数还有独立限制。
- 4 批并发调用，每批 8 次均失败。旧版实际发起 32 次，本次为 16 次。失败占用调度预算，复用缓存不重复消耗。

## 复现

在安装好仓库依赖的 Node.js 24 环境，从项目根目录运行。默认命令只用合成数据，包含检索评测、12 题评分器自检、指标单测和工具轨迹。不会读取个人资料库或联系模型。

```powershell
corepack pnpm eval:agent
```

若本机已安装依赖且 pnpm 提示要重建依赖目录，可用 `corepack pnpm --config.verify-deps-before-run=false run eval:agent`。对照实验需为旧版准备独立目录并安装相同依赖，`--root` 只切换被测代码，评分器与样例始终取当前目录。

```powershell
git worktree add --detach ../Pellucid-v0.2.25 v0.2.25
corepack pnpm --dir ../Pellucid-v0.2.25 install --frozen-lockfile
New-Item -ItemType Directory -Force out/agent-eval
node scripts/agent-eval/run.mjs --root ../Pellucid-v0.2.25 --details > out/agent-eval/pdf-before.json
node scripts/agent-eval/run.mjs --details > out/agent-eval/pdf-after.json
node scripts/agent-eval/compare.mjs out/agent-eval/pdf-before.json out/agent-eval/pdf-after.json
```

公开集需要另行下载 [SciFact 压缩包](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip)，核对 [BEIR 公布的校验值](https://github.com/beir-cellar/beir)后解压至 `out/agent-eval/scifact`。目录应包含 `corpus.jsonl`、`queries.jsonl` 和 `qrels/test.tsv`。

```powershell
node scripts/agent-eval/run.mjs --scifact out/agent-eval/scifact --root ../Pellucid-v0.2.25 --details > out/agent-eval/scifact-before.json
node scripts/agent-eval/run.mjs --scifact out/agent-eval/scifact --details > out/agent-eval/scifact-after.json
node scripts/agent-eval/compare.mjs out/agent-eval/scifact-before.json out/agent-eval/scifact-after.json
```

在公开集上，`--root` 指定排序器所在的版本，`--terms-root` 可单独切换查询分词。分别与原版和完整改动的结果配对比较。

```powershell
node scripts/agent-eval/run.mjs --scifact out/agent-eval/scifact --root ../Pellucid-v0.2.25 --terms-root . --details > out/agent-eval/terms-only.json
node scripts/agent-eval/run.mjs --scifact out/agent-eval/scifact --terms-root ../Pellucid-v0.2.25 --details > out/agent-eval/rank-only.json
node scripts/agent-eval/compare.mjs out/agent-eval/terms-only.json out/agent-eval/scifact-after.json
node scripts/agent-eval/compare.mjs out/agent-eval/rank-only.json out/agent-eval/scifact-after.json
```

复核旧版轨迹时，将本次的 `apps/hub/agent-trajectory.test.ts` 复制到独立的旧版目录相同位置，在该目录运行下列命令。旧实现不满足新断言，比较断言之前输出的诊断行即可。当前版应当全部通过。

```powershell
node --test --test-name-pattern="overlapping page reads|rephrased searches|16-retrieval" apps/hub/agent-trajectory.test.ts
```

## 可选的真实模型评测

参照 [Anthropic 的 Agent 评测方法](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)，将最终结果、重复运行的一致性和工具轨迹分开记录。启动支持流式 Chat Completions 和工具调用的本机服务，将 `MODEL` 替换成实际模型名。脚本只接受本机回环地址。请确认本机服务自身不会转发至收费模型。

```powershell
node scripts/agent-eval/tasks.mjs --endpoint http://127.0.0.1:1234/v1 --model MODEL --repeat 3
```

[任务脚本](../scripts/agent-eval/tasks.mjs)从合成语料选取 7 道单页题、3 道多页题和 2 道无答案题。只开放文档检索和读页。答案必须符合短答案规则，引用页集合必须恰好匹配。无答案题要求明确说明资料未提供答案且不附引用。严格格式可能漏记语义正确的回答，页集合正确也不等于逐句支持。

重复 3 轮共 36 次尝试。分别报告事实命中、引用页匹配、两者同时通过、无答案题拒答、至少通过一次和每轮均通过的题数。错误和超时算失败。另记录文档调用次数、首段可见文字和总耗时的 p50 与 p95。对照时请固定模型版本、量化、服务配置和硬件，保留逐题结果。离线自检和模拟响应只验证评测器行为。
