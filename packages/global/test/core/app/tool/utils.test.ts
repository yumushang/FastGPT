import { describe, expect, it } from 'vitest';
import {
  splitCombineToolId,
  getToolRawId,
  getToolSetChildNodeIds,
  findDuplicateModelName,
  getSystemToolModelName,
  TOOL_MODEL_NAME_REGEX
} from '@fastgpt/global/core/app/tool/utils';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';

describe('splitCombineToolId', () => {
  describe('personal tools (pure ObjectId)', () => {
    it('should parse pure ObjectId as personal tool', () => {
      const result = splitCombineToolId('507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.personal);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
    });

    it('should handle short ObjectId', () => {
      const result = splitCombineToolId('abc123');

      expect(result.source).toBe(AppToolSourceEnum.personal);
      expect(result.pluginId).toBe('abc123');
    });
  });

  describe('personal tools with prefix', () => {
    it('should parse personal-xxx format correctly', () => {
      const result = splitCombineToolId('personal-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.personal);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
    });
  });

  describe('commercial tools', () => {
    it('should parse commercial-xxx format correctly', () => {
      const result = splitCombineToolId('commercial-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.commercial);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
    });

    it('should convert commercial-dalle3 to systemTool(Adapt)', () => {
      const result = splitCombineToolId('commercial-dalle3');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('dalle3');
    });
  });

  describe('systemTool tools', () => {
    it('should parse systemTool-xxx format correctly', () => {
      const result = splitCombineToolId('systemTool-websearch');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('websearch');
    });

    it('should handle systemTool with complex id', () => {
      const result = splitCombineToolId('systemTool-code-interpreter');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('code-interpreter');
    });
  });

  describe('mcp tools', () => {
    it('should parse mcp-appId format correctly', () => {
      const result = splitCombineToolId('mcp-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.mcp);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
      expect(result.authAppId).toBe('507f1f77bcf86cd799439011');
    });

    it('should parse mcp-appId/toolName format correctly', () => {
      const result = splitCombineToolId('mcp-507f1f77bcf86cd799439011/searchTool');

      expect(result.source).toBe(AppToolSourceEnum.mcp);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011/searchTool');
      expect(result.authAppId).toBe('507f1f77bcf86cd799439011');
    });
  });

  describe('http tools', () => {
    it('should parse http-parentId format correctly', () => {
      const result = splitCombineToolId('http-507f1f77bcf86cd799439011');

      expect(result.source).toBe(AppToolSourceEnum.http);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011');
      expect(result.authAppId).toBe('507f1f77bcf86cd799439011');
    });

    it('should parse http-parentId/toolName format correctly', () => {
      const result = splitCombineToolId('http-507f1f77bcf86cd799439011/apiTool');

      expect(result.source).toBe(AppToolSourceEnum.http);
      expect(result.pluginId).toBe('507f1f77bcf86cd799439011/apiTool');
    });
  });

  describe('deprecated community tools', () => {
    it('should convert community-xxx to systemTool', () => {
      const result = splitCombineToolId('community-oldPlugin');

      expect(result.source).toBe(AppToolSourceEnum.systemTool);
      expect(result.pluginId).toBe('oldPlugin');
    });
  });

  describe('error handling', () => {
    it('should throw error when pluginId is empty after split', () => {
      expect(() => splitCombineToolId('commercial-')).toThrow('toolId not found');
    });
  });
});

describe('getToolRawId', () => {
  it('should return pluginId for pure ObjectId', () => {
    const result = getToolRawId('507f1f77bcf86cd799439011');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should return pluginId for commercial tool', () => {
    const result = getToolRawId('commercial-507f1f77bcf86cd799439011');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should return parentId for mcp tool with toolName', () => {
    const result = getToolRawId('mcp-507f1f77bcf86cd799439011/searchTool');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should return parentId for http tool with toolName', () => {
    const result = getToolRawId('http-507f1f77bcf86cd799439011/apiTool');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should handle systemTool correctly', () => {
    const result = getToolRawId('systemTool-websearch');
    expect(result).toBe('websearch');
  });

  it('should handle personal tool with prefix', () => {
    const result = getToolRawId('personal-507f1f77bcf86cd799439011');
    expect(result).toBe('507f1f77bcf86cd799439011');
  });

  it('should handle converted community tool', () => {
    const result = getToolRawId('community-oldPlugin');
    expect(result).toBe('oldPlugin');
  });
});

describe('getToolSetChildNodeIds', () => {
  const toolSetId = '507f1f77bcf86cd799439011';

  it('should keep legacy nodeId when no modelName is configured', () => {
    const result = getToolSetChildNodeIds({
      source: AppToolSourceEnum.mcp,
      toolSetId,
      toolList: [{ modelName: undefined }, { modelName: '' }, {}]
    });

    expect(result).toEqual([`${toolSetId}0`, `${toolSetId}1`, `${toolSetId}2`]);
  });

  it('should use modelName when it is valid', () => {
    const result = getToolSetChildNodeIds({
      source: AppToolSourceEnum.mcp,
      toolSetId,
      toolList: [{ modelName: 'query_order' }, { modelName: 'create_order' }]
    });

    expect(result).toEqual([`mcp-${toolSetId}-query_order`, `mcp-${toolSetId}-create_order`]);
  });

  it('should fall back for duplicated modelName and keep the first one', () => {
    const result = getToolSetChildNodeIds({
      source: AppToolSourceEnum.http,
      toolSetId,
      toolList: [{ modelName: 'query' }, { modelName: 'query' }]
    });

    expect(result).toEqual([`http-${toolSetId}-query`, `${toolSetId}1`]);
  });

  it('should fall back for invalid modelName', () => {
    const result = getToolSetChildNodeIds({
      source: AppToolSourceEnum.mcp,
      toolSetId,
      toolList: [
        { modelName: '查询订单' },
        { modelName: 'has space' },
        { modelName: 'a'.repeat(36) }
      ]
    });

    expect(result).toEqual([`${toolSetId}0`, `${toolSetId}1`, `${toolSetId}2`]);
  });

  it('should fall back when the generated nodeId exceeds the function name limit', () => {
    const result = getToolSetChildNodeIds({
      source: AppToolSourceEnum.mcp,
      toolSetId: 'a'.repeat(30),
      toolList: [{ modelName: 'b'.repeat(35) }]
    });

    expect(result).toEqual([`${'a'.repeat(30)}0`]);
  });

  it('should accept a modelName that fills the function name limit exactly', () => {
    const modelName = 'b'.repeat(35);
    const result = getToolSetChildNodeIds({
      source: AppToolSourceEnum.mcp,
      toolSetId,
      toolList: [{ modelName }]
    });

    expect(result[0]).toBe(`mcp-${toolSetId}-${modelName}`);
    expect(result[0].length).toBe(64);
  });

  it('should accept an http modelName that fills the function name limit exactly', () => {
    const modelName = 'b'.repeat(34);
    const result = getToolSetChildNodeIds({
      source: AppToolSourceEnum.http,
      toolSetId,
      toolList: [{ modelName }]
    });

    expect(result[0]).toBe(`http-${toolSetId}-${modelName}`);
    expect(result[0].length).toBe(64);
  });
});

describe('findDuplicateModelName', () => {
  it('should return undefined when all modelNames are unique', () => {
    expect(findDuplicateModelName([{ modelName: 'a' }, { modelName: 'b' }])).toBeUndefined();
  });

  it('should ignore empty modelName', () => {
    expect(
      findDuplicateModelName([{ modelName: '' }, { modelName: undefined }, { modelName: 'a' }])
    ).toBeUndefined();
  });

  it('should return the first duplicated modelName', () => {
    expect(
      findDuplicateModelName([{ modelName: 'a' }, { modelName: 'b' }, { modelName: 'a' }])
    ).toBe('a');
  });
});

describe('TOOL_MODEL_NAME_REGEX', () => {
  it('should match ascii names within 35 chars', () => {
    expect(TOOL_MODEL_NAME_REGEX.test('query_order-2')).toBe(true);
    expect(TOOL_MODEL_NAME_REGEX.test('a'.repeat(35))).toBe(true);
  });

  it('should reject non ascii, blank and overlong names', () => {
    expect(TOOL_MODEL_NAME_REGEX.test('查询')).toBe(false);
    expect(TOOL_MODEL_NAME_REGEX.test('')).toBe(false);
    expect(TOOL_MODEL_NAME_REGEX.test('a'.repeat(36))).toBe(false);
    expect(TOOL_MODEL_NAME_REGEX.test('a b')).toBe(false);
  });
});

describe('getSystemToolModelName', () => {
  it('returns undefined for empty toolId', () => {
    expect(getSystemToolModelName()).toBeUndefined();
    expect(getSystemToolModelName('')).toBeUndefined();
  });

  it('keeps a readable system tool id as is', () => {
    expect(getSystemToolModelName('systemTool-getCurrentTime')).toBe('systemTool-getCurrentTime');
  });

  it('normalizes illegal characters', () => {
    expect(getSystemToolModelName('systemTool-获取 时间/now')).toBe('systemTool-_now');
  });

  it('returns undefined when nothing readable remains', () => {
    expect(getSystemToolModelName('获取时间')).toBeUndefined();
  });

  it('caps the name at the function name limit', () => {
    const result = getSystemToolModelName(`systemTool-${'a'.repeat(80)}`);
    expect(result!.length).toBe(64);
  });
});
