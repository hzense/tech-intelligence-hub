'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  ResourceGraph,
  ResourceGraphResource,
  ResourceGraphSignal,
} from '@/lib/resource-graph';
import { buildResourceNetworkLayout } from '@/lib/resource-network-layout';
import { ResourceNetworkExplorer } from './resource-network-explorer';
import { ResourceNetworkFigure } from './resource-network-figure';
import { useResourceTour } from './use-resource-tour';
import styles from './resource-network.module.css';

const kinds = { organization: '组织', person: '人物', domain: '领域' } as const;
type Kind = keyof typeof kinds;
const anchors = { organization: 'organizations', person: 'people', domain: 'domains' } as const;
type GraphNode = {
  id: string;
  rawId: string;
  name: string;
  kind: Kind;
  signalCount: number;
  resource?: ResourceGraphResource;
};
const evidencePageSize = 5;

function watchLocation(notify: () => void) {
  window.addEventListener('hashchange', notify);
  window.addEventListener('popstate', notify);
  return () => {
    window.removeEventListener('hashchange', notify);
    window.removeEventListener('popstate', notify);
  };
}
function getHash() {
  return window.location.hash.slice(1);
}
function getServerHash() {
  return '';
}
function focusNode(id: string) {
  if (getHash() === id) return;
  // Preserve the App Router history entry when leaving the graph for a signal.
  window.history.pushState(null, '', '#' + id);
  window.dispatchEvent(new Event('hashchange'));
}

function getNodes(graph: ResourceGraph): GraphNode[] {
  return [
    ...graph.resources.map((resource): GraphNode => ({
      id: 'resource-' + resource.id,
      rawId: resource.id,
      kind: resource.type === 'person' ? 'person' : 'organization',
      name: resource.name,
      signalCount: resource.signalCount,
      resource,
    })),
    ...graph.domains.map((domain): GraphNode => ({
      ...domain,
      id: 'domain-' + domain.id,
      rawId: domain.id,
      kind: 'domain',
    })),
  ];
}

function containsNode(signal: ResourceGraphSignal, node: GraphNode) {
  return (node.kind === 'domain' ? signal.domainIds : signal.resourceIds).includes(node.rawId);
}

function EvidenceList({ signals }: { signals: ResourceGraphSignal[] }) {
  const [limit, setLimit] = useState(evidencePageSize);
  if (!signals.length) return null;
  return (
    <div className={styles.evidence}>
      <h3>
        关联信号 <span>{signals.length}</span>
      </h3>
      <ul>
        {signals.slice(0, limit).map((signal) => (
          <li key={signal.id}>
            <time dateTime={signal.date}>{signal.date}</time>
            <Link prefetch={false} href={'/signals/' + signal.id}>
              {signal.title ?? signal.id}
            </Link>
          </li>
        ))}
      </ul>
      {limit < signals.length && (
        <button
          className={styles.textButton}
          type="button"
          onClick={() => setLimit(limit + evidencePageSize)}
        >
          查看更多信号
        </button>
      )}
    </div>
  );
}

function NodeProfile({ node }: { node: GraphNode }) {
  const resource = node.resource;
  const [unavailableImage, setUnavailableImage] = useState('');
  const media = resource?.media?.url === unavailableImage ? undefined : resource?.media;
  return (
    <>
      <p className={styles.panelLabel}>当前节点 · {kinds[node.kind]}</p>
      <div className={styles.profileTitle}>
        {media && (
          <Image
            src={media.url}
            onError={() => setUnavailableImage(media.url)}
            width={46}
            height={46}
            unoptimized
            alt=""
            className={styles.thumbnail}
            data-kind={node.kind}
          />
        )}
        <h2>{node.name}</h2>
      </div>
      {resource && <p className={styles.description}>{resource.introduction}</p>}
      <p className={styles.metrics}>
        <strong>{node.signalCount}</strong> 条关联信号
        {resource && <> · 近 30 天 {resource.recentCount} 条</>}
      </p>
      {resource && (
        <Link prefetch={false} className={styles.profileLink} href={resource.href}>
          查看资源档案 <span aria-hidden="true">↗</span>
        </Link>
      )}
      {media && (
        <a
          className={styles.credit}
          href={media.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          图像：{media.credit} · {media.license} ↗
        </a>
      )}
    </>
  );
}

function RelationDetail({
  graph,
  nodes,
  source,
  target,
}: {
  graph: ResourceGraph;
  nodes: Map<string, GraphNode>;
  source: GraphNode;
  target: GraphNode;
}) {
  const evidence = useMemo(
    () =>
      graph.signals.filter(
        (signal) => containsNode(signal, source) && containsNode(signal, target),
      ),
    [graph.signals, source, target],
  );
  const registered =
    source.kind !== 'domain' && target.kind !== 'domain'
      ? graph.relations.filter(
          (row) =>
            (row.source === source.rawId && row.target === target.rawId) ||
            (row.target === source.rawId && row.source === target.rawId),
        )
      : [];
  return (
    <>
      <button type="button" className={styles.textButton} onClick={() => focusNode(source.id)}>
        ← 返回节点资料
      </button>
      <p className={styles.panelLabel}>关系依据</p>
      <h2>
        {source.name} <span className={styles.join}>与</span> {target.name}
      </h2>
      {registered.map((row) => (
        <p className={styles.registered} key={row.id}>
          已登记：{nodes.get('resource-' + row.source)?.name} → {row.label} →{' '}
          {nodes.get('resource-' + row.target)?.name}
        </p>
      ))}
      <p className={styles.description}>
        {source.kind === 'domain' || target.kind === 'domain'
          ? '以下公开信号同时关联该资源和领域。'
          : evidence.length
            ? `两者在 ${evidence.length} 条公开信号中共同出现。`
            : '该登记关系暂无共同信号。'}
      </p>
      <button className={styles.profileLink} type="button" onClick={() => focusNode(target.id)}>
        查看{target.name}的节点 <span aria-hidden="true">→</span>
      </button>
      <EvidenceList signals={evidence} />
    </>
  );
}

const kindList = Object.keys(kinds) as Kind[];

function LatestSignal({
  tour,
  nodes,
}: {
  tour: ReturnType<typeof useResourceTour>;
  nodes: Map<string, GraphNode>;
}) {
  const { signal, position, count, spotlightIds, step, setReading } = tour;
  if (!signal) return null;
  const related = spotlightIds.map((id) => nodes.get(id)).filter((node) => node !== undefined);
  return (
    <section
      className={styles.latest}
      aria-label="最新信号"
      onPointerEnter={(e) => {
        if (tour.enabled && e.pointerType === 'mouse') setReading(true);
      }}
      onPointerLeave={(e) => setReading(Boolean(e.currentTarget.querySelector(':focus-visible')))}
      onFocus={(e) => {
        if (tour.enabled && e.target.matches(':focus-visible')) setReading(true);
      }}
      onBlur={() => setReading(false)}
    >
      {tour.active && count > 1 && (
        <span
          key={`${signal.id}-${position}-${count}`}
          aria-hidden="true"
          className={styles.slideProgress}
          style={{ animationDuration: tour.slideDuration + 'ms' }}
        />
      )}
      <div className={styles.latestHead}>
        <h2>最新信号</h2>
        {count > 1 && (
          <div className={styles.stepper}>
            <button type="button" aria-label="上一条信号" onClick={() => step(-1)}>
              ‹
            </button>
            <span>
              {position + 1} / {count}
            </span>
            <button type="button" aria-label="下一条信号" onClick={() => step(1)}>
              ›
            </button>
          </div>
        )}
      </div>
      <time dateTime={signal.date}>{signal.date}</time>
      <Link prefetch={false} href={'/signals/' + signal.id} title={signal.title}>
        {signal.title} <span aria-hidden="true">↗</span>
      </Link>
      <div className={styles.tags} role="group" aria-label="关联资源与领域">
        {related.slice(0, 4).map((node) => (
          <button type="button" key={node.id} onClick={() => focusNode(node.id)}>
            <i className={styles.dot} data-kind={node.kind} />
            <span>{node.name}</span>
          </button>
        ))}
        {related.length > 4 && <small>+{related.length - 4}</small>}
      </div>
    </section>
  );
}

export function ResourceNetwork({ graph, live }: { graph: ResourceGraph; live: boolean }) {
  const hash = useSyncExternalStore(watchLocation, getHash, getServerHash);
  const [reset, setReset] = useState(0);
  const panel = useRef<HTMLElement>(null);
  const layout = useMemo(() => buildResourceNetworkLayout(graph), [graph]);
  const inventory = useMemo(() => getNodes(graph), [graph]);
  const nodes = useMemo(() => new Map(inventory.map((node) => [node.id, node])), [inventory]);
  const byKind = useMemo(
    () => ({
      organization: inventory.filter((n) => n.kind === 'organization'),
      person: inventory.filter((n) => n.kind === 'person'),
      domain: inventory.filter((n) => n.kind === 'domain'),
    }),
    [inventory],
  );

  const [nodeId, neighborId] = hash.split('~');
  const group = kindList.find((k) => anchors[k] === nodeId);
  const focus = nodes.get(nodeId ?? '') ?? (group ? byKind[group][0] : undefined);
  const tour = useResourceTour(graph, Boolean(focus), live);
  const neighbors = useMemo(() => {
    if (!focus) return [];
    return layout.edges
      .flatMap((edge) => {
        const other =
          edge.source === focus.id
            ? edge.target
            : edge.target === focus.id
              ? edge.source
              : undefined;
        const node = other ? nodes.get(other) : undefined;
        return node ? [{ node, count: edge.count, registered: edge.registered }] : [];
      })
      .sort(
        (a, b) =>
          b.count - a.count ||
          a.node.name.localeCompare(b.node.name, 'zh-CN') ||
          a.node.id.localeCompare(b.node.id),
      );
  }, [layout, focus, nodes]);
  const selected = neighbors.find((row) => row.node.id === neighborId)?.node;

  useEffect(() => {
    // The full-screen inspector has its own scroll position. Show the top of
    // each new profile, and the latest headline when returning to the tour.
    panel.current?.parentElement?.scrollTo(0, 0);
  }, [hash]);

  function selectRelation(first: string, second: string) {
    // When exploring from a node, keep that endpoint first in the evidence panel.
    const [source, target] = second === focus?.id ? [second, first] : [first, second];
    focusNode(source + '~' + target);
    panel.current?.focus({ preventScroll: true });
    if (window.matchMedia('(max-width: 760px)').matches)
      panel.current?.scrollIntoView({ block: 'start' });
  }
  function showAll() {
    focusNode('all');
    setReset((value) => value + 1);
  }

  return (
    <main className={`section-shell ${styles.directory}`}>
      <header className={styles.header}>
        <div>
          <h1>科技星图</h1>
          <p>谁在推动技术演进？点击节点查看人物与组织，沿连线追溯相关信号。</p>
        </div>
        <dl className={styles.stats}>
          {kindList.map((k) => (
            <div key={k}>
              <dt>
                <i className={styles.dot} data-kind={k} />
                {kinds[k]}
              </dt>
              <dd>{byKind[k].length}</dd>
            </div>
          ))}
        </dl>
      </header>
      {inventory.length ? (
        <ResourceNetworkExplorer
          controls={
            <>
              <div className={styles.kinds} role="group" aria-label="定位范围">
                <button type="button" aria-pressed={!focus} onClick={showAll}>
                  全部
                </button>
                {kindList.map((k) => (
                  <button
                    key={k}
                    type="button"
                    id={anchors[k]}
                    disabled={!byKind[k].length}
                    aria-pressed={focus?.kind === k}
                    onClick={() => focusNode(anchors[k])}
                  >
                    {kinds[k]}
                  </button>
                ))}
              </div>
              <label className={styles.picker}>
                <span>聚焦节点</span>
                <select
                  aria-label="聚焦节点"
                  value={focus?.id ?? ''}
                  onChange={(event) =>
                    event.currentTarget.value ? focusNode(event.currentTarget.value) : showAll()
                  }
                >
                  <option value="">查看全部节点</option>
                  {kindList.map((k) => (
                    <optgroup label={kinds[k]} key={k}>
                      {byKind[k].map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </label>
            </>
          }
        >
          <div className={styles.workspace}>
            <section ref={tour.map} aria-label="关系网络" className={styles.map}>
              <div className={styles.mapHeading}>
                <h2>全局关系网络</h2>
                <span>
                  {layout.nodes.length} 个节点 · {layout.edges.length} 条连线
                </span>
                {!focus && (
                  <button type="button" className={styles.playback} onClick={tour.toggle}>
                    <svg
                      aria-hidden="true"
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="currentColor"
                    >
                      <path d={tour.enabled ? 'M2 1h3v10H2zM7 1h3v10H7z' : 'M2 1v10l9-5z'} />
                    </svg>
                    {tour.enabled ? '暂停轮播' : '开始轮播'}
                  </button>
                )}
              </div>
              <ResourceNetworkFigure
                reset={reset}
                layout={layout}
                rotating={tour.active}
                spotlightIds={tour.spotlightIds}
                focusId={focus?.id}
                selectedNeighborId={selected?.id}
                onFocus={focusNode}
                onSelectRelation={selectRelation}
              />
              <div className={styles.mapFooter}>
                <div className={styles.legend} aria-label="关系图例">
                  <span>
                    <i data-line="domain" />
                    领域关联
                  </span>
                  <span>
                    <i data-line="shared" />
                    同现信号
                  </span>
                  <span>
                    <i data-line="record" />
                    登记关系
                  </span>
                </div>
                {focus && (
                  <button
                    className={styles.mobileDetails}
                    type="button"
                    onClick={() => {
                      panel.current?.focus();
                      panel.current?.scrollIntoView({ block: 'start' });
                    }}
                  >
                    查看{selected ? '关系依据' : '节点资料'} ↓
                  </button>
                )}
              </div>
            </section>
            <div className={styles.inspector}>
              {!focus && <LatestSignal tour={tour} nodes={nodes} />}
              <aside ref={panel} tabIndex={-1} aria-label="节点与关系详情" className={styles.panel}>
                {focus && selected ? (
                  <RelationDetail
                    key={hash}
                    graph={graph}
                    nodes={nodes}
                    source={focus}
                    target={selected}
                  />
                ) : focus ? (
                  <>
                    <NodeProfile node={focus} />
                    <div className={styles.connections}>
                      <h3>关联节点 · {neighbors.length}</h3>
                      {neighbors.length ? (
                        <ul key={focus.id}>
                          {neighbors.map(({ node, count, registered }) => (
                            <li key={node.id}>
                              <button
                                type="button"
                                data-neighbor-id={node.id}
                                onClick={() => selectRelation(focus.id, node.id)}
                              >
                                <i className={styles.dot} data-kind={node.kind} />
                                <span>{node.name}</span>
                                <small>
                                  {registered ? '已登记' : ''}
                                  {registered && count ? ' · ' : ''}
                                  {count > 0 ? count + ' 条' : ''}
                                </small>
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className={styles.description}>暂无与该节点相连的公开记录。</p>
                      )}
                    </div>
                    <EvidenceList
                      key={focus.id}
                      signals={graph.signals.filter((s) => containsNode(s, focus))}
                    />
                  </>
                ) : (
                  <>
                    <h2>{byKind.domain.length ? '按领域探索' : '按资源探索'}</h2>
                    <div className={styles.connections}>
                      <ul>
                        {(byKind.domain.length ? byKind.domain : inventory).map((node) => (
                          <li key={node.id}>
                            <button type="button" onClick={() => focusNode(node.id)}>
                              <i className={styles.dot} data-kind={node.kind} />
                              <span>{node.name}</span>
                              <small>{node.signalCount} 条</small>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <p className={styles.description}>
                      数字为关联的公开信号数。未归入领域的资源也显示在图中。
                    </p>
                  </>
                )}
              </aside>
            </div>
          </div>
        </ResourceNetworkExplorer>
      ) : (
        <p className={styles.empty}>暂无可展示的公开资源。</p>
      )}
    </main>
  );
}
