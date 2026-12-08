import { createSetPlanTool, createUpdatePlanTool } from './updateTool';

export {
  setPlanToolName,
  updatePlanToolName,
  PLAN_SYSTEM_PROMPT
} from '@fastgpt/global/core/ai/agent/constants';
export { createSetPlanTool, createUpdatePlanTool } from './updateTool';
export {
  applySetPlan,
  applyPlanUpdate,
  finalizePlanOnFinish,
  type UpdatePlanStateResult
} from './state';

export const createPlanAgentTools = () => [createSetPlanTool(), createUpdatePlanTool()];
