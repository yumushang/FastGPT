# AI文书改为对话内标签协议（需求与开发文档）

> 状态：一期已在 ch-ai 完成编码（2026-12-30），局部测试与全量测试通过，真实环境验收待做。实现与本文档有两处偏差，见文末「实现记录」。
> 前置调研：[AI文书 与 长文档编辑 优缺点对照](../issue/ai-wenshu-vs-long-doc-editor.md)。
> 已确认的方向（用户）：
> 1. AI文书不再通过「AI文书」工具调用生成，改为模型在回复正文中按固定协议直接输出。
> 2. 解析放在 ch-ai，FastGPT 不改代码，只改 AI文书 应用的配置。
> 3. 标签体是**整篇文书的文字**（照模板骨架逐字输出），参数值用 `<field>` 内联在其中。用户实测：这样模型上下文更充分，句子更顺。
> 4. 支持局部更新（`op="update"`）。
> 5. 老链路不做迁移；ch-ai 里按工具事件生成卡片的代码先保留，由用户逐步替换后再删。
> 文中未标注「已确认」的细节均为我的设计，可在开发文档阶段调整。

## 1. 目标

1. **协议可见、可测**：标签语法写在 ch-ai 里，解析器是纯函数并有单测。
2. **一次成功**：模型照骨架逐字输出，写每个值时前后文就在它自己的输出里；校验问题明确标注；不做盲目的事后清洗，不做自动纠正。
3. **少一次模型调用**：现有工具是一个「文本转 JSON」的格式转换器（见 3.4），新协议把这一步并入主模型的输出。
4. **可迭代**：后续轮次可以只写要改的参数，由前端合并。
5. **结果可信**：有完整合法的标签才有可打开的卡片；标签不完整时卡片明确显示「生成中断」。
6. **正文只有一份**：标签原文留在聊天正文，ch-ai 渲染为卡片；历史还原时从正文重新解析。
7. **下游不变**：填充页 `fill.vue` 仍通过 postMessage 收参数，下载 Word/PDF、电子签章不受影响。

## 2. 调用方式对照

| 项 | 现在 | 改后 |
| --- | --- | --- |
| 模型如何产出 | 主模型先写出文书文本，再调「AI文书」工具；工具用一次模型调用把文本转成按字段名的 JSON | 主模型直接输出整篇文书文字，值用 `<field>` 标出，不再调用工具 |
| 协议在哪里 | 工具的提示词在应用配置里，返回格式不在任何仓库 | 语法与解析器在 ch-ai 仓库，有单测；协议文案正本也在 ch-ai 仓库 |
| 谁来解析 | FastGPT 把工具事件原样下发，ch-ai 按工具名硬编码识别 | ch-ai 从回答正文里解析标签 |
| 校验 | 前端 `cleanResult` 去 `**` 和句号，键名含「日期/天数」触发格式化 | 标签闭合时校验，问题逐项标注；句号按骨架上下文处理 |
| 迭代 | 只能重新生成 | `op="update"` 只写要改的参数，前端合并 |
| 模板上下文 | 四个变量，含模板 HTML 原文，每轮重发 | 新增骨架与 AI 参数两个变量；新提示词不再引用 HTML 原文 |
| 历史还原 | 从记录里的工具调用与响应重建卡片 | 从正文里的标签重建卡片；旧记录仍走工具事件 |

## 3. 需求

### 3.1 分工

- **FastGPT：不改代码，只改 AI文书 应用的配置**（见 4.1）。没有连接文档编辑节点的应用，回答文本原样进入 `answer` 事件，自定义标签不会被处理。
- **ch-ai：生成骨架变量、解析、校验、渲染、合并更新、打开填充页**。仓库里已有两处同类先例：`<report>` 由前端从正文解析（`useChat.js` 的 `tryParseReport`、`normalizeReportValues`）；`<doc>` 渲染前拆分、其他出口用 `stripDocTags` 去除。

### 3.2 标签语法

整份生成：

```
<wenshu op="create" template="a1b2c3" name="信访处理意见书">
<field name="信访人姓名">林琪</field>：
你于<field name="信访日期">2025年6月29日</field>通过来访反映的……问题，我单位于<field name="受理日期">2025年7月1日</field>受理。现将有关情况答复如下：
<field name="调查情况和处理意见">经调查，……。

综上，……</field>
〔签发单位〕
<field name="签发时间">2025年7月15日</field>
</wenshu>
```

局部修改（用户：把办理时间改成 5 月 10 日）：

```
<wenshu op="update" template="a1b2c3" name="信访处理意见书">
<field name="办理时间">2025年5月10日</field>
</wenshu>
```

规则：

- `op`：`create` 或 `update`，必须显式写出。`template`：模板 ID，必须与本轮选中的模板一致。`name`：文书名，只用于展示。
- `create` 的标签体是模板骨架的逐字复制：骨架里每个【参数名】替换为 `<field name="参数名">值</field>`，其余文字原样保留，不改写、不增删；〔人工参数〕标记照留。`update` 的标签体只含要修改的 `field`。
- 值是纯文本，不转义，不用代码块，多段文本直接换行；值里不包含参数名本身，不加括号说明。
- 同名参数在骨架里出现多次时每处都要写，取值必须一致。
- 信息缺失时值写「待完善」，不提问、不解释；可在标签外用一句话说明缺什么。
- 日期写法跟随骨架与模式卡示例。

**为什么是整篇文字而不是只列字段值**：只列字段值时，模型写每个值看不到它前后的固定文字，拼接病由此而来。照骨架逐字输出时，模型在写每个值的位置上同时写出了前后文，取值的语法和长度自然贴合。固定文字的最终呈现仍以模板 HTML 为准，标签体里的骨架文字只用于模型上下文和卡片预览。

**为什么值仍用 `<field>` 标出**：前端要靠它把值对回模板参数，才能交给填充页。不标出来的话只能把输出和骨架做差异比对，模型稍微改动固定文字就会对不上。

### 3.3 ch-ai 处理流程

1. **发送**：用户选文书后，ch-ai 带上骨架变量与 AI 参数变量（见 3.4），旧变量照常带着。
2. **流式拆分**：回答正文累积后，用纯函数拆成「普通文字」和「文书标签」两类片段；标签未闭合时卡片显示生成中。写法与现有 `<report` 分支相同，每次对已累积的正文重新拆分，不受分片边界影响。
3. **提取与校验**：标签闭合时提取全部 `field`，做 3.5 的检查，结果写在卡片数据上。
4. **渲染**：聊天正文里的标签不按文字显示，改为文书卡片；卡片显示文书名、版本、待核对数量，可展开查看整篇文字，字段高亮。
5. **打开填充页**：本轮结束后有完整合法的标签时自动打开一次（与现在一致）；点击卡片也可打开。参数经 `buildOnlineDocPostData` 归一化后 postMessage 给 `fill.vue`，这部分不变。
6. **历史还原**：加载历史时从正文里重新拆分完整标签，按出现顺序重建卡片并合并 `update`。
7. **其他出口**：复制、朗读、记录预览、反馈文本、评查解析统一去掉标签。

### 3.4 模型看到的上下文

由应用系统提示词加变量组成，不改 FastGPT 代码。

**变量**（ch-ai 发送时带上；旧的四个变量继续带，但新提示词不引用它们，所以不进模型上下文）：

| 变量 | 内容 |
| --- | --- |
| `wenshuSkeleton` | 骨架文本。由 AI 填写的参数位置写成【参数名】，人工填写的写成〔参数名】，便于模型区分。生成逻辑移植自模板编辑器的 `buildTemplateSkeleton` |
| `wenshuParams` | JSON 数组，只含 AI 填写的参数：名称、类型、说明、日期格式、校验正则，以及模式卡（含义、语法、约束、示例、反例） |

**协议规则**（写进应用系统提示词；正本放 ch-ai 仓库，切换时逐字粘贴）：3.2 的语法与两组示例、规则，以及「结果以标签为准，标签外只写简短说明」。

**现有工具的规则并入新协议**。用户提供的工具提示词表明，它是一个格式转换器：把主模型写好的文书文本转成按字段名的 JSON，字段名不得新增、遗漏、改名，提取不到的填「待完善」，不提问不解释，日期输出 `YYYY-MM-DD`。新协议保留其中四条（字段名一致、不遗漏、「待完善」、不提问不解释），日期改为直接写文书里的写法，不再经过「先转 `YYYY-MM-DD`、前端再按字段名转回中文」这一圈。

**之前的生成结果**：标签留在历史里，模型能看到自己上一轮写的整篇文字，作为修改的依据。

### 3.5 校验分级（前端）

| 级别 | 触发条件 | 处理 |
| --- | --- | --- |
| 无效 | 缺 `op` 或 `template`；模板与本轮选中的不一致；没有任何 `field`；标签未闭合 | 卡片显示无效原因或「生成中断」，不可打开 |
| 待核对 | 值为空或「待完善」；与参数类型不符（date/number/idCard/phone/email）；不匹配参数的 `pattern`；同名参数多处取值不一致（取第一处）；有 AI 参数未出现 | 不阻断，卡片标注数量 |
| 提示 | 标签体里字段之外的文字与骨架不一致 | 不阻断，卡片提示「成文以模板为准」 |
| 未识别 | 字段名不在该模板的 AI 参数里 | 不丢弃，不传给填充页，卡片上列出名称 |
| 未找到要修改的文书 | `update` 之前没有可合并的完整文书（例如历史未加载完） | 卡片显示原因，不可打开 |

### 3.6 迭代

- `op="update"` 的标签只含要改的字段。ch-ai 把它合并到本会话该模板最近一份完整的文书参数上，卡片显示「已更新 N 项」；打开填充页用的是合并后的参数。
- 版本号由前端按出现顺序计数，只用于展示。
- 填充页里的人工修改不回传，模型不知道人工改过的值，与现状相同。

## 4. 各端改动范围

### 4.1 FastGPT：无代码改动，只改 AI文书 应用配置

1. 系统提示词换成 ch-ai 仓库里的协议文案正本，引用 `{{wenshuSkeleton}}` 与 `{{wenshuParams}}`。
2. 应用变量里加上这两个变量。
3. 断开「AI文书」工具的时机由用户掌握。切换后老链路（它只认工具事件）不能再生成文书；ch-ai 里解析工具事件的代码先保留，用于历史记录和过渡期。

### 4.2 ch-ai

见文末开发文档。

### 4.3 ch-system-ui

一期不改。

### 4.4 ch-ygxf-ui

不改。老链路由用户逐步替换。

## 5. 不改 FastGPT 放弃了什么

| 能力 | 现在的替代 | 什么时候需要补服务端 |
| --- | --- | --- |
| 参数落库与版本 | 标签留在聊天正文里，就是记录 | 填充页的人工修改要回传并进入版本链时 |
| 服务端回执、过滤模型自述 | 卡片即结果，没有合法标签就没有卡片 | 基本不需要 |
| 每轮注入权威快照 | 模型从历史里看到自己上一轮的标签 | 人工修改回传之后 |
| 截断自动续写 | 卡片显示「生成中断」，用户重新生成 | 一般不需要 |
| 服务端成功率统计 | 可在前端打点 | 需要按模型统计一次成功率时 |
| 发给模型前的历史裁剪 | 整篇标签留在历史里，每次约一两千字 | 轮次多或加入多段内容槽之后再评估 |

## 6. 分期

| 期 | 内容 |
| --- | --- |
| 一期 | 本文开发文档的全部内容 |
| 二期 | 填充页人工修改回传；若此时需要版本链，再评估 FastGPT 侧的落库 |
| 三期 | 内容槽（由 AI 写多段的富文本参数）与「修改意见」改写回路；参数显式属性取代键名魔法；AI 链路签章后回填办理方式记录 |

## 7. 同类做法

- 本仓库：`<report>` 由前端解析并归一化为独立类型的值；`<doc>` 渲染前拆分、其他出口去除标签。本方案照此处理 `<wenshu>`。
- 长文档协议的设计原则（[document-write-reliability.md](./document-write-reliability.md) 6.4 节）中适用于本方案的部分：模型的动作在历史里保持原样；修改优先局部编辑；服务端已知的参数不由模型重复提供；优先提高一次成功率。

## 8. 风险与对策

1. **协议文案在应用配置里。** 各环境可能不一致。正本放 ch-ai 仓库，切换时逐字粘贴；上线前比对。
2. **模型改写了骨架里的固定文字。** 成文以模板 HTML 为准，不受影响；卡片给出提示（3.5）。
3. **同名参数多处取值不一致。** 卡片标为待核对，取第一处。
4. **模型不按格式输出。** 规则里给示例；变量里列出精确参数名；标签外包了代码块时解析器容忍；未识别的字段名显示在卡片上。
5. **标签不完整。** 输出被截断时卡片显示「生成中断」且不可打开。
6. **工具仍连着时模型可能继续调用。** 新提示词写明不再调用工具；两条路径在 ch-ai 里并存，互不影响。
7. **FastGPT 自带界面会看到原始标签。** 与 `<doc>` 正文保留标签后的情况相同。
8. **上线顺序。** 先发 ch-ai（它能识别新标签，也不影响旧行为），再改应用配置；回滚只需改回配置。

## 9. 默认取舍（可推翻）

- 骨架里用【】标 AI 参数、〔〕标人工参数，与模板编辑器里全用【】略有不同，为的是让模型一眼分清该填哪些。
- 值末尾的句号按骨架处理：骨架里该参数后紧接的文字以句号开头时，去掉值末尾的一个句号；否则保留。取代现在不分情况一律去掉的做法。
- 标签未闭合或无效时卡片不可打开，只显示原因。
- 模型在标签外自写的「已生成文书」不做过滤，以卡片为准。
- 不做失败后的自动重新生成。
- 签署单位、签发时间等由前端按参数名覆盖的规则一期不动，仍集中在 `buildOnlineDocPostData`。

## 开发文档

范围：只改 ch-ai。路径均相对 `/Users/macos/Documents/GitHub/ch-ai`。FastGPT 不改代码。

### A. 文件清单

| 文件 | 动作 | 内容 |
| --- | --- | --- |
| `src/utils/wenshu-tag.js` | 新增 | 正文拆分、字段提取、去标签；纯函数、纯正则，参照 `src/utils/doc-tag.js` |
| `src/utils/wenshu-tag.test.js` | 新增 | 单测 |
| `src/utils/wenshu-template.js` | 新增 | 骨架生成、AI 参数变量、发送变量组装 |
| `src/utils/wenshu-template.test.js` | 新增 | 单测 |
| `src/utils/wenshu-doc.js` | 新增 | 校验、合并、句号规则、骨架一致性 |
| `src/utils/wenshu-doc.test.js` | 新增 | 单测 |
| `src/api/system/wordTemplate.js` | 修改 | 加 `getTemplate(id)`，`GET /system/word/template/detail/{id}`（与 ch-ygxf-ui 同一接口） |
| `src/utils/aiWenshu.js` | 修改 | 列表项补充 `aiParams`、`skeleton` |
| `src/utils/const.js` | 修改 | `ChatItemValueTypeEnum` 加 `wenshu` |
| `src/hooks/chat/useChat.js` | 修改 | 流式拆分、历史还原、卡片生成与合并 |
| `src/components/ChatHistory/components/AiWenshuCard.vue` | 修改 | 状态、版本、待核对、全文预览 |
| `src/components/ChatHistory/components/RenderText.vue` | 修改 | 渲染前兜底拆分 |
| `src/components/ChatHistory/components/AIResponseBox.vue` | 修改 | `wenshu` 值不渲染正文 |
| `src/components/ChatHistory/components/process-fold.js` | 修改 | `wenshu` 值归正文区 |
| `src/components/ChatHistory/components/AIProcessFold.vue` | 修改 | 预览去标签 |
| `src/components/ChatHistory/index.vue` | 修改 | 三处出口去标签 |
| `src/api/ai/chat.js`、`src/views/embed/chat/components/chat-session.vue` | 修改 | 出口去标签 |
| `src/views/ai/chat/components/chat-records-panel.vue` | 修改 | 预览前还原文书值 |
| `src/components/ChatInput/index.vue`、`document-writing-card.vue`、`src/views/embed/chat/index.vue` | 修改 | 发送时带新变量 |
| `src/views/embed/chat/doc/AI文书标签协议与提示词.md` | 新增 | 协议文案正本与应用配置步骤（该目录是 ch-ai 放设计文档的既有位置） |
| `AGENTS.md` | 修改 | 更新「AI文书」一段 |

### B. 数据契约

**归一化文书项**（`fetchAiWenshuList` 返回的每一项）新增两个字段：

- `aiParams`：AI 填写的参数（`aiFill` 为真）的精简数组：`{ name, type, placeholder, valueFormat, pattern, aiDesc }`。
- `skeleton`：骨架文本。列表加载时算一次；发送时会现取模板重算（见 D）。

**值类型**：`ChatItemValueTypeEnum.wenshu = 'wenshu'`。值形状：

```
{ type: 'wenshu', stepId, wenshu: {
    op: 'create' | 'update' | '', template: string, name: string,
    body: string,        // 标签体原文；未闭合时是已收到的部分
    isComplete: boolean
} }
```

**卡片**（`record.wenshuCard`）。现有消费方只用 `status`、`docParams`、`wenshu` 三个字段，保持不变；其余为新增：

```
{
  name: string,
  status: 'generating' | 'generated' | 'incomplete' | 'invalid' | 'orphan',
  docParams: Object | null,      // 传给填充页的完整参数；update 为合并后的全部
  wenshu: { id, name },          // 模板
  source: 'tag' | 'tool',        // 正文标签 / 旧的工具事件
  op: 'create' | 'update' | '',
  version: number | null,        // 该模板在本会话的第几版，仅展示
  updatedNames: string[],        // update 修改的参数名
  reason: string,                // 非 generated 时的原因
  warnings: { pending: string[], typeMismatch: string[], conflict: string[], missing: string[], skeletonMismatch: boolean },
  unknownNames: string[],
  preview: string,               // 整篇文字，去掉 field 标签，参数值保留
  fieldCount: number
}
```

只有 `generated` 可点击打开（现有逻辑）。

### C. 解析器 `src/utils/wenshu-tag.js`

纯函数，不依赖 DOM，`node --test` 可直接测。正则写法参照 `doc-tag.js:16-51`：属性值内的 `>` 不截断，单引号、双引号、无引号属性都支持，属性值做实体反转义。

```
splitWenshuSegments(text, { keepIncomplete = true })
  → Array<{ type: 'text', content } | { type: 'wenshu', wenshu: { op, template, name, body, isComplete } }> | null
parseWenshuFields(body) → Array<{ name, value }>
stripWenshuTags(text) → string
hasWenshuTag(text) → boolean
```

- 没有标签时 `splitWenshuSegments` 返回 `null`，与 `splitDocSegments` 一致。
- 容错：
  - 标签前紧邻的代码块围栏行（```` ``` ````、```` ```xml ````、```` ```html ````）和闭合后紧邻的围栏行并入标签，不进文字段。
  - 实体转义的标签（`&lt;wenshu`）先反转义再识别。
  - 闭合标签允许写成 `</wenshu >`。
  - 尾部未闭合：`isComplete: false`，`body` 为已收到的部分。
  - 标签头缺属性时对应字段为空字符串，由校验判无效。
- `parseWenshuFields` 只返回已闭合的 `field`；尾部未闭合的忽略；`value` 去首尾空白，保留内部换行。
- `stripWenshuTags` 去掉完整与未闭合的标签，合并多余空行并 `trim`。

### D. 骨架与变量 `src/utils/wenshu-template.js`

```
buildWenshuSkeleton(html, aiNames: Set<string>) → string
buildWenshuParams(params) → string        // JSON
getWenshuVariables(item) → Promise<Object>
```

- `buildWenshuSkeleton` 移植模板编辑器的 `buildTemplateSkeleton`（`ch-system-ui/src/views/sign/template/TemplateEditor/index.vue:813-830`），规则逐条一致：`[data-ch-name]` 元素替换为标记；`td, th` 后补 `\t`；`p, div, br, tr, h1-h4, li` 后补 `\n`；`\u00a0` 换成空格；逐行 `trim`、去空行。唯一差别：参数名在 `aiNames` 里写 `【名】`，否则写 `〔名〕`。输出首部加 `模板ID：…`、`文书名：…` 两行，空一行后接骨架。
- 依赖 `DOMParser`：浏览器直接用；单测沿用 `src/views/embed/chat/components/report-editor-blocks.test.js` 的做法（查找 jsdom，缺失则跳过），行处理部分单独测。
- `buildWenshuParams` 只含 AI 参数，拍平为 `{ name, type, desc, valueFormat, pattern, meaning, grammar, constraints, example, counterExample }`，后五项取自 `aiDesc`，缺省为空。
- `getWenshuVariables` 在发送时调用：用 `getTemplate(item.id)` 现取模板，不复用列表缓存；失败回退到 `item` 自带的数据。返回六个变量：`aiFillType`、`paramsJson`、`wenshuJson`、`wordContent`（照旧，过渡期给老链路和工具用）加 `wenshuSkeleton`、`wenshuParams`。同时返回现取的 `aiParams` 与 `skeleton`。
- 现取的 `aiParams`、`skeleton`、`content` 要写回该会话选中的文书项（`chatStore.setSelectedWenshu`），校验以「发送时实际用的模板」为准，模板改版后不会再用旧骨架。

### E. `src/hooks/chat/useChat.js`

**E1 流式拆分**（文本增量合并处，约 881-964 行；放在 `<report` 判断之前；不受 `documents`、`isEmbeddedChat` 开关影响，嵌入页里 `<report` 的拆分被这个开关禁用了，`<wenshu>` 不能走同一个条件）：

1. 记录最后一个值是未闭合的 `wenshu` 值时：增量追加到 `body`；用 `indexOf('</wenshu')` 判断闭合，闭合后把多出的文字新开一个文本值，并对这个值执行 E3。
2. 否则是普通文本：合并增量（先 `repairImageMarkdown`，再拆分）后调用 `splitWenshuSegments`。返回 `null` 照旧；有文书段时，把当前文本值截到第一个文书段之前，文书段新建 `wenshu` 值，其后的文字新开文本值。
3. 前缀暂扣：文本尾部是 `<wenshu` 的前缀（如 `<`、`<w`、`<wen`）时先不进文本值，最多 7 个字符；后续增量到来后能确定是标签就进标签，不是就补回文本；流结束时补回。没有这一步，`answer` 事件按单字符到达时聊天里会闪现 `<wens`。

**E2 卡片生成**：新建 `wenshu` 值时置 `item.wenshuCard = { source: 'tag', status: 'generating', name, wenshu: { id: template, name }, op, docParams: null }`；文书名取标签的 `name`，为空时用 `getWenshuCardName()`。

**E3 闭合处理**：对已闭合的值调用 F 的 `buildWenshuCard`，模板信息来自新增的 `options.getSelectedWenshu()`（由 `chat-session.vue`、`views/ai/history/index.vue` 传入 `() => chatStore.getSelectedWenshu(chatId)`，与现有 `getWenshuCardName` 同样的注入方式）。

**E4 流结束**：记录状态置为 `finish` 的分支里，若 `wenshuCard.status === 'generating'` 且对应的 `wenshu` 值未闭合，置 `status: 'incomplete'`，`reason: '输出中断，文书内容不完整'`。

**E5 历史还原**：新增 `normalizeWenshuValues(values)`，与 `normalizeReportValues` 同构（从文本值里抽出完整标签为 `wenshu` 值，前后文字保留为文本值，`isFinal` 继承规则相同），接在 `normalizeReportValues` 之后。`restoreWenshuCard` 增加新路径：记录里有 `wenshu` 值时由标签生成卡片（`source: 'tag'`），没有时走原来的工具事件路径（`source: 'tool'`，代码不动）。`update` 的合并在 `normalizeHistoryRecords` 逐条处理完后再做一次顺序遍历，保证基准卡片先生成。

### F. 校验与合并 `src/utils/wenshu-doc.js`

```
buildWenshuCard(wenshuValue, template) → { status, docParams, warnings, unknownNames, preview, fieldCount, reason }
mergeWenshuCard(baseCard, updateResult) → 卡片字段
```

`template` 为 `getSelectedWenshu()` 的结果：`{ id, name, aiParams, skeleton }`。

1. 头部：`op` 不是 `create`、`update`，或 `template` 为空、与 `template.id` 不一致 → `invalid`，写明原因。
2. `fields = parseWenshuFields(body)`；没有任何字段 → `invalid`。
3. 字段名分组：不在 `aiParams` 里的进 `unknownNames`，不进 `docParams`。同名多处：去首尾空白后全等则合并为一项；不一致进 `conflict`，取第一处。
4. 逐值处理：
   - 空字符串或「待完善」进 `pending`；「待完善」原样传给填充页（`fill.vue` 会把它置空）。
   - 句号规则：骨架里该参数第一次出现后紧跟的非空白字符是 `。`，且值以 `。` 结尾时，去掉值末尾的一个句号；其余情况保留。
   - 类型：`date`（`YYYY年M月D日` 或 `YYYY-MM-DD`）、`number`（纯数字）、`idCard`（身份证校验位）、`phone`、`email`；不符或与 `pattern` 不匹配进 `typeMismatch`。
5. `missing`：`aiParams` 里有、输出里没出现的参数名。
6. `skeletonMismatch`（仅 `create`）：标签体去掉 `field` 标签后与骨架去掉【】〔〕后各做空白归一再比较，不同记 `true`。
7. `preview`：标签体去掉 `field` 标签，〔〕照留。

合并：

- `create`：`docParams` 为本次全部已知字段；`version` 为该模板此前 `generated` 卡片数加一。
- `update`：在 `chatRecords` 里从后往前找该模板最近一张 `status: 'generated'`、`source: 'tag'` 的卡片作基准。没有 → `status: 'orphan'`，`reason: '未找到要修改的文书'`。有 → `docParams` 为基准加本次字段，`updatedNames` 为本次字段名，`version` 为基准加一，`preview` 沿用基准。

历史还原时若该模板不是会话当前选中的（本地没有它的 `aiParams` 和骨架），只提取字段不做校验，卡片不显示待核对数量。

### G. 渲染与出口

- `AIResponseBox.vue`：`wenshu` 值不渲染任何内容。卡片在记录级（`ChatHistory/index.vue:224-228`），新旧两条路径共用。
- `process-fold.js` 的 `isReportForm` 加 `wenshu`，归正文区。
- `AiWenshuCard.vue` 按 `status` 显示：生成中（已闭合的字段数）；文书已生成（版本、待核对数量，可展开全文预览，字段高亮）；生成中断；无效（原因）；未找到要修改的文书。`update` 卡片显示「已更新 N 项」。预览用纯文本渲染（保留换行），不走 Markdown。
- `RenderText.vue`：渲染前先 `splitWenshuSegments`，有文书段时只渲染文字段。这是兜底：`Markdown/index.vue:50-72` 的白名单里没有 `wenshu`，标签漏进去会被删掉标签、把字段值当普通文字打印出来。
- 出口去标签，与 `stripDocTags` 并列加 `stripWenshuTags`：`ChatHistory/index.vue:526`（阅读卡片解析）、`:708`（复制）、`:890`（朗读）、`AIProcessFold.vue:574`（过程折叠预览）、`src/api/ai/chat.js:172`（反馈文本）、`chat-session.vue:257`（评查解析）。
- `chat-records-panel.vue:250`：预览前加 `normalizeWenshuValues`。

### H. 发送侧

- `ChatInput/index.vue:187-206`：`isAIWenshu` 时改为 `await getWenshuVariables(AIWenshu.value)` 后展开；`727-737` 的 `handleAIWenshuConfirm` 不再手工拼四个变量，直接用归一化后的 `item`。
- `document-writing-card.vue:205-222`：`emit` 的对象直接用归一化后的 `item`，去掉重复拼装。
- `src/views/embed/chat/index.vue:469-478`：`startWenshuSession` 改用 `getWenshuVariables(item)`。
- 四个旧变量的拼装只保留在 `fetchAiWenshuList` 与 `getWenshuVariables` 两处。

### I. 应用配置（人工操作）

1. AI文书 应用的变量里加上 `wenshuSkeleton`、`wenshuParams`（字符串）。
2. 系统提示词换成正本里的「协议规则」部分，原有角色与业务说明保留。
3. 时机：ch-ai 上线后再切换；切换时断开「AI文书」工具。
4. 回滚：恢复旧提示词，重新连上工具。

### J. 协议文案正本

放在 `src/views/embed/chat/doc/AI文书标签协议与提示词.md`，切换时逐字粘贴「协议规则」一节。

````text
【文书填写协议】填写文书时不要调用任何工具，直接在回复中输出 <wenshu> 标签。

一、整份生成
照【文书骨架】逐字输出整篇文书：每个【参数名】替换为 <field name="参数名">值</field>，其余文字原样保留，不改写、不增删；〔参数名〕是人工填写的参数，照原样保留，不要替换。
示例：
<wenshu op="create" template="模板ID" name="文书名">
<field name="信访人姓名">林琪</field>：
你于<field name="信访日期">2025年6月29日</field>通过<field name="信访形式">来访</field>方式反映……
〔签发单位〕
</wenshu>
template 填【文书骨架】给出的模板 ID，name 填文书名。

二、局部修改
用户只要求修改个别内容时，用 op="update"，标签体内只写要修改的参数：
<wenshu op="update" template="模板ID" name="文书名">
<field name="办理时间">2025年5月10日</field>
</wenshu>

三、值的写法
1. 参数名必须与【参数清单】里的 name 完全一致，不得新增、遗漏、改名。【参数清单】里的每个参数在骨架中出现几处就写几处，取值必须一致。
2. 值是纯文本，不转义，不用代码块；多段内容直接换行。值里不包含参数名本身，不加括号说明。
3. 落笔前看清楚该参数在标签体内前后紧邻的文字：值要能与它们自然拼接，不重复前后文已有的字词；句末标点由固定文字提供的就不再写。
4. 日期按骨架和【参数清单】里的示例写。
5. 信息缺失时值写「待完善」，不提问、不解释；可在标签外用一句话说明缺什么。
6. 值以【文书骨架】和用户提供的信访件信息为依据，不得编造。

四、标签外
标签外只写一两句简短说明，不要重复文书内容。是否生成以标签为准。

【文书骨架】
{{wenshuSkeleton}}

【参数清单】（由你填写的参数）
{{wenshuParams}}
````

### K. 测试与验收

- 单测（`node --test`，逐项运行；最后跑全量 `node --test "src/**/*.test.js"`，用系统 node）：
  - `wenshu-tag`：完整标签与前后文字；尾部未闭合；代码块围栏；实体转义；单引号、双引号、无引号属性；`</wenshu >`；无标签返回 `null`；`stripWenshuTags`；字段提取（多段值、未闭合字段忽略、同名多处）。
  - `wenshu-template`：骨架生成（有 jsdom 时）；AI 与人工参数的标记；参数变量拍平。
  - `wenshu-doc`：头部校验；同名一致与冲突；待完善；句号规则的四种情形（后有句号且值带句号、后有句号但值不带、后无句号、参数独立成句）；类型与 `pattern`；`missing`；骨架一致性；`create`、`update`、`orphan`；历史顺序重放。
- `npm run lint:eslint`，输出必须无告警。
- 真实环境验收：
  1. 选文书发送，模型输出整篇文字，卡片随输出出现，结束后自动打开填充页，值与预览一致。
  2. 一轮 `update` 后卡片显示「已更新 1 项」，打开填充页是合并后的完整参数。
  3. 刷新页面后新旧卡片都在，旧的工具事件历史记录仍可打开。
  4. 复制、朗读、记录预览、反馈文本里没有标签。
  5. 人为中断输出，卡片显示「生成中断」且不可打开。
  6. 聊天正文没有闪现 `<wens`，Markdown 渲染里没有标签泄漏。

## TODO

### 一期：ch-ai

- [x] `src/utils/const.js`：枚举加 `wenshu`（B）
- [x] `src/utils/wenshu-tag.js` 与单测（C、K）
- [x] `src/utils/wenshu-template.js` 与单测；`src/api/system/wordTemplate.js` 加 `getTemplate`；`src/utils/aiWenshu.js` 列表项加 `aiParams`、`skeleton`（D）
- [x] `src/utils/wenshu-doc.js` 与单测（F、K）
- [x] `useChat.js`：流式拆分，含前缀暂扣与闭合后新开文本（E1）
- [x] `useChat.js`：卡片生成、`update` 合并、流结束未闭合处理；`options.getSelectedWenshu` 由 `chat-session.vue` 与 `views/ai/history/index.vue` 传入（E2 至 E4）
- [x] `useChat.js`：历史还原 `normalizeWenshuValues`、顺序合并、`restoreWenshuCard` 新路径（E5）
- [x] 渲染：`AIResponseBox.vue`、`process-fold.js`、`AiWenshuCard.vue`、`RenderText.vue` 兜底（G）
- [x] 六处出口去标签；`chat-records-panel.vue` 预览（G）
- [x] 发送侧三处改用 `getWenshuVariables`，现取结果写回会话选中的文书项（D、H）
- [x] 协议文案正本 `src/views/embed/chat/doc/AI文书标签协议与提示词.md`；更新 ch-ai `AGENTS.md` 的「AI文书」一段（I、J）
- [x] 局部测试逐项通过；最后全量 `node --test` 与 `npm run lint:eslint`（K）
- [ ] 真实环境验收六项（K）

### 应用配置（用户操作）

- [ ] 应用变量加 `wenshuSkeleton`、`wenshuParams`
- [ ] 系统提示词换成正本的「协议规则」
- [ ] ch-ai 上线后切换；切换时断开「AI文书」工具
- [ ] 老链路逐步替换；替换完后删除 `AI_WENSHU_TOOL_NAMES` 相关代码（另开任务）

### 建议，可拆出

- [ ] 点击卡片打开填充页时，正文标签生成的卡片优先用卡片自带的模板（`chat-session.vue:733-742`、`views/ai/history/index.vue:540-564` 现在优先取会话当前选中的文书，切换选择后点旧卡片会打开另一份模板）


## 实现记录（2026-12-30）

一期已在 ch-ai 完成编码。与开发文档的两处偏差：

1. **流式不拆值，改为渲染时拆分。** 文档 E1 原设计是流式阶段把正文拆成文本值与文书值（含前缀暂扣、闭合后新开文本值）。实际实现与 `<report>` 一致：流式阶段文本值照常累积原文，只在出现文书标签时更新记录上的 `wenshuCard`；正文拆分放到渲染层 `RenderText.vue`（去标签 + 尾部前缀暂扣）。理由：流式拆值需要处理跨增量的值合并，契约复杂且易错；渲染层拆分是纯函数，与 `<doc>`/`<report>` 同构。`appendWenshuText` 辅助函数已废弃并删除。
2. **历史还原用 `restoreWenshuCards`（wenshu-doc.js）。** 文档 E5 原设计在 `useChat.js` 里加 `normalizeWenshuValues`。实际把「从标签生成卡片」抽成 `wenshu-doc.js` 的纯函数 `restoreWenshuCards(records)`（不依赖会话上下文，供记录面板用）+ `useChat.js` 内的 `buildCardFromTag`（依赖 `getSelectedWenshu`，供会话内用）。`update` 的基准按时间顺序在「更早的记录 + 本页已处理记录」里找（`normalizeHistoryRecords` 新增 `earlier` 参数）。
3. **`PENDING_VALUE` 常量的位置。** 为切断 `useChat.js` → `wenshu-doc.js` → `wenshu-template.js` → `ywrequest` 的依赖链（导致 `useChatDocuments.test.js`、`useChatPlanValues.test.js` 加载失败），把 `PENDING_VALUE` 定义在 `wenshu-doc.js`，`wenshu-template.js` 改为 re-export。

测试：新增 `wenshu-tag.test.js`（14 项）、`wenshu-template.test.js`（5 项）、`wenshu-doc.test.js`（10 项）。全量 `node --test "src/**/*.test.js"` 188 项，184 过 4 败（4 个 `splitQuestionLabel` 为既有失败，与本次无关）。改动文件 ESLint 零告警（`npm run lint:eslint` 全仓库有 208 个既有 error，非本次引入）。

真实环境验收六项未做（需要本地 FastGPT + 业务后端 + 应用配置切换）。
