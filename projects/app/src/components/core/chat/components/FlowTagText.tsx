import React, { useMemo, useState } from 'react';
import { Box, Flex } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import Markdown from '@/components/Markdown';
import type { AProps } from '@/components/Markdown/A';
import {
  describeDocCard,
  parseWenshuFields,
  pendingWenshuPrefixLength,
  splitFlowSegments,
  stripFieldTags,
  type DocTagAttrs,
  type WenshuTagInfo
} from '../utils/flowTags';

/**
 * 协议标签卡片：正文里的 <doc> 写入标签（文档操作摘要 + 可展开预览正文），
 * 与 ch-ai 的 RenderDoc 卡片语义一致。
 */
const DocTagCard = React.memo(function DocTagCard({
  attrs,
  body,
  isComplete
}: {
  attrs: DocTagAttrs;
  body: string;
  isComplete: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const summary = describeDocCard(attrs);
  const hasBody = body.trim().length > 0;
  const expandable = hasBody && isComplete;

  return (
    <Box
      my={2}
      border={'1px solid'}
      borderColor={'myGray.200'}
      borderRadius={'8px'}
      bg={'white'}
      overflow={'hidden'}
    >
      <Flex
        align={'center'}
        justify={'space-between'}
        gap={2}
        px={3}
        py={'6px'}
        fontSize={'sm'}
        bg={'myGray.50'}
        cursor={expandable ? 'pointer' : 'default'}
        {...(expandable
          ? {
              onClick: () => setExpanded((prev) => !prev),
              _hover: { bg: 'primary.50' }
            }
          : {})}
      >
        <Box fontWeight={'medium'} color={'myGray.900'}>
          {summary}
        </Box>
        {!isComplete ? (
          <Box flexShrink={0} color={'myGray.500'} fontSize={'xs'}>
            {t('chat:flow_tag_generating')}
          </Box>
        ) : hasBody ? (
          <Box flexShrink={0} color={'primary.600'} fontSize={'xs'}>
            {expanded ? t('chat:flow_tag_collapse') : t('chat:flow_tag_preview_body')}
          </Box>
        ) : null}
      </Flex>
      {expanded && hasBody && (
        <Box
          px={4}
          py={3}
          maxH={'420px'}
          overflow={'auto'}
          borderTop={'1px solid'}
          borderTopColor={'myGray.200'}
        >
          <Markdown source={body} />
        </Box>
      )}
    </Box>
  );
});

/**
 * AI 文书标签卡片：正文里的 <wenshu> 标签不直显，渲染为折叠卡片（标题 + 可展开预览正文）。
 */
const WenshuTagCard = React.memo(function WenshuTagCard({ wenshu }: { wenshu: WenshuTagInfo }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  const title = wenshu.name
    ? t('chat:flow_tag_wenshu_card', { name: wenshu.name })
    : t('chat:flow_tag_wenshu_unnamed');
  const opLabel =
    wenshu.op === 'update'
      ? t('chat:flow_tag_wenshu_op_update')
      : wenshu.op === 'create'
        ? t('chat:flow_tag_wenshu_op_create')
        : wenshu.op;

  // update 标签体只含要修改的 field，预览按「参数名：值」列出；create 标签体是整篇文书文字
  const preview = useMemo(() => {
    if (wenshu.op === 'update') {
      const fields = parseWenshuFields(wenshu.body);
      if (fields.length) {
        return fields.map((field) => `${field.name}：${field.value}`).join('\n');
      }
    }
    return stripFieldTags(wenshu.body);
  }, [wenshu.op, wenshu.body]);

  const hasBody = preview.trim().length > 0;
  const expandable = hasBody && wenshu.isComplete;

  return (
    <Box
      my={2}
      border={'1px solid'}
      borderColor={'myGray.200'}
      borderRadius={'8px'}
      bg={'white'}
      overflow={'hidden'}
    >
      <Flex
        align={'center'}
        justify={'space-between'}
        gap={2}
        px={3}
        py={'6px'}
        fontSize={'sm'}
        bg={'myGray.50'}
        cursor={expandable ? 'pointer' : 'default'}
        {...(expandable
          ? {
              onClick: () => setExpanded((prev) => !prev),
              _hover: { bg: 'primary.50' }
            }
          : {})}
      >
        <Flex align={'center'} gap={2} minW={0}>
          <Box fontWeight={'medium'} color={'myGray.900'} isTruncated>
            {title}
          </Box>
          {opLabel && (
            <Box flexShrink={0} color={'primary.600'} fontSize={'xs'}>
              {opLabel}
            </Box>
          )}
        </Flex>
        {!wenshu.isComplete ? (
          <Box flexShrink={0} color={'myGray.500'} fontSize={'xs'}>
            {t('chat:flow_tag_generating')}
          </Box>
        ) : hasBody ? (
          <Box flexShrink={0} color={'primary.600'} fontSize={'xs'}>
            {expanded ? t('chat:flow_tag_collapse') : t('chat:flow_tag_preview_body')}
          </Box>
        ) : null}
      </Flex>
      {expanded && hasBody && (
        <Box
          px={4}
          py={3}
          maxH={'420px'}
          overflow={'auto'}
          borderTop={'1px solid'}
          borderTopColor={'myGray.200'}
          fontSize={'sm'}
          color={'myGray.800'}
          whiteSpace={'pre-wrap'}
          wordBreak={'break-word'}
          userSelect={'text'}
        >
          {preview}
        </Box>
      )}
    </Box>
  );
});

type Props = {
  text: string;
  showAnimation?: boolean;
  isDisabled?: boolean;
} & AProps;

/**
 * 聊天/日志里的 AI 回复正文：
 * - 没有协议标签时与直接渲染 Markdown 完全一致；
 * - 有 <doc> / <wenshu> 标签时，正文不直显原始标签，渲染为对应卡片，其余文字照常渲染。
 */
const FlowTagText = React.memo(function FlowTagText({
  text,
  showAnimation,
  isDisabled,
  chatAuthData,
  onOpenCiteModal
}: Props) {
  const source = useMemo(() => {
    if (!text) return '';
    if (!showAnimation) return text;
    // 流式输出时标签头还在生成（尾部是 "<wenshu" 的前缀），先暂扣避免闪现半截标签
    const hold = pendingWenshuPrefixLength(text);
    return hold ? text.slice(0, -hold) : text;
  }, [text, showAnimation]);

  const segments = useMemo(() => splitFlowSegments(source), [source]);

  const renderMarkdown = (content: string) => (
    <Markdown
      source={content}
      showAnimation={showAnimation}
      chatAuthData={chatAuthData}
      onOpenCiteModal={onOpenCiteModal}
      isDisabled={isDisabled}
    />
  );

  if (!segments) {
    return renderMarkdown(source);
  }

  return (
    <>
      {segments.map((segment, index) => {
        if (segment.type === 'doc') {
          return (
            <DocTagCard
              key={index}
              attrs={segment.attrs}
              body={segment.body}
              isComplete={segment.isComplete}
            />
          );
        }
        if (segment.type === 'wenshu') {
          return <WenshuTagCard key={index} wenshu={segment.wenshu} />;
        }
        if (!segment.content.trim()) return null;
        return <React.Fragment key={index}>{renderMarkdown(segment.content)}</React.Fragment>;
      })}
    </>
  );
});

export default FlowTagText;
