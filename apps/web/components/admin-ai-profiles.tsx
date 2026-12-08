'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import type {
  AiConnection,
  AiProfile,
  AiProfileSaveRequest,
  AiProbe,
} from '../../../packages/database/src/ai-config-store.mjs';
import { aiRequest, AiAvailability } from './admin-ai-shared';
import { AdminAiModelPicker } from './admin-ai-model-picker';
import { useAiModelDiscovery } from '../lib/use-ai-model-discovery';
import { isValidAiModelId } from '../../../packages/database/src/ai-model-id.mjs';
import {
  aiProfileDefaultPrompts,
  aiProfileDefaultTemperature,
  aiProfileDefaultOutputTokens,
} from '../lib/admin-ai-profile-defaults';
import styles from './admin-ai.module.css';

const stages = [
  ['extract', '信号提取'],
  ['verify', '独立核验'],
  ['analyze', '专题分析'],
] as const;
type Stage = (typeof stages)[number][0];
type Selection = { connection_id: string; model_id: string };
function selectionsFor(profile: AiProfile | null): Record<Stage, Selection> {
  return {
    extract: {
      connection_id: profile?.stages.extract.connection_id ?? '',
      model_id: profile?.stages.extract.model_id ?? '',
    },
    verify: {
      connection_id: profile?.stages.verify.connection_id ?? '',
      model_id: profile?.stages.verify.model_id ?? '',
    },
    analyze: {
      connection_id: profile?.stages.analyze.connection_id ?? '',
      model_id: profile?.stages.analyze.model_id ?? '',
    },
  };
}
const noProbes: AiProbe[] = [];
function readinessReason(reason: string) {
  const [stage, issue] = reason.split(':');
  const label = stages.find(([key]) => key === stage)?.[1] ?? '配置';
  const descriptions: Record<string, string> = {
    connection_unavailable: '连接未启用、没有密钥或绑定的连接修订已变化',
    connection_required: '尚未通过当前连接修订与模型的基础连接测试',
    structured_output_required: '尚未通过当前连接修订与模型的结构化输出测试',
    tool_calling_required: '尚未通过当前连接修订与模型的工具调用测试',
  };
  return `${label}：${descriptions[issue ?? ''] ?? '需要核对连接与能力测试状态'}`;
}

export function AdminAiProfiles({
  connections: initialConnections,
  initialProfiles,
  initialProbes = noProbes,
  configured,
  available,
  localMode = false,
  localRealAi = false,
}: {
  connections: AiConnection[];
  initialProfiles: AiProfile[];
  initialProbes?: AiProbe[];
  configured: boolean;
  available: boolean;
  localMode?: boolean;
  localRealAi?: boolean;
}) {
  const localSimulation = localMode && !localRealAi;
  const [profiles, setProfiles] = useState(initialProfiles);
  const [connections, setConnections] = useState(initialConnections);
  const [editing, setEditing] = useState<AiProfile | null>(null);
  const [message, setMessage] = useState('');
  const [history, setHistory] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [selections, setSelections] = useState(() => selectionsFor(null));
  const [formRevision, setFormRevision] = useState(0);
  const discovery = useAiModelDiscovery(initialProbes, available && !localSimulation);
  const disabled = busy || !available || discovery.loading;
  const createId = useRef<string | null>(null);
  const editor = useRef<HTMLElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!formRevision) return;
    nameInput.current?.focus({ preventScroll: true });
    editor.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [formRevision]);

  function edit(profile: AiProfile | null) {
    setEditing(profile);
    setSelections(selectionsFor(profile));
    setFormRevision((value) => value + 1);
    createId.current = null;
    setHistory(null);
    setMessage('');
  }
  function selectConnection(stage: Stage, connectionId: string) {
    setSelections((old) => ({ ...old, [stage]: { connection_id: connectionId, model_id: '' } }));
    const connection = connections.find((row) => row.id === connectionId);
    if (connection && !localSimulation) void discovery.load(connection);
  }

  async function refresh() {
    const [profileResult, connectionResult] = await Promise.all([
      aiRequest<{ profiles: AiProfile[] }>('profiles'),
      aiRequest<{ connections: AiConnection[] }>('connections'),
    ]);
    setProfiles(profileResult.profiles);
    setSelections((old) => {
      const next = { ...old };
      for (const [stage] of stages) {
        const before = connections.find((row) => row.id === old[stage].connection_id);
        const after = connectionResult.connections.find(
          (row) => row.id === old[stage].connection_id,
        );
        if (!after) next[stage] = { connection_id: '', model_id: '' };
        else if (
          after.revision !== before?.revision ||
          (!localSimulation && (!after.enabled || !after.has_key))
        )
          next[stage] = { ...old[stage], model_id: '' };
      }
      return next;
    });
    setConnections(connectionResult.connections);
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const draft = {} as AiProfileSaveRequest['stages'];
    for (const [key] of stages) {
      const connection = connections.find((item) => item.id === selections[key].connection_id);
      if (!connection || (!localSimulation && (!connection.enabled || !connection.has_key))) {
        setMessage(
          localSimulation
            ? '请为每个阶段选择一个当前存在的本地连接。'
            : '请为每个阶段选择一个已启用且具有密钥的可用连接。',
        );
        return;
      }
      if (!isValidAiModelId(selections[key].model_id)) {
        setMessage('请为每个阶段选择或填写有效的模型 ID。');
        return;
      }
      draft[key] = {
        connection_id: connection.id,
        connection_revision: connection.revision,
        model_id: selections[key].model_id,
        prompt: String(data.get(`${key}.prompt`)),
        temperature: aiProfileDefaultTemperature,
        // Existing profile revisions require this field even when reports use provider defaults.
        max_output_tokens:
          key === 'analyze'
            ? (editing?.stages.analyze.max_output_tokens ?? aiProfileDefaultOutputTokens.analyze)
            : Number(data.get(`${key}.tokens`)),
        require_tools: data.get(`${key}.tools`) === 'on',
      };
    }
    createId.current ??= crypto.randomUUID();
    setBusy(true);
    setMessage('');
    try {
      const payload: AiProfileSaveRequest = {
        ...(editing
          ? { id: editing.id, expected_revision: editing.revision }
          : { id: createId.current }),
        name: String(data.get('name')),
        stages: draft,
      };
      const result = await aiRequest<{ profile: AiProfile }>('profiles', 'POST', payload);
      setEditing(result.profile);
      createId.current = null;
      setMessage(
        localSimulation
          ? `已保存本地配置草稿 r${result.profile.revision}。草稿不可执行，本次未调用 AI。`
          : !result.profile.readiness.ready
            ? `已保存配置草稿 r${result.profile.revision}，待测试后方可执行。本次未调用 AI，也未启动任何任务。`
            : `已保存配置 r${result.profile.revision}。本次未启动任何任务。`,
      );
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存结果未确认，请刷新后核对。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <AiAvailability configured={configured} available={available} />
      {localMode && localRealAi ? (
        <p className={styles.notice}>
          本地真实 AI：配置只保存在本地数据库，可先新增或修订为待测试草稿。保存不调用
          AI；选择连接可能读取模型列表，能力测试与执行生成可能产生费用。未通过测试的草稿不能执行。
        </p>
      ) : null}
      <p className={styles.notice}>
        {localSimulation ? (
          '本地配置草稿：可先保存连接、模型 ID 和提示词，无需真实 API Key 或能力测试。草稿不可执行；保存不会调用 AI，不会自动读取模型列表，也不会同步到生产。执行仍需有效的能力测试与单独授权。'
        ) : localMode ? (
          '填写配置名称及三个阶段的连接、模型后即可保存。缺少匹配能力测试时显示“待测试”，不会阻止保存；执行前仍须通过同一连接修订、同一模型的基础连接与结构化输出测试，要求工具能力时还需工具测试。保存不会启动采集、生成或发布。'
        ) : (
          <>
            三个阶段可以选择不同连接和模型。保存前必须通过同一连接修订、同一模型的基础连接与结构化输出测试；启用工具要求时还需通过工具调用测试。超过
            24
            小时仅提醒，不自动失效；连接修订或模型变更后须具备匹配的测试记录。这里保存配置，不创建采集、核验或分析任务。
          </>
        )}
      </p>
      <p className={styles.muted}>
        {localSimulation ? (
          '选择本地连接后，请手动填写完整模型 ID。'
        ) : (
          <>
            选择 AI
            连接后自动加载当前修订的模型列表；已有成功列表会复用，没有时读取一次，失败不自动重试。
            模型列表读取受测试次数、并发与预算门禁约束，不运行生成或能力测试。
          </>
        )}{' '}
        随机性统一为适中（
        {aiProfileDefaultTemperature}）；保存新修订时采用该值，历史配置不改写。
      </p>
      {!localSimulation && !discovery.pendingState.available ? (
        <p className={styles.notice}>
          无法安全保存／恢复模型列表请求编号，请允许会话存储；暂不发起请求，仍可手填模型 ID。
        </p>
      ) : null}
      {!localSimulation && discovery.pendingState.request ? (
        <div className={styles.notice}>
          <p>
            有待确认测试 {discovery.pendingState.request.id}；暂停新的模型列表请求，不会自动重试。
          </p>
          <button
            className={styles.button}
            type="button"
            disabled={disabled}
            onClick={() => void discovery.queryPending()}
          >
            查询原编号
          </button>
        </div>
      ) : null}
      {!localSimulation && discovery.pendingMessage ? (
        <p className={styles.notice} role="status">
          {discovery.pendingMessage}
        </p>
      ) : null}
      {message ? (
        <p className={styles.notice} role="status">
          {message}
        </p>
      ) : null}
      <div className={styles.grid}>
        <section className={styles.stack} aria-label="配置列表">
          <div className={styles.actions}>
            <button className={styles.button} disabled={disabled} onClick={() => edit(null)}>
              新建配置
            </button>
            <button
              className={styles.button}
              disabled={disabled}
              onClick={async () => {
                setBusy(true);
                try {
                  await refresh();
                  setMessage(
                    localSimulation
                      ? '本地配置与连接修订已刷新；草稿仍不可执行。'
                      : '配置状态与连接修订已刷新；变更后的连接仍需重新通过能力测试。',
                  );
                } catch {
                  setMessage('读取失败，请稍后重试。');
                } finally {
                  setBusy(false);
                }
              }}
            >
              刷新状态
            </button>
          </div>
          {!profiles.length ? <p className={styles.muted}>尚无分阶段配置。</p> : null}
          {profiles.map((profile) => (
            <article className={styles.card} key={profile.id}>
              <h2>
                {profile.name} · r{profile.revision}
              </h2>
              <p className={styles.badge}>
                {localSimulation
                  ? '本地配置草稿 · 不可执行'
                  : profile.readiness.ready
                    ? '测试证明有效'
                    : localMode
                      ? '配置草稿 · 待测试，不可执行'
                      : '尚不可用，需要更新测试或配置'}
              </p>
              {profile.readiness.reasons.length ? (
                <ul>
                  {profile.readiness.reasons.map((reason) => (
                    <li key={reason}>{readinessReason(reason)}</li>
                  ))}
                </ul>
              ) : null}
              {!!profile.readiness.warnings?.length && (
                <p className={styles.notice} role="status">
                  部分能力测试已超过 24 小时，建议按需复测；此提醒不阻止生成，也不会自动调用模型。
                </p>
              )}
              <dl className={styles.facts}>
                {stages.map(([key, label]) => (
                  <div key={key}>
                    <dt>{label}</dt>
                    <dd>
                      {profile.stages[key].model_id} · r{profile.stages[key].connection_revision}
                    </dd>
                  </div>
                ))}
              </dl>
              <div className={styles.actions}>
                {!localSimulation && !profile.readiness.ready ? (
                  <Link className={styles.button} href="/admin/ai">
                    前往连接页完成能力测试
                  </Link>
                ) : null}
                <button className={styles.button} disabled={disabled} onClick={() => edit(profile)}>
                  编辑新修订
                </button>
                <button
                  className={styles.button}
                  disabled={disabled}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const result = await aiRequest<{ history: unknown }>(
                        `profiles/${profile.id}/history`,
                      );
                      setHistory(result.history);
                    } catch {
                      setMessage('无法读取版本历史。');
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  版本历史
                </button>
              </div>
            </article>
          ))}
          {history ? (
            <details open className={styles.card}>
              <summary>配置版本历史</summary>
              <pre className={styles.code}>{JSON.stringify(history, null, 2)}</pre>
            </details>
          ) : null}
        </section>
        <section className={styles.card} aria-labelledby="profile-edit-title" ref={editor}>
          <h2 id="profile-edit-title">
            {editing ? `编辑 ${editing.name}（当前 r${editing.revision}）` : '新建分阶段配置'}
          </h2>
          <form
            method="post"
            className={styles.form}
            key={`${editing ? `${editing.id}:${editing.revision}` : 'new'}:${formRevision}`}
            onSubmit={save}
          >
            <fieldset disabled={disabled}>
              <label>
                配置名称
                <input
                  ref={nameInput}
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={editing?.name ?? ''}
                />
              </label>
              {stages.map(([key, label]) => {
                const connection = connections.find(
                  (row) => row.id === selections[key].connection_id,
                );
                const catalog = discovery.catalogue(connection);
                const skippedModels = catalog.listed?.result.skipped_count;
                const statusId = `ai-profile-${key}-model-status`;
                return (
                  <fieldset key={key} className={styles.card}>
                    <legend>{label}</legend>
                    <label>
                      AI 连接
                      <select
                        name={`${key}.connection`}
                        required
                        value={selections[key].connection_id}
                        onChange={(event) => selectConnection(key, event.target.value)}
                      >
                        <option value="" disabled>
                          请选择连接
                        </option>
                        {connections.map((connection) => (
                          <option
                            key={connection.id}
                            value={connection.id}
                            disabled={
                              !localSimulation && (!connection.enabled || !connection.has_key)
                            }
                          >
                            {connection.name} · r{connection.revision}
                            {!connection.enabled || !connection.has_key
                              ? localSimulation
                                ? '（仅配置草稿）'
                                : '（不可用）'
                              : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                    <AdminAiModelPicker
                      key={`${connection?.id}:${connection?.revision}:${catalog.listed?.id}:${disabled}`}
                      name={`${key}.model`}
                      required
                      models={catalog.models}
                      value={selections[key].model_id}
                      onChange={(model) =>
                        setSelections((old) => ({
                          ...old,
                          [key]: { ...old[key], model_id: model },
                        }))
                      }
                      disabled={
                        disabled ||
                        !connection ||
                        (!localSimulation && (!connection.enabled || !connection.has_key))
                      }
                      describedBy={statusId}
                    />
                    <p id={statusId} className={styles.muted}>
                      {localSimulation
                        ? '本地模式不读取供应商模型列表，请手动填写模型 ID；保存草稿不验证模型是否可调用。'
                        : catalog.message ||
                          (!connection
                            ? '先选择 AI 连接，即可自动加载模型列表。'
                            : catalog.listed
                              ? `当前连接 r${connection.revision} 的已保存列表有 ${catalog.models.length} 个模型；可搜索、选择或手填。`
                              : '暂无当前修订的模型列表；可重新读取，也可手填完整模型 ID。')}
                      {catalog.listed ? ` 列表时间：${catalog.listed.created_at}。` : ''}
                      {typeof skippedModels === 'number' &&
                      Number.isInteger(skippedModels) &&
                      skippedModels > 0
                        ? ` 已跳过 ${skippedModels} 个暂不支持的模型别名；其余模型可正常选择。`
                        : ''}
                      {catalog.listed?.result.truncated === true
                        ? ' 列表已截断；仍可手填未列出的模型 ID。'
                        : ''}
                    </p>
                    <button
                      type="button"
                      className={styles.button}
                      disabled={
                        localSimulation ||
                        disabled ||
                        !connection ||
                        !connection.enabled ||
                        !connection.has_key ||
                        !discovery.pendingState.available ||
                        discovery.pendingState.request !== null
                      }
                      onClick={() => {
                        if (connection && !localSimulation) void discovery.load(connection, true);
                      }}
                    >
                      重新读取模型列表
                    </button>
                    <label>
                      提示词（不填写密钥）
                      <textarea
                        name={`${key}.prompt`}
                        required
                        maxLength={4000}
                        defaultValue={editing?.stages[key].prompt ?? aiProfileDefaultPrompts[key]}
                      />
                    </label>
                    {key === 'analyze' ? (
                      <p className={styles.muted}>专题报告的输出长度由模型供应商决定。</p>
                    ) : (
                      <div className={styles.fields}>
                        <label>
                          输出 token 上限
                          <input
                            name={`${key}.tokens`}
                            type="number"
                            required
                            min="128"
                            max={key === 'extract' ? 50000 : 8192}
                            step="1"
                            defaultValue={
                              editing?.stages[key].max_output_tokens ??
                              aiProfileDefaultOutputTokens[key]
                            }
                          />
                        </label>
                      </div>
                    )}
                    <label className={styles.checkbox}>
                      <input
                        name={`${key}.tools`}
                        type="checkbox"
                        defaultChecked={editing?.stages[key].require_tools ?? false}
                      />
                      要求模型具备工具调用能力
                    </label>
                  </fieldset>
                );
              })}
              <button className={`${styles.button} ${styles.primary}`} type="submit">
                {localSimulation
                  ? editing
                    ? '保存草稿新修订'
                    : '保存本地草稿'
                  : editing
                    ? '保存为新修订'
                    : '创建新配置'}
              </button>
            </fieldset>
          </form>
        </section>
      </div>
    </>
  );
}
