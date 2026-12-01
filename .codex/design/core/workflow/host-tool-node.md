# 宿主工具节点（hostTool）

> 状态：已实现（2026-12-01），单测/回归门禁见 TODO。适用：toolCall/subAgent 工具边、plain workflow 串接。

## 背景与决策

生产工作流用 userInput 交互节点挂工具边 + `description={"tool":…}` 让 ch-ai 前端自动调宿主浏览器 bridge 工具取数，语义错位。改为画布可见的通用系统工具节点：

1. 形态：`FlowNodeTypeEnum.hostTool` 模板，输入预置 bridge 工具名 + args，可挂工具边，节点名可自定义。
2. 传输层：复用 userInput interactive 自动填充协议（挂起壳 description 带 tool 配置），ch-ai / ch-ygxf-ui 零改动。
3. 静默执行不弹卡（ch-ai isAutoFillConfigured 排除手动卡片）。
4. 旧 userInput description 路径保留共存。

与 user_confirm 内置工具差异：hostTool 是画布节点（进 appSystemModuleTemplates），resume 走自身 dispatch 入口分支，不需要 toolCall.ts 的 CONFIRM 拦截。

## 节点契约

- 枚举 `hostTool='hostTool'`；输入键 `hostToolName`（input/string/required）、`hostToolArgs`（JSONEditor/object/默认 {}）、`visibleToMain`（共享常量 Input_Template_VisibleToMain，switch 默认关；池模式下开启后该工具保留在主 LLM 工具列表可直调，与 skill 节点一致，fix22 语义）；输出键兼传输键 `hostToolResult`（valueType any）。DirectOutput/forbidStream 对宿主工具无可用语义，未引入。
- 两输入均不设 toolDescription → LLM 零参工具；路由描述 = 节点 name + intro（toolCall.ts `toolDescription || intro`）。
- 模板 `packages/global/core/workflow/template/system/interactive/hostTool.ts`（isTool:true、interactive 分组、violetDeep）；壳构造 `getHostToolInteractive` 同文件。
- 注册点清单：node/constant.ts 枚举 + INTERACTIVE_NODE_TYPES；workflow/constants.ts 两键枚举；template/constants.ts appSystemModuleTemplates；dispatch/constants.ts callbackMap + FlowNodeTypeResTextMap（穷举 Record）；dispatch/index.ts isEntry 白名单（**唯一引擎侵入点**）；app Flow/index.tsx nodeTypes→NodeSimple；app web/core/workflow/utils.ts 发布校验分支；useWorkflow.tsx unSupportedInParallel；api/core/app/list.ts hasInteractiveNode；Icon/constants.ts 两条目（手工加，initIcon 全量重生成会带入存量未注册图标，勿跑）；三语 app.json/workflow.json 键。

## 挂起与回流

dispatch `packages/service/core/workflow/dispatch/interactive/hostTool.ts` 两段式（仿 formInput）：

- 挂起（`!isEntry || lastInteractive?.type !== 'userInput'`）：toolName 空白 → getNodeErrResponse 不挂起；否则 interactive 壳 `{type:'userInput', params:{description:JSON({tool,args}), inputForm:[单键 hostToolResult, required:false]}}`。args 归一化：object 非数组原样 / string JSON.parse 取对象 / 其余 {} + warn。
- resume：`node.isEntry=false`；query text 解析三态——单键且 key=hostToolResult 解包；其余对象/数组/JSON 原始值原样；parse 失败裸串兜底；空白 ''。返回 data/toolResponses(解包值)/nodeResponse/rewriteHistories(slice(0,-2))。

ch-ai 提交语义对照（chat-util.js buildInteractiveSubmitContent）：bridge 对象/数组→原样 JSON→原样；字符串→{hostToolResult:str}→解包；空/超时/未注册→占位「无法获取对应内容」→续跑不卡死。

## 边界

- 嵌套 subAgent 壳下传自动生效（toolChildrenInteractive 通用链）。
- 同轮多交互 last-wins 与现状一致；intro 注明勿与其他交互工具并行。
- ch-ai 链式自动填充上限 3 为共享既有边界。
- 传输键碰撞：bridge 恰返回单键 hostToolResult 对象会被解包，概率低，已知边界。
- 发布校验要求 toolName 非空；连通性校验要求节点非孤立（plain workflow 需串接）。
- resume 轮复用挂起轮 usageId；节点无 LLM 调用不产 usages。

## TODO

- [x] Phase 1 global：枚举/键/模板/注册/集合 + 模板单测 5/5（含 waitingForConfig 过滤、图标注册断言）
- [x] Phase 2 service：dispatchHostTool + 映射 + isEntry 白名单 + 单测 10/10
- [x] Phase 3 app：nodeTypes/发布校验/parallel 禁用/hasInteractiveNode/图标/三语 + 校验单测
- [x] Phase 4 工具链：hostTool.toolCall.test.ts 3/3；三包全量 + tsc 门禁（存量基线：service clearDirFiles、app request.test；复跑见会话记录）
- [x] Phase 5 E2E：projects/app/test/api/core/chat/hostTool.e2e.test.ts 5/5（plain 挂起/resume 解包+submitted 回显、旧 formInput 共存、toolCall 挂边挂起+resume 回流、嵌套 subAgent 壳下传）；内存 Mongo + createLLMResponse 队列 mock
- [ ] Phase 6 画布迁移（**用户决定收口暂缓**，2026-12-01 第三次确认）：前提是先在连云港生产部署本 fork 构建；部署后执行 fastgpt-canvas 草稿替换 → 试运行 → 发布需用户确认
- [x] 浏览器回归（隔离栈 docker pg/mongo/redis + s3rver + plugin stub + dev server，2026-12-01 三轮）：zh-CN 面板「宿主工具」+intro、节点添加渲染（NodeSimple）、en locale Host Tool + intro、**配置面板三标签（宿主工具名/工具参数/工具返回结果）键盘选中 verified**、**工具边真实指针拖拽成边 verified**（role 注入使 React Flow 节点/柄入 AX + 临时 visibility 显形隐藏柄）；**视觉 7/7 全部 verified（2026-12-01 终验）**：zh-CN 面板「宿主工具」+intro、节点添加渲染、en locale Host Tool + intro、配置面板三标签**及「对主节点可见」开关**、工具边真实拖拽成边（in-app role 注入路径）；**parallel 拖入 toast**「该节点不支持在并行执行节点中使用的」与**发布阻断**（空 toolName 点「保存并发布」→ 节点红框报错拦截）经外部 Chrome（browser-use CDP Input 鼠标序列 + Playwright 定位器）验证，截图存档于会话。测试期曾用手写 store 节点致画布 compute 崩溃（非产品缺陷），后经 UI「+」面板标准路径创建规范并行节点。next build TS 门禁通过、产物阶段 styled-jsx 解析失败为环境基线；栈与 .env.local 已清理恢复（七次）

## 验证证据映射（2026-12-01 审计）

| 计划项 | 证据 |
|---|---|
| Phase 1 global 契约 | packages/global/test/core/workflow/template/hostTool.test.ts 5/5（注册/isTool/零参/any 输出/INTERACTIVE_NODE_TYPES/waitingForConfig/图标） |
| Phase 2 dispatch | packages/service/test/.../interactive/hostTool.test.ts 10/10（挂起壳/args 四态/空名错误/resume 三态/非 userInput 入口仍挂起） |
| Phase 3 app 注册 | projects/app/test/web/core/app/workflow/utils.test.ts 9/9（含 hostTool 空名阻断/预设通过）；浏览器 zh/en 面板与节点渲染 verified |
| Phase 4 工具链+门禁 | hostTool.toolCall.test.ts 3/3；service 全量 1884 passed/1 存量(clearDirFiles)；global 1596 passed；app 全量 595 passed/1 存量(request.test)；tsc src 无新增错误（测试 TS2307 为存量同类）；lint 仅存量 QRLoginModal 规则缺失 error；next build 类型门禁通过（Finished TypeScript in 69s，2026-12-01） |
| Phase 5 E2E | projects/app/test/api/core/chat/hostTool.e2e.test.ts 5/5（内存 Mongo + createLLMResponse 队列） |
| Phase 6 画布迁移 | 用户两次确认维持暂缓；待解除后执行 |
| 浏览器视觉受限项 | 配置面板标签/工具边拖拽/parallel toast/发布阻断 UI：in-app browser AX 不含 React Flow 子树、合成指针被拒、dev 重启后 hydration 停滞；生产构建稳定服务器 + role 注入重试见会话记录 |

## 历史展示修复（2026-12-01，用户实测反馈）

现象：① 历史记录中工具卡 Response 显示占位（`none`/空）；② 交互摘要显示裸 key `workflow:host_tool_result: 跳过`。

根因与修复（两仓）：
- **F2 label 本地化**（FastGPT）：服务端 `i18nT` 运行时恒等返回 key，交互 label 两端 UI 均原样渲染。dispatch 改为按请求 `lang` 取三语文案（zh-CN/en/zh-Hant 映射），壳构造接受显式 `label`；零 UI 改动。
- **标记**：壳 params 增加 `hostToolShell: true`（供回写与展示识别，UI 忽略未知字段）。
- **F1b 空值回填**（FastGPT saveChat.updateInteractiveChat）：单字段表单且提交对象不含该键时，`item.value` 回填整个对象 → 历史摘要不再「跳过」（兼容新旧提交线格式）。
- **F1 工具结果回写**（FastGPT saveChat）：confirmCard 专用写回泛化为「最内层 toolChildrenInteractive 的 toolCallId」；`hostToolShell` 按解包规则（单 hostToolResult 键解包）用 JSON/字符串格式化后写入 `tools[].response` → 刷新后工具卡显示真实结果（旧记录不追溯）。
- **F3 提交包装**（ch-ai chat-util.buildInteractiveSubmitContent）：单键表单 + 对象不含该键 → 包 `{[key]: value}`；服务端解包语义不变，当轮本地回显即正确（老版本 ch-ai 可靠 F1/F1b 在刷新后正确）。

测试：saveChat 新增 3 用例（对象回填+回写、单键解包、嵌套壳仅更新最内层）；全量 45/45；dispatch 10/10（新增 label/marker 断言）；API E2E 4/4。

## 测试基础设施修正（本次顺带）

- test/mocks/common/log.ts：logger mock 补 `withContext: (_ctx, fn) => fn()`。原缺失/错误实现导致 withActiveSpan 回环返回 logger 对象（dispatch 返回形状异常、controller finalize 报 map/CastError），属共享 mock 缺陷修正。
- E2E 边 handle 约定：普通边 `${nodeId}-source-right` / `${nodeId}-target-left`；工具边 targetHandle 裸 `selectedTools`。
- DB 交互 value item 无 type 字段（{planId, interactive}），扫描按 val.interactive 判定。