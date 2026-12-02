# Fieldnotes-Agents 终版架构设计规范（已对齐版）

本文档整合了对当前前端代码库（[`workspace.ts`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/domain/workspace.ts)、[`agentService.ts`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/domain/agentService.ts)、[`AgentRail.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/AgentRail.tsx)、[`OntologyStage.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/OntologyStage.tsx)、[`GraphStudioStage.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/GraphStudioStage.tsx)）的诊断与全部关键设计决策，作为后续数据库建模、后端接口与 Agent Skill 开发的基准规范。

---

## 一、核心设计共识总览（8 项已锁定决策）

| 决策维度 | 已锁定方案 |
| :--- | :--- |
| **1. 存储与部署底座** | **本地优先、云端同构**：默认通过 **PGlite（内置 `pgvector`）+ 本地目录存储**（`./.fieldnotes-data/`）实现零外部依赖启动；通过 **Drizzle ORM + `BlobStorageAdapter`** 预留 `DATABASE_URL` 与 S3/R2 接口，后续无缝切换云端 PostgreSQL。 |
| **2. 用户与课题模型** | **单研究者 + Agent、多课题隔离（Multi-Project）**：不引入冗余的多人权限表；支持创建/切换多个独立研究课题（首次启动自动种子化现有的「Case #04 东巷夜间照明」示例课题），顶栏仅增加极简课题切换器。 |
| **3. 多模态解析管线** | **V1 纯 Gemini 原生多模态 + 可插拔解析器接口**：V1 统一走 `@google/genai` 原生解析 PDF/音频/图片/视频；底层 `ModalityParserAdapter` 与锚点表结构提前按 **文字/表格/公式/图片/脚注** 细粒度块建模，方便后续无缝挂载 `PP-Structure` 等专用 PDF 版面切割器。 |
| **4. 阶段门禁节奏** | **严格 Curate-First 门禁**：上传材料**仅运行 Stage 01 切片与动态主题/线索聚类**，绝不提前消耗 Token 建图；必须等研究者在 Stage 01 筛定 `focused` 范围并在 Stage 02 触发（按钮或 Sidekick），才启动透镜提案与图谱抽取。 |
| **5. 多透镜与底图映射** | **共享底图池 + 轻量透镜投影 + 按需增量补抽**：实体/关系类型与图谱三元组存储在课题共享池中，冷启动生成 3 套推荐透镜时一次性完成并集抽取，切换预设透镜 `<10ms` 零等待；新增自定义维度时仅对增量类型做 SSE 实时补抽。 |
| **6. 图谱交互与证据性质** | **纯探索画布 + 自然语言治理**：保持 [`GraphStudioStage.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/GraphStudioStage.tsx) 零审批按钮干扰；实线（`Observed`）与琥珀色虚线（`Tension / Hypothesis`）代表**认识论证据性质**而非审批队列；合并节点、剔除失真假设、修正关系全部通过底部 Sidekick 自然语言完成并落库锁定。 |
| **7. 模型配置与订阅接入** | **顶栏零设置干扰 + Sidekick 对话式初始化卡片 + 按任务槽位绑模型**：支持 ① **Google 官方通道**（AI Studio 免费/付费 Key、Vertex ADC / AI Ultra 附赠 Cloud Credits；明确提示规避第三方包裹个人版 `agy` OAuth 的封号风险） ② **OpenAI Codex 本地订阅通道**（复用官方 `codex login` 会话跑文本推理） ③ **任意 OpenAI API 兼容接口**（自定义 `baseURL` + `apiKey` + 模型名）。 |
| **8. 交付物管理与导出** | **保持顶栏三阶段不变 + 交付物版本化落库**：所有框架/简报/时间线存入 `artifacts` 表，在 [`AgentRail.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/AgentRail.tsx) 内联卡片中支持追问局部改写、确定性引用校验、Markdown 导出及课题全量 JSON 备份包导出。 |

---

## 二、需要补齐的 Agent 能力与前端微调清单

### 1. 五大核心 Agent 能力闭环
1. **原生多模态切片与认识论边界提炼（Stage 01）**：从 PDF（含表格/图注/公式定位）、音频（ASR + 继电器异响等环境声事件时间戳）、照片（归一化 BBox `{x,y,w,h}`）、视频（关键帧与行为区间）中生成 `DataSlice`，在无本体先验下对齐课题级 `Themes` 与 `Cues`，并推理每条切片的 **`boundary`（能证明什么 vs 不能单独证明什么）**。
2. **冷启动对比透镜归纳与增量回填（Stage 02）**：基于 Stage 01 筛出的聚焦切片池，自动归纳 3 套互补理论透镜；当用户通过 Sidekick 新增自定义维度时，自动触发针对该维度的增量抽取，解决当前前端新增类型后实例数为 `0` 的断点。
3. **跨模态实体共指消解与稳定坐标布局（Stage 02 → 03）**：结合语义向量与时空/编号线索，将不同模态下的同一对象归并至同一 `CanonicalNode`，并由服务端计算稳定的分层布局坐标（取代 [`GraphStudioStage.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/GraphStudioStage.tsx#L40-L48) 中的硬编码 `FIXED_COORDS`）。
4. **跨源张力推理、自然语言图谱治理与田野盲区诊断（Stage 03）**：跨源比对时间戳与断言极性以发现 `CONTRADICTS`（冲突张力）和 `CAUSES`（机制假设），区分 `observed` 实线与 `tension / hypothesis` 虚线；识别孤证与断链生成 `EvidenceGapAction[]`；响应 Sidekick 指令执行合并/纠错并写入覆盖锁。
5. **流式工具编排与严格引用校验写作（全局 Sidekick）**：以 SSE 流实时驱动 [`AgentRail.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/AgentRail.tsx#L481-L530) 的步骤状态与 `PageUpdateNotice`，生成交付物时强制校验 `citedNodeIds` / `citedEdgeIds` 合法性并支持局部章节迭代。

### 2. 前端极简衔接改动点（严守现有 Apple Liquid Glass 视觉风格）
* **[`TopNav.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/TopNav.tsx)**：在左侧 `FieldNotes` 旁增加轻量课题下拉胶囊（切换课题 / 新建空白课题 / 导出课题 JSON），不加任何设置齿轮图标。
* **[`AddSourceModal.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/AddSourceModal.tsx) & 媒体回放**：新增真实文件拖拽上传（PDF / MP3 / WAV / JPG / PNG / MP4）及切片解析进度展示；将 [`SourcesStage.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/SourcesStage.tsx) 与 [`GraphStudioStage.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/GraphStudioStage.tsx) 中的模拟正弦波计时器升级为对接本地流媒体接口的真实时间段回放（兼容无音频文件时的降级演示）。
* **[`OntologyStage.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/OntologyStage.tsx)**：强化 `coldStart` 空状态卡片——显示当前已就绪的 `focusedSliceCount` 条聚焦切片，提供一键 **「从聚焦切片归纳研究透镜」** 按钮（呼应 Curate-First 门禁）。
* **[`AgentRail.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/AgentRail.tsx)**：支持渲染 **初始化模型配置内联卡片 (`SidekickModelSetupCard`)**，并把 [`App.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/App.tsx#L184-L210) 的 `setTimeout` 替换为真实 SSE 客户端监听。

---

## 三、后端数据库与本地/云端同构存储设计

### 1. 存储目录与同构抽象
* **本地默认模式**：
  * `./.fieldnotes-data/pgdata/`：PGlite 嵌入式 Postgres 数据目录（内置 `CREATE EXTENSION IF NOT EXISTS vector;`）。
  * `./.fieldnotes-data/blobs/<project_id>/`：多模态源文件、抽帧缩略图与裁剪图存储目录，通过 Express `Range` 流式路由对外提供按秒定位回放。
* **云端切换端口**：
  * 配置 `DATABASE_URL=postgres://...` 时，Drizzle ORM 自动切换至标准 `node-postgres` 连接池；配置 `S3_BUCKET` 时，`BlobStorageAdapter` 自动切换至 S3/R2 预签名 URL，业务层与 Skill 层代码**零改动**。

### 2. 数据库核心 ER 模型

```mermaid
erDiagram
    PROVIDER_PROFILES ||--o{ TASK_MODEL_BINDINGS : "powers"

    PROJECTS ||--o{ SOURCES : "contains"
    PROJECTS ||--o{ PROJECT_THEMES : "clusters"
    PROJECTS ||--o{ ONTOLOGY_ENTITY_TYPES : "pools"
    PROJECTS ||--o{ ONTOLOGY_RELATION_TYPES : "pools"
    PROJECTS ||--o{ ONTOLOGY_LENSES : "frames"
    PROJECTS ||--o{ CANONICAL_NODES : "resolves"
    PROJECTS ||--o{ USER_GRAPH_OVERRIDES : "locks_edits"
    PROJECTS ||--o{ ARTIFACTS : "versions"
    PROJECTS ||--o{ AGENT_MESSAGES : "logs"

    SOURCES ||--o{ SOURCE_ANCHORS : "parses_into"
    SOURCES ||--o{ DATA_SLICES : "yields"
    SOURCE_ANCHORS ||--o{ DATA_SLICES : "grounds"

    ONTOLOGY_LENSES ||--o{ LENS_TYPE_MEMBERSHIPS : "selects"
    ONTOLOGY_ENTITY_TYPES ||--o{ LENS_TYPE_MEMBERSHIPS : "included_in"
    ONTOLOGY_RELATION_TYPES ||--o{ LENS_TYPE_MEMBERSHIPS : "included_in"

    CANONICAL_NODES ||--o{ ENTITY_MENTIONS : "aggregates"
    ONTOLOGY_ENTITY_TYPES ||--o{ ENTITY_MENTIONS : "classifies"
    DATA_SLICES ||--o{ ENTITY_MENTIONS : "evidences"

    ONTOLOGY_RELATION_TYPES ||--o{ RELATION_TRIPLES : "classifies"
    CANONICAL_NODES ||--o{ RELATION_TRIPLES : "connects"
    RELATION_TRIPLES ||--o{ TRIPLE_SLICES : "supported_by"
    DATA_SLICES ||--o{ TRIPLE_SLICES : "backs"
```

### 3. 核心表结构设计要点

1. **模型与任务路由配置表 (`provider_profiles`, `task_model_bindings`)**
   * `provider_profiles`：`id`, `kind` (`gemini_api | vertex_adc | openai_compatible | codex_cli`), `label`, `base_url`, `api_key_encrypted`（本地加密存储）, `extra_config_json`, `enabled`。
   * `task_model_bindings`：将 **4 个能力槽位**（`multimodal_ingest` 多模态切片、`fast_extract` 快速筛选与抽取、`deep_reasoning` 透镜提案与张力推理、`embedding` 向量嵌入）分别绑定到具体的 `provider_id` + `model_id`（例如：多模态走 Gemini Flash/Pro，深度推理走 Codex 订阅或自配 OpenAI 接口模型）。
2. **多模态信源与兼容 `PP-Structure` 的细粒度锚点表 (`sources`, `source_anchors`)**
   * `source_anchors`：`id`, `source_id`, `anchor_kind`（枚举涵盖：`paragraph | speaker_turn | table | formula | figure | footnote | audio_segment | audio_event | image_region | video_keyframe`）, `page_no`, `locator`, `start_sec`, `end_sec`, `bbox_json`（`{x, y, w, h}` 归一化坐标，同时兼容图片区域与未来 `PP-Structure` 的 PDF 版面框）, `speaker`, `raw_text`, `structured_payload_json`（存放表格 Markdown / 公式 LaTeX / 裁剪子图 URI）。
3. **切片与课题级动态主题表 (`data_slices`, `project_themes`)**
   * `project_themes`：`id`, `project_id`, `slug`, `label`, `takeaway`（对应 [`SliceDistributionChart.tsx`](file:///home/antigravity/archiejc/Fieldnotes-Agents/src/components/SliceDistributionChart.tsx#L45-L49) 的一句话副标题）, `origin`。
   * `data_slices`：包含 `signals TEXT[]`、`theme_ids TEXT[]`、`epistemic_boundary`、`focused BOOLEAN` 及 `embedding vector(768)`（或可变维向量索引）。
4. **共享本体池与透镜成员表 (`ontology_entity_types`, `ontology_relation_types`, `ontology_lenses`, `lens_type_memberships`)**
   * 实体类型与关系类型归属 `project_id` 共享池，多个 Lens 通过 `lens_type_memberships` 复用公共类型并组合专属类型。这样冷启动并集抽取后，切换不同 Lens 只是毫秒级关联过滤，完全无需重复请求大模型。
5. **规范实体、关系性质与自然语言覆盖锁 (`canonical_nodes`, `entity_mentions`, `relation_triples`, `user_graph_overrides`)**
   * `canonical_nodes`：`id`, `project_id`, `canonical_name`, `aliases TEXT[]`, `primary_type_id`, `layout_x`, `layout_y`, `merged_into_id`, `embedding`。
   * `relation_triples`：使用 `edge_nature`（`'observed' | 'tension' | 'hypothesis'`）直接表达认识论性质，附带 `evidence_note`、`confidence` 与 `active BOOLEAN`。
   * `user_graph_overrides`：当研究者在 Sidekick 用自然语言要求“合并节点 A 和 B”、“删掉某条牵强假设”、“修改某实体类别”时，记录不可变覆盖规则，确保后续增量补抽或透镜重算永远尊重研究者的修改。
6. **版本化交付物与会话轨迹表 (`artifacts`, `agent_messages`, `agent_skill_runs`)**
   * `artifacts`：支持同一交付物类型（`framework | design | contradictions | timeline | custom`）保存 `version_no`、`parent_artifact_id`、`sections_json`、`evidence_gaps_json` 与导出 Markdown，方便在 Sidekick 内连续追问“把第 2 节改得更聚焦硬件根因”。

---

## 四、主要 Agent Skill 模块架构（`SKILL.md` + `schema.ts` + `handler.ts`）

后端采用插件化目录结构 `server/skills/<skill-name>/`，每个目录包含：
* `SKILL.md`：YAML 元数据（名称、触发阶段、绑定的模型槽位 `slot`、输入输出简述）+ 领域方法论 Prompt 与认识论约束示例；
* `schema.ts`：Zod 强类型输入输出契约（自动编译为 Gemini `responseSchema` 或 OpenAI Structured Outputs JSON Schema）；
* `handler.ts`：确定性数据库读写、向量召回、后置校验与前端 `state_patch` 组装逻辑。

```mermaid
flowchart LR
    Input["研究者交互 / Sidekick 对话"] --> Router["sidekick-orchestrator<br/>(意图路由 + 模型槽位调度 + SSE 流)"]

    subgraph Stage01["Stage 01 · Curate 门禁内"]
        SK1["multimodal-slicer<br/>[slot: multimodal_ingest]"]
        SK2["curation-scoper<br/>[slot: fast_extract]"]
    end

    subgraph Stage02["Stage 02 · Ontology 解锁后"]
        SK3["ontology-architect<br/>[slot: deep_reasoning]"]
        SK4["kg-extractor-resolver<br/>[slot: fast_extract + embedding]"]
    end

    subgraph Stage03["Stage 03 · Graph 探索与合成"]
        SK5["epistemic-auditor<br/>[slot: deep_reasoning]"]
        SK6["graph-curator<br/>[slot: fast_extract]"]
        SK7["grounded-synthesizer<br/>[slot: deep_reasoning]"]
    end

    Router --> SK1 & SK2 & SK3 & SK6 & SK7
    SK3 -->|"冷启动3透镜并集 / 新增自定义维度"| SK4
    SK4 -->|"规范节点 + 提及 + 基础事实边"| SK5
```

### 七大核心 Skill 模块职责明细

| # | Skill 目录名 | 模型槽位 | 核心输入 → 输出与硬性护栏 |
| :--- | :--- | :--- | :--- |
| **0** | `model-onboarding`<br>*(内置系统引导)* | 无需模型 | **职责**：首次启动未检测到可用凭据，或用户输入“配置模型 / 切换接口”时，在 Sidekick 内联弹出 `SidekickModelSetupCard`。<br>**护栏**：清晰标注 Google 个人版 AI Pro/Ultra 订阅因 2026 年政策迁移至 `agy` 且严禁第三方包裹个人 OAuth（防封号），引导使用 AI Studio Key / Cloud Credits / Vertex ADC；同时支持一键检测本机 `codex login` 订阅状态及测试任意 OpenAI 兼容 `baseURL` 连通性。 |
| **1** | `multimodal-slicer` | `multimodal_ingest` + `embedding` | **职责**：通过 `ModalityParserAdapter` 解析原始文件生成 `source_anchors` 与 `data_slices`，复用或动态扩展课题 `project_themes` 与 `signals`，生成认识论边界 `epistemic_boundary`。<br>**护栏**：**Curate-First 铁律**——到此为止立即返回 Stage 01，绝不自动越界调用图谱抽取；所有切片必须具备真实页码/时间戳/BBox 锚点。 |
| **2** | `curation-scoper` | `fast_extract` + `embedding` | **职责**：将自然语言筛选需求编译为「结构化维度（Modality/Source/Cue/Theme）+ `pgvector` 语义相似度」混合查询，更新 `data_slices.focused` 并推送 `PageUpdateNotice`。 |
| **3** | `ontology-architect` | `deep_reasoning` | **职责**：① 冷启动时读取当前聚焦切片池，一次性设计 **3 套视角互补的研究透镜**（含一句话 `tagline` 及严谨的 Domain→Range 关系定义）；② 对话式演进自定义实体/关系类型并自增 `schema_version`，随后自动链式唤醒 `kg-extractor-resolver` 仅对增量类型补抽。 |
| **4** | `kg-extractor-resolver` | `fast_extract` + `embedding` | **职责**：按目标实体/关系类型集合扫描聚焦切片，抽取 `EntityMention` 与直接观测边（`edge_nature: 'observed'`）；结合向量相似度与上下文线索做**跨模态实体共指消解**归并至 `CanonicalNode`，并为新节点计算不重叠的空间坐标 `(layout_x, layout_y)`。<br>**护栏**：执行前先加载 `user_graph_overrides`，严禁复活被用户删除的边或拆开被用户合并的实体。 |
| **5** | `epistemic-auditor` | `deep_reasoning` | **职责**：跨源扫描切片集合与观测底图，专门推理**跨模态状态冲突**（`edge_nature: 'tension'`，如工单白天结案 vs 夜间现场未亮）与**机制假设**（`edge_nature: 'hypothesis'`，如氧化触点导致断电）；同时检测图谱中的单源孤证与未闭环链路，生成可点击的 `EvidenceGapAction[]`。 |
| **6** | `graph-curator` | `fast_extract` | **职责**：承接 Stage 03 纯自然语言图谱治理指令（如 *"把东巷口和东巷交叉口合并"*、*"删掉这条牵强的因果虚线"*、*"把某个节点改归到治理盲区类别"*、*"把这条假设改为已确认事实"*），原子更新图谱表并写入 `user_graph_overrides`，实时刷新画布与右侧卷宗。 |
| **7** | `grounded-synthesizer` | `deep_reasoning` | **职责**：基于当前激活子图起草或**按章节局部改写**交付物（`framework | design | contradictions | timeline | custom`），存入 `artifacts` 新版本。<br>**护栏**：内置**确定性引用校验器**——自动剔除任何不存在于当前子图中的幻觉 `citedNodeIds` / `citedEdgeIds`，并在行文中自动区分实线客观事实与虚线张力/假设。 |
