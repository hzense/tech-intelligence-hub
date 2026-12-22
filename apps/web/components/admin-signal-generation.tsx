'use client';

import { importItemName } from '../lib/import-labels';
import { TaskListToolbar, TaskSortHeader, useTaskList } from './admin-task-list';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { ImportBatch } from '../../../packages/database/src/import-store.mjs';
import type { SignalGenerationDailyUsage } from '../../../packages/database/src/signal-generation-store.mjs';
import type { GenerationSourceInspection } from '../../../packages/ingestion/src/signal-generation-contract.mjs';
import styles from './admin-signal-generation.module.css';
import controls from './admin-controls.module.css';
import { AdminGenerationPreflight } from './admin-generation-preflight';
import { PrivateResult } from './private-generation-result';
import type { GenerationPublication } from '../lib/generation-publication';
import { GenerationPublicationSummary } from './generation-publication-status';
import { AutomaticPublicationRefresh } from './automatic-publication-refresh';
import { GenerationProgress, generationIsActive } from './generation-progress';
import { isGenerationRecordId } from '../lib/signal-generation-id';
import { startVisiblePolling } from '../lib/visible-polling';
import { isLocalSimulationRecord, type GenerationUiMode } from '../lib/generation-ui-mode';
import {
  fetchGenerationProgress,
  type GenerationProgressReceipt,
} from '../lib/generation-progress-client';
import {
  generationFailureMessage,
  knownGenerationErrorMessage as knownErrorMessage,
} from '../lib/generation-error-messages';

type Profile = {
  id: string;
  revision: number;
  name: string;
  provider_host?: string;
  readiness: { ready: boolean; reasons: string[]; warnings?: string[] };
};
type GenerationRun = GenerationUiMode & {
  id: string;
  source_name?: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled';
  batch_id: string;
  item_id: string;
  profile_id: string;
  profile_revision: number;
  result?: unknown;
  publication?: GenerationPublication;
  automatic_publication?: boolean;
  created_at: string;
  error_code?: string | null;
  reserved_microusd: number | string;
  charged_microusd: number | string;
  can_delete?: boolean;
  can_retry?: boolean;
  retry_of?: string | null;
  progress_phase?: string | null;
  progress_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
};
type PendingRequest = {
  id: string;
  batchId: string;
  itemId: string;
  profileId: string;
  profileRevision: number;
  retryOf?: string;
  automaticPublicationConsent?: boolean;
};
type ListResponse = {
  runs: GenerationRun[];
  profiles: Profile[];
  batches: ImportBatch[];
  dailyUsage?: SignalGenerationDailyUsage | null;
  automaticPublicationEnabled?: boolean;
};
const storageKey = 'hzense.signal-generation.pending.v1';
const recoveryKey = 'hzense.signal-generation.rejection.v1';
const rejectionCodes = [
  'input_too_large',
  'invalid_source',
  'invalid_request',
  'revision_conflict',
  'task_deleted',
  'duplicate_source',
  'source_unavailable',
  'cancelled',
  'profile_not_ready',
  'connection_unavailable',
  'task_active',
  'not_found',
  'limit_exceeded',
  'publication_policy_changed',
] as const;
type CreateRejection = {
  request: PendingRequest;
  code: (typeof rejectionCodes)[number];
  previousId?: string;
};
const profileUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const statuses: Record<GenerationRun['status'], string> = {
  pending: '待执行',
  running: '生成中',
  completed: '生成完成',
  failed: '失败',
  unknown: '结果待核对',
  cancelled: '已取消',
};
class SafeRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly previousId?: string,
  ) {
    super('request_failed');
  }
}

function pendingRequest(value: unknown): PendingRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).sort().join(',') !==
      [
        'batchId',
        'id',
        'itemId',
        'profileId',
        'profileRevision',
        ...(Object.hasOwn(row, 'retryOf') ? ['retryOf'] : []),
        ...(Object.hasOwn(row, 'automaticPublicationConsent')
          ? ['automaticPublicationConsent']
          : []),
      ]
        .sort()
        .join(',') ||
    (Object.hasOwn(row, 'automaticPublicationConsent') &&
      typeof row.automaticPublicationConsent !== 'boolean') ||
    (Object.hasOwn(row, 'retryOf') &&
      (!isGenerationRecordId(row.retryOf) || row.retryOf === row.id)) ||
    !['id', 'batchId', 'itemId'].every((key) => isGenerationRecordId(row[key])) ||
    typeof row.profileId !== 'string' ||
    !profileUuid.test(row.profileId) ||
    typeof row.profileRevision !== 'number' ||
    !Number.isSafeInteger(row.profileRevision) ||
    row.profileRevision < 1
  )
    return null;
  return row as PendingRequest;
}

function storePending(request: PendingRequest): boolean {
  try {
    if (!pendingRequest(request)) return false;
    const encoded = JSON.stringify(request);
    const previous = sessionStorage.getItem(storageKey);
    if (previous !== null && previous !== encoded) return false;
    sessionStorage.setItem(storageKey, encoded);
    return sessionStorage.getItem(storageKey) === encoded;
  } catch {
    return false;
  }
}

// A receipt restores UI choices, not authority to forget a task. Abandonment
// still requires a fresh server not_found; retries still use server deduplication.
function readRejection(request: PendingRequest): CreateRejection | null {
  const raw = sessionStorage.getItem(recoveryKey);
  if (raw === null || raw.length > 2048) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (
      Object.keys(value).sort().join(',') !==
        (Object.hasOwn(value, 'previousId') ? 'code,previousId,request' : 'code,request') ||
      !rejectionCodes.includes(value.code) ||
      !pendingRequest(value.request) ||
      JSON.stringify(value.request) !== JSON.stringify(request) ||
      (Object.hasOwn(value, 'previousId') &&
        (value.code !== 'task_deleted' || !isGenerationRecordId(value.previousId)))
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

function storeRejection(request: PendingRequest, rejection: CreateRejection | null): boolean {
  try {
    if (sessionStorage.getItem(storageKey) !== JSON.stringify(request)) return false;
    if (rejection === null) {
      sessionStorage.removeItem(recoveryKey);
      return sessionStorage.getItem(recoveryKey) === null;
    }
    const encoded = JSON.stringify(rejection);
    sessionStorage.setItem(recoveryKey, encoded);
    return sessionStorage.getItem(recoveryKey) === encoded;
  } catch {
    return false;
  }
}

function replacePending(expected: PendingRequest, replacement: PendingRequest | null): boolean {
  try {
    if (sessionStorage.getItem(storageKey) !== JSON.stringify(expected)) return false;
    if (!storeRejection(expected, null)) return false;
    if (replacement === null) {
      sessionStorage.removeItem(storageKey);
      return sessionStorage.getItem(storageKey) === null;
    }
    if (!pendingRequest(replacement)) return false;
    const encoded = JSON.stringify(replacement);
    sessionStorage.setItem(storageKey, encoded);
    return sessionStorage.getItem(storageKey) === encoded;
  } catch {
    return false;
  }
}

async function requestApi(body?: unknown, signal?: AbortSignal) {
  const response = await fetch('/api/admin/signal-generation', {
    cache: 'no-store',
    ...(signal ? { signal } : {}),
    ...(body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  });
  // Only fixed allowlisted codes have display messages. Never expose raw bodies,
  // provider errors, stack traces, or unknown codes to the browser UI.
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new SafeRequestError(
      knownErrorMessage(result?.error) ? result.error : 'request_failed',
      response.status,
      result?.error === 'task_deleted' && isGenerationRecordId(result.previous_id)
        ? result.previous_id
        : undefined,
    );
  }
  return response.json();
}

function requestFor(run: GenerationRun): PendingRequest {
  return {
    id: run.id,
    batchId: run.batch_id,
    itemId: run.item_id,
    profileId: run.profile_id,
    profileRevision: run.profile_revision,
    ...(run.retry_of ? { retryOf: run.retry_of } : {}),
  };
}

function money(value: number | string) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? `$${(amount / 1_000_000).toFixed(4)}` : '待核对';
}

export function AdminSignalGeneration({
  configured,
  historyConfigured = configured,
  localMode = false,
  localRealAi = false,
}: {
  configured: boolean;
  historyConfigured?: boolean;
  localMode?: boolean;
  localRealAi?: boolean;
}) {
  const localSimulation = localMode && !localRealAi;
  const [data, setData] = useState<ListResponse>({ runs: [], profiles: [], batches: [] });
  const [listRevision, setListRevision] = useState(0);
  const [unpublishedCount, setUnpublishedCount] = useState<{
    key: string;
    total: number;
    expired: number;
  } | null>(null);
  const [batchId, setBatchId] = useState('');
  const [itemId, setItemId] = useState('');
  const [profileId, setProfileId] = useState('');
  const [consent, setConsent] = useState(false);
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [rejectedCreateId, setRejectedCreateId] = useState<string | null>(null);
  const [retryTarget, setRetryTarget] = useState<string | null>(null);
  const [retryDraft, setRetryDraft] = useState<GenerationRun | null>(null);
  const [storageReady, setStorageReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const taskListRef = useRef<HTMLElement>(null);
  const retryDraftRef = useRef<HTMLElement>(null);
  const [listNavigation, setListNavigation] = useState(0);
  const [message, setMessage] = useState('');
  const [detail, setDetail] = useState<GenerationRun | null>(null);
  const [inspection, setInspection] = useState<
    (GenerationSourceInspection & { batchId: string; itemId: string; fence: number }) | null
  >(null);
  const [inspectionError, setInspectionError] = useState('');
  const sourceBlocked = Boolean(inspectionError || (inspection && !inspection.ready));
  const profile = data.profiles.find((entry) => entry.id === profileId);
  const batches = data.batches.filter(
    (batch) =>
      !batch.cancelled &&
      batch.items.some((item) => item.status === 'completed' && !item.duplicate_of),
  );
  const items =
    batches
      .find((batch) => batch.id === batchId)
      ?.items.filter((item) => item.status === 'completed' && !item.duplicate_of) ?? [];
  const parsedSources = batches.flatMap((batch) =>
    batch.items
      .filter((item) => item.status === 'completed' && !item.duplicate_of)
      .map((item) => ({ batchId: batch.id, item })),
  );
  const sourceNames = new Map(
    data.batches.flatMap((batch) =>
      batch.items.map((item) => [item.id, importItemName(item)] as const),
    ),
  );
  const sourceName = (run: GenerationRun) =>
    run.source_name ?? sourceNames.get(run.item_id) ?? '生成任务';
  const profileName = (run: GenerationRun) =>
    data.profiles.find(
      (entry) => entry.id === run.profile_id && entry.revision === run.profile_revision,
    )?.name ?? '历史配置';
  const taskList = useTaskList({
    items: data.runs,
    searchText: (run) =>
      `${sourceName(run)} ${run.id} ${profileName(run)} ${run.profile_id} ${run.error_code ?? ''}`,
    statusValue: (run) => run.status,
    sortValues: {
      name: sourceName,
      status: (run) => statuses[run.status],
      created: (run) => Date.parse(run.created_at),
      cost: (run) => Number(run.charged_microusd),
    },
  });
  const tracked = data.runs.find((run) => run.id === pending?.id);
  const selectedRequest = pending ?? (retryDraft ? requestFor(retryDraft) : null);
  const recipientProfile = selectedRequest
    ? data.profiles.find(
        (entry) =>
          entry.id === selectedRequest.profileId &&
          entry.revision === selectedRequest.profileRevision,
      )
    : profile;
  const terminal =
    tracked &&
    ['completed', 'failed', 'cancelled', 'unknown'].includes(tracked.status) &&
    tracked.can_delete === true;
  const activeIds = data.runs
    .filter(generationIsActive)
    .map((run) => run.id)
    .sort()
    .join(',');
  // Refresh the cross-task count when publication changes, not on every progress poll.
  const countKey =
    listRevision +
    ':' +
    data.runs
      .filter((run) => run.status === 'completed')
      .map(
        (run) =>
          run.id +
          '/' +
          (run.publication?.state === 'available'
            ? run.publication.candidates.map((candidate) => candidate.status).join(',')
            : '?'),
      )
      .sort()
      .join('|');
  useEffect(() => {
    if (!historyConfigured || !listRevision) return;
    const controller = new AbortController();
    void fetch('/api/admin/signal-generation?view=unpublished-count', {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        const { total, expired } = response.ok ? await response.json() : {};
        if (!controller.signal.aborted)
          setUnpublishedCount(
            Number.isSafeInteger(total) &&
              total >= 0 &&
              Number.isSafeInteger(expired) &&
              expired >= 0
              ? { key: countKey, total, expired }
              : null,
          );
      })
      .catch(() => {
        if (!controller.signal.aborted) setUnpublishedCount(null);
      });
    return () => controller.abort();
  }, [historyConfigured, listRevision, countKey]);
  const [pollError, setPollError] = useState(false);

  useEffect(() => {
    // A changed publication policy needs fresh authorization; a prior check
    // must never silently authorize a newly enabled public side effect.
    setConsent(false);
  }, [data.automaticPublicationEnabled]);

  useEffect(() => {
    if (!retryDraft) return;
    retryDraftRef.current?.focus({ preventScroll: true });
    retryDraftRef.current?.scrollIntoView({ block: 'center', behavior: 'instant' });
  }, [retryDraft]);

  useEffect(() => {
    if (!listNavigation) return;
    taskListRef.current?.focus({ preventScroll: true });
    taskListRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [listNavigation]);

  useEffect(() => {
    if (busy || !pending || !terminal || !storageReady) return;
    if (!replacePending(pending, null)) {
      setStorageReady(false);
      setMessage('浏览器请求记录未能安全清除，已暂停新任务；请保留原请求编号核对。');
      return;
    }
    setPending(null);
    setConsent(false);
    setRejectedCreateId(null);
    setRetryTarget(null);
  }, [busy, pending, terminal, storageReady]);

  useEffect(() => {
    if (!historyConfigured || busy || !activeIds) return;
    return startVisiblePolling({
      async poll(signal) {
        // Read existing task IDs only; never dispatch, retry or create from polling.
        const ids = activeIds.split(',');
        const progress: GenerationProgressReceipt[] = [];
        // Initial history is bounded to 50, but this tab can append newly created tasks.
        for (let offset = 0; offset < ids.length; offset += 50) {
          if (signal.aborted) return;
          progress.push(...(await fetchGenerationProgress(ids.slice(offset, offset + 50), signal)));
        }
        const updates: (GenerationRun | GenerationProgressReceipt)[] = [];
        for (const receipt of progress) {
          if (signal.aborted) return;
          if (generationIsActive(receipt)) updates.push(receipt);
          else {
            // Only a terminal transition needs the complete candidate/publication receipt.
            const { run } = await requestApi({ action: 'detail', id: receipt.id }, signal);
            if (!run || run.id !== receipt.id) throw new Error('identity_mismatch');
            updates.push(run);
          }
        }
        if (signal.aborted) return;
        const byId = new Map(updates.map((run) => [run.id, run]));
        setData((previous) => ({
          ...previous,
          runs: previous.runs.map((run) => ({ ...run, ...byId.get(run.id) })),
        }));
        setDetail((previous) => (previous ? { ...previous, ...byId.get(previous.id) } : null));
        setPollError(false);
        return updates.some(generationIsActive);
      },
      onError: () => setPollError(true),
    });
  }, [activeIds, historyConfigured, busy]);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      const restored =
        raw === null ? null : raw.length < 1024 ? pendingRequest(JSON.parse(raw)) : null;
      if (raw !== null && restored === null) throw new Error('invalid_pending');
      setPending(restored);
      setStorageReady(true);
      if (restored) {
        const rejection = readRejection(restored);
        if (rejection) {
          setRejectedCreateId(restored.id);
          setRetryTarget(rejection.previousId ?? null);
          setMessage(
            `已恢复原请求及创建拒绝原因：${knownErrorMessage(rejection.code)} 不会自动创建任务或调用 AI。`,
          );
        } else {
          setMessage('已恢复原请求 ID。请先查询状态；不会自动调用 AI 或重试。');
        }
      }
    } catch {
      setStorageReady(false);
      setMessage('无法安全保存或恢复请求 ID，生成操作已关闭。请保留原浏览器会话并联系管理员核对。');
    }
  }, []);

  useEffect(() => {
    if (!historyConfigured) return;
    let active = true;
    void requestApi()
      .then((result: ListResponse) => {
        if (active) setData(result);
      })
      .catch(() => {
        if (active) setMessage('列表读取失败。请手动刷新；不会自动调用 AI。');
      })
      .finally(() => {
        if (active) setListRevision((value) => value + 1);
      });
    return () => {
      active = false;
    };
  }, [historyConfigured, configured]);

  function acceptRun(run: GenerationRun) {
    if (pending?.id === run.id) {
      setRejectedCreateId(null);
      setRetryTarget(null);
      if (!storeRejection(pending, null)) setStorageReady(false);
    }
    setData((previous) => ({
      ...previous,
      runs: [run, ...previous.runs.filter((entry) => entry.id !== run.id)],
    }));
    setDetail(run);
  }

  async function perform(operation: () => Promise<void>, allowWithoutGeneration = false) {
    if (busyRef.current || !(allowWithoutGeneration ? historyConfigured : configured)) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      setMessage(
        `${error instanceof SafeRequestError ? (knownErrorMessage(error.code) ?? '请求未确认完成。') : '请求未确认完成。'} 请按原请求 ID 查询状态；不要新建重复任务。此页面不会自动重试或重新计费。`,
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function create(retry = false) {
    if (
      !storageReady ||
      !consent ||
      (retry && (!pending || !retryTarget || rejectedCreateId !== pending.id)) ||
      (!pending && !retryDraft && sourceBlocked) ||
      (!pending &&
        !retryDraft &&
        (!profile?.readiness.ready || !items.some((item) => item.id === itemId)))
    )
      return;
    if (
      (retry || retryDraft) &&
      !window.confirm(
        localSimulation
          ? '创建新的本地模拟任务？旧结果和技术预留记录会保留；不会请求供应商或产生 AI 费用。'
          : '创建重新生成任务？旧结果和费用会保留；手动执行新任务将再次调用 AI，并可能再次计费。',
      )
    )
      return;
    await perform(async () => {
      const publicationAuthorization =
        !localSimulation && data.automaticPublicationEnabled === true
          ? { automaticPublicationConsent: true }
          : {};
      const request = retry
        ? {
            id: crypto.randomUUID(),
            batchId: pending!.batchId,
            itemId: pending!.itemId,
            profileId: pending!.profileId,
            profileRevision: pending!.profileRevision,
            retryOf: retryTarget!,
            ...publicationAuthorization,
          }
        : (pending ??
          (retryDraft
            ? {
                ...requestFor(retryDraft),
                id: crypto.randomUUID(),
                retryOf: retryDraft.id,
                ...publicationAuthorization,
              }
            : {
                id: crypto.randomUUID(),
                batchId,
                itemId,
                profileId,
                profileRevision: profile!.revision,
                ...publicationAuthorization,
              }));
      if (!(retry ? replacePending(pending!, request) : storePending(request))) {
        setStorageReady(false);
        setMessage('请求 ID 保存失败，未发送创建或 AI 请求。');
        return;
      }
      setPending(request);
      setRetryDraft(null);
      setRejectedCreateId(null);
      setRetryTarget(null);
      // Revoke an older definite rejection before any new request is sent.
      // A lost/unknown response must never restore stale abandonment rights.
      if (!storeRejection(request, null)) {
        setStorageReady(false);
        setMessage('恢复记录未能安全更新，未发送创建或 AI 请求。请保留原编号核对。');
        return;
      }
      let run: GenerationRun;
      try {
        ({ run } = await requestApi({ action: 'create', ...request, consent: true }));
      } catch (error) {
        if (
          error instanceof SafeRequestError &&
          [400, 404, 409].includes(error.status ?? 0) &&
          rejectionCodes.some((code) => code === error.code)
        ) {
          // These rejections do not create a new task. A deleted receipt remains
          // protected by server deduplication. Clearing local tracking still needs
          // an explicit action, a fresh not_found and a storage CAS.
          const rejection: CreateRejection = {
            request,
            code: error.code as CreateRejection['code'],
            ...(error.code === 'task_deleted' && error.previousId
              ? { previousId: error.previousId }
              : {}),
          };
          if (!storeRejection(request, rejection)) {
            setStorageReady(false);
            setMessage('创建已拒绝，但恢复记录未能安全保存。请保留原编号核对，未调用 AI。');
            return;
          }
          setRejectedCreateId(request.id);
          setRetryTarget(rejection.previousId ?? null);
        }
        throw error;
      }
      if (
        !run ||
        !isGenerationRecordId(run.id) ||
        run.batch_id !== request.batchId ||
        run.item_id !== request.itemId ||
        run.profile_id !== request.profileId ||
        run.profile_revision !== request.profileRevision ||
        (run.retry_of ?? undefined) !== request.retryOf
      )
        throw new SafeRequestError('response_identity_mismatch');
      const canonical = { ...request, id: run.id };
      if (!replacePending(request, canonical)) {
        setStorageReady(false);
        setMessage('服务器已返回任务，但请求编号未能安全同步。已停止后续生成，请保留原编号核对。');
        return;
      }
      setPending(canonical);
      if (canonical.id !== request.id) setConsent(false);
      acceptRun(run);
      taskList.reset();
      setListNavigation((value) => value + 1);
      setMessage(
        localSimulation
          ? '本地模拟任务已就绪，请确认资料后手动执行；不请求供应商、不调用真实 AI。已有任务会按原编号继续，避免重复执行。'
          : canonical.id === request.id
            ? request.retryOf
              ? '重新生成任务已创建，旧任务与费用保留。尚未调用 AI；手动执行将再次调用模型，并可能再次计费。'
              : '任务已创建。尚未调用 AI；请核对任务与外发授权，再手动执行生成。'
            : '已复用相同资料与配置的原任务，并对齐原任务编号。本次未调用 AI；请核对已有结果或重新确认外发授权。',
      );
    });
  }

  async function command(action: 'run' | 'cancel' | 'detail', id: string) {
    if (action === 'run' && (!consent || !storageReady || pending?.id !== id)) return;
    await perform(async () => {
      if (action === 'run') {
        const run = data.runs.find((entry) => entry.id === id);
        if (!run || run.status !== 'pending') return;
        const request = pending?.id === run.id ? pending : requestFor(run);
        if (!storePending(request)) {
          setStorageReady(false);
          setMessage('请求 ID 保存失败，未调用 AI。');
          return;
        }
        setPending(request);
      }
      const { run } = await requestApi({ action, id });
      acceptRun(run);
      setMessage(
        action === 'detail'
          ? '已查询原任务，不触发 AI 调用。'
          : '任务状态已更新。发布按任务创建时保存的策略执行；请以最新发布记录为准。',
      );
    }, action === 'detail');
  }

  async function deleteTask(id: string) {
    if (
      !window.confirm(
        isLocalSimulationRecord(
          data.runs.find((run) => run.id === id),
          localMode,
          localRealAi,
        )
          ? '删除此本地模拟任务？任务将从列表移除，必要的技术预留和防重复执行记录会保留。'
          : '删除此任务？任务将从列表移除，必要的费用和防重复调用记录会保留。',
      )
    )
      return;
    await perform(async () => {
      const deleted = await requestApi({ action: 'delete', id });
      if (deleted.id !== id || deleted.deleted !== true)
        throw new SafeRequestError('response_identity_mismatch');
      setData((current) => ({ ...current, runs: current.runs.filter((run) => run.id !== id) }));
      if (detail?.id === id) setDetail(null);
      if (pending?.id === id) {
        try {
          const stored = pendingRequest(JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'));
          if (stored?.id !== id) throw new Error('pending_mismatch');
          if (!replacePending(pending, null)) throw new Error('pending_not_removed');
          setPending(null);
          setConsent(false);
        } catch {
          setStorageReady(false);
          setMessage('任务已删除，但浏览器请求记录未能安全清除，已暂停新建。请保留请求编号核对。');
          return;
        }
      }
      setMessage('任务已删除。');
    }, true);
  }

  async function abandonRejected() {
    const request = pending;
    if (!request || rejectedCreateId !== request.id || tracked || !storageReady) return;
    await perform(async () => {
      try {
        const { run } = await requestApi({ action: 'detail', id: request.id });
        acceptRun(run);
        setRejectedCreateId(null);
        setMessage('服务器已存在此任务，不能放弃原编号。请先核对任务状态。');
        return;
      } catch (error) {
        if (!(
          error instanceof SafeRequestError &&
          error.status === 404 &&
          error.code === 'not_found'
        ))
          throw error;
      }
      if (!replacePending(request, null)) {
        setStorageReady(false);
        setMessage('请求记录未能安全清除，已暂停新任务；请保留原请求 ID 进行核对。');
        return;
      }
      setPending(null);
      setRejectedCreateId(null);
      setRetryTarget(null);
      setConsent(false);
      setItemId('');
      setMessage(
        '已核对服务器未创建原请求，并放弃该编号。可以重新选择资料或刷新模型配置；新任务仍需重新确认授权。',
      );
    });
  }

  function trackRun(run: GenerationRun) {
    if (pending || busy || !storageReady) return;
    const request = requestFor(run);
    if (!storePending(request)) {
      setStorageReady(false);
      setMessage('请求 ID 保存失败，未调用 AI。');
      return;
    }
    setPending(request);
    setRetryDraft(null);
    setConsent(false);
    setMessage(
      localSimulation
        ? '已选择原任务。请核对本地资料并确认模拟执行；不向供应商发送内容。'
        : '已选择原任务。请核对接收方并重新确认外发授权；未调用 AI。',
    );
  }

  async function inspectSource() {
    await perform(async () => {
      setInspection(null);
      setInspectionError('');
      try {
        const result = await requestApi({ action: 'inspect_source', batchId, itemId });
        if (result.inspection?.batchId !== batchId || result.inspection?.itemId !== itemId)
          throw new SafeRequestError('response_identity_mismatch');
        setInspection(result.inspection);
        setMessage('资料检查完成，未创建任务、预留预算或调用 AI。检查通过不代表事实已核验。');
      } catch (error) {
        setInspectionError(
          error instanceof SafeRequestError
            ? (knownErrorMessage(error.code) ?? '资料检查失败，请稍后手动重试。')
            : '资料检查失败，请稍后手动重试。',
        );
        setMessage('资料检查未通过，未创建任务或调用 AI。');
      }
    });
  }

  const visibleRuns = taskList.visibleItems;
  return (
    <main className={`section-shell ${styles.main}`}>
      <Link className={controls.button} href="/admin">
        返回管理后台
      </Link>
      <h1>
        {localSimulation ? '本地信号生成联调' : localMode ? '本地真实 AI 信号生成' : 'AI 信号生成'}
      </h1>
      {localMode && localRealAi ? (
        <p role="status">
          本地真实
          AI：执行会将所选资料的私有解析文本发送给模型供应商，联网调用并可能产生费用。任务、候选和发布只写入本地数据库，不同步生产。
        </p>
      ) : null}
      <section
        className={styles.panel}
        aria-label={localSimulation ? '本地模拟记账' : '今日 AI 调用费用'}
      >
        <h2>{localSimulation ? '今日模拟记账 · 无 AI 调用费用' : '今日 AI 调用费用总额'}</h2>
        {localMode ? (
          <p>
            {localSimulation
              ? '本汇总仅统计当前模拟模式；历史真实 AI 调用费用不计入此处。'
              : '本汇总仅统计当前本地真实 AI 模式；历史模拟技术预留不计入费用。'}
          </p>
        ) : null}
        <p>
          <strong>{data.dailyUsage ? money(data.dailyUsage.charged_microusd) : '暂不可用'}</strong>
          {localSimulation ? '（本地账本记录，非供应商费用）' : '（美元 · 系统记账）'}
        </p>
        {data.dailyUsage && (
          <p>
            {data.dailyUsage.day}（UTC） · 含预留的预算占用：
            {money(data.dailyUsage.budget_used_microusd)}
          </p>
        )}
        <p>
          {localSimulation
            ? '本地模拟不会请求供应商。为复用真实任务状态机，每次创建保留 1 微美元（$0.000001）的技术预留；最小模拟记账为 1 微美元，技术预留和模拟记账不是实际费用或供应商账单。'
            : '统计当前管理员当天执行的信号生成，包含失败及已删除任务，不含连接能力测试。API 返回费用优先，缺失时使用预估；历史记录可能为预估，合计并非全部已确认实际费用。进行中的调用可能仅有预留。打开页面或手动刷新列表时更新。'}
        </p>
      </section>
      <p>
        {localSimulation
          ? '请导入 docs/fixtures/local-signal.md，从本地联调模板生成确定性模拟候选，用于验证导入、审核、发布和撤回。普通资料仍可解析，但不会冒充真实 AI 分析；生成不会自动发布。'
          : data.automaticPublicationEnabled
            ? '从已解析资料生成信号。新任务生成后自动检查，合格的公开网页资料直接发布；缺项或冲突保留为待处理，后台可修改或撤回。上传原件和受保护链接不会自动公开。'
            : '从已完成解析的私有资料生成候选信号。创建任务与调用 AI 分开执行，不自动重试；自动发布未开启，生成后仍保留为私有候选。'}
      </p>
      {!localSimulation && (
        <p>
          历史任务遵循创建时保存的发布策略，开启自动发布不会追溯发布历史候选。重新检查发布不会再次调用
          AI。
        </p>
      )}
      <details className={styles.diagnostics}>
        <summary>诊断与使用说明</summary>
        <AdminGenerationPreflight />
        <p>
          候选中的摘要、信号日期、证据、人物与组织均需核验；新任务使用原文发布日期，没有足够依据时可以不生成候选。
        </p>
        <p>
          每次处理一份资料，输入估算上限 100,000 tokens（含提示词及 Schema），提取输出可配置至
          50,000 tokens；超限会停止，不自动截断。现有配置修订的输出额度保持不变。
        </p>
        <p>
          {localSimulation
            ? '执行后提交本地任务，使用确定性模拟器，不调用模型。可关闭页面后重新查看状态；不会自动重试。'
            : '执行后立即提交后台长任务，模型最多等待 25 分钟。可关闭页面，重新打开查看进度；不会自动重试模型调用。'}
        </p>
      </details>
      {!configured && (
        <p role="status">
          {localSimulation
            ? '本地模拟已关闭或尚未完成配置，不可创建或执行新任务。'
            : 'AI 信号生成已关闭或尚未完成配置，不可创建或执行新任务。'}
          {historyConfigured
            ? '仍可查看历史任务与已保存候选，不调用 AI。'
            : '历史记录数据库尚未配置，请联系管理员核对。'}
        </p>
      )}
      <nav className={controls.group} aria-label="候选生成相关管理">
        <Link className={controls.button} href="/admin/imports">
          导入与解析资料
        </Link>
        <Link className={controls.button} href="/admin/ai/profiles">
          管理分阶段模型配置
        </Link>
      </nav>
      <button
        disabled={!historyConfigured || busy}
        onClick={() =>
          void perform(async () => {
            try {
              const refreshed: ListResponse = await requestApi();
              setData(refreshed);
              setDetail((previous) =>
                previous ? (refreshed.runs.find((run) => run.id === previous.id) ?? null) : null,
              );
              setConsent(false);
              setMessage('列表已刷新；未调用 AI。');
            } finally {
              setListRevision((value) => value + 1);
            }
          }, true)
        }
      >
        手动刷新列表
      </button>
      <fieldset
        disabled={!configured || busy || Boolean(pending || retryDraft)}
        className={styles.panel}
      >
        <legend>选择输入与配置</legend>
        <label>
          导入已解析资料
          <select
            value={itemId}
            onChange={(event) => {
              const source = parsedSources.find(({ item }) => item.id === event.target.value);
              setBatchId(source?.batchId ?? '');
              setItemId(source?.item.id ?? '');
              setConsent(false);
              setInspection(null);
              setInspectionError('');
            }}
          >
            <option value="">请选择资料</option>
            {parsedSources.map(({ item }) => (
              <option key={item.id} value={item.id}>
                {importItemName(item)} · {item.id.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {localSimulation ? '本地模拟配置' : '分阶段模型配置'}
          <select
            value={profileId}
            onChange={(event) => {
              setProfileId(event.target.value);
              setConsent(false);
            }}
          >
            <option value="">请选择配置</option>
            {data.profiles.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name} · r{entry.revision}
                {entry.readiness.ready ? '' : '（未就绪）'}
              </option>
            ))}
          </select>
        </label>
        {profile && !profile.readiness.ready && (
          <p role="status">配置尚未就绪：{profile.readiness.reasons.join('、')}</p>
        )}
        {!!profile?.readiness.warnings?.length && (
          <p role="status">
            {localSimulation
              ? profile.readiness.warnings.join('；')
              : '部分能力测试已超过 24 小时，建议按需复测；此提醒不阻止生成，也不会自动调用模型。'}
          </p>
        )}
        {configured && batches.length === 0 && <p>暂无已完成解析的资料，请先在导入页完成解析。</p>}
        <button type="button" disabled={!batchId || !itemId} onClick={() => void inspectSource()}>
          检查生成资料（不调用 AI）
        </button>
        {inspectionError && <p role="alert">{inspectionError}</p>}
        {inspection && (
          <section aria-label="生成资料检查结果">
            <h2>{inspection.ready ? '资料大小符合生成要求' : '资料超出单次生成上限'}</h2>
            <p>
              {inspection.fragmentCount} 个片段 · 来源估算{' '}
              {inspection.sourceTokens.toLocaleString()} tokens / 输入上限{' '}
              {inspection.limitTokens.toLocaleString()} tokens · 解析版本 {inspection.fence}
            </p>
            <p>
              使用 {inspection.tokenEncoding}{' '}
              估算，其他模型实际分词可能不同。创建任务时还会计入提示词和 JSON Schema；
              此处仅检查来源。来源 JSON 为 {inspection.sourceBytes.toLocaleString()}{' '}
              字节，独立安全上限为 {inspection.limitBytes.toLocaleString()} 字节。不会静默截断资料。
            </p>
            <ul>
              {inspection.locators.map(({ id, locator }) => (
                <li key={id}>
                  {id}：{JSON.stringify(locator)}
                </li>
              ))}
            </ul>
            <p>上方仅展示前 3 个片段的定位；未展示或外发正文。</p>
            {!inspection.ready && (
              <p>
                请先拆分资料并重新导入。当前不支持长文切片，不会静默截断；此次检查不产生模型费用。
              </p>
            )}
            <p>创建和执行时仍会重新检查资料、模型与预算。此结果不是发布资格证明。</p>
          </section>
        )}
      </fieldset>
      {retryDraft && (
        <section
          ref={retryDraftRef}
          tabIndex={-1}
          className={styles.panel}
          aria-label="重新生成确认"
        >
          <p>
            重新生成自任务：{retryDraft.id}。
            {localSimulation
              ? '旧结果、发布关联和技术预留记录保留。'
              : '旧结果、发布关联和费用保留。'}
          </p>
          <p>
            资料：
            {retryDraft.source_name ?? sourceNames.get(retryDraft.item_id) ?? retryDraft.item_id} ·
            配置：{recipientProfile?.name ?? retryDraft.profile_id} r{retryDraft.profile_revision}
          </p>
          <p>请核对原任务配置并重新勾选授权，然后创建新任务；创建不调用 AI。</p>
          <button
            disabled={busy}
            onClick={() => {
              setRetryDraft(null);
              setConsent(false);
            }}
          >
            取消重新生成
          </button>
        </section>
      )}
      {(profile || pending || retryDraft) && (
        <p>
          {localSimulation ? (
            '资料仅在本机处理，不发送至供应商。'
          ) : (
            <>
              资料发送至：
              {recipientProfile?.provider_host ?? '所选任务模型供应商（请先核对配置快照）'}
            </>
          )}
        </p>
      )}
      <label className={styles.consent}>
        <input
          type="checkbox"
          checked={consent}
          disabled={!configured || busy}
          onChange={(event) => setConsent(event.target.checked)}
        />
        <span>
          {localSimulation
            ? '我确认使用所选本地资料执行确定性模拟；不请求供应商、不调用真实 AI，仅生成本机私有候选，不授权发布。'
            : data.automaticPublicationEnabled
              ? '我允许把所选资料的解析文本发送给任务配置中的 AI 供应商，并了解可能产生费用；生成后自动检查，合格的公开网页资料直接发布。不公开上传原件、私人资料或受保护链接。'
              : '我允许把所选资料的私有解析文本发送给对应任务模型配置中的 AI 供应商，并了解手动执行可能产生费用；仅生成私有候选，不授权发布。'}
        </span>
      </label>
      <p>
        {localSimulation
          ? '重新生成也仅在本机模拟。旧记录保留，每个新任务的 1 微美元仅为技术预留，不是费用；不会自动重试。'
          : '费用受服务端预算控制，预留金额不等于最终账单。重新生成会保留旧费用，并可能再次计费；不会自动重试。'}
      </p>
      <button
        disabled={
          !configured ||
          busy ||
          !storageReady ||
          !consent ||
          Boolean(tracked) ||
          (!pending && !retryDraft && sourceBlocked) ||
          (!pending &&
            !retryDraft &&
            (!profile?.readiness.ready || !items.some((item) => item.id === itemId)))
        }
        onClick={() => void create()}
      >
        {pending
          ? '使用原编号重新确认创建（不调用 AI）'
          : retryDraft
            ? '创建重新生成任务（不调用 AI）'
            : '创建生成任务（不调用 AI）'}
      </button>
      {pending && !tracked && (
        <section className={styles.panel} aria-label="请求恢复">
          <h2>请求恢复</h2>
          <p className={styles.id}>请求 ID：{pending.id}</p>
          <p className={styles.id}>
            资料：{pending.itemId} · 配置：{pending.profileId} r{pending.profileRevision}
          </p>
          {!tracked && rejectedCreateId !== pending.id && (
            <p>
              当前保留原请求，暂不能更换资料。请先查询状态；若仍未找到，请重新勾选上方授权，再点击
              “使用原编号重新确认创建（不调用
              AI）”。该操作只确认或创建任务，不执行模型；若明确被拒绝，
              将显示安全退出入口。仅凭未找到或网络异常不会放弃原编号。
            </p>
          )}
          <button
            disabled={!historyConfigured || busy}
            onClick={() => void command('detail', pending.id)}
          >
            按原请求 ID 查询状态
          </button>
          {rejectedCreateId === pending.id && !tracked && (
            <button
              disabled={!configured || busy || !storageReady}
              onClick={() => void abandonRejected()}
            >
              核对并放弃未创建请求
            </button>
          )}
          {retryTarget && rejectedCreateId === pending.id && !tracked && (
            <button
              disabled={!configured || busy || !storageReady || !consent}
              onClick={() => void create(true)}
            >
              重新生成（创建新任务，不调用 AI）
            </button>
          )}
        </section>
      )}
      <p role="status" aria-live="polite">
        {message}
      </p>
      <section
        ref={taskListRef}
        id="generation-tasks"
        tabIndex={-1}
        className={styles.taskSection}
        aria-label="生成任务列表"
      >
        <div className={styles.listHeading}>
          <h2>生成任务</h2>
          <Link
            className={styles.queueLink}
            href="/admin/signal-generation/unpublished"
            prefetch={false}
          >
            只看未发布
            <span className={styles.queueCount}>
              {unpublishedCount?.key === countKey ? `${unpublishedCount.total} 条` : '待核对'}
            </span>
          </Link>
          <Link
            className={styles.queueLink}
            href="/admin/signal-generation/unpublished?view=expired"
            prefetch={false}
          >
            已过期
            <span className={styles.queueCount}>
              {unpublishedCount?.key === countKey ? `${unpublishedCount.expired} 条` : '待核对'}
            </span>
          </Link>
        </div>
        <TaskListToolbar
          label="生成任务"
          list={taskList}
          statuses={Object.entries(statuses).map(([value, label]) => ({ value, label }))}
          shown={visibleRuns.length}
          total={data.runs.length}
        />
        {pollError && (
          <p role="alert">进度刷新失败，显示最后一次状态。请手动刷新核对；不会重复调用 AI。</p>
        )}
        <p>
          显示已保存状态；查看不会改写任务。长期停留“生成中”或结果未知的任务需人工对账，不要重复调用。
        </p>
        {data.runs.length === 0 && <p>暂无生成任务。</p>}
        <div
          className={styles.tableScroll}
          role="region"
          aria-label="生成任务表格，可横向滚动"
          tabIndex={0}
        >
          <table className={styles.taskTable}>
            <caption>生成任务</caption>
            <thead>
              <tr>
                <TaskSortHeader sortKey="name" list={taskList}>
                  资料 / 任务
                </TaskSortHeader>
                <TaskSortHeader sortKey="status" list={taskList}>
                  状态
                </TaskSortHeader>
                <th scope="col">发布情况</th>
                <TaskSortHeader sortKey="created" list={taskList}>
                  创建时间
                </TaskSortHeader>
                <TaskSortHeader sortKey="cost" list={taskList}>
                  {localMode ? '费用 / 模拟记账' : '费用'}
                </TaskSortHeader>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleRuns.length === 0 && (
                <tr>
                  <td colSpan={6}>没有匹配的已加载任务。</td>
                </tr>
              )}
              {visibleRuns.map((run) => {
                const simulated = isLocalSimulationRecord(run, localMode, localRealAi);
                const modeMatches = !localMode || simulated === localSimulation;
                return (
                  <tr key={run.id}>
                    <th scope="row" className={styles.sourceCell}>
                      <Link
                        href={`/admin/signal-generation/${run.id}`}
                        prefetch={false}
                        className={styles.sourceTitle}
                      >
                        {sourceName(run)}
                      </Link>
                      <span className={styles.taskId} title={run.id}>
                        {run.id.slice(0, 8)} · <span>{profileName(run)}</span> ·{' '}
                        <span>r{run.profile_revision}</span>
                        {localMode ? ` · ${simulated ? '本地模拟' : '本地真实 AI'}` : ''}
                      </span>
                    </th>
                    <td>
                      <span className={styles.statusBadge} data-status={run.status}>
                        <span aria-hidden="true" className={styles.statusDot} />
                        {statuses[run.status]}
                      </span>
                      {generationIsActive(run) && (
                        <GenerationProgress
                          run={run}
                          localMode={localMode}
                          localRealAi={localRealAi}
                        />
                      )}
                      {generationFailureMessage(run) && (
                        <details className={styles.rowDetails}>
                          <summary>查看失败原因</summary>
                          <p className={styles.taskError}>
                            失败原因：{generationFailureMessage(run)}
                          </p>
                        </details>
                      )}
                    </td>
                    <td className={styles.publicationCell}>
                      <GenerationPublicationSummary
                        status={run.status}
                        publication={run.publication}
                      />
                      <AutomaticPublicationRefresh
                        run={run}
                        onUpdate={(next) => {
                          setData((current) => ({
                            ...current,
                            runs: current.runs.map((entry) =>
                              entry.id === next.id ? { ...entry, ...next } : entry,
                            ),
                          }));
                          setDetail((current) =>
                            current?.id === next.id ? { ...current, ...next } : current,
                          );
                        }}
                      />
                    </td>
                    <td className={styles.timeCell}>
                      {Number.isFinite(Date.parse(run.created_at)) ? (
                        <time dateTime={run.created_at}>
                          {new Date(run.created_at).toISOString().slice(0, 16).replace('T', ' ')}{' '}
                          UTC
                        </time>
                      ) : (
                        '时间未记录'
                      )}
                    </td>
                    <td className={styles.costCell}>
                      <strong>{money(run.charged_microusd)}</strong>
                      <span className={styles.taskId}>
                        {simulated ? '本地账本（非费用）' : '记账金额'}
                      </span>
                      <span className={styles.taskId}>
                        {simulated ? (
                          `技术预留 ${run.reserved_microusd} 微美元`
                        ) : (
                          <>预留 {money(run.reserved_microusd)}</>
                        )}
                      </span>
                    </td>
                    <td>
                      <div className={styles.actions}>
                        <Link
                          className={controls.button}
                          href={`/admin/signal-generation/${run.id}`}
                          prefetch={false}
                        >
                          任务详情
                        </Link>
                        {run.can_retry === true && modeMatches && (
                          <button
                            disabled={!configured || busy || !storageReady || Boolean(pending)}
                            onClick={() => {
                              setRetryDraft(run);
                              setBatchId(run.batch_id);
                              setItemId(run.item_id);
                              setProfileId(run.profile_id);
                              setConsent(false);
                              setMessage(
                                '已选择重新生成。请核对原任务并重新授权；尚未创建任务或调用 AI。',
                              );
                            }}
                          >
                            重新生成
                          </button>
                        )}
                        <details className={styles.moreActions}>
                          <summary>更多操作</summary>
                          <p className={styles.id}>请求 ID：{run.id}</p>
                          {run.retry_of && (
                            <p className={styles.id}>
                              重新生成自任务：{run.retry_of}；
                              {simulated ? '旧技术预留记录保留。' : '旧费用保留。'}
                            </p>
                          )}
                          <p className={styles.id}>
                            资料：{run.item_id} · 配置：{run.profile_id} r{run.profile_revision}
                          </p>
                          <button
                            disabled={!historyConfigured || busy}
                            onClick={() => void command('detail', run.id)}
                          >
                            查看任务与私有候选
                          </button>
                          <button
                            disabled={
                              !historyConfigured ||
                              busy ||
                              !(run.can_delete ?? !['running', 'unknown'].includes(run.status))
                            }
                            onClick={() => void deleteTask(run.id)}
                          >
                            删除任务
                          </button>
                        </details>
                        {run.status === 'pending' && (
                          <>
                            {!pending && (
                              <button
                                disabled={!configured || busy || !storageReady || !modeMatches}
                                onClick={() => trackRun(run)}
                              >
                                {simulated ? '选择此任务并核对本地资料' : '选择此任务并核对接收方'}
                              </button>
                            )}
                            <button
                              disabled={
                                !configured ||
                                busy ||
                                !consent ||
                                !modeMatches ||
                                !storageReady ||
                                pending?.id !== run.id
                              }
                              onClick={() => void command('run', run.id)}
                            >
                              {run.progress_phase === 'queued'
                                ? '核对后重新提交原任务（不重复调用）'
                                : simulated
                                  ? '执行本地模拟（不调用 AI）'
                                  : '执行生成（调用 AI，可能计费）'}
                            </button>
                            <button
                              disabled={!configured || busy}
                              onClick={() => void command('cancel', run.id)}
                            >
                              取消未执行任务
                            </button>
                          </>
                        )}
                      </div>
                      {run.can_delete === false && run.status !== 'running' && (
                        <p>
                          {configured
                            ? '执行保护期尚未结束，暂不能删除；稍后手动刷新列表。'
                            : '当前处于只读或受限状态，暂不能删除任务。'}
                        </p>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className={styles.tableNote}>
          {localMode
            ? '窄屏可横向滚动表格。历史任务按各自模式标记：模拟技术预留并非费用，真实 AI 的记账与预留并非供应商最终账单。不同模式任务须切换对应启动模式后执行；审核发布仅写入本机数据库。'
            : '窄屏可横向滚动表格。费用为系统记账与预留金额，并非供应商最终账单。生成状态与发布状态分别记录；审核发布后可手动刷新列表核对。'}
        </p>
      </section>
      {detail && (
        <section aria-label="已保存的任务详情">
          {generationFailureMessage(detail) && (
            <p className={styles.taskError}>失败原因：{generationFailureMessage(detail)}</p>
          )}
          {detail.result !== undefined && (
            <PrivateResult
              result={detail.result}
              reviewTask={detail}
              localMode={localMode}
              localRealAi={localRealAi}
            />
          )}
        </section>
      )}
    </main>
  );
}
