import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/service/type/next';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { generateToolModelNames } from '@fastgpt/service/core/ai/functions/generateToolModelNames';
import { getDefaultLLMModel } from '@fastgpt/service/core/ai/model';
import { createUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { formatModelChars2Points } from '@fastgpt/service/support/wallet/usage/utils';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import z from 'zod';

const BodySchema = z.object({
  tools: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional()
      })
    )
    .max(100)
});

type BodyType = z.infer<typeof BodySchema>;

async function handler(req: ApiRequestProps<BodyType>) {
  const { teamId, tmbId } = await authCert({ req, authToken: true });
  const { tools } = BodySchema.parse(req.body);

  const model = getDefaultLLMModel().model;
  const { modelNames, inputTokens, outputTokens } = await generateToolModelNames({
    tools,
    model,
    fallbackPrefix: 'http_tool'
  });

  const { totalPoints, modelName } = formatModelChars2Points({ model, inputTokens, outputTokens });
  createUsage({
    teamId,
    tmbId,
    appName: 'HTTP tools model name',
    totalPoints,
    source: UsageSourceEnum.http,
    list: [
      {
        moduleName: modelName || model,
        amount: totalPoints,
        model,
        inputTokens,
        outputTokens
      }
    ]
  });

  return { modelNames };
}

export default NextAPI(handler);
