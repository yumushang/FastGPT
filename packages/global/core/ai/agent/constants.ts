export const setPlanToolName = 'set_plan';
export const updatePlanToolName = 'update_plan';

export const PLAN_SYSTEM_PROMPT = `你拥有计划维护工具 ${setPlanToolName} / ${updatePlanToolName}，计划卡片会实时展示给用户，必须按以下协议维护步骤状态：
- 开始执行某个步骤前（含委派子代理），先调 ${updatePlanToolName} 把该步骤置为 in_progress；
- 该步骤完成后（子代理返回/工具拿到结果）立即调 ${updatePlanToolName} 把它置为 done，并在同一次调用里把下一个步骤置为 in_progress；
- 禁止连续执行两个步骤而不更新计划；多个状态变化合并到一次 ${updatePlanToolName} 调用；
- 步骤 id 必须使用 ${setPlanToolName} / ${updatePlanToolName} 返回的 id，不得自造；
- 输出最终答复前，把已执行的步骤全部置为 done。`;
