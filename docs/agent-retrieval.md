# Pellucid 的混合检索与工具恢复评测

本页保留第二阶段的实验记录。面对用户换一种说法的提问，能不能找到更多原文证据？工具出错后，Agent 能不能在原有权限与步数内继续？前一项用公开数据检验，后一项用可复现的工具调用回放检验。[第三阶段](agent-adaptive.md)增加了相邻段落排序、跨轮缓存和真实模型问答对照。

## 从研究到实现

- [长文档混合检索研究](https://arxiv.org/abs/2606.13550)关注切分粒度和检索信号的不确定性。[Pellucid 的候选生成](../apps/hub/document-search.ts)在不超过 256 个已索引页、96,000 个 UTF-16 单元的 PDF 中保留整个检索范围的词频统计。短页完整保留，超过 1,040 个单元的页再切段。大文件仍先走 SQLite 初筛。只为最后选中的片段生成定位锚点。索引缺字时允许回查已解析正文。
- [Bruch 等的融合研究](https://arxiv.org/abs/2210.11934)比较了分数融合与倒数排名融合（RRF）。[排序器](../apps/hub/hybrid-retrieval.ts)用最高词法分归一化词法信号，用前 32 条余弦分数的最低值作背景，将头部语义分数缩放到 0 至 1，两者等权相加。语义分数几乎没有差异时沿用词法结果。下文单独列出 RRF 对照。
- [多语言 E5 技术报告](https://arxiv.org/abs/2402.05672)和[模型说明](https://huggingface.co/intfloat/multilingual-e5-small)给出检索编码方法。实验使用冻结的 384 维小模型，区分 `query: ` 和 `passage: `，最多 512 tokens，排除 padding 后平均池化并做 L2 归一化。没有微调模型。
- [S2G-RAG](https://aclanthology.org/2026.acl-long.1185/)将证据是否充分和缺失哪些信息分开处理。[ToolMisuseBench](https://arxiv.org/abs/2604.01508)关注出错后的恢复。项目借鉴了问题划分和确定性回放方法。[执行循环](../apps/hub/agent-loop.ts)跟踪已完成的调用、所缺的前置搜索、重复证据以及可重试的读取失败。模型选择下一步，[会话层](../apps/hub/agent-session.ts)核对权限、版本与预算。没有复现论文的训练控制器，也没有每轮增加一次规划模型调用。

## 论文证据检索

使用 [QASPER](https://aclanthology.org/2021.naacl-main.365/) 的 [v0.3 数据](https://huggingface.co/datasets/allenai/qasper)。开发集 281 篇论文、1,005 题中有 826 题可评。确定候选策略和融合规则后，在独立的官方测试划分上比较。下表的第一阶段是[上一轮本地实现](agent-evaluation.md)的快照，和本次实验使用相同评测器。它不是已发布版本号。

| 单次检索，前 5 条 | nDCG | Recall | MRR | 至少命中一段 | 找全一组证据 | 多段题找全 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 第一阶段词法 | 0.35063 | 48.48% | 0.33873 | 57.74% | 529 / 1,247 | 18 / 233 |
| 当前默认词法 | 0.36649 | 50.53% | 0.35501 | 60.14% | 552 / 1,247 | 17 / 233 |
| 当前词法 + 本机 E5 | **0.45228** | **59.97%** | **0.44103** | **69.69%** | **667 / 1,247** | **23 / 233** |

**默认策略和可选策略的差距。** 加入 E5 后，找全率从 44.27% 到 53.49%，多找全 115 题。按问题配对、以 405 篇论文为单位做 5,000 次自助重采样（种子 2026），差值的 95% 区间为 +7.12 至 +11.39 个百分点。nDCG@5 的差值为 +0.08578，区间为 [+0.07205, +0.10005]。453 题改善，157 题退步，其余持平。区间描述本语料的抽样变化，不能外推到所有用户。

**仍然困难的任务。** 多段题中，默认策略相对第一阶段少找全 1 题。混合检索也只找全 9.87%。其中 31 题的最小证据集大于 5，单次检索无法找全。下一项值得检验的是按缺失证据追加检索，在固定输入预算下比较多段题找全率、额外工具次数和最终引用正确性。该测试集已查看，后续开发应另留未见数据做最终验证。

### 计分边界

1. 官方测试集共 416 篇、1,451 题。保留 405 篇中的 1,247 题，排除 204 道没有完整可定位文字证据的题，包括无答案、依赖图表和缺少证据。137 道同时存在有答案和无答案标注的题按可定位的文字答案计分。这个筛选无法评估拒答或图表理解。
2. [评测器](../scripts/agent-eval/qasper.mjs)先规范化空白，再按标题、摘要、章节标题和全部正文段落去重建立候选。可评论文共 25,638 个文本单元。每篇论文独立建 SQLite 库，用逻辑页模拟段落并验证返回的引用位置。没有用真实 PDF 版面或 OCR。
3. 599 题有多个可接受的证据集合。每项指标取一个完整参考集合下的最好分数，禁止拼接不同标注的部分证据。同段的多个片段消耗排名位置，只计一次命中。nDCG 衡量排位，Recall 衡量找回的标注比例，找全率要求覆盖至少一整组。结果不等于官方答案或 Evidence F1。
4. [混合回放](../scripts/agent-eval/qasper-hybrid.mjs)调用应用的切段、候选限制、打分与定位代码。用真实模型预计算向量，按论文和精确输入取回，1,247 题均使用了向量。输入与向量文件分别校验摘要。该对照不计在线推理延迟。

## 对照实验

单独测试排序器时，让四种算法在相同的完整候选池上打分。RRF 每路取前 32 名，常数为 60。以下是 nDCG，QASPER 开发集按完整段落评分，与上表的 PDF 切段流程不同。

| 数据 | K | 词法 | E5 | RRF | 等权分数融合 |
| --- | ---: | ---: | ---: | ---: | ---: |
| QASPER 开发集 | 5 | 0.34155 | 0.41252 | **0.42983** | 0.42530 |
| 中文 T2 开发子集 | 10 | 0.88362 | 0.93105 | 0.93378 | **0.94951** |
| 中文 T2 留出子集 | 10 | 0.83819 | 0.88851 | 0.90927 | **0.91999** |
| BEIR SciFact | 10 | 0.65368 | 0.67700 | 0.70376 | **0.70861** |

- [中文 T2Retrieval 固定版本](https://huggingface.co/datasets/mteb/T2Retrieval/tree/921dd3af6e78d1ae7ee0368aa8d7eaee02c8f08e)取自公开 dev 划分。[脚本](../scripts/agent-eval/zh-prepare.mjs)按问题文本哈希排序，先取 256 道开发题，再取 1,024 道与开发集不共用相关文档 ID 的留出题。每个子集用该子集所有正例的并集作共享候选池。留出池有 5,294 篇，Recall@10 从 81.70% 到 89.73%。候选池比全库小，不能对标官方 MTEB 排名。
- [BEIR SciFact](https://github.com/beir-cellar/beir)用全部 5,183 篇摘要和 300 个测试查询。Recall@10 从 77.34% 到 84.16%。此前已在开发中查看过该集合。
- 两组跨资料数字只反映排序器潜力。应用只对当前文档开放可选 E5 重排，尚未对整个用户资料库建立向量索引。

## Agent 工具恢复

[固定轨迹测试](../apps/hub/agent-trajectory.test.ts)覆盖 API 原生工具、无状态 CLI 和保留会话的 CLI。每种接入各回放四种异常，分别是读取临时失败、跨库读取缺少先行搜索、网页读取缺少先行搜索、来源版本已变化。考核恢复后能否继续完成依赖的新读取并使用当前版本证据。第一阶段快照通过 0 / 12，当前通过 12 / 12。轨迹由脚本预设，不能推断真实模型自主选择正确动作的概率。

- 相同参数的临时读取失败，允许模型在剩余预算内再试一次。没有后台隐式重发。权限拒绝、限流及笔记写入不会走这条重试路径。
- 授权仅来自实际搜索结果和当前权限，重新检索后旧授权失效。并行返回按调用 ID 对齐。每轮最多 5 步，最多派发 16 次检索，失败也计入。用尽预算后仍允许复用已缓存结果。
- 内置的 80 页合成资料中，默认检索在 48 道有答案题中有 44 题找全。默认离线命令不发模型请求。[真实模型任务评测](agent-evaluation.md#可选的真实模型评测)需要另行指定本机推理服务。

## 使用范围与耗时

默认运行词法检索。启用混合检索需要自行准备可信的本机 OpenAI 兼容 `POST /v1/embeddings` 服务，支持 E5 输入前缀和批量浮点向量。服务不能将资料转发到外部。将下列两项加入 Hub 进程环境，调整实际端口和模型名，重启 Hub 即可。移除其中一项即关闭。

```dotenv
PELLUCID_E5_MODEL=intfloat/multilingual-e5-small
PELLUCID_E5_PORT=8080
```

- [接入点](../apps/hub/server.ts)只在有当前资料读取权限的 `search_document` 工具调用中使用。检索词和候选片段发送到 `127.0.0.1` 上指定的端口，[客户端](../apps/hub/local-embeddings.ts)不跟随重定向。临时对话、草稿、笔记问答和有排除引用的请求不启用。常规问答的生成模型和联网工具仍使用原来配置的服务。
- 最多 128 个候选时保留整个候选池，更长的候选列表取词法前 48 条。每批 32 条输入，每轮最多 160 条不同输入、4 次向量重排。每次有 2.5 秒时限，服务异常后本轮改用词法排序。取消请求会停止等待。第二阶段缓存仅限当前轮，第三阶段允许同一 PDF 的段落向量跨轮复用。
- 在 QASPER 测试集中，按文件顺序选前 100 篇有文字证据的论文，各取第一道可评题。串行调用真实本机 E5 服务，每题新建缓存，再立即对相同输入重复一次。两轮各 100 题均收到向量。空缓存 p50 分别为 112、114 毫秒，p95 为 230、224 毫秒，最慢约 1.36 秒。相同输入立即重复的 p50 为 0.37、0.34 毫秒。耗时包含本机 HTTP 和向量推理，不含加载模型、文档处理、词法打分或生成回答。真实 Agent 还会对重复工具调用去重。设备、服务实现与批处理方式都会改变耗时。

## 复现

Windows、Node.js 24.13.0。已安装项目依赖后，运行 `corepack pnpm eval:agent` 可检查合成检索、打分器和工具轨迹。该命令不下载公开数据，也不运行 E5。单独复核故障回放可用 `node --test --test-name-pattern="recovery replay" apps/hub/agent-trajectory.test.ts`。

公开数据与权重放在忽略目录 `out/agent-eval/`。可以只运行某一项，对应缩减输入文件列表。QASPER 用 [开发集](https://qasper-dataset.s3.us-west-2.amazonaws.com/qasper-train-dev-v0.3.tgz)和[测试集](https://qasper-dataset.s3.us-west-2.amazonaws.com/qasper-test-and-evaluator-v0.3.tgz)中的 `qasper-dev-v0.3.json`、`qasper-test-v0.3.json`，放在 `qasper/` 子目录。[SciFact 压缩包](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip)解压后将 `corpus.jsonl`、`queries.jsonl` 和 `qrels/` 放在 `scifact/`。中文数据脚本会校验固定版本文件摘要。

仅复现当前默认检索时不需要 Python。传入 `--root` 可在另一份有项目依赖的检出目录上运行同一个评测器。早期未发布快照没有单独的 Git 标签，日常可复现对照为同一份代码的词法与混合检索。

```powershell
node scripts/agent-eval/qasper.mjs --qasper out/agent-eval/qasper/qasper-test-v0.3.json --details > out/agent-eval/default-test.json
```

向量实验用 Python 3.12、PyTorch 2.8.0、Transformers 4.57.6、NumPy、safetensors。中文语料转换另需 pyarrow。用 Hugging Face CLI 下载[固定权重版本](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3)。编码脚本只读本地文件。实测设备为 RTX 4060 Laptop，CUDA FP16，CPU 或不同推理后端可能影响临界排序。

```powershell
node scripts/agent-eval/zh-prepare.mjs --download
hf download intfloat/multilingual-e5-small config.json tokenizer.json tokenizer_config.json special_tokens_map.json model.safetensors --revision 614241f622f53c4eeff9890bdc4f31cfecc418b3 --local-dir out/agent-eval/multilingual-e5-small
node scripts/agent-eval/vectors.mjs qasper zh-dev zh-test scifact pdf-test
python scripts/agent-eval/encode.py out/agent-eval/multilingual-e5-small out/agent-eval/qasper.json out/agent-eval/zh-dev.json out/agent-eval/zh-test.json out/agent-eval/scifact.json out/agent-eval/pdf-test.json
node scripts/agent-eval/hybrid.mjs qasper zh-dev zh-test scifact
node scripts/agent-eval/qasper-hybrid.mjs test
node scripts/agent-eval/compare.mjs out/agent-eval/qasper/test-lexical-base.json out/agent-eval/qasper/test-hybrid-base.json
node scripts/agent-eval/compare.mjs out/agent-eval/zh-test-lexical.json out/agent-eval/zh-test-fusion.json
```

要测实际重排耗时，在已配置两个 E5 环境变量且本机服务已启动的终端运行 `node scripts/agent-eval/latency.mjs`。先核对 `failed` 和 `skipped`，再看延迟。失败后回退的时间不能算作模型成功重排时间。
