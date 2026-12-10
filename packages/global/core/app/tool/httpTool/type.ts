import { StoreSecretValueTypeSchema } from '../../../../common/secret/type';
import { JSONSchemaInputTypeSchema, JSONSchemaOutputTypeSchema } from '../../jsonschema';
import { ContentTypes } from '../../../workflow/constants';
import { TOOL_MODEL_NAME_REGEX } from '../utils';
import z from 'zod';

const PathDataTypeSchema = z.object({
  name: z.string(),
  description: z.string(),
  method: z.string(),
  path: z.string(),
  params: z.array(z.any()),
  request: z.any(),
  response: z.any()
});
export type PathDataType = z.infer<typeof PathDataTypeSchema>;

export const OpenApiJsonSchemaSchema = z.object({
  pathData: z.array(PathDataTypeSchema),
  serverPath: z.string()
});
export type OpenApiJsonSchema = z.infer<typeof OpenApiJsonSchemaSchema>;

export const HttpToolConfigTypeSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: JSONSchemaInputTypeSchema.optional(),
  outputSchema: JSONSchemaOutputTypeSchema.optional(),
  path: z.string(),
  method: z.string(),
  requestSchema: JSONSchemaInputTypeSchema.optional(),

  // manual
  staticParams: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
  staticHeaders: z.array(z.object({ key: z.string(), value: z.string() })).optional(),
  staticBody: z
    .object({
      type: z.enum(ContentTypes),
      content: z.string().optional(),
      formData: z.array(z.object({ key: z.string(), value: z.string() })).optional()
    })
    .optional(),
  headerSecret: StoreSecretValueTypeSchema.nullish(),

  // 模型侧可读函数名，缺省时沿用 `${toolSetId}${index}`
  modelName: z.string().regex(TOOL_MODEL_NAME_REGEX).optional()
});
export type HttpToolConfigType = z.infer<typeof HttpToolConfigTypeSchema>;
