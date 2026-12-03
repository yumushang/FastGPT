import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Collapse, Flex, HStack } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useTranslation } from 'next-i18next';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { OnOpenCiteModalProps } from '@/web/core/chat/context/chatItemContext';
import AIResponseBox from './AIResponseBox';

type Props = {
  values: AIChatItemValueItemType[];
  processLen: number;
  dataId: string;
  isLastChild: boolean;
  isChatting: boolean;
  toolCount: number;
  hasAnswer: boolean;
  pendingConfirm: boolean;
  alwaysOpen?: boolean;
  onOpenCiteModal: (e?: OnOpenCiteModalProps) => void;
};

/**
 * 执行过程折叠区：包裹过程前缀（reasoning/tool/中间文本），正文留在外层。
 * Collapse 保持子节点挂载（避免 Accordion/iframe/ECharts/工具卡内部状态被卸载重置）；
 * 展开态为组件内部独立 state（不从 chatValue 派生，防 stepTitle 写回重置）；
 * 自动收起仅在 isLastChild && 生成结束边沿触发一次，用户手动 toggle 后不再覆盖。
 */
const AIProcessFold = React.memo(function AIProcessFold({
  values,
  processLen,
  dataId,
  isLastChild,
  isChatting,
  toolCount,
  hasAnswer,
  pendingConfirm,
  alwaysOpen,
  onOpenCiteModal
}: Props) {
  const { t } = useTranslation();
  const isGenerating = isChatting && isLastChild;
  const processHasLast = processLen === values.length;

  const [expanded, setExpanded] = useState(!!alwaysOpen || isGenerating);
  const userToggled = useRef(false);
  const prevGenerating = useRef(isGenerating);

  useEffect(() => {
    const prev = prevGenerating.current;
    prevGenerating.current = isGenerating;
    if (!(prev && !isGenerating)) return;
    if (userToggled.current || !isLastChild || pendingConfirm || !hasAnswer || alwaysOpen) return;
    setExpanded(false);
  }, [isGenerating, isLastChild, pendingConfirm, hasAnswer, alwaysOpen]);

  // 展开后触发宽度重测：display:none 子树 clientWidth=0 会把 iframe/图表宽度锁死 500px
  useEffect(() => {
    if (expanded && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('resize'));
    }
  }, [expanded]);

  const summary = useMemo(() => {
    const base = t('chat:process_fold_running');
    const waiting = t('chat:process_fold_waiting');
    if (isGenerating) return pendingConfirm ? `${base} · ${waiting}` : base;
    const detail =
      toolCount > 0
        ? t('chat:process_fold_tools', { count: toolCount })
        : t('chat:process_fold_thinking');
    const text = `${base} · ${detail}`;
    return pendingConfirm ? `${text} · ${waiting}` : text;
  }, [isGenerating, toolCount, pendingConfirm, t]);

  const toggle = () => {
    userToggled.current = true;
    setExpanded((e) => !e);
  };

  return (
    <Box>
      <Flex
        align={'center'}
        gap={1.5}
        py={1}
        px={2}
        bg={'white'}
        borderWidth={'1px'}
        borderColor={'myGray.200'}
        borderRadius={'md'}
        boxShadow={'1'}
        cursor={'pointer'}
        userSelect={'none'}
        w={'auto'}
        onClick={toggle}
        role={'button'}
        aria-expanded={expanded}
      >
        <HStack spacing={1} mr={2}>
          <MyIcon name={'core/chat/think'} w={'0.85rem'} />
          <Box fontSize={'sm'} color={'myGray.700'}>
            {summary}
          </Box>
        </HStack>
        {isGenerating && <MyIcon name={'common/loading'} w={'0.85rem'} />}
        <MyIcon
          name={'common/arrowRight'}
          w={'0.8rem'}
          color={'myGray.500'}
          transform={expanded ? 'rotate(90deg)' : 'none'}
          transition={'transform 0.2s'}
        />
      </Flex>
      <Collapse in={expanded} animateOpacity>
        <Flex flexDirection={'column'} pt={2}>
          {values.slice(0, processLen).map((value, i) => (
            <Box key={`${dataId}-ai-${i}`} _notFirst={{ mt: 2 }}>
              <AIResponseBox
                chatItemDataId={dataId}
                value={value}
                isLastResponseValue={isLastChild && processHasLast && i === processLen - 1}
                isLastChild={isLastChild}
                isChatting={isChatting}
                onOpenCiteModal={onOpenCiteModal}
              />
            </Box>
          ))}
        </Flex>
      </Collapse>
    </Box>
  );
});

export default AIProcessFold;
