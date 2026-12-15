# HZense — 产品与系统设计文档

## HZense · Technology Intelligence

**版本：** v2.0 设计稿

**日期：** 2026-09-12

**品牌：** HZense  
**品牌定位：** Technology Intelligence  
**品牌标语：** Sense what matters in technology.  
**官方域名：** `hzense.com`  
**Canonical URL：** `https://hzense.com`  
**文档类型：** 产品设计 / 信息架构 / 系统设计 / 实施规划

---

> 本版采用“信号为核心”的新产品方向，详细页面、数据与后台交互见 [HZense v2 重构设计](SIGNAL_FIRST_REDESIGN.md)，采集／导入／模型／任务／发布的必需技术契约见 [AI 自主 Signal 专项设计](AUTONOMOUS_SIGNAL_PIPELINE.md)。两者以初版专项契约 `b5a0045` 为基线整合；设计采纳、应用改版、数据迁移和生产切换分别交付与验收。第 21 节原 MVP 记录是历史交付，不代表新版能力已完成。

> 2026-09-27 公开页面调整：以下一级导航、雷达、信号、洞察和资源页面以本次约定为准；旧版“当前／历史”分栏与信号页多维筛选描述仅作为先前设计记录。此调整不改变数据发布资格、撤回约束或生产开关。

## 1. 项目定位

HZense 不是传统博客，也不是简单的收藏网站，而是一套面向长期技术研究、信息积累和趋势判断的个人技术情报平台。

核心链路：

> **来源 → 信号与证据 → 人物／组织 → 趋势、热点与专题洞察**

Signal 是唯一的新增情报事实入口。网站持续发现技术事件、连接业界人物与组织，再基于同一组证据呈现趋势和深入洞察；不再把日报、周报作为独立生产链。

## 2. 核心能力

- **Discover** — 发现值得关注的信息与早期信号。
- **Organize** — 结构化 Topic、Technology、Company、People、Institution、Product、Paper、Event 和 Signal。
- **Connect** — 建立实体与知识之间的关系，形成 Technology Intelligence Graph。
- **Understand** — 沉淀自己的技术判断和趋势分析。
- **Track** — 持续跟踪热度、成熟度、竞争格局、研究方向、人才、投资和政策变化。

## 3. 信息生产链

```text
Sources
  ↓
Signals
  ├── People / Organizations → Resources
  ├── Domain Trends / Hot Signals → Home Radar
  └── Topic Analysis → Versioned Topic Insights
```

事实、关系、分析分层保存；专题洞察的生成次数不会反过来增加 Signal 热度。

## 4. 产品与一级导航

- **雷达（首页）** — 从同一组可公开读取的信号观察各领域重点、演进方向与最近信号，不设当前／历史模式切换
- **信号** — 全部可公开读取的事件按发生时间倒序，以卡片平铺；页面不放检索或筛选工具栏
- **洞察** — 各份可公开报告的标题、摘要与关键元信息组成卡片，点击进入独立图文详情页
- **资源** — 通过关系图探索组织、人物和技术领域，沿连线查阅登记关系与公开信号
- **搜索** — 全局工具入口；Ask HZense 是后续能力，不扩充本轮主导航
- **联系** — 打开 [HZense GitHub 代码仓库](https://github.com/hzense/tech-intelligence-hub)
- **管理后台** — 受保护的 AI、来源、调度、专题运行与审计入口

公众打开网站即可阅读雷达首页，不要求登录；只有管理后台需要认证。

### 4.1 品牌与域名基线

HZense 的正式对外主域名为：

```text
hzense.com
```

生产环境统一使用：

```text
https://hzense.com
```

`hzense.com` 作为唯一 Canonical Domain。未来 `www.hzense.com` 应重定向至根域名，预览环境和临时部署地址不得作为搜索引擎 Canonical URL。

正式产品路径规划：

```text
https://hzense.com/             雷达首页
https://hzense.com/signals      信号
https://hzense.com/topics       专题洞察
https://hzense.com/resources    资源
https://hzense.com/search       搜索
https://hzense.com/admin        管理后台（需实现与认证）
```

现有站点已使用正式域名；上面的新版页面职责及 `/admin` 部分仍是目标设计。旧 `/daily`、`/weekly` 及详情已移除；洞察详情按其自身发布规则处理，`/radar` 可重定向至 `/`。

## 5. Home

首页主体使用中心辐射的技术热点词云：最热词固定在画布中心，其他词按热度从中心向四周分散，字号反映所选时段内的独立事件数；颜色、文字和箭头共同表达活跃度变化。词语来自真实 Taxonomy 领域分类，优先呈现具体分类。词云保留分类原名，不添加“（其他）”后缀；只统计尚未细分信号的父分类，在点击后的详情中说明数量不包含子分类。布局测量实际字形后避让碰撞，屏幕宽度变化时重新排布，不用卡片网格或行列列表替代词云。桌面默认呈现前 30 个热点，720px 及以下默认前 12 个，均可展开全部；手机优先让核心热点出现在首屏。

首页初始只展示词云和时间范围等必要控件，不预选热点、不常驻侧栏。点击热点后打开详情弹窗；关闭按钮、Esc 或点击遮罩可返回词云，焦点回到原词。详情包括技术趋势研判、活动曲线、组织、人物资料与相关信号。研判必须说明证据及推导边界，不把数量变化直接写成“技术突破”“路线转移”等内容结论。

时间范围默认近 30 天，可切换近 7／90／180／365 天、全部时间或自定义日期（UTC，含首尾日，今天截至加载时刻）。滚动及自定义范围与上一等长时段比较，全部时间不作上期对比；低样本、零基数和无可比数据分别说明。词云只显示所选时段内至少有一条信号的词条；即使上一时段有记录，本期归零的词条也隐藏。全部时间按累计独立事件数相对于最高词条分为蓝、紫、玫红、橙棕四档，同数量同色；图例随之显示事件数分档。首页只向浏览器发送时间范围、计数和词语。切换时间范围或打开热点时，服务器以首次加载的 UTC 截止时间重新核对当前公开记录。相关事件每次加载 8 条，分页途中发生撤回或修订时，详情重新从第一页显示。

组织和人物只在点击后的详情中展示，包括真实实体名称、可用简介／Logo／头像、同窗关联事件数及资料入口。关联资源按所选热点与时间范围内的交集计数，不使用与热点无关的全站榜单。未核实身份 ID 的实体不纳入排行；没有简介或图片时使用明确占位，不凭同名或职位猜测关系。领军人物的角色需要资料支持，不能按提及次数自动授予领军地位；缺少依据时按相关代表人物展示。技术趋势研判提供支撑信号入口，并区分样本活跃度、标题／摘要中的内容主题观察及已公开信号的原文研判。主题观察基于明确词语；前后半窗均有足够样本且主导主题变化时，仅提示观察重点变化，不宣称技术路线已转换。没有已公开研判字段时明确说明证据不足，不替代深入研究报告。相关信号由用户展开，支持分页与独立详情链接。

首页分别显示独立事件数、按规范原文 URL 去重的报道数、按站点域名去重的来源数。同一报道可包含多项事件，同站点的多篇报道也可指向同一事件。来源站点数衡量覆盖面，来源是否独立采编需核对原文。统计窗口、比较口径与样本数量必须可见。数量不等于全行业热度、技术成熟度或综合核验评分；多标签信号可贡献至多个热点，热点计数不能直接相加当作站点总数。信号日期沿用公开契约，不能用采集时间替代。

趋势证据不足、来源不可比、任务延迟、无近期样本和所选节点无关联信号均需诚实展示。早期热点评分设想见 [重构设计第 3、8 节](SIGNAL_FIRST_REDESIGN.md#3-首页雷达与热点)；当前页面不把数量排名冒充综合热点评分。

## 6. HZense Daily（已退役）

Daily 内容、生成脚本、主导航和公开 URL 均已移除。历史审计记录保留，但不作为可浏览的日报档案。

## 7. 专题洞察：分析内容

Insights 与 Topics 合并。AI 基于已发布且符合证据和人物规则的 Signals 形成深度分析：摘要、主要判断、变化、支持与相反证据、人物／组织、条件性影响和后续观察。每期固定输入版本、模型／配置、截止时间和正文，保留历史版本而不覆盖旧判断。

默认每周运行一次，后台可手动启动；无实质新证据可不生成新一期。自动生成与发表策略独立配置，默认发表策略仍待本轮确认，不在设计阶段开启生产开关。

## 8. 专题洞察：长期专题入口

Topic 是核心组织单元。首批一级领域包括 Artificial Intelligence、Cybersecurity、Semiconductors、Robotics、Quantum、Cloud & Infrastructure、Autonomous Systems、Energy Technology、Space Technology、Biotechnology。

保留 `/topics` 及稳定 Topic ID。列表不再分“当前／历史”，每份已公开报告以标题、摘要、日期、专题及输入证据等信息组成卡片；卡片进入可独立引用的完整报告页，正文与图表仅采用真实已公开内容及可追溯证据。专题概览仍可展示核心问题、信号时间线及报告目录；未产生可公开报告的专题须明确标记，不能生成占位结论。AI 聚类产生的候选专题通过现有 Taxonomy 纳入流程，不每周创建一批重复专题。

每份新报告先回答「这些信号合起来能支持什么判断」。每条判断都附信号原文、对相关方的影响、适用边界，以及什么后续观察会加强或削弱判断。正文展开论证。专题覆盖图对照纳入的信号和实际引用的信号，日期图展示这些材料集中在哪些时间段。图表使用生成时纳入且至今仍可公开的信号。

洞察首页的“跟踪专题”卡片只展示完整分类树中非一级、没有下级的专题，且须直接关联至少 10 条当前可公开读取的信号。阈值按全部公开信号统计，不限近 30 天；按信号 ID 去重，只计信号直接标注的专题，不汇总子级信号。父级和一级领域均不展示，当前六个没有子级的一级领域也留待细分后再按子级参与卡片汇总。报告数量不作为准入条件，不足 10 条信号时即使已有报告也不显示跟踪卡片。默认六张，其余在折叠区展开；卡片保留简介、信号／报告数量及原专题详情入口。

报告列表的“按专题浏览”使用与跟踪卡片相同的专题集合，保留暂时没有报告的跟踪专题；默认最多六项，其余可展开，收起时保留当前选中项。选择专题只显示原始 Topic ID 与其对应的报告，并提供专题详情入口；没有对应报告时明确显示空状态。“全部”显示至少对应一个当前跟踪专题的报告，多专题报告只出现一次，分别计入各个真实对应专题。其余公开报告保留在“尚未对应跟踪专题的报告”折叠区，原标签、正文和 URL 不变，不自动分配到新的细分方向。报告卡片摘要最多四行，完整内容在详情页阅读；公开详情和后台预览也以报告生成时保存的 Topic ID 为准。

**每次围绕一个跟踪专题生成一份深度洞察。** 生成频率可选仅手动、每日或每周。 系统在累计直接关联至少 10 条公开信号的最细专题中，收集在所选报告时间跨度内有至少 2 条信号的候选方向（近 1、7、14、30 或 90 天，默认 7 天）。分析模型根据实质变化、技术或产业影响和证据质量选择一个方向，给出选题理由；最多采用最近 100 条，附证据、图表与研判。没有专题满足本期条件时，跳过模型调用。相同频率与跨度的定时配置按 UTC 自然日或自然周去重，手动启动该配置也使用同一期名额，生成时固定专题和证据，公开前仍须人工确认。旧报告按生成时的真实归属展示。

## 9. HZense Weekly（已退役）

Weekly 内容与公开页面已移除。每周执行专题深入分析不等于恢复周报；不再以 Daily 作为洞察输入的必经环节。

## 10. Briefings

既有 Briefing／PaperNote 作为兼容资料保留，不新增一级导航。新事件解读优先进入 Signal 详情，跨事件深入分析进入专题洞察。

## 11. HZense Signals

Signal 是最小情报单元，由 AI 根据后台配置的来源持续采集、去重、提取、核验和研判。自动来源、文档上传和链接提交三种入口默认通过机器规则后自动发布，无必经人工审核；支持显式选择预览及可选人工审核。产品默认不等于生产开关已开启。类型沿用当前模型；事实、解释和预测分开呈现。

每条新版公开 Signal 至少关联一位有证据的业界人物，可关联多人；区分事件参与和组织任职，不能自动挂 CEO 凑数。公开列表统一呈现读取层允许展示的信号卡片，按事件发生时间倒序；搜索仍由独立 `/search` 页面承担，不在信号页重复检索、搜索或“当前／历史”工具栏。卡片可见题目、摘要、时间、相关领域及人物组织；完整来源和发布依据在详情页保留。发生时间不被采集或发表时间替代。

## 12. HZense Resources

资源关系图把所有公开组织、人物及相关信号覆盖的一级技术领域放在同一张三维图上。总览以缓慢旋转的视角展示全图，配合最新公开信号逐条高亮相关组织、人物与领域。信号卡片显示日期、标题和可点击的关联标签。自动切换不改变用户选择或浏览历史。读者可以暂停、手动切换、旋转、缩放或恢复全图视野。系统偏好减少动态效果时默认暂停。

领域、组织、人物分别用紫色、青色、琥珀色标识。暂无关联信号的公开资源也在图上，已有登记关系时可沿连线查阅记录。选择节点会暂停轮播，突出其关联并在侧栏列出相邻节点和关联信号。选择一条关系可追溯共同出现的公开信号，或查看登记记录的方向与类型，例如两家公司的合作记录。共现次数按独立信号计数。浏览器无法显示三维图时使用二维图，节点、关系和证据一致。各组织和人物的档案汇集关联信号、公开洞察以及标明时间范围和证据数量的技术趋势摘要。

继续保留 Person、Company、Institution、Technology、Product、Model、Dataset、Standard / Protocol、Paper、Event 及稳定 URL。

Paper 是客观论文实体；HZense 对论文的摘要、解读和判断以 PaperNote 内容独立保存。

## 13. HZense Radar

Radar 并入首页，以技术热点词云呈现，不再是单独的一级产品。页面只使用配置的公开读取入口，不因改版绕过撤回或把旧 Seed 自动并入数据库模式。词云、趋势、热点关联资源及信号列表共用同一快照与时间范围；同一热点内按信号去重，资源使用可核实的人物／组织 ID。词语可用键盘或触控选中，小屏重新测量并保持中心向外的无重叠布局，不要求横向拖动整张图；详情使用适配视口的弹窗并提供焦点管理。数量变化不是技术进步或成熟度，人物关联频率不是领军资格。旧人工快照只作历史资料。

## 14. Intelligence Graph

关系模型示例：Person → works_at → Company；Company → develops → Technology；Model → trained_on → Dataset；Model → evaluated_on → Dataset；Product → uses → Model；Technology → implements → Standard / Protocol；Paper → presented_at → Event；Signal → affects → Topic；Insight → supported_by → Signal。

## 15. Timeline

Topic、Company、Technology、Person、Product、Model 和 Event 支持时间线，并逐步从 Signals 自动生成。

## 16. Search / Ask HZense

默认搜索新版 Signal、专题洞察、组织与人物，并保留其他资源检索；日报／周报不再进入搜索结果。发表、更正和撤回自动更新搜索，不能再要求逐批手动同步。Ask HZense / Hybrid Retrieval + RAG 保留为后续能力，不作为本轮重构前提。

## 17. 内容与数据原则

目标：新版 Signal、人物／组织、证据、洞察正文版本与运行配置以 PostgreSQL 为权威；Git 保留代码、Taxonomy、迁移、历史档案和导出。搜索、雷达与资源活跃度是可重建投影。正式切换前仍遵循现有读取契约，不能悄悄形成 Seed 与后台双写。

所有对象使用稳定唯一 ID，标题变化不能改变 ID。

## 18. 内容状态与重要度

分别建模处理状态、公开状态与投影状态；`accepted` 等历史值不代表通过新版人物规则。重要度保留 1–5 及理由，但不代替事实证据；发表新版本、撤回和历史归档均留记录。

## 19. AI 自动采集与深入洞察

管理后台配置来源、协议适配器／API 地址、模型列表或手填、分阶段模型与提示词版本、调度、领域、关键词、预算与发表策略。连接测试与 Schema／能力测试分别执行，必要阶段拒绝能力不足模型，支持预配置兼容连接的故障切换。AI 负责采集、人物／组织识别、证据核验、中文研判及周度专题分析；机器不确定时补查／暂缓，不用生成量代替可靠性。

后台增加正式的**资料导入中心**：多选／拖拽上传文档、逐行批量提交超链接，允许混合批次。管理员点击“生成并发布”后触发 AI 提取、去重、核验、人物关联及自动发布；另有“仅生成预览”。缺证据的项目暂缓，合格结果无需逐条再确认；逐项展示状态、费用、Signal 链接，并支持仅重试失败项。文件和批量输入不绕过安全及隐私规则。详见 [批量导入设计](SIGNAL_FIRST_REDESIGN.md#74-文档与超链接批量导入正式功能)。

首版保留初版专项契约的 PDF、DOCX、Markdown、TXT、HTML、CSV／XLSX，以及扫描 PDF、PNG／JPEG OCR；表格与 OCR 不列为可跳过的扩展。保留定位与解析质量门禁，不执行宏、公式或不可信代码。来源支持游标增量采集和机器临时准入；自动扫描原文变化、反证与撤稿并复核，链接失效本身不构成撤回理由。

所有生成先有运行 ID，保存输入与输出版本、证据、模型用量和费用；后台任务不依赖网页保持打开。公众只读保存后的结果，不在访问时付费生成。人工审核作为可选发布策略，与 `auto_publish`／`preview_only` 共用质量规则。

统一发布策略见 [详细设计第 1 节](SIGNAL_FIRST_REDESIGN.md#12-默认值与发布策略)：Signal 默认自动发布已经确定，只有新增的专题洞察默认策略仍待确认。专项设计保留初版契约的完整技术能力，旧 Daily／Weekly 扩展与直接沿用旧信号公开资格的迁移规则由新版取代。服务商配置、密钥管理和付费任务属于独立实施与运行步骤。

## 20. 视觉设计

延续 HZense 深蓝／蓝色品牌和明暗主题。PC 偏趋势与研究工作台，Mobile 偏紧凑雷达、信号浏览和阅读；减少大标题及长卡片，清晰区分事实、研判、证据和人物关系。所有图表有文本解释，交互支持键盘与移动触控。

## 21. 原 MVP 实施记录（历史）

以下复选框保留旧版范围的交付历史；其中 Daily／Weekly 新增生产、独立 Insights／Radar 导航及旧推荐顺序已由本版取代，未勾选项不自动成为新版待办。新版只按第 22 节与详细设计的 V2 阶段推进。

### Phase 0A — 技术架构与品牌基线

- [x] HZense 品牌确定
- [x] `hzense.com` 官方域名注册
- [x] 产品信息架构
- [x] 首版技术架构设计

### Phase 0B — Schema / Taxonomy

- [x] Information Model
- [x] Taxonomy
- [x] Entity / Relation Schema
- [x] Machine-readable Schema
- [x] Executable Front Matter Validation
- [x] Physical Database Schema / Migrations
- [x] Repository Skeleton

### Phase 1 — Knowledge Base

- [x] Insights
- [x] Daily
- [x] Weekly
- [ ] Briefings
- [x] Topics
- [x] Signals
- [x] Entities / Relations

### Phase 2 — Website MVP

- [x] Home
- [x] Daily
- [x] Insights
- [x] Topics
- [x] Weekly
- [x] Signals
- [x] Resources
- [x] Search
- [x] Responsive UI
- [x] Dark / Light Mode
- [x] Vercel Deployment
- [x] `hzense.com` DNS / Domain Binding

### Phase 3 — Radar

- [x] Attention / Trend / Maturity / Strategic Value
- [x] Historical snapshots

### Phase 4 — Timeline

- [ ] Entity timelines
- [ ] Signal-derived timeline

### Phase 5 — Intelligence Graph

- [ ] Entity Relation Model
- [ ] Graph Visualization

### Phase 6 — Ask HZense

- [ ] FTS
- [ ] Embeddings / pgvector
- [ ] Hybrid Search
- [ ] RAG
- [ ] Citations

### Phase 7 — Automated Ingestion

- [ ] RSS / arXiv / GitHub / Blogs / Company Sources / Newsletters
- [ ] Dedup / Classification / Entity Extraction / Ranking
- [ ] Signal Inbox + Human Review

### Phase 8 — Intelligence Automation

- [x] Daily candidate generation
- [ ] Weekly candidate generation
- [ ] Topic updates
- [ ] Radar recommendations
- [ ] Emerging Topic Detection
- [ ] Weekly / Monthly Intelligence Reports

## 22. 推荐实施顺序

```text
V2-0 设计与发布策略 → V2-1 信号／人物／证据数据契约
→ V2-2 管理后台与 AI 采集 → V2-3 信号探索、资源与自动搜索同步
→ V2-4 雷达首页 → V2-5 周度专题洞察 → V2-6 旧路由归档与上线
```

阶段交付、迁移与验收见 [详细设计第 13 节](SIGNAL_FIRST_REDESIGN.md#13-实施顺序与验收)。不将已完成的旧网站 MVP 百分比用于估算新版完成度。

## 23. 最终目标

HZense 最终不是“保存写过什么”的静态网站，而是能够持续回答：一个技术方向发生了什么、谁最重要、哪些信号正在变成趋势、自己的判断如何变化、下一步值得关注什么。

> **HZense — Sense what matters in technology.**

---

## v2.0 产品方向更新（待实施）

- Signal-first：取消新增日报／周报，雷达作为首页，洞察与专题合并。
- 新版信号必须有有据人物关联；组织资源由已发布信号自动更新和排序。
- 新增管理后台、AI 自动采集、文档／链接批量导入与信号生成发布、周度／手动深入洞察、版本与自动投影更新。
- 保留旧 ID、正文与链接；数据库权威与路由按分阶段验收切换。
- 整合初版专项契约 `b5a0045`：三入口默认自动发布，首版完整文件／OCR、AI 配置、增量来源与自动更正不缩水；历史缺人物内容保留访问但不直接进入新版默认内容集。

## v1.3 域名基线更新（历史）

- 正式主域名锁定为 **hzense.com**。
- Canonical Production URL 锁定为 **https://hzense.com**。
- 产品公共路径统一规划为 `/daily`、`/weekly`、`/signals`、`/insights`、`/topics`、`/radar`、`/resources` 和 `/ask`。
- 首次 MVP 部署后绑定 Vercel，并将 `www.hzense.com` 重定向到根域名。
- 同步更新 Information Model v2.0.0 的证据契约、十类 Entity 表述与项目实施状态。

## v1.2 品牌基线更新

- 正式品牌名锁定为 **HZense**。
- 品牌定位：**Technology Intelligence**。
- 品牌标语：**Sense what matters in technology.**
- 产品模块统一命名为 HZense Daily / Weekly / Signals / Insights / Topics / Radar / Resources / Ask HZense。
- 核心方法论保持：**Signals → Knowledge → Insights → Intelligence**。
