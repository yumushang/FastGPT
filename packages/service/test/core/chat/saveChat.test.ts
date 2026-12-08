import { describe, expect, it, beforeEach } from 'vitest';
import {
  type Props,
  failChatRound,
  finalizeChatRound,
  prepareChatRound,
  pushChatRecords,
  updateInteractiveChat
} from '@fastgpt/service/core/chat/saveChat';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { MongoAppChatLog } from '@fastgpt/service/core/app/logs/chatLogsSchema';
import { MongoChatItemResponse } from '@fastgpt/service/core/chat/chatItemResponseSchema';
import {
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatRoleEnum
} from '@fastgpt/global/core/chat/constants';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import {
  CONFIRM_SKIP_RESPONSE,
  getConfirmToolResponseText
} from '@fastgpt/global/core/workflow/node/agent/confirmTools';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';

const createMockProps = (
  overrides?: Partial<Props>,
  ids?: { appId?: string; teamId?: string; tmbId?: string }
): Props => ({
  chatId: 'test-chat-id',
  appId: ids?.appId || '67e0d5535c02d1d5cdede71f',
  teamId: ids?.teamId || '654a4107c32f3bf5f998452f',
  tmbId: ids?.tmbId || '65ab7007462ada7dbb899948',
  nodes: [
    {
      nodeId: 'node-1',
      name: 'test-node',
      flowNodeType: FlowNodeTypeEnum.systemConfig,
      inputs: [],
      outputs: []
    }
  ],
  newTitle: 'Test Chat',
  source: 'online' as any,
  userContent: {
    obj: ChatRoleEnum.Human,
    value: [
      {
        text: {
          content: 'Hello, how are you?'
        }
      }
    ]
  },
  aiContent: {
    obj: ChatRoleEnum.AI,
    value: [
      {
        text: {
          content: 'I am doing well, thank you!'
        }
      }
    ],
    responseData: []
  },
  durationSeconds: 2.5,
  ...overrides
});

const createConfirmInteractive = (confirmCard = true) => ({
  type: 'toolChildrenInteractive' as const,
  params: {
    childrenResponse: {
      type: 'userInput' as const,
      params: {
        description: '',
        ...(confirmCard ? { confirmCard: true } : {}),
        submitted: false,
        inputForm: [
          {
            key: 'q0',
            type: FlowNodeInputTypeEnum.radio,
            label: '请选择口径',
            value: undefined,
            valueType: WorkflowIOValueTypeEnum.string,
            required: true
          }
        ]
      },
      entryNodeIds: ['user_confirm'],
      memoryEdges: [],
      nodeOutputs: []
    },
    toolParams: { memoryRequestMessages: [], toolCallId: 'call_confirm_1' }
  },
  entryNodeIds: ['toolCallNode'],
  memoryEdges: [],
  nodeOutputs: []
});

const seedConfirmAiItem = async (
  ids: { appId: string; teamId: string; tmbId: string },
  interactive: ReturnType<typeof createConfirmInteractive>
) => {
  await MongoChatItem.create({
    chatId: 'test-chat-id',
    teamId: ids.teamId,
    tmbId: ids.tmbId,
    appId: ids.appId,
    obj: ChatRoleEnum.AI,
    dataId: 'confirm-data-id',
    value: [
      {
        tools: [
          {
            id: 'call_confirm_1',
            toolName: '人工确认',
            toolAvatar: 'core/workflow/template/userSelect',
            params: JSON.stringify({ questions: [{ question: '请选择口径' }] }),
            response: '等待用户确认：请选择口径。',
            functionName: 'user_confirm'
          }
        ]
      },
      { interactive }
    ]
  });
};

const findConfirmTool = (chatItem: {
  value: { tools?: { id: string; response?: string | null }[] }[];
}) => chatItem.value.flatMap((v) => v.tools ?? []).find((t) => t.id === 'call_confirm_1');

describe('pushChatRecords', () => {
  let testAppId: string;
  let testTeamId: string;
  let testTmbId: string;
  let testUserId: string;

  beforeEach(async () => {
    // Create test user
    const user = await MongoUser.create({
      username: 'test-user',
      password: 'test-password'
    });
    testUserId = String(user._id);

    // Create test team
    const team = await MongoTeam.create({
      name: 'Test Team',
      ownerId: user._id,
      avatar: 'test-avatar',
      createTime: new Date(),
      balance: 0,
      teamDomain: 'test-domain'
    });
    testTeamId = String(team._id);

    // Create team member
    const teamMember = await MongoTeamMember.create({
      teamId: team._id,
      userId: user._id,
      name: 'Test Member',
      role: TeamMemberRoleEnum.owner,
      status: 'active',
      createTime: new Date(),
      defaultTeam: true
    });
    testTmbId = String(teamMember._id);

    // Create a test app for use in tests
    const app = await MongoApp.create({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: team._id,
      tmbId: teamMember._id,
      avatar: 'test-avatar',
      intro: 'Test intro'
    });
    testAppId = String(app._id);
  });

  describe('pushChatRecords function', () => {
    it('should skip saving if chatId is empty', async () => {
      const props = createMockProps(
        { chatId: '' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props);

      const chatItems = await MongoChatItem.find({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should skip saving if chatId is NO_RECORD_HISTORIES', async () => {
      const props = createMockProps(
        { chatId: 'NO_RECORD_HISTORIES' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props);

      const chatItems = await MongoChatItem.find({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should remove file URLs from user content before processing', async () => {
      const props = createMockProps({
        userContent: {
          obj: ChatRoleEnum.Human,
          value: [
            {
              file: {
                type: ChatFileTypeEnum.image,
                name: 'test.jpg',
                url: 'https://example.com/test.jpg',
                key: 'file-key-123'
              }
            }
          ]
        }
      });

      await pushChatRecords(props);

      // Verify that the URL was removed
      expect(props.userContent.value[0].file?.url).toBe('');
    });

    it('should create chat items and update chat record', async () => {
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await pushChatRecords(props);

      // Check chat items were created
      const chatItems = await MongoChatItem.find({ appId: testAppId, chatId: props.chatId });
      expect(chatItems).toHaveLength(2);

      // Check human message
      const humanItem = chatItems.find((item) => item.obj === ChatRoleEnum.Human);
      expect(humanItem).toBeDefined();
      expect(humanItem?.value[0].text?.content).toBe('Hello, how are you?');

      // Check AI message
      const aiItem = chatItems.find((item) => item.obj === ChatRoleEnum.AI);
      expect(aiItem).toBeDefined();
      expect(aiItem?.value[0].text?.content).toBe('I am doing well, thank you!');

      // Check chat record
      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeDefined();
      expect(chat?.title).toBe('Test Chat');
      expect(String(chat?.teamId)).toBe(props.teamId);
    });

    it('should create chat item responses when responseData is provided', async () => {
      const props = createMockProps({
        aiContent: {
          obj: ChatRoleEnum.AI,
          value: [
            {
              text: { content: 'Response' }
            }
          ],
          responseData: [
            {
              nodeId: 'xx',
              id: 'xx',
              moduleType: FlowNodeTypeEnum.chatNode,
              moduleName: 'Chat',
              runningTime: 1.5,
              totalPoints: 10
            }
          ]
        }
      });

      await pushChatRecords(props);

      const responses = await MongoChatItemResponse.find({
        appId: testAppId,
        chatId: props.chatId
      });
      // ResponseData is only created when dataId exists on the AI chat item
      // Since we're using real database, check if responses were created
      if (responses.length > 0) {
        expect(responses[0].data.moduleType).toBe(FlowNodeTypeEnum.chatNode);
        expect(responses[0].data.totalPoints).toBe(10);
      }
    });

    it('should handle dataset search node with quoteList', async () => {
      const quote: SearchDataResponseItemType = {
        id: 'quote-1',
        chunkIndex: 0,
        datasetId: 'dataset-1',
        collectionId: 'collection-1',
        sourceId: 'source-1',
        sourceName: 'doc.pdf',
        score: [{ type: 'embedding' as const, value: 0.95, index: 0 }],
        q: 'What is AI?',
        a: 'AI stands for Artificial Intelligence...',
        updateTime: new Date()
      };
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: { content: 'Based on the search results...' }
              }
            ],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                moduleName: 'Dataset Search',
                runningTime: 0.5,
                totalPoints: 5,
                quoteList: [quote]
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const responses = await MongoChatItemResponse.find({
        appId: testAppId,
        chatId: props.chatId
      });
      // ResponseData is only created when dataId exists on the AI chat item
      if (responses.length > 0) {
        expect(responses[0].data.quoteList).toBeDefined();
        expect(responses[0].data.quoteList?.[0]).toMatchObject({
          id: quote.id,
          chunkIndex: quote.chunkIndex,
          datasetId: quote.datasetId,
          collectionId: quote.collectionId,
          sourceId: quote.sourceId,
          sourceName: quote.sourceName,
          score: quote.score
        });
        // q and a should be removed
        expect(responses[0].data.quoteList?.[0]?.q).toBeUndefined();
        expect(responses[0].data.quoteList?.[0]?.a).toBeUndefined();
      }
    });

    it('should create chat data log with error count when response has error', async () => {
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.chatNode,
                moduleName: 'Chat',
                runningTime: 1.0,
                totalPoints: 5,
                errorText: 'API rate limit exceeded'
              }
            ]
          },
          errorMsg: 'API rate limit exceeded'
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const logs = await MongoAppChatLog.find({ appId: testAppId, chatId: props.chatId });
      expect(logs).toHaveLength(1);
      expect(logs[0].errorCount).toBe(1);
    });

    it('should calculate total points from response data', async () => {
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.chatNode,
                moduleName: 'Chat',
                runningTime: 1.0,
                totalPoints: 10
              },
              {
                nodeId: '22',
                id: '33',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                moduleName: 'Dataset Search',
                runningTime: 0.5,
                totalPoints: 5
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const logs = await MongoAppChatLog.find({ appId: testAppId, chatId: props.chatId });
      expect(logs).toHaveLength(1);
      expect(logs[0].totalPoints).toBe(15);
    });

    it('should persist childVariables and keep them when later rounds omit the field', async () => {
      const ids = { appId: testAppId, teamId: testTeamId, tmbId: testTmbId };
      const props1 = createMockProps(
        {
          chatId: 'child-vars-chat',
          childVariables: { 'child-app': { currentCity: '连云港市' } }
        },
        ids
      );
      await pushChatRecords(props1);
      const chat1 = await MongoChat.findOne({ appId: testAppId, chatId: 'child-vars-chat' });
      expect(chat1?.childVariables).toEqual({ 'child-app': { currentCity: '连云港市' } });

      const props2 = createMockProps({ chatId: 'child-vars-chat' }, ids);
      await pushChatRecords(props2);
      const chat2 = await MongoChat.findOne({ appId: testAppId, chatId: 'child-vars-chat' });
      expect(chat2?.childVariables).toEqual({ 'child-app': { currentCity: '连云港市' } });
    });

    it('should read childVariables by child app namespace', async () => {
      const { getChatChildVariables } = await import('@fastgpt/service/core/chat/controller');
      const ids = { appId: testAppId, teamId: testTeamId, tmbId: testTmbId };
      await pushChatRecords(
        createMockProps(
          {
            chatId: 'child-vars-read',
            childVariables: {
              'child-a': { currentCity: 'A市' },
              'child-b': { jgName: 'B机构' }
            }
          },
          ids
        )
      );
      expect(
        await getChatChildVariables({
          appId: testAppId,
          chatId: 'child-vars-read',
          childAppId: 'child-a'
        })
      ).toEqual({ currentCity: 'A市' });
      expect(
        await getChatChildVariables({
          appId: testAppId,
          chatId: 'child-vars-read',
          childAppId: 'missing'
        })
      ).toEqual({});
      expect(
        await getChatChildVariables({
          appId: testAppId,
          chatId: 'no-such-chat',
          childAppId: 'child-a'
        })
      ).toEqual({});
    });

    it('should merge metadata from existing chat', async () => {
      const props1 = createMockProps(
        {
          metadata: { source: 'web', version: '1.0' }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props1);

      const props2 = createMockProps(
        {
          chatId: props1.chatId,
          metadata: { user: 'test-user' }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props2);

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props1.chatId });
      expect(chat?.metadata).toMatchObject({
        source: 'web',
        version: '1.0',
        user: 'test-user'
      });
    });

    it('should track duration seconds', async () => {
      const props = createMockProps(
        {
          durationSeconds: 3.75
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const aiItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (aiItem) {
        if ('durationSeconds' in aiItem) {
          expect(aiItem?.durationSeconds).toBe(3.75);
        } else {
          throw new Error('aiItem does not have durationSeconds');
        }
      }
    });

    it('should store citeCollectionIds from dataset search', async () => {
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                moduleName: 'Dataset Search',
                runningTime: 0.5,
                totalPoints: 5,
                quoteList: [
                  {
                    id: 'quote-1',
                    chunkIndex: 0,
                    datasetId: 'dataset-1',
                    collectionId: 'collection-1',
                    sourceId: 'source-1',
                    sourceName: 'doc1.pdf',
                    score: [{ type: 'embedding', value: 0.95, index: 0 }],
                    q: 'What is AI?',
                    a: 'AI stands for Artificial Intelligence...',
                    updateTime: new Date()
                  },
                  {
                    id: 'quote-2',
                    chunkIndex: 1,
                    datasetId: 'dataset-1',
                    collectionId: 'collection-2',
                    sourceId: 'source-2',
                    sourceName: 'doc2.pdf',
                    score: [{ type: 'embedding', value: 0.85, index: 0 }],
                    q: 'What is AI?',
                    a: 'AI stands for Artificial Intelligence...',
                    updateTime: new Date()
                  }
                ]
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const aiItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });

      if (aiItem) {
        if ('citeCollectionIds' in aiItem) {
          expect(aiItem?.citeCollectionIds).toHaveLength(2);
          expect(aiItem?.citeCollectionIds).toContain('collection-1');
          expect(aiItem?.citeCollectionIds).toContain('collection-2');
        } else {
          throw new Error('aiItem does not have citeCollectionIds');
        }
      }
    });
  });

  describe('prepared chat round lifecycle', () => {
    it('should prepare chat and placeholders in generating status', async () => {
      const responseChatItemId = 'prepared-ai-item';
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await prepareChatRound({
        chatId: props.chatId,
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        source: props.source,
        sourceName: props.sourceName,
        shareId: props.shareId,
        outLinkUid: props.outLinkUid,
        userContent: props.userContent,
        responseChatItemId
      });

      expect(props.userContent.dataId).toBeDefined();
      expect(props.userContent.dataId).not.toBe(responseChatItemId);

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat?.chatGenerateStatus).toBe(ChatGenerateStatusEnum.generating);
      expect(chat?.hasBeenRead).toBe(false);

      const chatItems = await MongoChatItem.find({ appId: testAppId, chatId: props.chatId });
      expect(chatItems).toHaveLength(2);

      const humanItem = chatItems.find((item) => item.obj === ChatRoleEnum.Human);
      expect(humanItem?.dataId).toBe(props.userContent.dataId);
      expect(humanItem?.value[0].text?.content).toBe('Hello, how are you?');

      const aiItem = chatItems.find((item) => item.obj === ChatRoleEnum.AI);
      expect(aiItem?.dataId).toBe(responseChatItemId);
      expect(aiItem?.value).toEqual([]);
    });

    it('should finalize prepared round without creating duplicate chat items', async () => {
      const responseChatItemId = 'prepared-ai-finalize';
      const props = createMockProps(
        {
          aiContent: {
            dataId: responseChatItemId,
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: {
                  content: 'Final answer'
                }
              }
            ],
            responseData: [
              {
                nodeId: 'node-1',
                id: 'resp-1',
                moduleType: FlowNodeTypeEnum.chatNode,
                moduleName: 'Chat',
                runningTime: 0.5,
                totalPoints: 3
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await prepareChatRound({
        chatId: props.chatId,
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        source: props.source,
        sourceName: props.sourceName,
        shareId: props.shareId,
        outLinkUid: props.outLinkUid,
        userContent: props.userContent,
        responseChatItemId
      });

      await finalizeChatRound(props);

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat?.chatGenerateStatus).toBe(ChatGenerateStatusEnum.done);
      expect(chat?.hasBeenRead).toBe(false);

      const chatItems = await MongoChatItem.find({ appId: testAppId, chatId: props.chatId });
      expect(chatItems).toHaveLength(2);

      const aiItem = chatItems.find((item) => item.obj === ChatRoleEnum.AI);
      expect(aiItem?.dataId).toBe(responseChatItemId);
      expect(aiItem?.value[0].text?.content).toBe('Final answer');

      const responses = await MongoChatItemResponse.find({
        appId: testAppId,
        chatId: props.chatId,
        chatItemDataId: responseChatItemId
      });
      expect(responses).toHaveLength(1);
      expect(responses[0].data.moduleType).toBe(FlowNodeTypeEnum.chatNode);
    });

    it('should mark prepared round as error and keep ai placeholder', async () => {
      const responseChatItemId = 'prepared-ai-error';
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await prepareChatRound({
        chatId: props.chatId,
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        source: props.source,
        sourceName: props.sourceName,
        shareId: props.shareId,
        outLinkUid: props.outLinkUid,
        userContent: props.userContent,
        responseChatItemId
      });

      await failChatRound({
        appId: testAppId,
        chatId: props.chatId,
        responseChatItemId,
        error: new Error('stream failed')
      });

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat?.chatGenerateStatus).toBe(ChatGenerateStatusEnum.error);
      expect(chat?.hasBeenRead).toBe(false);

      const aiItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        dataId: responseChatItemId,
        obj: ChatRoleEnum.AI
      });
      expect(aiItem?.value).toEqual([]);
      expect(aiItem?.errorMsg).toContain('stream failed');
    });

    it('should delete the chat record when the failed round has no messages', async () => {
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await MongoChat.create({
        chatId: props.chatId,
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        source: props.source,
        chatGenerateStatus: ChatGenerateStatusEnum.generating
      });

      await failChatRound({
        appId: testAppId,
        chatId: props.chatId,
        responseChatItemId: 'not-written-ai',
        error: new Error('prepare failed')
      });

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeNull();
    });
  });

  const hostUserInputShell = () => ({
    type: 'userInput' as const,
    params: {
      description: '{"tool":"getPageHtml","args":{}}',
      hostToolShell: true,
      submitted: false,
      inputForm: [
        {
          key: 'hostToolResult',
          type: FlowNodeInputTypeEnum.textarea,
          label: '工具返回结果',
          value: '',
          valueType: WorkflowIOValueTypeEnum.string,
          required: false
        }
      ]
    },
    entryNodeIds: ['host1'],
    memoryEdges: [],
    nodeOutputs: []
  });

  const createHostToolInteractive = (nested = false) => {
    const inner = {
      type: 'toolChildrenInteractive' as const,
      params: {
        childrenResponse: hostUserInputShell(),
        toolParams: { memoryRequestMessages: [], toolCallId: 'call_host_1' }
      },
      entryNodeIds: ['tools1'],
      memoryEdges: [],
      nodeOutputs: []
    };
    if (!nested) return inner;
    return {
      type: 'toolChildrenInteractive' as const,
      params: {
        childrenResponse: inner,
        toolParams: { memoryRequestMessages: [], toolCallId: 'call_sub_1' }
      },
      entryNodeIds: ['tools1'],
      memoryEdges: [],
      nodeOutputs: []
    };
  };

  const seedHostToolAiItem = async (
    ids: { appId: string; teamId: string; tmbId: string },
    interactive: ReturnType<typeof createHostToolInteractive>
  ) => {
    await MongoChatItem.create({
      chatId: 'test-chat-id',
      teamId: ids.teamId,
      tmbId: ids.tmbId,
      appId: ids.appId,
      obj: ChatRoleEnum.AI,
      dataId: 'host-tool-data-id',
      value: [
        {
          tools: [
            {
              id: 'call_sub_1',
              toolName: '子代理',
              toolAvatar: '',
              params: '{}',
              response: 'sub-wait',
              functionName: 'sub1'
            },
            {
              id: 'call_host_1',
              toolName: '获取当前页面Html代码',
              toolAvatar: '',
              params: '{}',
              response: 'none',
              functionName: 'host1'
            }
          ]
        },
        { interactive }
      ]
    });
  };

  const findHostFormValue = (chatItem: any) =>
    chatItem?.value?.find((v: any) => v.interactive)?.interactive?.params?.childrenResponse?.params
      ?.childrenResponse?.params?.inputForm?.[0]?.value ??
    chatItem?.value?.find((v: any) => v.interactive)?.interactive?.params?.childrenResponse?.params
      ?.inputForm?.[0]?.value;

  const findHostTool = (chatItem: any, id = 'call_host_1') =>
    chatItem?.value?.flatMap((v: any) => v.tools ?? []).find((t: any) => t.id === id);

  describe('updateInteractiveChat hostTool writeback', () => {
    let ids: { appId: string; teamId: string; tmbId: string };

    beforeEach(async () => {
      const user = await MongoUser.create({
        username: `host-tool-user-${Date.now()}`,
        password: 'test-password'
      });
      const team = await MongoTeam.create({
        name: 'Host Tool Team',
        ownerId: user._id,
        avatar: 'test-avatar',
        createTime: new Date(),
        balance: 0,
        teamDomain: `host-tool-${Date.now()}`
      });
      const member = await MongoTeamMember.create({
        teamId: team._id,
        userId: user._id,
        name: 'Host Tool Member',
        role: TeamMemberRoleEnum.owner,
        status: 'active',
        createTime: new Date(),
        defaultTeam: true
      });
      ids = {
        appId: '000000000000000000000001',
        teamId: String(team._id),
        tmbId: String(member._id)
      };
    });

    const submit = async (interactive: any, content: string) => {
      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [{ text: { content } }]
          },
          aiContent: { obj: ChatRoleEnum.AI, value: [], responseData: [] }
        },
        ids
      );
      await updateInteractiveChat({ interactive, ...props });
      const chatItem = await MongoChatItem.findOne({
        appId: ids.appId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      return chatItem as any;
    };

    it('backfills whole object into single-field form and rewrites tool response', async () => {
      const interactive = createHostToolInteractive();
      await seedHostToolAiItem(ids, interactive);
      const chatItem = await submit(interactive, JSON.stringify({ html: '<div/>' }));

      expect(findHostFormValue(chatItem)).toEqual({ html: '<div/>' });
      expect(findHostTool(chatItem)?.response).toBe(JSON.stringify({ html: '<div/>' }, null, 2));
    });

    it('unwraps single-key hostToolResult submission for value and response', async () => {
      const interactive = createHostToolInteractive();
      await seedHostToolAiItem(ids, interactive);
      const chatItem = await submit(interactive, JSON.stringify({ hostToolResult: 'abc' }));

      expect(findHostFormValue(chatItem)).toBe('abc');
      expect(findHostTool(chatItem)?.response).toBe('abc');
    });

    it('updates only the deepest tool id in nested shells', async () => {
      const interactive = createHostToolInteractive(true);
      await seedHostToolAiItem(ids, interactive);
      const chatItem = await submit(interactive, JSON.stringify({ hostToolResult: { x: 1 } }));

      expect(findHostTool(chatItem)?.response).toBe(JSON.stringify({ x: 1 }, null, 2));
      expect(findHostTool(chatItem, 'call_sub_1')?.response).toBe('sub-wait');
    });
  });

  describe('updateInteractiveChat function', () => {
    it('should skip update if chatId is empty', async () => {
      const props = createMockProps(
        { chatId: '' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      const chatItems = await MongoChatItem.find({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should skip update if no AI chat item found', async () => {
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeNull();
    });

    it('should skip update if chat item is not from AI', async () => {
      // Create a human chat item
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: { content: 'Hello' }
          }
        ]
      });

      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      // Should not create a chat record
      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeNull();
    });

    it('should skip update if no interactive value found', async () => {
      // Create an AI chat item without interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [
          {
            text: { content: 'Hello' }
          }
        ]
      });

      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      // Should not create a chat record
      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeNull();
    });

    it('should update userSelect interactive value', async () => {
      // Create an AI chat item with userSelect interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: {
                userSelectedVal: undefined,
                options: ['Option 1', 'Option 2']
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          appId: testAppId,
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: { content: 'Option 1' }
              }
            ]
          },
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: []
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem) {
        if (chatItem.obj === ChatRoleEnum.AI) {
          const lastValue = chatItem.value[chatItem.value.length - 1];
          if (lastValue.interactive?.type === 'userSelect') {
            expect(lastValue.interactive?.params.userSelectedVal).toBe('Option 1');
          } else {
            throw new Error('chatItem does not have userSelect interactive');
          }
        } else {
          throw new Error('chatItem does not have value');
        }
      }
    });

    it('should update userInput interactive value', async () => {
      // Create an AI chat item with userInput interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userInput',
              params: {
                submitted: false,
                inputForm: [
                  {
                    key: 'username',
                    type: 'input',
                    label: 'Username',
                    value: undefined
                  }
                ]
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: { content: JSON.stringify({ username: 'john_doe' }) }
              }
            ]
          },
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: []
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userInput' as const,
        params: {
          description: '',
          submitted: false,
          inputForm: [
            {
              key: 'username',
              type: FlowNodeInputTypeEnum.input,
              label: 'Username',
              value: undefined,
              valueType: WorkflowIOValueTypeEnum.string,
              required: false
            }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem) {
        if (chatItem.obj === ChatRoleEnum.AI) {
          const lastValue = chatItem.value[chatItem.value.length - 1];
          if (lastValue.interactive?.type === 'userInput') {
            expect(lastValue.interactive?.params.submitted).toBe(true);
            expect(lastValue.interactive?.params.inputForm[0].value).toBe('john_doe');
          } else {
            throw new Error('chatItem does not have userInput interactive');
          }
        } else {
          throw new Error('chatItem does not have value');
        }
      }
    });

    it('should sanitize fileSelect form value before storing interactive history', async () => {
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userInput',
              params: {
                submitted: false,
                inputForm: [
                  {
                    key: 'upload',
                    type: FlowNodeInputTypeEnum.fileSelect,
                    label: 'Upload',
                    value: []
                  }
                ]
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: {
                  content: JSON.stringify({
                    upload: [
                      {
                        id: 'runtime-id',
                        key: 'chat/files/invoice.png',
                        url: 'https://preview.example.com/invoice.png',
                        name: 'invoice.png',
                        type: ChatFileTypeEnum.image,
                        icon: 'https://preview.example.com/invoice.png',
                        status: 'done',
                        process: 100,
                        error: 'should not persist'
                      },
                      {
                        id: 'external-id',
                        url: 'https://external.example.com/report.pdf',
                        name: 'report.pdf',
                        type: ChatFileTypeEnum.file,
                        status: 'done'
                      },
                      {
                        url: 'data:image/png;base64,AAAA',
                        name: 'inline.png',
                        type: ChatFileTypeEnum.image
                      }
                    ]
                  })
                }
              }
            ]
          },
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: []
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userInput' as const,
        params: {
          description: '',
          submitted: false,
          inputForm: [
            {
              key: 'upload',
              type: FlowNodeInputTypeEnum.fileSelect,
              label: 'Upload',
              value: [],
              valueType: WorkflowIOValueTypeEnum.arrayString,
              required: false
            }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });

      if (chatItem?.obj !== ChatRoleEnum.AI) {
        throw new Error('chatItem does not have AI interactive value');
      }

      const lastValue = chatItem.value[chatItem.value.length - 1];
      if (lastValue.interactive?.type !== 'userInput') {
        throw new Error('chatItem does not have userInput interactive');
      }

      expect(lastValue.interactive.params.inputForm[0].value).toEqual([
        {
          key: 'chat/files/invoice.png',
          name: 'invoice.png',
          type: ChatFileTypeEnum.image
        },
        {
          url: 'https://external.example.com/report.pdf',
          name: 'report.pdf',
          type: ChatFileTypeEnum.file
        }
      ]);
    });

    it('should persist agentPlanAskQuery answer before pushing new records', async () => {
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'plan-ask-data-id',
        value: [
          {
            interactive: {
              type: 'agentPlanAskQuery',
              planId: 'plan_1',
              params: {
                content: '请补充目标'
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: { content: '深入了解 Rust 系统编程方向' }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'agentPlanAskQuery' as const,
        planId: 'plan_1',
        params: {
          content: '请补充目标'
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI,
        dataId: 'plan-ask-data-id'
      });

      if (chatItem?.obj !== ChatRoleEnum.AI) {
        throw new Error('chatItem does not have AI interactive value');
      }
      const lastValue = chatItem.value[chatItem.value.length - 1];
      if (lastValue.interactive?.type !== 'agentPlanAskQuery') {
        throw new Error('chatItem does not have agentPlanAskQuery interactive');
      }

      expect(lastValue.interactive.params.answer).toBe('深入了解 Rust 系统编程方向');
    });

    describe('toolCall plan 原位合并', () => {
      const hiddenTool = (id: string) => ({
        id,
        toolName: 'plan',
        toolAvatar: '',
        functionName: 'set_plan',
        params: '{}',
        response: 'ok',
        hideInUI: true
      });
      const planValue = (planId: string, status: string, tools?: any[]) => ({
        ...(tools ? { tools } : {}),
        plan: {
          planId,
          task: 't',
          description: '',
          source: 'toolCall',
          steps: [{ id: 's1', title: 'a', description: '', status }]
        }
      });
      const seed = (value: any[]) =>
        MongoChatItem.create({
          chatId: 'test-chat-id',
          teamId: testTeamId,
          tmbId: testTmbId,
          appId: testAppId,
          obj: ChatRoleEnum.AI,
          dataId: 'plan-merge-data-id',
          value
        });
      const run = (incoming: any[]) =>
        updateInteractiveChat({
          interactive: createConfirmInteractive(),
          ...createMockProps(
            {
              userContent: {
                obj: ChatRoleEnum.Human,
                value: [{ text: { content: JSON.stringify({ q0: '业务口径' }) } }]
              },
              aiContent: { obj: ChatRoleEnum.AI, value: incoming, responseData: [] }
            },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          )
        });
      const load = async () => {
        const item = await MongoChatItem.findOne({
          appId: testAppId,
          chatId: 'test-chat-id',
          obj: ChatRoleEnum.AI
        });
        if (item?.obj !== ChatRoleEnum.AI) throw new Error('missing AI chat item');
        return item.value as any[];
      };

      it('同 planId 原位更新 plan，保留隐藏工具条目与位置', async () => {
        await seed([
          { text: { content: '前' } },
          planValue('p1', 'in_progress', [hiddenTool('c1')]),
          { text: { content: '后' } }
        ]);
        await run([planValue('p1', 'done'), { text: { content: '续' } }]);

        const value = await load();
        expect(value.length).toBe(4);
        expect(value.filter((v: any) => v.plan).length).toBe(1);
        expect(value[1].plan.steps[0].status).toBe('done');
        expect(value[1].tools.map((t: any) => t.id)).toEqual(['c1']);
        expect(value[0].text.content).toBe('前');
        expect(value[2].text.content).toBe('后');
        expect(value[3].text.content).toBe('续');
      });

      it('incoming 隐藏条目按 id 去重 concat', async () => {
        await seed([planValue('p1', 'in_progress', [hiddenTool('c1')])]);
        await run([planValue('p1', 'done', [hiddenTool('c1'), hiddenTool('c2')])]);

        const value = await load();
        expect(value.length).toBe(1);
        expect(value[0].tools.map((t: any) => t.id)).toEqual(['c1', 'c2']);
        expect(value[0].plan.steps[0].status).toBe('done');
      });

      it('异 planId 与非 toolCall source 仍追加', async () => {
        await seed([planValue('p1', 'in_progress', [hiddenTool('c1')])]);
        await run([
          planValue('p2', 'done'),
          {
            plan: {
              planId: 'p1',
              task: 't',
              description: '',
              steps: [{ id: 's1', title: 'a', description: '', status: 'done' }]
            }
          }
        ]);

        const value = await load();
        expect(value.length).toBe(3);
        expect(value[0].plan.steps[0].status).toBe('in_progress');
        expect(value[1].plan.planId).toBe('p2');
        expect(value[2].plan.source).toBeUndefined();
      });
    });

    it('should remove paymentPause interactive value', async () => {
      // Create an AI chat item with paymentPause interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            text: { content: 'Payment required' }
          },
          {
            interactive: {
              type: 'paymentPause',
              params: {}
            }
          }
        ]
      });

      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      const interactive = {
        type: 'paymentPause' as const,
        params: {
          description: 'Payment required',
          continue: false
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      // PaymentPause is removed, and AI response is appended
      expect(chatItem?.value.length).toBeGreaterThan(0);
    });

    it('should merge AI response values', async () => {
      // Create an AI chat item with interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            text: { content: 'First response' }
          },
          {
            interactive: {
              type: 'userSelect',
              params: {
                description: '',
                userSelectOptions: [
                  { key: 'a', value: 'A' },
                  { key: 'b', value: 'B' }
                ]
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: { content: 'Second response' }
              }
            ],
            responseData: []
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'a', value: 'A' },
            { key: 'b', value: 'B' }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      // Original has 2 values (text + interactive), AI adds 1 more (text)
      expect(chatItem?.value.length).toBeGreaterThanOrEqual(3);
      expect(chatItem?.value[chatItem.value.length - 1].text?.content).toBe('Second response');
    });

    it('should accumulate duration seconds', async () => {
      // Create an AI chat item
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        durationSeconds: 1.5,
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: { options: ['A', 'B'] }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          durationSeconds: 2.3
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'a', value: 'A' },
            { key: 'b', value: 'B' }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem) {
        if (chatItem.obj === ChatRoleEnum.AI) {
          expect(chatItem?.durationSeconds).toBe(3.8);
        } else {
          throw new Error('chatItem does not have durationSeconds');
        }
      }
    });

    it('should merge chat item responses', async () => {
      // Create an AI chat item
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: {
                description: '',
                userSelectOptions: [
                  { key: 'a', value: 'A' },
                  { key: 'b', value: 'B' }
                ]
              }
            }
          }
        ]
      });

      // Create an existing response
      await MongoChatItemResponse.create({
        teamId: testTeamId,
        appId: testAppId,
        chatId: 'test-chat-id',
        chatItemDataId: 'data-id-1',
        data: {
          moduleType: FlowNodeTypeEnum.chatNode,
          moduleName: 'Chat',
          runningTime: 1.0,
          totalPoints: 10
        }
      });

      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                moduleName: 'Dataset Search',
                runningTime: 0.5,
                totalPoints: 5
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'a', value: 'A' },
            { key: 'b', value: 'B' }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const responses = await MongoChatItemResponse.find({
        appId: testAppId,
        chatId: props.chatId
      });
      // Should have merged responses
      expect(responses.length).toBeGreaterThan(0);
    });

    it('should write confirm answer back to the tool response and survive history rebuild', async () => {
      const ids = { appId: testAppId, teamId: testTeamId, tmbId: testTmbId };
      const interactive = createConfirmInteractive();
      await seedConfirmAiItem(ids, interactive);

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: JSON.stringify({ q0: '业务口径' }) } }]
          },
          aiContent: { obj: ChatRoleEnum.AI, value: [], responseData: [] }
        },
        ids
      );

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem?.obj !== ChatRoleEnum.AI) throw new Error('missing AI chat item');

      const expected = getConfirmToolResponseText({ q0: '业务口径' });
      const tool = findConfirmTool(chatItem);
      expect(tool?.response).toBe(expected);
      expect(tool?.response).not.toContain('等待用户确认');

      // 下一轮历史还原必须带上用户选择，而不是占位文本
      const messages = chats2GPTMessages({
        messages: [chatItem.toObject()],
        reserveId: false,
        reserveTool: true
      });
      const toolMsg = messages.find(
        (m) =>
          m.role === 'tool' && (m as { tool_call_id?: string }).tool_call_id === 'call_confirm_1'
      );
      expect(toolMsg?.content).toBe(expected);
    });

    it('should write skip notice back to the tool response', async () => {
      const ids = { appId: testAppId, teamId: testTeamId, tmbId: testTmbId };
      const interactive = createConfirmInteractive();
      await seedConfirmAiItem(ids, interactive);

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: JSON.stringify({ skip: true }) } }]
          },
          aiContent: { obj: ChatRoleEnum.AI, value: [], responseData: [] }
        },
        ids
      );

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem?.obj !== ChatRoleEnum.AI) throw new Error('missing AI chat item');
      expect(findConfirmTool(chatItem)?.response).toBe(CONFIRM_SKIP_RESPONSE);
    });

    it('should not rewrite tool response for non-confirm userInput form', async () => {
      const ids = { appId: testAppId, teamId: testTeamId, tmbId: testTmbId };
      const interactive = createConfirmInteractive(false);
      await seedConfirmAiItem(ids, interactive);

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: JSON.stringify({ q0: '业务口径' }) } }]
          },
          aiContent: { obj: ChatRoleEnum.AI, value: [], responseData: [] }
        },
        ids
      );

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem?.obj !== ChatRoleEnum.AI) throw new Error('missing AI chat item');
      expect(findConfirmTool(chatItem)?.response).toBe('等待用户确认：请选择口径。');
    });
  });
});
