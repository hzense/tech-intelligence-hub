'use client';
import { useRef, useState } from 'react';
import controls from './admin-controls.module.css';

const notices: Record<string, string> = {
  queued: '原文核查通过，已提交 AI 补全。请稍后在候选详情查看结果，无需重复提交。',
  existing: '已有补全记录，未重复调用。请查看原任务和费用。',
  disabled: '自动发布或 AI 补全服务未就绪。',
  manual: '候选已变化或需要人工确认，请重新读取。',
  ineligible: '原任务未授权或没有可核对的采集原文。',
  source_unavailable: '原文暂时无法访问或格式不支持。未调用 AI。',
  source_changed: '原文已变化，或无法在同一篇文章中定位证据。未调用 AI。',
  date_conflict: '原文发布日期有冲突，需人工核对。未调用 AI。',
};
const unconfirmed = '提交结果未确认，请先查看原任务，不要重复提交。';

export function PublicationVerification({
  runId,
  index,
  title,
  disabled,
}: {
  runId: string;
  index: number;
  title: string;
  disabled?: boolean;
}) {
  const [notice, setNotice] = useState('');
  const lock = useRef(false);
  async function submit() {
    if (
      lock.current ||
      disabled ||
      !window.confirm(
        `确认联网核查“${title}”？只使用已保存的候选及授权原文。核查通过后最多额外调用一次 AI 核验模型，计入生成预算。复检通过将直接公开，未保存的编辑不会参与。`,
      )
    )
      return;
    lock.current = true;
    setNotice('正在核对原文…');
    try {
      const response = await fetch('/api/admin/signals/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({ runId, candidateIndex: index, consent: true }),
      });
      if (!response.ok) throw new Error();
      const { status } = await response.json();
      setNotice(Object.hasOwn(notices, status) ? notices[status]! : unconfirmed);
    } catch {
      setNotice(unconfirmed);
    }
  }
  return notice ? (
    <span role="status">{notice}</span>
  ) : (
    <button
      className={controls.button}
      type="button"
      disabled={disabled}
      onClick={() => void submit()}
    >
      联网核查并用 AI 补全（计费）
    </button>
  );
}
