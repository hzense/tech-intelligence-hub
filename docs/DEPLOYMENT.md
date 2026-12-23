# HZense 部署手册

> 2026-09-07 操作者已批准改为全线上生产维护，入口与剩余门禁见
> [全线上维护手册](./ONLINE_MAINTENANCE.md)。下文保留的 CLI 命令是共享实现说明，
> 不再要求操作者在本机运行或保存生产环境文件。线上入口未覆盖的步骤仍保持阻断，
> 不以本地执行绕过；已记录的历史验收不因此改变。

## 目标

GitHub 仓库 `hzense/tech-intelligence-hub` 的 `main` 分支是网站唯一正式源码。Pull Request 生成 Preview Deployment；合并到 `main` 后生成 Production Deployment。旧 Hosted Alpha 仅用于历史对照，不是正式生产站；截至 2026-09-04 它仍为 active v6 / public，收紧访问尚待显式授权。

### 本地开发与在线发布的边界（2026-10-18）

本地与线上使用同一代码仓库，不维护一份脱节的离线产品。生产服务不可用时，使用[本地开发与验证入口](LOCAL.md)继续改代码、做隔离测试；首次安装依赖及容器镜像需要联网。

正常交付顺序：本地验证 → 提交 PR → 评审与受保护 CI → 合并 main → Vercel 部署 → 线上依赖恢复后验收实际业务。代码提交、合并和部署不等于内容已经发布，也不等于数据库健康。`local:dev` 新增本机 PostgreSQL、免令牌本地身份、私有临时文件、Docker 隔离解析与本地 Workflow，使用明确标记的 fixture 验证导入、模拟生成、审核发布及撤回。旧登录方式下的真实 HTTP 闭环及部分浏览器检查已通过；本次移除本地令牌后，另行验证了后台直达、同源读取及错误 Host／Origin 拒绝，不重复创建联调内容，生产认证未改变。

- Git 只同步源码、版本化迁移、配置模板、测试及脱敏文档；`.hzense-local/`、本地数据卷、上传原件、密码与 API Key 不进入 Git 或部署产物。
- 本地数据库迁移只针对隔离本机实例；生产迁移仍必须经过 `Production maintenance` 的既有审批与核验，不随构建或启动自动执行。
- Neon／供应商故障期间，能完成的源码和无云依赖测试照常推进；失败的远端部署或运行验收保留待处理状态，不关闭门禁或伪报上线。恢复后核对精确提交、部署与域名绑定、数据库兼容性，再验证人工确认发布。
- 本地测试发布只影响本地测试数据。要将本地编辑内容送到线上，应另行采用受审查的内容导入流程，不能直接覆盖生产库。
- `pnpm local:dev:check` 是本地启动预检，`pnpm local:dev` 是本地后台入口；初始化只在本机库追加最小角色，保留原有 Seed 与密码，不导入生产私有数据。上传原件处理后按清理流程删除，解析结果和任务审计仍保留本地库。
- 本地后台直接访问 `/admin`，不签发令牌或 Cookie；仅在严格回环地址与开发环境约束完整满足时启用固定开发身份，生产 Google 认证不变。此模式信任可访问本机回环地址的所有进程和系统用户，不得用代理、隧道、端口转发或局域网共享；停止服务即可结束可访问性。
- 真实 AI、自动采集及 AI 补全未在本地接通。模拟 Profile 不表示供应商测试通过，不调用供应商、不派发生产工作流；本地变量只由专用启动器注入，禁止复制到 Vercel。本轮未改生产环境、开关、数据库或部署。

## 公开网站访问统计

接入 Vercel Web Analytics 后，在 Vercel 项目 `tech-intelligence-hub-web` 的 **Analytics** 页查看访客数、页面浏览量、热门页面及来源。首次启用需在控制台开启 Web Analytics，再部署包含 `@vercel/analytics` 的版本并实际访问网站；历史请求不会补录为浏览量。

- 仅 `VERCEL_ENV=production` 下的 `hzense.com`／`www.hzense.com` 公开页面上报；本地、Preview、管理后台、认证及 API 路径不计入。客户端跳转到后台后仍由 `beforeSend` 拦截。
- 上报页面 URL 去掉查询参数和片段，搜索页只记录 `/search`；不发送自定义事件或表单内容。新增公开路由时需同步 `apps/web/lib/public-web-analytics.ts` 的路径范围。
- 访问统计由 Vercel 接收和保存，不新增 Neon 表或访问写入。浏览量不等同于 CDN 请求数、爬虫请求数或数据库流量；浏览器禁用 JavaScript／拦截统计脚本时不会产生对应浏览记录。
- `VERCEL_ENV` 纳入 Turbo 构建环境和缓存键，避免将预览构建的统计开关带入生产。

### 公开页面的 CPU 与缓存

在 [Vercel 用量面板](VERCEL_USAGE.md) 查看团队近 30 天的额度。在项目 Observability 中按路径、User-Agent 和时间段对照函数调用与活跃 CPU。比较部署前后时选取相同时长，分别观察人物和组织详情的请求量、每次调用 CPU 及总 CPU。团队滚动用量会保留窗口内的旧记录。

- `robots.txt` 请求 GoogleOther 和 SemrushBot 停止抓取，保留普通搜索索引。该规则依赖爬虫遵守，无法限制伪装请求。
- 公开页面的导航与内容链接按需加载。品牌图和分享图允许浏览器与 Vercel CDN 缓存一小时。实时信号、资源和报告页面仍按请求检查可见性。
- 统一读取模式下，资源图、人物与组织详情、雷达热点详情复用进程内的关联索引。每次读取都校验角色权限与数据库就绪状态，在同一只读快照中比对全部公开信号 ID 和版本。发布、修订、撤回或跨过 30 天活动窗口边界会触发重建。权限或读取失败时禁止返回旧结果。
- 部署后检查 `/robots.txt`、`/hzense-logo.png` 和 `/og.png` 的响应，以及详情的关联信号、报告与撤回可见性。只在隔离环境进行发布和撤回测试。

## 当前部署

统一 Signal 新开关 `HZENSE_UNIFIED_SIGNAL_ENABLED` 默认未设置／`0`。设置 `1` 将同时启用统一业务写入和公开读取，**必须先完成 0030 受保护结构升级、回填、最小权限授权和独立核验**。新视图未就绪时不回退旧数据；数据库激活后旧写入也被拦截。本批部署保持开关关闭，操作顺序与回退边界见[统一 Signal 切换](UNIFIED_SIGNAL_CUTOVER.md)。

> **2026-09-25 人工确认发布（本地开发，未上线）：** 新入口需要独立 `0025` 迁移、`hzense_editorial_writer`／`hzense_editorial_reader` 及默认关闭的 `HZENSE_EDITORIAL_PUBLICATION_ENABLED`。四项齐全后人工确认直接公开，不复用旧签名门禁或旧审批范围。具体步骤见 [人工确认发布](EDITORIAL_PUBLICATION.md#生产启用尚未执行)。现有线上维护审批只覆盖至 0024；必须先补充并审核 0025 专属维护范围，不能使用旧批准执行新迁移。仅合并、构建或部署页面不能宣称此功能已启用。

> **2026-09-24 通用补证：** [PR #157](https://github.com/hzense/tech-intelligence-hub/pull/157) 基础接入已合并并部署，功能尚未生产启用。当前材料准备、人工确认和独立 GitHub 执行器为后续本地开发，未提交／上线。旧 main 只读 [preflight 36022413674](https://github.com/hzense/tech-intelligence-hub/actions/runs/36022413674) 成功，当时仅待 0023；加入本批 0024 后应重新预检，预期两项 pending。25 迁移／57 表是本批代码目标，不能记作生产核验结果。生产迁移、最小权限及新凭据配置另行批准，见[通用补证部署清单](MATERIAL_REGISTRATION.md#数据库与配置)和[本批证据](production-evidence/2026-09-24-material-review-preparation.md)。

> **2026-09-17 AI 私有候选生成：** PR #100 已合并为 `fd528ea`，main [CI 35226592286](https://github.com/hzense/tech-intelligence-hub/actions/runs/35226592286) 成功，Production 已部署该代码。生产数据库最新完成的独立核验仍为 `0014`（15 迁移／47 表）；生成所需 `0015`、专用角色、独立 AI 预算和开关尚未启用。当前准备独立维护门禁、最小列授权及只读核验，见[本批准备记录](production-evidence/2026-09-17-generation-preparation.md)。代码已部署不等于真实 AI 生成可用；以下历史条目不代表当前管理员／AI 配置或导入仍不可用。

> **2026-09-14 AI 配置启用检查：** PR #79 交付后台，后续 PR #80 已合并为 `5a03b1e`，对应 main CI／Production 部署成功。生产已按新备份保护下的独立 AI 风险审批升级至 `0013`；迁移后核验及独立 `verify` 均为 14 个迁移／40 张表。Production 域名白名单已部署生效并经真实管理员页面确认，但 AI 专用角色和两个 Secret 仍未创建配置，`/admin/ai` 表单继续关闭。恢复能力仍未演练；未扩大 Runtime 权限、未切换 Signal 新读取或自动发布、未调用 AI。具体状态见[本次记录](production-evidence/2026-09-14-ai-configuration.md)，执行规则见[AI 批次风险门禁](ONLINE_MAINTENANCE.md#ai-配置批次的显式风险接受)。下述早期开发边界保留为历史；其中“未迁移”不是当前状态。

> **2026-09-13 开发边界：** [V2-1a 数据底座](SIGNAL_V3_FOUNDATION.md) 的 `0004` 与[任职增量](PERSON_ORGANIZATION_AFFILIATIONS.md) 的 `0005` 已合并；[事件身份增量](SIGNAL_EVENT_IDENTITY.md) 追加 `0006_signal_event_identity.sql`，只建私有登记表、不自动回填。普通 Web 部署仍使用旧 Seed 读取。要求最新 schema 的维护预检会将未应用的 `0004`–`0006` 视为 pending，不能自动跳过或直接应用来解除阻塞。`0005` 的日期约束影响全部旧 `relations`，上线前需核验遗留日期；不自动清洗。本轮未执行生产迁移或授予新增业务权限，正式迁移需另行审批并复核维护流程对该版本的支持；不开放新版自动发表，也不重跑已取消的恢复演练。

> **本轮追加边界：** `0007` [版本封存](SIGNAL_VERSION_IMMUTABILITY.md)、`0008` [私有发表转换与 Outbox 底座](SIGNAL_PUBLICATION_OUTBOX.md)及 `0009` [任务与发布控制](SIGNAL_PUBLICATION_CONTROLS.md)已合并；本地追加 `0010` [已记录资格检查与原子发表](SIGNAL_QUALIFIED_PUBLICATION.md)，新增一张私有绑定回执表、一个函数、三个 ALWAYS 触发器及 Outbox 复合唯一索引。沿用默认关闭的新发布控制，候选检查、克隆和回执只在私有同事务入口中实施。完整 Schema／Runtime／Topic 预检必须使用同期精确契约；未应用迁移仍报 pending，不能自动修复或跳过。`0007` 的旧表重写／排他 DDL 锁要求仍保留，`0010` 索引与外键 DDL 也须另行评估维护锁影响。`db/roles/configure_signal_writer.sql` 只供独立审批配置预先创建的受限写入角色，发现不安全既有权限则停止，不进行 PUBLIC ACL 清洗，也不授权 Outbox、任务控制或绑定回执。本轮不创建／授权生产 Publisher，不添加本地生产入口，不将私有控制或状态账本接到旧站；完整核验、受限发表／安全撤回身份、公开读取与真实投影消费者仍待实现。

- 正式生产域名：https://hzense.com/
- Vercel Production：https://tech-intelligence-hub-web.vercel.app/
- 域名策略：`www.hzense.com` 重定向到 `hzense.com`
- 2026-08-25 线上验收：HTTPS、HTTP → HTTPS、`www` → 根域名、Home、Daily 列表与 Daily 动态路由均正常
- 当前已建立：canonical、sitemap、robots、错误界面、基础安全响应头和桌面/移动端 Playwright 冒烟测试
- 2026-08-29 已创建并验收托管 PostgreSQL 18.6 / pgvector 0.8.6 生产实例、最初 2 个 Migration 与 13 张表
- 2026-08-31 已在新的可恢复分支备份保护下应用 `0002_topic_projection.sql`；独立复核确认 3 个 Migration、0 pending
- 2026-08-31 已配置并验证最小权限 `hzense_topic_sync`，完成生产 dry run、受保护 Apply、独立只读验证与 no-op 重跑；结果为 62 个 Topics、0 个未知行、reviewed fingerprint 匹配和 no-op 0 变更
- 独立 `hzense_runtime` 凭据与 Production pooled 连接已通过两次完整数据库 preflight；五个 server-only 值已仅配置在 Vercel Production，Runtime-configured 部署、真实五列读取、运行时日志和持续健康门禁均已完成功能验收；既有 handling-exposure risk 原本已触发轮换待办，2026-09-04 操作者知情选择本轮延期，本轮未读取或修改凭据/部署配置，凭据继续按高敏感值管理且轮换义务仍开放；历史 ACL 恢复证据边界见[同日脱敏运维检查点](./production-evidence/2026-09-04-operations-checkpoint.md)
- 2026-09-04 `main@0b14a62` 的[受控手工 production-health](https://github.com/hzense/tech-intelligence-hub/actions/runs/33854492063)通过 exact body / `no-store` / `<8s` 合约；此前从 04:35:46Z 成功的最近 scheduled run 到 08:39:29Z 手工触发前未出现更新的 scheduled 记录，该状态只记作调度间隙/延迟观察，不等同于 workflow 或数据库故障

## 通用补证与人工确认执行器部署

该能力仍为默认关闭的独立发布批次，不随普通代码部署自动升级数据库或创建权限。

1. 合并本批 PR 后确认精确 main SHA 的 CI 成功，在 `production-maintenance` 重新执行只读预检。应用新门禁时仅接受待迁移 `[0023,0024]` 或 `[0024]`；旧 main 的 pending=1 不可复用为本批批准。
2. 在新备份与本次维护窗口下，单独批准 `accept-unverified-material-review`／`material-review-production-launch` 策略及完整指纹。迁移后执行独立 Schema verify；恢复未演练风险不因成功迁移而消失。
3. 分别批准创建受限 registrar／verifier（若尚不存在）、基础 0023 最小授权与 `configure_material_review.sql` 的 0024 增量授权。不得以 owner 连接替代应用凭据，不改其他 reader／publisher 的权限。
4. 在 Vercel Production 配置两条专用数据库连接、公钥映射、第一方 Worker token 和最小权限的 GitHub 派发 token。签名私钥**只放 GitHub 受保护 `material-verification` Environment**，不放 Vercel 或代码仓；密钥 ID 与核验者 ID 必须和公钥映射一致。
5. 验证配置后开启网站 `HZENSE_MATERIAL_REGISTRATION_ENABLED=1`、`HZENSE_MATERIAL_REVIEW_ENABLED=1` 及 GitHub Variable `HZENSE_MATERIAL_EXECUTOR_ENABLED=1`。全部缺省关闭；新 Token、Secret、权限及开关变更均需另行授权。
6. 使用一条批准的合成资料验收：准备私有提案 → 页面人工确认六项 → 按 `request_id + approval_id` 派发 → 独立重抓／签名 → 报告持久化 → 人工确认登记 → 刷新核对回执。该链路不调用 AI、不自动发布、不切换公开数据源；发布仍走原有独立门禁。

停用时关闭网站 registration 写入开关和 GitHub executor 开关，保留记录与已升级 ACL 的 review 模式。恢复正常运行需重新核对原任务，不重复创建或自动重试未知提交。更详细字段及权限边界见 [MATERIAL_REGISTRATION.md](MATERIAL_REGISTRATION.md)。

## 管理员 Google 登录

管理员入口为 `/admin/login`，只允许服务端配置的一个已验证 Gmail 账号。代码与配置方法见
[管理员认证说明](ADMIN_AUTH.md)。Google OAuth Web 客户端的生产回调必须注册为
`https://hzense.com/api/auth/callback/google`；在 Vercel 项目 **Production** 环境配置
`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`NEXTAUTH_SECRET`、`NEXTAUTH_URL=https://hzense.com`
和 `HZENSE_ADMIN_EMAIL`。密钥与邮箱不写进仓库、不用 `NEXT_PUBLIC_`、不进入 Preview 或 PR 测试。
配置后需要重新部署及真实账号验收；缺少／错误配置或 Preview 部署时认证关闭，公开页面不受影响。

认证首次开发时只交付代码与自动化测试；生产配置及部署现已完成，2026-09-14 已在真实管理员登录会话中查看 `/admin/ai`。这不代表 AI 后端或供应商连接已可用。
管理员身份不等于数据库写入角色，不自动授予 Publisher 权限，也不启用 AI 采集、批量导入或发布开关。

## Hosted Alpha 收尾

2026-09-04 的只读访问审计确认历史 Hosted Alpha 仍为 `active`、版本 `6`、访问模式 `public`，仅有 1 个 owner，外部 visitor 与 workspace/tenant group 均为 0；匿名请求与正式站 `https://hzense.com/` 当时都返回 HTTP 200。审计不记录 owner 身份、Token 或 bypass material，也未修改任何权限。

将历史站从 public 改为 owner-only 会改变公开访问，必须取得操作者显式授权。获准后的可逆顺序是：保留唯一 owner，移除所有非 owner 访问路径，匿名验证已拒绝，再独立确认 `https://hzense.com/` 仍健康。永久删除属于另一项 destructive 决策，不得把 owner-only 收尾等同于删除。脱敏状态见 [2026-09-04 运维检查点](./production-evidence/2026-09-04-operations-checkpoint.md)。

## Vercel 项目设置

| 设置                                        | 值                                         |
| ------------------------------------------- | ------------------------------------------ |
| Git Repository                              | `hzense/tech-intelligence-hub`             |
| Framework Preset                            | Next.js                                    |
| Root Directory                              | `apps/web`                                 |
| Include source files outside Root Directory | 开启                                       |
| Node.js Version                             | 24.x                                       |
| Install Command                             | 使用 Vercel 自动检测的 pnpm workspace 安装 |
| Build Command                               | 由 `apps/web/vercel.json` 定义             |
| Production Branch                           | `main`                                     |

仓库根目录的 `packageManager` 固定为 pnpm 11.21.0，锁文件必须以 frozen 模式通过 CI。`apps/web` 的 `prebuild` 会先构建 `@hzense/content`，因此 Vercel 从 Web workspace 直接构建时不会依赖 Turborepo 的隐式前置产物。

Vercel 先构建连接校验模块所依赖的 `@hzense/search`，随后在 Turborepo 的应用构建任务之外执行可选的导入解析器发布预检。启用该检查的生产构建每次都读取当前队列，之后才可以复用应用构建缓存。

## Monorepo 内容边界

网站构建需要读取 Root Directory 之外的三个目录：

- `content/`：正式 Markdown/MDX 内容
- `data/seed/`：Topic、Entity 和 Signal 引用目录
- `data/taxonomy/`：Topic ID、规范名、primary parent 与跨域关系的正式权威

`apps/web/next.config.ts` 将 output file tracing root 设置为仓库根目录，并为 Home、Daily 列表与 Daily 动态详情路由显式包含以上文件。Vercel 项目仍必须开启 “Include source files outside Root Directory”，否则构建环境在 Next.js 开始追踪之前就可能缺少这些源文件。

## 发布门禁

### 内容构建缓存

`turbo.json` 的 `globalDependencies` 显式覆盖 `content/**`、`data/seed/**` 和
`data/taxonomy/**`。这些文件位于 workspace package 之外，既影响静态页面，也影响跨包
内容校验；修改、新增或删除它们必须使构建和测试缓存失效。保留默认 package 输入，
不将凭据文件加入全局依赖，也不关闭全部缓存。

2026-09-11 排查发现 `main@ba15b87` 的 Production 部署虽为 READY，却复用了旧的
`@hzense/web#build` 缓存，导致 `/signals` 仍只有 11 条。新增的隔离缓存回归测试用真实
Turbo dry-run 验证 Seed、Taxonomy、正文修改和正文新增/删除均改变任务哈希。
重新部署后须核对正式域名的 Signal 列表、详情和 sitemap；绿色 CI 或 READY 不替代内容验收。
数据库搜索投影更新属于独立维护步骤，本修复不执行数据库写入。

### 必需检查

每次 PR 必须通过：

1. frozen pnpm install
2. lint 与 TypeScript typecheck
3. 从 `apps/web` 直接执行的部署构建
4. 全 workspace 生产构建
5. 单元测试
6. Taxonomy、Seed、内容 Front Matter 与交叉引用校验
7. Topic 全量数据库投影、漂移拒绝、事务回滚与幂等计划测试
8. Seed 与 Radar 数据校验
9. Desktop Chrome 与 Pixel 7 视口的 Playwright 生产冒烟测试

Vercel Preview URL 可作为界面验收证据，但不能替代 GitHub Actions。只有 PR 最终 head 的 CI 与 Preview 均通过后才能合并。

CI 同时支持 GitHub Actions 的 `workflow_dispatch` 手动触发入口。当自动事件未创建运行记录时，应从 Actions 页面选择 CI workflow 和目标分支手动运行；手动运行必须对应 PR 的最终 head commit。

## PostgreSQL 生产迁移

2026-08-29 首次生产迁移已使用受限迁移角色和 direct TLS endpoint 完成，并由独立进程复核。2026-08-31 又在一个新建、可列出并经恢复能力检查的分支备份保护下应用 `0002`；独立只读复核确认 3 个 Migration、0 pending。运维文档只记录备份验证结论，不记录备份标识、连接地址或凭据。2026-09-03，Vercel Production 已完成独立 Runtime Reader 接入；迁移角色仍不参与 Web 请求。

后续生产 Migration 仍必须按以下顺序执行；容器 CI 只能证明工具链，不能冒充真实托管实例验收：

1. 从 provider 控制台确认 PostgreSQL 18 的 direct/session endpoint；transaction pooling 不支持迁移器使用的 session advisory lock，不能使用。
2. 由 provider 或管理员安装已审核版本的 pgvector，创建一个 `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`、不属于其他角色且拥有专用数据库的迁移角色，并从 `public` 撤销 `PUBLIC CREATE`。
3. 将 direct URL 作为 `DATABASE_DIRECT_URL` 注入受保护的执行环境。URL 必须显式使用端口和 `sslmode=verify-full`；host、port、database、user 另存为独立 `HZENSE_DATABASE_EXPECTED_*` 配置，不能从 URL 自动派生。
4. 执行 `pnpm db:preflight:production`。它只读检查真实 session、TLS、版本、权限、扩展、目标库与 migration history，不打印 URL 或凭据。生产预检始终要求 Node TLS socket 同时满足 `encrypted=true`、证书链已授权、peer certificate 匹配已审核 host，且协商 TLS 1.2/1.3 与有效 cipher；普通 PostgreSQL 还会组合 `pg_stat_ssl` 证据。Neon 等在 PostgreSQL-aware proxy 终止客户端 TLS 的 provider 可能只让该视图看到内部 hop，此时仅使用完整的客户端证据。URL 仍必须通过 `sslmode=verify-full` 与目标 host 校验，不能用该 fallback 接受未验证证书。
5. 在 provider 创建可恢复快照或执行受保护的 `pg_dump -Fc`，记录备份标识并验证可列出/恢复；备份不得上传到 GitHub Actions artifact。
6. 执行 `pnpm db:migrate`，随后执行 `pnpm db:verify:production`。后者只读复核表持久性、所有者、RLS/policy/trigger 状态、catalog、checksum、pgvector typmod 和数据不变量。
7. 再通过单独评审的权限脚本配置独立运行时角色、应用连接和 Web 健康检查；迁移角色不得作为应用凭据。首次配置已于 2026-09-03 完成，后续权限变化仍须单独评审和验收。

禁止对生产或任何共享 / 可复用的本地 PostgreSQL 运行 `pnpm --filter @hzense/database test:migrations`。该测试套件不仅会创建、终止连接并删除多个临时数据库；Runtime Reader fixture 还会临时改写每个其他可连接数据库的 `PUBLIC CONNECT` / `CREATE` / `TEMPORARY` ACL，再按捕获值恢复。它只能指向一次性、可丢弃、隔离的 PostgreSQL 18 cluster。除显式管理员 URL 外，还必须设置 `RUNTIME_READER_TEST_ISOLATED_CLUSTER=1` 作为危险 fixture 的操作确认门禁；该变量绝不能用于生产或共享环境。

## PostgreSQL Topic 投影同步

`0002_topic_projection.sql` 先为既有 `topics` 表增加 `runtime_enabled` 及状态约束；该 DDL 必须通过标准生产 Migration 流程执行。Schema 就绪后的 Topic 同步属于可重复的数据投影 DML，不得把 Migration 通过当作数据同步证据。2026-08-31 的生产证据分别覆盖 DDL 与数据投影：独立复核确认 3 个 Migration、0 pending，并在后续同步中验证完整 Topic 行集。

投影覆盖完整 Taxonomy：

- `id`、英文 `title`、`parent_id` 来自 `data/taxonomy/taxonomy.yaml`。
- Seed 中存在的 Topic 使用 Seed `status`；Taxonomy-only Topic 使用 `watching`。
- `runtime_enabled` 仅当 Topic 存在于 Seed 且 Seed 状态不是 `archived` 时为 `true`。
- Topic Content 必须通过完整写前门禁，但本地化标题、展示字段和正文不写入数据库。
- `cross_domain_relations` 本阶段仍只存在于 Taxonomy YAML；同步器不创建隐式数据库关系。

同步器默认执行不持久化的 dry run：在一个事务中计算 source fingerprint 与 plan fingerprint，执行拟议 DML 与写后校验，随后强制回滚。Source fingerprint 只绑定权威投影；plan fingerprint 还绑定当前数据库托管字段与 insert/update/no-op 行集。Apply 才提交同一事务；两种模式均复用 Migration advisory lock，只允许 insert/update。Apply 在取得 advisory lock 与 `topics` table lock 后、任何写入前重新计算并精确匹配两个 fingerprint。发现 PostgreSQL 中存在 Taxonomy 之外的 Topic ID，或 dry run 后输入/数据库漂移导致计划改变时，立即 fail closed；绝不 delete、truncate、自动 archived 或接管未知数据。

### 受保护的 Topic 维护入口（2026-11-01）

本次改动在 `Production maintenance` 工作流中增加三个操作，修复普通部署不会同步生产 Topic 目录的缺口。它们仍只接受已合并的当前 `main`，要求同一提交的 CI 成功，并通过 `production-maintenance` 环境审批；与其他维护操作串行执行。

| 操作           | 行为与凭据                                                                                                                                                 | 成功含义                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `topic-plan`   | 使用现有维护连接，在只读事务中检查 Schema、迁移记录和当前 Topic 投影，生成权威来源、数据计划、目标及迁移清单指纹；检查专用角色是否存在                     | 取得待审核的差异和前置条件，不代表已同步或可以跳过写入审批                             |
| `topic-apply`  | 使用独立 `hzense_topic_sync` 连接，在锁内重新核对审批绑定的来源与计划，只插入／更新权威 Topic 数据；提交后另建连接只读核验完整投影，并确认剩余计划为 no-op | 同步提交与独立核验均通过；若提交后连接或核验失败，必须按“可能已提交”处理，不能直接重跑 |
| `topic-verify` | 用专用角色独立只读核对全部权威行、字段、指纹和无剩余变更                                                                                                   | 当前数据库投影与当前仓库一致，不执行同步或调用 AI                                      |

当前权威目录含 **62 个节点、47 个启用项和 10 个一级领域**。以上数字来自当前仓库，不是允许数据库保留额外未知 Topic 的配额。执行前须完成内容校验及完整 Schema 核验；数据库存在未知 ID、源目录变化、计划变化或迁移未完成时应停止。

2026-11-01 最初的 Neon SQL Editor 只读核对发现生产仅登记 32 项迁移，缺少 `0032_automatic_signal_publication.sql`，因此完整 Schema 门禁阻止 Topic 操作。随后经授权的 [0032 迁移](https://github.com/hzense/tech-intelligence-hub/actions/runs/41317293957) 已成功，独立 [topic-plan](https://github.com/hzense/tech-intelligence-hub/actions/runs/41318093575) 完成完整 Schema 核验，确认 33 项迁移、58 张表。`0032` 仅准备自动发布能力所需结构，不包含角色授权、历史任务重放、信号发布或开关修改；完成迁移仍不等于开启自动发布或完成 Topic 同步。

`topic-plan` 不执行 DML，也不运行旧 CLI 的回滚式 dry-run。`topic-apply` 继续使用已有运行绑定 `MAINTENANCE_APPROVAL`、`MAINTENANCE_BACKUP_ID`、审批期限、维护冻结与已验证备份／恢复证据，另外绑定本次计划的来源、计划、目标和迁移清单指纹。不得复用历史运行的审批或将旧备份冒充本次备份。写入前和提交前再次检查审批与当前 main／CI；凭据不进入准备、安装和构建步骤。

生产环境需单独配置 `HZENSE_TOPIC_SYNC_DATABASE_URL`，账号固定为 `hzense_topic_sync`，连接数上限为 2；必须使用直连地址、显式端口和 `sslmode=verify-full`，不能使用 `sslmode=require`。目标 host、port 和 database 取已独立审核的维护目标配置，不能从 URL 反推“期望值”。Migrator 连接仅用于只读结构核验和计划，不代替专用同步角色执行 DML。若角色或精确 ACL 尚未就绪，应单独处理；三个操作不会创建角色、设密码或更改权限，也不得为了修复数据重复执行下方首次安装的广泛 ACL 初始化脚本。

`topics` 的更新触发器可能使旧 qualified publication 的核验依赖封印失效。计划会统计未失效封印，存在任何未失效封印时阻止本次写入，需先独立评估影响。Apply 审批还须包含 `publicationFreezeConfirmed: true`：维护期间暂停独立候选核验和 qualified publication；写入前后封印总数变化也会阻断事务。不能用管理员权限绕过触发器或声称领域同步完全不影响业务。目录同步本身不重跑自动采集、不重放生成或发布、不修改历史费用。成功后还需从线上后台核对领域选项与采集前置检查，另行观察正常计划的真实结果。

维护失败响应使用固定白名单 `phase` 和 `reason` 定位连接校验、认证、权限预检、事务或独立核验阶段；不输出原始异常、连接串、SQL 或动态对象名。本地连接校验器提供固定字段原因码，维护边界仅接受该错误类型及白名单码：`connection-port-required` 表示未显式填写端口，`connection-host-mismatch`／`connection-port-mismatch` 表示目标地址字段不匹配，`connection-database-mismatch`／`connection-user-mismatch` 表示数据库名或账号不匹配。原校验规则及错误消息保持不变，未知原因仍停止执行。`topicSyncMayHaveCommitted: false` 仅表示尚未发送被跟踪的 `COMMIT`，不能据此判断是否已认证或执行事务内 DML；值为 `true` 时必须先只读对账，不能直接重跑写入。

2026-11-01 的故障取证与执行状态见[生产目录记录](production-evidence/2026-11-01-topic-catalog.md)。维护入口及脱敏诊断已通过 PR #248、#249、#250 上线，0032 已迁移。修正专用连接地址后，[正式 Topic 同步](https://github.com/hzense/tech-intelligence-hub/actions/runs/41330016210)成功更新 42 项、保留 20 项；62 项目录中启用 47 项，覆盖全部 10 个一级领域。执行器已通过独立新连接验证完整投影及无剩余变更。本轮未调用付费 AI，真实采集结果仍须观察之后的正常计划或另行授权运行。

### 0032 后的发布写入角色增量授权

`0032` 增加 `publication_basis` 列但不自动授予应用权限。旧写入角色在新 Schema 下会被精确权限检查拒绝，候选发布信息因此可能返回 503。修复通过 `Production maintenance` 的以下两个操作进行，不能重新执行首次安装的广泛角色初始化脚本。

| 操作                         | 行为                                                                                                | 成功含义                                                                  |
| ---------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `editorial-capability-plan`  | 现有维护连接执行完整 Schema 核验，并在两个独立只读事务中检查角色和完整 ACL，生成权限计划指纹        | 确认现有 reader 已就绪，writer 缺少恰好三项能力（或已完整升级）；没有授权 |
| `editorial-capability-grant` | 在迁移锁内重算并匹配计划，执行固定 SHA 的增量 SQL；提交后以全新连接独立核验角色、完整 ACL 和 Schema | 三项能力均生效，reader 及其他权限保持不变；不是自动发布开关已开启         |

固定脚本为 [`upgrade_editorial_publication_writer.sql`](../db/roles/upgrade_editorial_publication_writer.sql)，只向 `hzense_editorial_writer` 增加 `editorial_signal_revisions.publication_basis` 的 `SELECT`／`INSERT` 和 `signal_generation_runs.snapshot` 的 `SELECT`。最后一项允许读取完整任务快照，包含私有输入与配置；它仅授予发布写入角色，不授予公开读取角色。脚本不创建角色、不设置密码、不改数据、默认权限或开关。发现部分升级、额外权限、reader 缺失能力或非预期 Schema 时停止。

两个入口均要求当前 `main` 的 CI 和 GitHub 环境审批，沿用已有维护连接与备份标识，不增加凭据。Grant 还要求本次运行、提交、次数、期限、备份／恢复证据和新采集 ACL 基线的精确绑定，以及 `roleUpgradeApproved: true`、`publicationFreezeConfirmed: true`；绑定字段包括 `manifestFingerprint`、`targetFingerprint`、`roleUpgradeSha256`、`aclFingerprint`、`unchangedAclFingerprint`、`writerMissingCount` 和 `planFingerprint`。不复用迁移或 Topic 同步的审批 JSON，也不能把升级前 ACL 当作升级后基线。保留的维护窗口起始备份只能标注为整个维护窗口的恢复点，不能声称它是授权前的最新快照。

执行器在写入前和提交前再次验证当前 `main`、CI 与审批期限。若失败结果包含 `roleUpgradeMayHaveCommitted: true`，先执行只读计划核对实际权限，不能直接重试授权。Grant 内的独立连接核验通过后，再从线上候选页面只读确认发布材料和领域选项可加载；无需额外重跑付费 AI 或点击发布来验收权限。

**2026-11-01 执行结果：** [PR #251](https://github.com/hzense/tech-intelligence-hub/pull/251) 已合并为 `main@7adeb4d5d3cef1172f4cb503b3a4e571cfaa507b`，对应 CI 和 Production 部署通过。[只读计划 41334109163](https://github.com/hzense/tech-intelligence-hub/actions/runs/41334109163) 完成双采样并经独立复审；[正式授权 41338324347](https://github.com/hzense/tech-intelligence-hub/actions/runs/41338324347) 于 `18:47:53Z` 成功增补上述三项 writer 能力。回执为 `committed:true`、`roleUpgradeCompleted:true`、`verificationCompleted:true`、`readerUnchanged:true`；独立新连接核对 reader 及其他 ACL 不变，完整 Schema 仍为 33 项迁移、58 张表。升级后 ACL 指纹单独保存，未用升级前基线替代。

`18:54:13.929Z` 的线上只读候选页面验收确认表单正常，47 个可选领域包含全部 10 个一级领域，缺失 0 项，既有“已撤回”状态保持且无发布信息读取错误。维护验收完成，可解除本次维护冻结；完整备份 `pre-topic-catalog-0032-20261101` 继续按 Never 保留，演练分支仍按 `2026-11-02T14:24:40Z` 自动过期。本轮没有付费重跑、发布信号或修改开关；安全回执、独立复审和页面观察见[生产目录记录](production-evidence/2026-11-01-topic-catalog.md)。

### 首次安装与独立 CLI

首次生产同步必须严格按以下顺序执行：

1. 固定已合并的 `main` commit，完成 Taxonomy → Seed → Content 校验，并记录该输入生成的 source fingerprint。
2. 使用现有受限 Migrator 执行标准 production preflight，创建并由操作者验证一个新的 provider 快照或受保护 `pg_dump -Fc`，确认它可列出且可恢复，并记录 backup ID，然后执行 `pnpm db:migrate` 与 `pnpm db:verify:production`，确认 `0002` 已登记且 `runtime_enabled` / 约束符合完整 Schema。2026-08-29 的 `pre-migration` 快照不能冒充本次备份。
3. 由 provider / 集群管理员预先创建固定角色 `hzense_topic_sync` 并单独设置凭据；其属性必须为 `LOGIN NOINHERIT CONNECTION LIMIT 2 NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`，不得继承或切换到其他角色。随后以当前数据库及 Migration 对象的 owner（生产为 Migrator，而不是同步角色）执行已评审的 [`db/roles/configure_topic_sync.sql`](../db/roles/configure_topic_sync.sql)。脚本不创建角色、不包含密码或 URL；它在一个事务中复用 Migration advisory lock，安全引用 `current_database()`，验证 `0002`、owner 和固定角色属性，先清除环境 ACL，再仅授予目标数据库 `CONNECT`、`public` Schema 与 `topic_status` Type 的 `USAGE`、`hzense_schema_migrations` 的 `SELECT`，以及 `topics` 的 `SELECT`、`INSERT`、`UPDATE`。不授予数据库 `CREATE` / `TEMPORARY`、Schema `CREATE`、Sequence 权限、未来对象默认权限、`DELETE`、`TRUNCATE`、DDL 或其他领域表权限。同步预检必须拒绝该角色访问 `public` 之外任何非系统 Schema，并拒绝它执行任何非系统 Schema（包括 `public`）中的 `SECURITY DEFINER` routine；有效 relation/table 权限、列级权限、Sequence 权限和 Schema / Type / Relation / Routine / Extension ownership 检查必须覆盖所有非系统 Schema，而不是只检查 `public`。
4. 将 `HZENSE_TOPIC_SYNC_DATABASE_URL` 以及独立的 `HZENSE_TOPIC_SYNC_EXPECTED_HOST`、`HZENSE_TOPIC_SYNC_EXPECTED_PORT`、`HZENSE_TOPIC_SYNC_EXPECTED_NAME`、`HZENSE_TOPIC_SYNC_EXPECTED_USER`、`HZENSE_TOPIC_SYNC_EXPECTED_POSTGRES_MAJOR`、`HZENSE_TOPIC_SYNC_EXPECTED_CONNECTION_LIMIT` 注入受保护的手工执行环境；不得使用 `hzense_migrator`、默认 owner、未来 Web Runtime 凭据或公开 CI 日志。
5. 对真实 direct/session TLS endpoint 执行 `pnpm db:sync:topics:production:dry-run`，核对有效角色、连接上限、Schema / Migration 基线、当前 Topic ID、完整预期行数、insert/update/no-op 数量、source `fingerprint` 与 `planFingerprint`。存在未知数据库 ID 时停止。
6. 将 dry run 的精确 source fingerprint 写入 `HZENSE_TOPIC_SYNC_EXPECTED_FINGERPRINT`，将精确 plan fingerprint 写入 `HZENSE_TOPIC_SYNC_EXPECTED_PLAN_FINGERPRINT`，并把步骤 2 中已经人工验证的新 backup ID 作为声明值写入 `HZENSE_TOPIC_SYNC_BACKUP_ID`；随后执行 `pnpm db:sync:topics:production:apply`。Apply 必须在持有 advisory lock 与 table lock 的同一事务内、写入前重新计算并同时匹配 source 与 plan guard。任何缺失、不合格式或不匹配都必须在 DML 前失败。
7. Apply 后由独立只读进程执行 `pnpm db:verify:topics:production`，在 `BEGIN READ ONLY` 事务中验证完整 62 条 Taxonomy 行集、`id/title/parent_id/status/runtime_enabled`、未知行数量为零及 `HZENSE_TOPIC_SYNC_EXPECTED_FINGERPRINT` 对应关系。该命令只执行预检与 `SELECT`，不接受命令行参数，也不包含任何 DML。
8. 在同一 `main` commit 上再次执行 `pnpm db:sync:topics:production:dry-run`，结果必须为 no-op，才能记录本次生产同步完成。
9. 在受保护的运维记录中登记 commit、执行时间、角色、实际 backup ID、两个 fingerprint、insert/update 数量、验证结果和 no-op 证据；不得记录 URL、密码或 Token。CLI 日志只以 `productionBackupDeclarationProvided: true` 表示收到了声明，不打印 backup ID，也不代表它已调用 provider 验证备份存在或可恢复。

步骤 2 的完整 `db:verify:production`、步骤 3 的角色 ACL 配置，以及后续 dry run / Apply 必须在同一维护窗口内完成；从完整验证开始直至 Apply 与独立复核结束，冻结 owner / Migrator DDL。`db:verify:production` 是 owner 视角的完整物理 Schema 验证，Topic sync preflight 是受限角色视角的 scoped ACL / 写入基线验证，后者不能替代前者。

权限脚本会在**当前数据库范围**从 `PUBLIC` 撤销数据库 `CONNECT` / `CREATE` / `TEMPORARY`、`public` Schema 权限以及现有业务表、列和 Sequence 的 ACL；同时关闭当前 Migration owner 在该数据库所有 Schema 的全局未来 Table、Sequence、Function 与 Type 公开默认权限，并清除 `public` 上可能叠加的同类默认授权。目标数据库 owner 的固有权限不受影响。该变更会让所有原先依赖 `PUBLIC` 或该 owner 全局默认授权的非 owner 登录失去访问，必须事先盘点并以单独评审的直接授权恢复其他必要角色。在 2026-08-31 首次 Topic 同步配置时，生产 Web runtime 尚未连接数据库，因此该次配置没有顺带创建或授权 Web 角色。生产可用迁移 owner 的受保护 direct URL 从仓库根目录执行（不要把 URL 展开到日志）：

```bash
psql -X "$DATABASE_DIRECT_URL" -v ON_ERROR_STOP=1 \
  -f db/roles/configure_topic_sync.sql
```

在 Neon SQL Editor 等不支持 `\i` 的 Web 界面，先确认 `SELECT current_database(), session_user, current_user;` 与受保护配置完全一致，再粘贴并整体执行该 SQL 文件。脚本会拒绝非数据库 / Migration owner、`SET ROLE` 会话、缺少 `0002`、属性不符或已有跨 Schema 权限的同步角色，并在任一 postcondition 不符时整体回滚；执行后仍必须使用同步角色的 direct URL 运行 production dry run，使 scoped preflight 独立复核实际 session。

`HZENSE_TOPIC_SYNC_BACKUP_ID` 是操作者对“本次新备份已经在 provider 侧独立验证”的声明值，不是 provider 验证 API。CLI 只校验它存在且符合允许的标识格式；备份创建、可列出性与可恢复性仍是步骤 2 的外部人工门禁。

### 本地 Topic 同步角色

本地命令也执行与生产相同的受限角色 preflight；普通 `postgres`、数据库 owner 或 Migrator URL 会因为 owner 身份、`INHERIT`、无限连接或 ACL 过宽而被拒绝。请只在专用 loopback 开发数据库中完成 Migration，然后由本地集群管理员用交互式密码提示创建同名角色（角色是 cluster-wide；已存在时先核验而不要重复创建）：

```bash
createuser --host=127.0.0.1 --port=5432 --username=postgres \
  --login --no-inherit --no-superuser --no-createdb --no-createrole \
  --no-replication --no-bypassrls --connection-limit=2 --pwprompt \
  hzense_topic_sync
```

再以该本地数据库及 Migration 对象的 owner 执行同一权限脚本，并把同步角色的 loopback URL 放入未提交的环境变量。脚本撤销该数据库的 `PUBLIC CONNECT/TEMPORARY`，所以本地也应使用独立数据库；owner 仍可连接，其他需要访问的角色必须获得单独直接授权。

```bash
psql -X "$LOCAL_MIGRATION_OWNER_URL" -v ON_ERROR_STOP=1 \
  -f db/roles/configure_topic_sync.sql
export HZENSE_TOPIC_SYNC_DATABASE_URL='postgresql://hzense_topic_sync:...@127.0.0.1:5432/hzense'
export HZENSE_TOPIC_SYNC_EXPECTED_POSTGRES_MAJOR=18
export HZENSE_TOPIC_SYNC_EXPECTED_CONNECTION_LIMIT=2
pnpm db:sync:topics:local:dry-run
```

上述首次生产流程已于 2026-08-31 完整执行并独立复核：新建的分支备份确认可恢复，`0002` 已应用，Migration 历史为 3 个且 0 pending，`hzense_topic_sync` 固定属性与最小 ACL 已验证，生产 dry run 与受保护 Apply 使用 reviewed fingerprint，独立只读 verifier 确认 62 个 Topics 与 0 个未知行，最后一次 dry run 为 0 变更 no-op。现场记录保留实际 backup ID、连接目标与凭据；这些敏感值不得写入仓库或日志。

## PostgreSQL Runtime Reader

Runtime Reader 与 Migrator、Topic Sync Writer 是三个不可复用的权限边界。固定登录角色为 `hzense_runtime`，由 provider / 集群管理员预先创建并设置 `LOGIN NOINHERIT CONNECTION LIMIT 20 NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`，以及 session 默认值 `default_transaction_read_only = on`。普通受限数据库 owner 不得替另一个角色修改该 session 默认值；[`configure_runtime_reader.sql`](../db/roles/configure_runtime_reader.sql) 与 [`runtime-reader-preflight.mjs`](../packages/database/src/runtime-reader-preflight.mjs) 只验证并 fail closed，不越权设置。

本地与非生产环境仍要求 `hzense_runtime` 没有任何 incoming / outgoing role membership。Neon Production 只允许唯一一条 provider control-plane 管理关系：`cloud_admin` 将 `hzense_runtime` 授予 `neondb_owner`，且 `ADMIN = true`、`INHERIT = false`、`SET = false`。该边不让 `neondb_owner` 继承或 `SET ROLE` 取得 Runtime 权限，也不向 Runtime 反向授予 owner 能力；`ADMIN = true` 仍允许 provider branch owner 转授该角色，这是被显式接受并在每次生产 preflight 中重新审计的 provider-governance residual。任何第二条边、反向边、不同 member / granted role / grantor，或任一 option 漂移都必须 fail closed。

数据库 owner 运行经过评审的 Runtime Reader ACL 配置后，该角色在目标数据库内只允许：

- 连接目标数据库；
- 使用 `public` Schema 与应用 enum type `topic_status`；
- 对 `topics(id, title, parent_id, status, runtime_enabled)` 五列执行 `SELECT`。

不得授予 `metadata`、Migration 历史、其他 HZense 表或列的读取权限，也不得授予 HZense relation 写入、应用 DDL、`TEMPORARY`、Sequence、应用 Function、数据库 / Migration owner 的未来对象 `PUBLIC` 默认权限、任何 principal 直接给 Runtime 的未来对象默认授权、应用对象 ownership 或 grant option；除 `topic_status` 外的应用 enum type `USAGE` 也会从 `PUBLIC` 和该角色撤销。其他能够创建应用对象的 principal 仍属于外部 DDL 治理与冻结范围；preflight 会拒绝其最终产生的 Runtime 有效访问，但脚本不会重写所有 principal 的 `PUBLIC` 默认权限。唯一保留的 routine 例外是经过 extension dependency 证明的 `SECURITY INVOKER` pgvector functions：普通合约要求 routine owner 与 extension owner 一致且该 owner 既不是 Runtime 也不是数据库 owner；Neon Production 另接受精确 provider 合约 `vector 0.8.6`、routine owner `cloud_admin`、extension owner `neondb_owner`。现场验证 118 个 routines 全部位于 `public` Schema 且匹配，且无 `SECURITY DEFINER`、grant option 或 Runtime direct ACL；production runner 只在先验证 Neon pooler/TLS 后启用该例外。routine 审计覆盖所有非系统 Schema，不依赖 Schema `USAGE`，以阻止 private function 经 public operator/cast 间接调用。任何版本、owner、dependency、security mode 或 ACL 漂移，任何非 pgvector 应用 routine、PostgreSQL table-inheritance 边或可绕过应用表 ACL 的执行路径都会让 preflight 失败。

Type denylist 的声明仅覆盖非系统应用 enum；provider-owned extension Types 与其他非-enum Types 不在该声明内，脚本不声称移除了它们的 ambient PostgreSQL `USAGE`。它们不扩展固定 Web 投影。

PostgreSQL 角色和数据库 ACL 属于集群级边界。每个普通的非目标且 `datallowconn = true` 数据库都必须让 `hzense_runtime` 的有效 `CONNECT`、`CREATE` 与 `TEMPORARY` 全部为 false；目标数据库 owner 脚本和受限角色 preflight 都会枚举并 fail closed，但不会越权修改其他数据库。权限是可叠加的，仅对 `hzense_runtime` 执行直接 `REVOKE` 不能抵消 `PUBLIC` 权限。provider / 集群管理员必须在盘点现有访问者后撤销相应 ambient 权限，并为仍需连接的角色保留经过评审的直接授权。

Neon 的 `postgres` 与 `template1` 由 provider 角色 `cloud_admin` 所有，受限项目 owner 不能安全重写。仓库只把这两个数据库的**精确 provider 默认状态**列为窄例外：固定 owner、模板标志、connection limit、default-vs-explicit ACL 形态、无 grant option、无直接 Runtime ACL、无 `CREATE`，并分别保持 `postgres` 的默认 `PUBLIC CONNECT` / `TEMPORARY` 与 `template1` 的默认 `PUBLIC CONNECT`。`template0` 必须继续不可连接；`neondb` 或任何其他普通数据库绝不进入例外。生产 preflight 不会只凭数据库名放行，而是用 Runtime 凭据逐库连接，复核身份、session/global read-only、TLS、数据库合约与 login event trigger。

Neon PostgreSQL 18 的保留数据库含 provider-owned 系统与监控对象；部分 Relation `SELECT`、Routine `EXECUTE`、Type/Language `USAGE` 来自 PostgreSQL ambient `PUBLIC` 默认值，并非 Runtime direct grant。Production 只在同一条 catalog 查询分别精确复现两份已评审快照时接受。`postgres` 固定为 409 项 `access`，以及 3 extensions、3 non-system Schemas、11 Relations（含 composite relation）、88 Columns、4 Indexes、1 Sequence、32 Routines、22 Types、1 项被引用 Collation、1 项 extension Language、3 条 operator-class 支撑路径、290 项 system-object ACL/ownership/effective-access 状态、3 项 system-Schema 状态与 2 项 cluster ACL 状态；`template1` 固定为 298 项 `access`，以及 1 extension、1 non-system Schema、3 Routines、1 extension Language、289 项 system-object 状态、相同的 3 项 system-Schema 状态与 2 项 cluster ACL 状态，其余对象类别为 0。两库的 residual Runtime ownership、access-method、event-trigger、inheritance、operator、cast、conversion 与 text-search 路径均为 0；cluster ACL 固定两个内置 tablespaces 的 owner、完整 ACL 与 Runtime 有效 `CREATE`/grant-option 状态，并会在出现 PG18 parameter ACL 时绑定其 `SET`/`ALTER SYSTEM` 状态。每类用 `C` 排序后的 SHA-256 与数量共同校验；指纹绑定 normal-OID 或 extension-backed system 对象、非系统对象及其结构/定义、安全属性、依赖、Runtime 有效权限、grant option 和 direct ACL，同时固定现有 system-object 显式 ACL、全 catalog Runtime ownership 与三个 system Schema 的完整 ACL/能力。任何已纳入字段漂移、同数量替换、新增普通 OID 对象或已枚举路径均 fail closed。例外按数据库独立，不能把 `postgres` 快照套给 `template1`，也不按 `cloud_admin` 或名称前缀泛化；并发临时 Schema 对象被明确排除以保持快照稳定。低 OID 的 PostgreSQL 内置对象定义与 provider 原生实现仍是 database-global residual，但它们的显式 ACL、Runtime ownership、grant option 和 system-Schema 能力漂移已纳入门禁。需要数据库全局不可绕过证明时，仍必须使用 provider 强制只读或管理员级系统 ACL 门禁。以后新建任何可连接数据库也会重新触发门禁。

该边界是 **HZense 应用 Schema 与固定 Web 查询的最小权限**，不是 PostgreSQL 数据库全局、不可绕过的绝对只读证明。`default_transaction_read_only` 是可由登录会话覆盖的默认值，而 PostgreSQL `pg_catalog` 的 Large Object 等系统接口可能允许普通登录创建其拥有的数据库对象；Neon 的受限数据库 owner 未必有权修改这些系统函数的集群级 `PUBLIC EXECUTE`。因此 Runtime 凭据仍按高敏感凭据处理。若未来验收标准要求数据库全局不可写，必须新增 provider 强制的只读副本，或由集群管理员收紧并独立验证相关系统函数 ACL，不能只依赖本脚本。

Web 连接只使用 `HZENSE_RUNTIME_DATABASE_URL`，并且只配置在 Vercel Production。该 URL 必须是显式端口、`sslmode=verify-full`、`channel_binding=prefer` 的官方 Neon pooled endpoint（host 以 `.neon.tech` 结尾且含 pooler 标识）；Web 驱动还必须显式设置 `enableChannelBinding: true`，并拒绝 `NODE_TLS_REJECT_UNAUTHORIZED=0`。稳定版 `pg@8.23` 的该选项是 prefer 语义：服务端提供 `SCRAM-SHA-256-PLUS` 时使用 channel binding，但不声称 fail-closed 的 require；必须等上游稳定版原生支持并通过完整认证流测试后才能升级为 require。请求时还要分别匹配 `HZENSE_RUNTIME_EXPECTED_HOST`、`HZENSE_RUNTIME_EXPECTED_PORT`、`HZENSE_RUNTIME_EXPECTED_NAME` 与固定用户 `HZENSE_RUNTIME_EXPECTED_USER=hzense_runtime`。`HZENSE_RUNTIME_EXPECTED_POSTGRES_MAJOR` 与 `HZENSE_RUNTIME_EXPECTED_CONNECTION_LIMIT` 属于部署前数据库 preflight 合约，不由每个 Web 请求重复查询。真实值不得进入仓库、Preview、CI 或客户端 bundle。

Web 只在 `VERCEL_ENV=production` 的请求时延迟创建 server-only `pg.Pool`，进程池上限为 1；构建、Preview 和非生产请求不初始化连接池，并统一 fail closed。业务查询使用 `FROM ONLY public.topics` 固定只返回上述五列，只读取 `runtime_enabled = true` 的行，按 `id` 排序，使用参数化 `LIMIT`，且上限为 50；SQL 配置和 preflight 还会拒绝非系统 table-inheritance 边。

健康检查固定为动态 Node.js 路由 `/api/health/database`，最长执行 10 秒，为 3.5 秒连接超时与 3 秒客户端查询超时保留平台收尾余量；不得把 `statement_timeout` 或其他 Neon PgBouncer 不支持的参数放进 startup packet。项目级 [`apps/web/vercel.json`](../apps/web/vercel.json) 把该 Function 固定到 `iad1`，不依赖已经弃用的 route-level region export。成功只返回 HTTP 200 与 `{"status":"ok"}`；失败只返回 HTTP 503 与 `{"status":"unavailable"}`，并设置 `Retry-After: 5`。两种响应都必须使用 `Cache-Control: no-store`。PR #40 进一步把总健康耗时达到五秒、SQLSTATE `53300`、SQLSTATE `57014` 与通用查询失败安全分类为不可用；结构化日志仅允许事件、结果、耗时、request ID、安全错误码、SQLSTATE 与连接池 total / idle / waiting 计数，禁止记录 URL、host、database、user、SQL、参数或原始异常。池计数只作脱敏日志，不直接把局部池压力转换成公开健康失败。

Runtime Reader 仓库边界已通过 PR #32–#35 合并并由 CI 验证，PR #36 又合并了生产健康任务的 fail-closed 门禁，PR #38 固定了已验收的 Neon provider catalog 合约。Neon 基础治理已有现场证据：已创建一份新的七天分支备份并盘点角色/数据库 ACL；`hzense_runtime` 已设置 `default_transaction_read_only = on`；未使用的 `neondb` 已撤销 ambient `PUBLIC CONNECT` / `CREATE` / `TEMPORARY`。2026-09-01 的两组 catalog-only `SELECT` 独立确认目标 `hzense` ACL 的有效权限与直接授权来源均匹配五列最小权限合约；[脱敏矩阵与查询/结果指纹](./production-evidence/2026-09-01-runtime-reader-acl.md)不包含连接信息。2026-09-03 又在受保护流程中生成并保存独立 Runtime 凭据；候选 provider-object 合约以该凭据连续两次通过目标库、`postgres`、`template1`、角色、TLS 与五列权限的[完整生产 preflight](./production-evidence/2026-09-03-runtime-reader-preflight.md)。随后五个 server-only 值仅配置到 Vercel Production；同一 `main` commit 的 Runtime-configured 部署达到 `READY`，线上 health、真实五列查询、池上限和安全日志均通过[生产验收](./production-evidence/2026-09-03-runtime-reader-production-acceptance.md)。仓库变量 `PRODUCTION_DATABASE_HEALTH_ENABLED=true` 已在验收后启用，首次手工健康任务成功；小时级调度现已生效。PR #40 于 2026-09-04 合并有界失败分类、单例 GitHub Issue 告警与受控演练入口，并在精确 Production commit 上完成 incident/recovery 验收。绿色健康任务与该 Issue 链只证明各探针时刻的应用合约，不替代 Neon PgBouncer client-capacity 或独立 provider 阈值监控。

`hzense_migrator` 是维护角色而不是 Web Runtime。Neon Tables 曾用满其旧 `CONNECTION LIMIT 5` 并触发 `53300`，因此本次将运维上限调整为 10，为 provider Web 工具和一次受控维护保留余量。该决定不向 Runtime Reader 授权、不改变 `hzense_runtime` 的 limit 20，也不改变 Web 进程池上限 1；如再次出现容量错误，应先检查 `pg_stat_activity`、连接来源与池行为，而不是继续无界提高上限。

Runtime ACL 脚本包含目标数据库范围的 destructive ACL normalization：它撤销 `PUBLIC` 的数据库 `CONNECT` / `CREATE` / `TEMPORARY`、`public` Schema、现有应用 Table / Column / Sequence 权限，并从所有非系统应用 enum types 撤销 `PUBLIC USAGE`；随后只给 `hzense_runtime` 恢复本文 allowlist。额外的跨数据库隔离也可能要求集群管理员撤销其他数据库的 `PUBLIC CONNECT` / `CREATE` / `TEMPORARY`。所有依赖 ambient `PUBLIC` 权限的非 owner 登录都可能受影响。执行前必须创建并独立验证新的 provider 分支备份，盘点整个 cluster 中每个可连接数据库的现有非 owner 有效权限并记录可回滚 ACL，为仍需工作的角色准备经过评审的直接授权；不得假设前一次 Topic 备份足以代表当前状态，也不得把目标数据库备份当作其他数据库 ACL 的回滚证据。

### Runtime ACL 恢复基线

**2026-09-08 归档边界变更：** 操作者已知情批准在当前公开仓库存放完整 ACL 基线及
无凭据恢复材料，不再要求私有归档。此明确授权仅覆盖
[`docs/production-evidence/acl/`](./production-evidence/acl/README.md) 约定的材料，
不包括密码、连接配置、原始备份 ID 或业务数据，也不允许完整 JSON 进入公开执行日志。
以下旧流程中“完整 JSON 不入仓库/仅存摘要”的默认限制由这一限定例外替代；
采集、备份验证、冻结、双重复核和恢复演练门禁不变。线上入口及当前交付状态见
[全线上维护手册](./ONLINE_MAINTENANCE.md#当前仓库-acl-公开归档)。

以后每次重新运行 Runtime ACL normalization 前，都必须先创建并在 provider 侧独立验证一个新的可恢复备份，把其真实 ID 只写入受保护环境变量 `HZENSE_RUNTIME_ACL_BACKUP_ID`，再用数据库 owner 的受保护 direct 连接执行 `pnpm db:capture:runtime-acl:production`，并把标准输出保存到访问受控、不会提交到仓库的证据位置。命令还只从现有 `DATABASE_DIRECT_URL` 与 `HZENSE_DATABASE_EXPECTED_*` 环境读取连接配置，拒绝命令行参数。Backup ID 必须通过与生产 Topic Apply 共用的严格格式与 placeholder 检查；成功输出不包含原始 ID，而只包含以 `hzense-runtime-acl-backup-reference/v1` 域分隔计算的 SHA-256 reference。输出同样不包含 URL、host、port、密码、Token、`rolpassword`、业务行或 Routine 定义。不要在命令行展开 URL，也不要把完整 JSON 粘贴进 Issue、PR、聊天或公开日志。

采集器验证 direct target 后进入有超时保护的 `REPEATABLE READ READ ONLY` 事务，并在任何 TLS/catalog 查询前把事务 `search_path` 显式固定为 `pg_catalog, pg_temp`。把 `pg_temp` 明确放在第二位可阻止 PostgreSQL 将同一 session 的临时 Relation/Type 隐式置于 catalog 之前；随后采集器验证数据库 owner 身份、无 `SET ROLE`、PostgreSQL major 与 Production TLS。它记录以下可回滚元数据，并在成功或失败后都执行 `ROLLBACK`：

- `hzense_runtime` 的非敏感属性、只读默认值及所有 incoming/outgoing membership，以及完整的 cluster role-membership graph；
- cluster 内每个数据库的 owner、连接状态、完整展开 ACL，以及每个登录角色的有效 `CONNECT` / `CREATE` / `TEMPORARY` 与 grant-option 矩阵；
- 当前目标数据库全部非系统 Schema、Table/View/Materialized View/Foreign Table/Sequence、Column、enum Type、Routine 和默认权限的 owner、ACL 默认/显式状态与展开授权；显式空的 Column ACL 会由 preserving lateral join 保留为 `aclState: "explicit"`，不会与 `NULL`/default Column ACL 混同，显式空的默认 ACL 也不会与完全不存在的默认权限行混同。

JSON 顶层和每个类别都带 SHA-256。类别记录先按字段与记录的字节序规范化；顶层状态指纹包括目标身份、全部类别及备份 reference，但有意排除 `capturedAt` 和 TLS transport evidence。因此，只有使用同一个已验证备份声明且 catalog 状态一致的第二次独立采集才会得到同一顶层指纹；更换备份声明会有意改变顶层指纹。完整 JSON 仍属于受保护运维材料；仓库最多记录经人工脱敏的时间、备份 reference、各类别数量/指纹、顶层指纹与独立复核结论。

该工具是**证据采集器，不是恢复器**：输出明确标记 `restoration: manual-review-required`、`executableSqlIncluded: false` 与 `providerApiVerified: false`，不会调用 Neon/provider API 验证备份存在或可恢复，也不会生成或执行 `GRANT`、`REVOKE`、`ALTER` 或其他恢复 SQL。Backup reference 只把操作者声明机器绑定到这份基线；provider 侧的创建、列出与恢复验证仍是独立人工门禁。操作者必须在冻结 DDL 的维护窗口中，先独立验证新的 provider 备份，再用同一 ID 采集两次并比对指纹，然后由人工根据受保护 JSON 编写、评审恢复 SQL。目标数据库快照不能证明其他数据库中的对象 ACL；本工具只从 cluster catalog 记录那些数据库自身的 ACL。任何恢复仍需在隔离副本演练，并由新的只读采集与 Runtime preflight 双重验证。

这项能力只能为**未来**维护窗口建立新基线，不能倒推出 2026-09-01 ACL normalization 之前已经缺失的历史授权。当前文档中的历史恢复材料边界仍然存在；只有找到 mutation 前仍可用的 provider branch/PITR 并独立提取，或正式接受该历史缺口并建立新的当前态基线后，才能关闭步骤 2。

PR #42 已在修复早期 CI 暴露的空 ACL 数组 SQLSTATE `22023` 后，由 [CI run 33856857848](https://github.com/hzense/tech-intelligence-hub/actions/runs/33856857848) 验证全部 job 通过，并于 `2026-09-04T09:12:27Z` squash 合并为 `main@0806e349`。精确 commit 的 Vercel Production deployment `dpl_A6Z5U3LW8fzzkH5caJzMw7oxCk6Q` 达到 `READY`；`2026-09-04T09:13:10Z` 线上 health 返回 HTTP 200、精确正文 `{"status":"ok"}`、`Cache-Control: no-store`，总耗时 `1.404646s`，所选此前十分钟路由窗口无 runtime error。该结果只证明 forward-only 工具与部署仍可运行：本轮没有从生产数据库采集 Runtime ACL baseline，没有核验 Neon/provider backup 或 PITR，也没有执行 `configure_runtime_reader.sql`、`GRANT`、`REVOKE`、`ALTER` 或任何其他生产数据库 mutation。历史恢复证据缺口因此保持开放，新的 normalization 仍被阻断。

PR #41 的最终 head `6ad92d87` 通过 [CI run 33857784633](https://github.com/hzense/tech-intelligence-hub/actions/runs/33857784633) 全部三个 job、Search `23/23`、Web 定向 `3/3` 与无 Blocker/High/Medium 的最终评审，并于 `2026-09-04T09:23:50Z` squash 合并为 `main@83654c48`。精确 commit 的 Vercel Production deployment `dpl_Ggv8pzRwXWPao2AtKfARiHUJBAVV` 达到 `READY`；线上 `/search?q=OpenAI` 返回 HTTP 200 与预期五条结果，`2026-09-04T09:25:17Z` database health 返回 HTTP 200、精确正文 `{"status":"ok"}`、`Cache-Control: no-store`、总耗时 `1.384790s`，所选此前十分钟 `/search` 与 `/api/health/database` 路由窗口均无 runtime error。该[验收](./production-evidence/2026-09-04-operations-checkpoint.md#fts-0-pr-41-production-acceptance)只确认 FTS-0 canonical projection、稳定 fingerprint、确定性进程内排序器、完全平局 ordinal type/document-ID total-order 与生产兼容性；没有应用数据库 Migration、持久化 Search Documents、创建 tokenizer/index、回填、证明 PostgreSQL query parity 或切换生产查询。上述数据库型 FTS-1 阶段仍须单独评审、实施与验收。

首次 Runtime Reader 上线必须严格按以下顺序执行。状态以 2026-09-03 的现场证据为准；生产接入及功能验收已完成，步骤 2 的恢复材料复核仍是已知证据边界，后续重新配置必须保持同一顺序：

1. ✅ `hzense_runtime` 固定属性、上述唯一 Neon control-plane membership 形态与 `default_transaction_read_only = on` 已盘点；独立 Runtime 凭据已在受保护流程中生成并保存，且未写入 SQL history、仓库或本验收文档。
2. 🟡 新的七天 provider 分支备份与 cluster 角色/ACL 盘点已完成；本次只读复核没有重新审计受保护的 pre-change ACL 恢复材料。
3. ✅ 普通 `neondb` 的 ambient 访问已隔离；生产 preflight 已用 Runtime 身份逐库确认 `postgres` 与 `template1` 各自独立的精确 provider-object 合约。以后无法匹配或发现其他可连接数据库时，上线仍会阻断。
4. ✅ 目标 ACL 当前状态已由两组独立、只读的 catalog 查询确认：数据库/Schema/type 直接 allowlist、五列 Column `SELECT`、grant option 与 `PUBLIC`/额外权限 denylist 均匹配，且没有数据库写入。该证据证明当前 ACL 状态，不声称恢复历史 mutation transaction 的时间或操作者；完整生产 preflight 仍属于步骤 5。

   经评审的配置脚本入口保留如下，只有新的受控维护窗口才允许再次执行。先从同一份已双重采集并人工评审的 JSON 读取 `backup.reference` 和顶层 `fingerprint`，分别置入受保护环境变量；`psql` 使用 `\getenv` 将它们参数化写入同一 session 的两个 custom GUC，再执行脚本：

   ```bash
   psql -X "$DATABASE_DIRECT_URL" -v ON_ERROR_STOP=1 <<'SQL'
   \getenv runtime_acl_backup_reference HZENSE_RUNTIME_ACL_BACKUP_REFERENCE
   \getenv runtime_acl_reviewed_fingerprint HZENSE_RUNTIME_ACL_REVIEWED_FINGERPRINT
   SELECT pg_catalog.set_config(
     'hzense.runtime_acl_backup_reference',
     :'runtime_acl_backup_reference',
     false
   );
   SELECT pg_catalog.set_config(
     'hzense.runtime_acl_reviewed_fingerprint',
     :'runtime_acl_reviewed_fingerprint',
     false
   );
   \i db/roles/configure_runtime_reader.sql
   SQL
   ```

   脚本在任何 ACL mutation 前把 `search_path` 显式固定为 `pg_catalog, pg_temp`，避免当前 session 的临时 Relation/Type 遮蔽 catalog，并要求两个 GUC 都是非 placeholder 的 lowercase 64-hex SHA-256；缺失或不合格式会让整个事务 fail closed。该 guard 不重新调用 provider API，也不自动证明 JSON 已由人审阅；它只防止未携带本次备份 reference 与 reviewed baseline fingerprint 的误执行。

5. ✅ 已使用 `hzense_runtime` 的受保护 pooled 连接连续两次运行独立生产 preflight；它从 `HZENSE_RUNTIME_*` 映射 URL、expected host / port / database / user，以及固定的 PostgreSQL major 18 / connection limit 20，并以 `profile: "production"` 复核 TLS、角色属性、目标 ACL、session 只读默认值及跨数据库隔离，同时连接并深检精确允许的 Neon 保留库。两次均通过且未把环境变量展开到命令行或日志；见[脱敏证据](./production-evidence/2026-09-03-runtime-reader-preflight.md)。

   ```bash
   pnpm db:preflight:runtime:production
   ```

6. ✅ 仅在 Vercel Production 配置 Web 请求需要的 URL、expected host / port / database / user；PostgreSQL major 与 connection limit 留在部署前 preflight 环境，未注入 Preview / CI，也不要求 Web 每请求查询 catalog。
7. ✅ 配置五个 Runtime Production 值后，已触发同一 `main` commit 的新 Production Deployment；对应部署在 `iad1` 达到 `READY`，构建阶段未建立数据库连接。
8. ✅ 独立首次/连续请求 `/api/health/database` 均返回 HTTP 200、正文精确为 `{"status":"ok"}`、`Cache-Control: no-store` 且成功态无 `Retry-After`；真实五列查询、池上限 1 与安全结构化日志均已验证，所选时间窗无 runtime error。
9. ✅ 步骤 8 通过后才将 GitHub 仓库变量 `PRODUCTION_DATABASE_HEALTH_ENABLED` 设置为 `true`；首次手工运行 `production-health.yml` 已成功，小时级调度现已启用。该变量不是凭据，不得替代 Vercel Production 的五个 Runtime 配置值。
10. ✅ PR #40 的 `main@0012871` 对应 Production 部署达到 `READY`；直接 health 返回精确 HTTP 200 / `{"status":"ok"}` / `no-store` / 无 `Retry-After`。受控 run 33855492933 在真实探针成功后按设计失败并创建单例 Issue #43；恢复 run 33855536113 两个 job 均成功，只向同一 Issue 添加一条恢复评论后关闭，无重复 Issue。完整脱敏证据见[2026-09-04 运维检查点](./production-evidence/2026-09-04-operations-checkpoint.md#production-database-health-alert-acceptance)。

回滚材料必须先于 destructive ACL normalization 建立。若步骤 5 失败，停止发布，不向 Vercel 写入变量；按受保护的 pre-change ACL 记录恢复授权，必要时从本次七天 provider 分支恢复。若步骤 6–8 失败，保持或恢复 `PRODUCTION_DATABASE_HEALTH_ENABLED=false`，先移除五个 Runtime Reader Production 变量并重部署上一已知健康 commit，再轮换 Runtime 凭据；若放弃本次接入，再恢复目标 ACL。七天备份到期前必须完成验收或明确执行恢复/重新备份，不能把已过期分支当作回滚证据。

## FTS-1 数据库搜索上线顺序

**2026-09-11 生产状态：** 已按显式风险接受路径完成迁移、38 条回填、十二列最小授权、
两次 Runtime 预检、21/21 shadow 比对和 `database` 模式切换。
正式部署 `dpl_DV9WMCgbHpd3ScNCwAMXzd2hAFGo` 已 READY；搜索与云端健康验收通过。
详见[切换证据](./production-evidence/acl/34535908960-1/cutover.md)。
恢复能力仍未验证，未执行全量 ACL normalization 或恢复演练；以下保留后续发布操作顺序。

FTS-1 仓库实现默认保持 `HZENSE_SEARCH_MODE=in-process`，不会在构建或 Preview 中连接
Production 数据库。生产上线是后续独立操作，并受现有 Runtime ACL 恢复证据门禁约束；门禁
解除前不得执行更新后的 `configure_runtime_reader.sql`。
2026-09-10 操作者决定不再进行本轮恢复验证，迁移与回填可以在代码评审合并后使用
[显式风险接受审批](./ONLINE_MAINTENANCE.md#fts-1-显式接受恢复未验证风险)。
它保留备份存在性/目标/期限、当前 ACL 基线、main CI、人工审批与回填指纹要求，
不把恢复标为通过，不豁免 destructive ACL normalization 的门禁。
前置只读 `acl-capture` 的对应审批格式见[线上归档说明](./ONLINE_MAINTENANCE.md#当前仓库-acl-公开归档)：
保留独立双采集与公开授权，不要求尚未生成的 ACL 指纹；采集批准不授权后续写操作。
以下恢复相关要求适用于默认严格路径；风险路径不重复安排演练，但 Runtime 最小授权
必须单独审核，不直接运行全量 normalization，后续生产检查、shadow 和功能验收不变。

1. 建立并独立验证新的 provider 备份，双重采集/评审当前 Runtime ACL baseline。
2. 以维护连接执行 `pnpm db:preflight:production`、`pnpm db:migrate`、
   `pnpm db:verify:production`；确认 `0003_search_documents_fts.sql` 已登记且 0 pending。
   Migration 会在旧 `search_documents` 非空时拒绝无损依据不足的隐式回填。
3. 运行 `pnpm db:sync:search:production:dry-run`，人工评审 projection/plan fingerprint；
   Production Apply 还必须提供 `HZENSE_SEARCH_SYNC_EXPECTED_FINGERPRINT`、
   `HZENSE_SEARCH_SYNC_EXPECTED_PLAN_FINGERPRINT` 与受保护的
   `HZENSE_SEARCH_SYNC_BACKUP_ID`，再运行 `pnpm db:sync:search:production:apply`。
4. 在已满足恢复门禁的同一冻结窗口，以 owner 执行更新后的 Runtime ACL 配置，再连续两次
   运行 `pnpm db:preflight:runtime:production`。Runtime 只获得 Topic 五列和固定 FTS 查询所需
   Search display/normalized 列的非 grantable Column `SELECT`，不获得表级权限或 embedding。
5. 在 Vercel Production 设置 `HZENSE_SEARCH_MODE=shadow` 并重部署。基线结果继续由进程内
   路径返回；结构化日志只记录双方数量和 `match` / `mismatch` / `unavailable`，不记录 query
   或内容。使用 golden corpus 与真实生产样本确认连续一致。
6. 通过评审后改为 `HZENSE_SEARCH_MODE=database` 并再次部署，验证搜索、类型过滤、数据库
   health、池上限 1、错误窗口及回滚。Database 模式查询失败时 fail closed，不静默退回旧路径。
   此模式下 `/api/health/database` 还通过同一连接池执行搜索十二列的 `LIMIT 1` 探测；
   投影为空、表不存在、查询超时或任一必需列无读取权限时返回 503，现有健康告警链随之触发。
   `in-process` / `shadow` 仍只以 Topic 为健康依赖。三种搜索模式共享 120 字符 / 24 个
   归一化去重关键词上限；超限输入显示页面提示，不进入数据库查询或 shadow 日志。
7. 回滚时把 `HZENSE_SEARCH_MODE` 恢复为 `in-process` 并重部署；数据库派生数据可以保留，
   ACL 回退必须依据受保护 baseline，不能凭记忆重建。

## 首次上线顺序

### 候选审核与发布增量（2026-09-21，待独立生产批准）

本批 `0020–0021` 新增审核/转换/签名审计私表和最小权限角色。合并代码或 Preview Ready 不自动启用审核发布；生产迁移、审核及 pipeline 连接、公钥、发布主体/任务授权和数据库公开读模式必须单独准备、审批、核验。完整变量说明和未勾选验收清单见 [候选审核与正式发布](CANDIDATE_REVIEW.md)。

默认保持 `HZENSE_REVIEW_ENABLED`、`HZENSE_CANDIDATE_PIPELINE_ENABLED` 关闭。无凭据时页面明确不可用，不退回 migrator 或其他连接。先通过只读目标/Schema/权限检查，再开放审核；真实公开发布最后单独验收。回滚先关闭新增动作，不删除追加审计，必要时显式撤回已公开版本。可信核验私钥不得进入 Web 部署。

`0020–0021` 的受保护迁移使用独立恢复策略 `accept-unverified-candidate-review`。只读 `preflight` 生成绑定生产目标、备份标识、完整 22 项迁移清单及待执行尾部集合的审批指纹；正式 `migrate` 必须在迁移锁内用同一连接和冻结产物再次核对。执行与验收状态记录在 [2026-09-22 候选审核生产启用记录](production-evidence/2026-09-22-candidate-review-production.md)。

### 历史首次上线记录

1. ✅ 已完成：导入 GitHub 仓库并按上表创建 Vercel 项目。
2. ✅ 已完成：用 PR 的 Preview Deployment 验证 Home、Daily 列表和至少一篇 Daily 详情。
3. ✅ 已完成：合并后验证 Production Deployment。
4. ✅ 已完成：添加 `hzense.com`，完成 DNS 与 SSL 验证。
5. ✅ 已完成：添加 `www.hzense.com` 并重定向到根域名。
6. ✅ 已完成：建立 canonical、sitemap、robots、错误界面与基础安全响应头。
7. 🚧 进行中：生产安全日志、小时级健康监控及单例 incident/recovery 告警链已验证；Neon provider 侧容量/阈值监控仍需补充，旧 Hosted Alpha 已确认仍为 active v6 / public，改为 owner-only 尚待显式授权。
8. ✅ 已完成：创建 Neon PostgreSQL 18 / pgvector 0.8.6 实例与受限迁移角色，使用真实 direct TLS endpoint 完成 preflight → snapshot → migrate → verify；随后解除 Vercel Production 项目连接并确认集成注入的数据库变量均不存在。
9. ✅ 已完成：以新分支备份应用并验证 `0002`，配置 `hzense_topic_sync`，完成 Topic 生产 dry run → Apply → 独立验证 → no-op 重跑。
10. ✅ 已完成功能接入：新七天回滚分支、Runtime read-only 默认值、`neondb` 隔离、Migrator 容量治理、目标 ACL 有界只读复核、独立 Runtime 凭据、目标/保留库完整 preflight、Vercel Production-only 注入、Runtime-configured 重部署及健康/读取/日志验收均已完成；持续健康门禁与 PR #40 的有界单例 incident/recovery 告警链均完成生产验证。既有凭据处理暴露风险已构成通常的轮换触发，操作者在 2026-09-04 知情选择本轮延期且本轮未读取或修改凭据/配置；这不是轮换已完成或风险已消失，轮换义务仍开放。任何新增暴露/疑似滥用、异常认证、权限主体变化或其他事件/策略触发都必须升级处理；实际轮换时必须通过受保护流程并重复同一验收。
