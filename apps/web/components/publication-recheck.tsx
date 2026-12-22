'use client';
import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { UnpublishedCandidate } from '../lib/signal-generation-stats';
import { publishPage, type RecheckRow } from '../lib/publication-batch';
import { PublicationVerification } from './publication-verification';
import controls from './admin-controls.module.css';

export function PublicationRecheck({ candidates }: { candidates: UnpublishedCandidate[] }) {
  const router = useRouter();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [rows, setRows] = useState<RecheckRow[]>([]);
  const eligible = candidates.filter((row) => row.status === 'unpublished');
  const selection = eligible.map((row) => row.runId + '/' + row.index).join(',');
  const confirming = selection.length > 0 && confirmation === selection;
  const held = rows.filter((row) => row.state === 'held').length;
  const unknown = rows.filter((row) => row.state === 'unknown').length;
  async function submit() {
    if (lock.current || !confirming || !eligible.length) return;
    lock.current = true;
    setConfirmation('');
    setBusy(true);
    setRows([]);
    try {
      await publishPage(
        eligible,
        async (runId, indexes) => {
          const response = await fetch('/api/admin/signals/auto-publish', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runId, indexes }),
            redirect: 'error',
          });
          if (!response.ok) throw new Error('unconfirmed');
          return response.json();
        },
        setRows,
      );
    } finally {
      lock.current = false;
      setBusy(false);
      router.refresh();
    }
  }
  return (
    <>
      {eligible.length > 0 && (
        <div className={controls.group}>
          {confirming ? (
            <>
              <span>
                将复检本页 {eligible.length}{' '}
                条候选。仅公开原任务已授权且检查通过的信号和关联资源，跳过草稿，不调用 AI。
              </span>
              <button className={controls.button} type="button" onClick={() => void submit()}>
                确认复检并发布
              </button>
              <button className={controls.button} type="button" onClick={() => setConfirmation('')}>
                取消
              </button>
            </>
          ) : (
            <button
              className={controls.button}
              type="button"
              disabled={busy}
              onClick={() => setConfirmation(selection)}
            >
              {busy
                ? `已复检 ${rows.length} / ${eligible.length}`
                : `复检并发布本页合格信号（${eligible.length}）`}
            </button>
          )}
        </div>
      )}
      {rows.length > 0 && (
        <div>
          <p role="status">
            {busy ? '正在复检' : '复检结束'}，已发布 {rows.length - held - unknown} 条，待处理{' '}
            {held} 条，结果待核对 {unknown} 条。
          </p>
          <details>
            <summary>查看本次逐条结果</summary>
            <ul>
              {rows.map((row) => (
                <li key={row.runId + '/' + row.index}>
                  {row.title || `候选 ${row.index + 1}`} · {row.reason}
                  {row.canVerify === true && !busy && (
                    <PublicationVerification
                      runId={row.runId}
                      index={row.index}
                      title={row.title || `候选 ${row.index + 1}`}
                    />
                  )}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </>
  );
}
