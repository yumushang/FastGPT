# AI文书 与 长文档编辑：优缺点对照调研

> 状态：调研完成，待确认方向。日期：2026-12-30。
> 范围：只读分析，未改代码。涉及仓库：`ch-system-ui`（模板与填充页）、`ch-ai`（聊天与文书卡片）、`ch-ygxf-ui`（页面内助手老链路与签章回填）、`FastGPT`（长文档写入与存储）。
> 未能看到的部分：FastGPT 里「AI文书」工具（HTTP 工具）的真实提示词与返回契约不在本机任何仓库，本地开发库不可达，相关结论均来自前端消费侧代码反推。

## 1. 结论先行

**AI文书不是「AI 写文书」，而是「AI 填表」。** 模型能写的范围被限制在一个「值」里，而文书的意义单位是句子和段落。长文档编辑正好相反：模型写整句整段、可改可迭代，却没有模板、签章、回填这些「文书之所以是公文」的壳。

两者各自的优点恰好是对方的空白，业界主流做法也不是二选一，而是「确定性层（模板）管格式与合规，生成层（模型）管内容，编辑层（人）管责任」三层融合。所以问题不是「哪一个更好」，而是 **AI文书 缺的是生成层和编辑层，长文档编辑 缺的是确定性层和业务闭环**。

## 2. 两个功能是什么

### 2.1 AI文书 = 固定模板 + 参数槽位

| 环节 | 实现 | 位置 |
| --- | --- | --- |
| 模板 | TinyMCE 维护的 HTML，参数以 `<span contenteditable="false" data-ch-id="…" data-ch-name="…">` 占位 | `ch-system-ui/src/views/sign/template/TemplateEditor/index.vue:620-629` |
| 参数模型 | `id/type/name/placeholder/defaultValue/valueFormat/pattern/readOnly/aiFill/aiDesc{meaning,grammar,constraints,example,counterExample}`；**无 `required` 字段、无重名校验、模板无版本号** | `TemplateEditor/index.vue:668-687` |
| 选文书 | 只取 `aiFill` 为真的参数，连同模板全文 HTML 组成 `aiFillType/paramsJson/wenshuJson/wordContent` 四个变量 | `ch-ai/src/utils/aiWenshu.js:114-161` |
| 发请求 | 四个变量每轮随 `variablesForm` 重发（`wordContent` 即模板全文） | `ch-ai/src/components/ChatInput/index.vue:196-206` |
| 模型产出 | 只产出「参数名 → 值」的 `docParams`，**不产出正文**；工具响应是字符串里的 JSON | `ch-ai/src/hooks/chat/useChat.js:238-278, 1049-1063` |
| 渲染 | `fill.vue` 按 `data-ch-id` 定位，`.text()` 写入纯文本；编辑器只读；右侧表单逐项必填 | `ch-system-ui/src/views/sign/template/fill.vue:38,53,208-230` |
| 出口 | 服务端 `uploadHtmlToWord / uploadHtmlToPdf / uploadHtmlToImgList`；电子签章（契约锁 / 金格） | `ch-system-ui/src/plugins/download.js:96-128`，`fill.vue:273-444` |

### 2.2 长文档编辑 = 模型写全文 + 可编辑器

| 环节 | 实现 |
| --- | --- |
| 写入协议 | `<doc op="create\|replace\|insert\|delete\|page\|rewrite_selection">`，正文进标签，不进回答流；回滚开关下改为工具调用（`FastGPT packages/service/core/workflow/dispatch/ai/tool/index.ts:103-124`） |
| 存储 | Mongo `chat_documents`，按 remark 根节点切块为 `blocks[{blockId,type,markdown,landscape}]`；`version` 为乐观锁，**只存最新版本**（`packages/service/core/chat/document/schema.ts`） |
| 编辑器 | TipTap，可编辑/只读双态，700ms 防抖自动保存走同一版本链；标题、列表、表格（合并单元格）、横向页；选中文字可加「修改意见」让模型改写（`ch-ai/src/views/embed/chat/components/report-editor*.vue/js`） |
| 导出 | 仅 Word，客户端 Markdown → docx，版式由 `reportLayout.js` 单一数据源按 GB/T 9704-2012 派生（`ch-ai/src/hooks/basic/reportExport.js`） |
| 宿主集成 | iframe + postMessage 桥；对外注册 `resetSession/startReview/stopReview/sendMessage/switchApp/startWenshu`（`ch-ai/src/views/embed/chat/index.vue:538-704`），没有一个能把文档内容交给父页面，**父页面拿不到文档全文**，无回填出口 |

## 3. AI文书「讲不出来」的缺陷，具体是这六条

**P1 正文不可写。** 对受理告知书、转送单、督办单这类固定文书，填值是对的；但对信访处理意见书、依法履职答复书、办结报告、审核报告这类「正文即文书」的类型，模型被降级成抽取器。调查过程、逐项回应、说理只能塞进一个纯文本槽位——`.text()` 写入且 `fillcontent.css` 无 `white-space` 规则，换行被折叠，不能分段、不能有列表和表格。

**P2 拼接病。** 一句话被模板作者（静态，预先写死）和模型（动态）各写一半：模板作者要预设所有情形，模型要猜上下文。代码里有四层止痛药，全治的是这同一个病：

- 模板编辑器的「AI 参数模式卡」要求为每个参数写 `grammar`（「它嵌在哪句固定文本里，应写成什么语法成分」）和 `constraints`（「禁止出现句末句号」「禁止重复前文已有的『关于』二字」）——`TemplateEditor/index.vue:837-888`，提示词原话就是「能与前后固定文本自然拼接」；
- `cleanResult` 事后去掉键名上的 `**` 和值末尾的句号——`ch-ai/src/components/ChOnlineDoc/online-doc.js:99-127`；
- 键名含「日期/时间」就强制格式化成 `YYYY年M月D日`、含「天数」就去掉单位——`online-doc.js:28-47`；
- 签署/签发/签章单位与时间按参数名硬编码覆盖，且在模型结果赋值之后执行——`fill.vue:152-166`。

长文档编辑里模型写整句，这个问题不存在。

**P3 生成后不能让模型再改。** 编辑器只读，只能改表单里的值。「把办理情况写详细一点」只能重新生成一张卡片、重开一个填充页；没有「当前这份文书」的概念，也没有长文档编辑里「选中 → 修改意见 → 模型改写」的回路。

**P4 与对话割裂。** 对话里只有一张「文书已生成」卡片；文书在另一个页面（iframe 或新窗口），右侧是一长串强制必填项（`fill.vue:186-188` 不看参数自身的必填设定，一律必填），全靠人逐项核对，没有来源、没有对照。

**P5 不落库、无版本、人工修改不保存。** `docParams` 只存在于聊天记录的工具响应里；填充页里的修改不保存（「保存并带回」按钮被注释，`fill.vue:636-638`），关掉就得重来；文书与会话的绑定靠 localStorage 里的 `selectedWenshuMap`，里面连模板全文一起存且无过期——模板改版后，旧会话仍按旧模板填参、却按新模板渲染（`ch-ai/src/store/modules/chat.js:6-18,44-55`）。

**P6 业务闭环断链。** 手工模板填充链路（`ch-ygxf-ui/src/components/business/ChDocOnline/index.vue:207-279`）打开填充页时带 `linkId/linkModule`，监听 `signSuccess`，签章后自动把文件挂到办理方式记录上，并能列出「已签署文件」。AI 链路（`ch-ai/src/views/embed/chat/index.vue:498-529`、`ch-ygxf-ui/.../ChAIOnlineDocButton/ChOnlineDocDrawer.vue:26-55`）不带 `linkId/linkModule`，只处理 `getData/close`，**签了章也不会回填**，也看不到已签署列表。即 AI文书比手工填模板少了业务闭环。

## 4. AI文书 的优点（都是长文档编辑目前没有的）

1. **版式与法定用语零风险**：正文由模板保证，模型碰不到。GB/T 9704-2012 对版头（发文机关标志、发文字号、红色分隔线）、成文日期位置、版记的硬约束天然满足——这正是长文档编辑最难补的部分。
2. **幻觉面积小**：模型只产出值，出错波及范围是某个字段，不会把整篇写错。
3. **快且省**：输出只有几十个键值，渲染确定。
4. **签章、PDF、回填的通路是通的**：服务端 HTML → PDF 渲染成熟，手工链路已证明能接契约锁/金格并回填业务记录。
5. **模板治理**：业务人员可在 `ch-system-ui` 维护模板（部门、私有、类型），不需要懂 AI。
6. **责任清晰**：文书类型由人选，不由模型猜。

## 5. 长文档编辑 的优点与它自己的缺口

优点：模型写整句整段，不存在拼接病；正文能随案情变化；可编辑、可按「修改意见」迭代；落库、有版本号、幂等、乐观锁、自动保存、流式草稿；写入可靠性经过专门治理（逐标签试算、回执只能由服务端生成、截断续写）；版式单一数据源同时驱动页面与 docx。

缺口（对照一份公文需要的东西）：

- 无固定格式保证：红头、文号、主送、版记、印章位置靠模型每次写对，屏幕也不模拟分页；
- 无模板治理、无参数级必填校验；
- 无签章、无 PDF 导出（`ch-ai/src` 内无任何 PDF 导出）、无回填，父页面拿不到全文；
- 只存最新版本，无历史与回滚接口（API 仅 `list/get/edit`），修改意见不落库，随会话删除；
- 慢且贵，失败模式多；
- 内容载体是 Markdown（+ HTML 表格），与 TinyMCE 的 HTML 模板体系不互通——横向页、合并单元格都是为撑住版式逐个补的。

## 6. 对照表

| 维度 | AI文书（模板填槽） | 长文档编辑（写全文 + 编辑器） |
| --- | --- | --- |
| 版式保真、法定要素 | 强，模板保证 | 弱，靠提示词与导出样式 |
| 内容灵活性（随案情说理） | 弱，只能填值 | 强 |
| 句子连贯（拼接） | 弱，靠模式卡与事后清洗 | 强，整句生成 |
| 生成后让模型改 | 不支持 | 支持（修改意见） |
| 落库、版本、可追溯 | 无 | 有（仅最新版） |
| 必填/类型校验 | 强制全必填（过度，且忽略参数自身设定） | 无 |
| 导出 | Word + PDF（服务端） | 仅 Word（客户端） |
| 电子签章、回填业务记录 | 手工链路通，AI 链路断 | 无 |
| 模板治理 | 有 | 无 |
| 速度与成本 | 快、省 | 慢、贵 |
| 出错波及范围 | 字段级 | 全文级 |

## 7. 架构与代码层面的其他问题（AI文书）

- **一份模板数据复制成四份到处传**：`content` 与 `wordContent` 是同一份 HTML，`paramsJson` 与 `wenshuJson` 高度重叠，每轮请求都重发模板全文，图片又是 base64 内嵌（`aiWenshu.js:126-149`，`TemplateEditor/index.vue:566-568`）。
- **后处理规则至少四份副本、散在三个仓库**：`fill.vue:139-192`、`online-doc.js:24-51`、`ChOnlineDocDrawer.vue:78-116`（含三条分支全部 `return postData` 的死代码）、`ChOnlineDocDialog.vue:54-81`（只硬编码了「信访处理意见书」一种映射）。
- **新旧两条链路并存**：页面内助手老链路走 `/xfjc/api/v1/chat/completions`、`modelKey=aiAgentWenshu`（`ch-ygxf-ui/.../utils/aiChatProxy.js:12,52`），嵌入页新链路走 FastGPT `VITE_AIWS_ID`。两边过滤 AI 参数的口径还不一致：老链路用 `filter(item => item.aiFill)`（`xfdmx.vue:787`），模板编辑器用 `aiFill !== false`（`TemplateEditor/index.vue:833-835`）——字段出现之前的旧模板没有 `aiFill` 键，老链路会把参数整体丢光。
- **「AI 参数模式卡」是复制粘贴的离线闭环**：编辑器生成提示词 → 人贴到别的 AI → 把 JSON 贴回来（`TemplateEditor/index.vue:890-949`）。没有直接调用；线上模板的模式卡覆盖率未核实，没有模式卡的模板其拼接病无人兜底。
- **参数定义形同虚设**：`pattern` 从未被填充页使用；`readOnly`、`valueFormat` 在填充页不生效；`required` 在参数模型里不存在，却出现在发给模型的 `paramsJson` 里（恒为 `undefined`）。
- **安全与健壮性**：postMessage 全部用 `'*'` 且接收端不校验 origin（`fill.vue:129-135,309-319`，`online-doc.js:65-74`）；`addEventListener('message', fn, '*')` 把 `'*'` 当成了 capture 参数（`ChOnlineDocDialog.vue:33`）；二维码 `code = md5(GEN_COEE_SALT + 信访件编号)`，盐值硬编码在前端（`fill.vue:272`）可被任意伪造；`getDataBack` 监听器永不移除且 `e.data.uuid` 无空值保护（`fill.vue:117-128`）；工具名硬编码数组（`useChat.js:238`）；每次击键 deep watch 全量重扫 DOM（`fill.vue:232-239`）。

## 8. 业界怎么做

- **Microsoft 365 Copilot in Word**：从光标处起草整段，可引用最多 20 个文件作参考，插入后由人选「保留 / 重新生成 / 放弃」——AI 起草、人裁决。同时 SharePoint 推出「结构化文档生成」：上传 .docx 模板 → Copilot 分析结构、识别占位符并建议字段 → 发布表单 → 填表后按模板生成，「版式与既定语言保留，仅字段值变化」，支持条件章节。连自由起草起家的产品也在向「模板 → 字段 → 渲染」演化。
  [Word Copilot](https://support.microsoft.com/en-us/word/copilot/draft-and-add-content-with-copilot-in-word)、[SharePoint 结构化文档生成](https://learn.microsoft.com/en-us/sharepoint/copilot-in-sharepoint-structured-document-generation)
- **WPS 365**：「域代码智能填充」把动态数据匹配到模板占位符，明确面向政务报告；另有表单域识别与批量填充。[WPS 365](https://365.wps.cn/content/32c803a18eb64e04b803b17e47961b6c.html)
- **法律文书（docassemble / HotDocs / Contract Express）**：主干都是「模板变量 + 问卷 + 确定性组装」。AI 只做增强——Contract Express 的 AI 功能帮写逻辑表达式、从模板里自动检测变量字段，不写正文。
  [docassemble](https://docassemble.org/docs/documents.html)、[HotDocs](https://help.hotdocs.com/author/current/Document_Assembly_Overview.htm)、[Contract Express AI](https://www.thomsonreuters.com/en-us/help/contract-express/getting-started/ai-features.html)
- **工作流平台（Dify / n8n / Carbone / docxtpl）**：事实标准是「模型只产出结构化 JSON（Schema 约束）→ 模板节点确定性渲染 → 生成 docx」。
  [Dify LLM 节点](https://docs.dify.ai/zh/self-host/use-dify/nodes/llm)、[Carbone](https://carbone.io/features/ai-document-generation.html)、[docxtpl](https://docxtpl.com)
- **政务公文**：讯飞等公文助手同时提供「自由生成、模板填充、仿写创作」三种模式并贯穿智能审校；签章平台（契约锁等）要求「模板 → 填充 → 签章 → 归档」结构稳定。
  [讯飞文书](https://gw.iflydocs.com)、[契约锁](https://www.qiyuesuo.com)
- **格式约束 ≠ 内容正确**：约束解码能把结构化输出的格式解析失败率压得很低，但不保证值的事实正确——即「解决格式幻觉，不解决内容幻觉」。[JSONSchemaBench](https://arxiv.org/abs/2501.10868)
- **人机共写**：研究支持「AI 提出、人裁决」的接受/回退交互。[VISAR](https://arxiv.org/abs/2304.07810)、[Designing Proactive Thought Partners for Writing](https://arxiv.org/abs/2609.01588)

**对照我们的两个功能**：AI文书对应「模型抽取变量 → 模板渲染」，方向是对的，但模板格式是临时拼的 HTML span、变量 schema 很弱（无必填/类型校验、规则靠键名魔法）、契约是字符串里的 JSON；长文档编辑对应「AI 起草 + 编辑器裁决」。业界成熟的融合点是 **Word 内容控件的那套分类：纯文本控件（字段槽，值由模型抽取、确定性渲染）与富文本控件（内容槽，段落由模型撰写、在编辑器里可改）并存于同一模板**。我们的模板只有前者。

## 9. 可能的演进方向（供选择，未决定）

| 方案 | 做法 | 解决 | 保留 | 成本 |
| --- | --- | --- | --- | --- |
| A 修补现状 | 补 AI 链路的 `linkId/linkModule` 与 `signSuccess` 回填；四份后处理规则收成一份；键名魔法改为参数显式属性；落库 `docParams` 与人工修改；启用 `pattern`/必填 | P4、P5、P6 与第 7 节大部分 | 全部 | 小 |
| B 模板长出「内容槽」 | 模板编辑器新增块级富文本参数（`type: 'content'`），模型对内容槽产出多段内容；填充页对内容槽可编辑、可选中提「修改意见」让模型改写（复用长文档的选区改写回路）；仍走 `fill.vue` → PDF / 签章 / 回填 | P1、P2、P3（配合 A 再解决 P4-P6） | AI文书 全部优点 | 中 |
| C 以长文档为底座重建文书 | 模板转 Markdown 骨架，模型用 `<doc>` 写；编辑器补模板约束、必填校验、PDF、签章、回填、模板管理 | P1-P5 | 长文档编辑 全部优点 | 大，且 Markdown 承载红头/版记很吃力 |

**建议**：B 为主线，A 中最痛的两项（P6 业务闭环、规则四份副本）先行；C 不作为文书类的主路线，长文档编辑继续服务没有固定模板的报告类文书。理由：文书类有「法定格式 + 签章 + 回填」三重硬约束，这正是长文档体系完全没有、补起来最贵的部分；而 AI文书 缺的「模型写正文 + 可迭代」可以通过内容槽增量补上。

## 10. 待确认问题

1. **文书分类**：现有 20 种 AI 文书类型里，哪些是「字段型」（告知书、转送单、交办单、督办单等），哪些是「正文型」（处理意见书、答复书、办结报告、审核报告等）？这决定内容槽的优先级和范围。
2. **工具契约**：「AI文书」工具的提示词与返回格式我看不到。能否提供，或允许我启动 206 的 `mongo-dev` 读应用配置？
3. **P6 是缺陷还是设计**：AI文书签章后不回填办理方式记录，是有意「先给人看、满意再手工挂」，还是遗漏？
4. **两条链路**：页面内助手老链路与嵌入页新链路是否要收敛为一条？线上是否还有 `aiFill` 字段出现之前创建的旧模板？
5. **方向**：A / B / C 如何取舍，是否按建议走「B 主线 + A 先行」？
