'use client';

import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { ResourceNetworkLayout as Layout } from '../lib/resource-network-layout';
import type { ResourceFigureProps } from './resource-network-figure';
import styles from './resource-network-figure.module.css';

type GraphNode = Layout['nodes'][number];
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type View = Point & { zoom: number };
const initialView: View = { x: 0, y: 0, zoom: 1 };
const kindNames = { organization: '组织', person: '人物', domain: '领域' };
const relationNames = { domain: '领域关联', shared: '同信号共现', registered: '登记关系' };

function prepareGraph(layout: Layout) {
  const nodes = new Map(layout.nodes.map((node) => [node.id, node]));
  const paths: Record<keyof typeof relationNames, string[]> = {
    domain: [],
    shared: [],
    registered: [],
  };
  const edges = layout.edges.map((edge) => {
    const a = nodes.get(edge.source)!;
    const b = nodes.get(edge.target)!;
    const kind: keyof typeof relationNames = edge.registered
      ? 'registered'
      : a.kind === 'domain' || b.kind === 'domain'
        ? 'domain'
        : 'shared';
    const d = `M${a.x},${a.y}L${b.x},${b.y}`;
    paths[kind].push(d);
    return { ...edge, a, b, d, kind };
  });
  return {
    edges,
    paths: Object.entries(paths).map(([kind, segments]) => ({ kind, d: segments.join('') })),
    ranked: [...layout.nodes].sort(
      (a, b) =>
        Number(b.kind === 'domain') - Number(a.kind === 'domain') || b.signalCount - a.signalCount,
    ),
  };
}
type Graph = ReturnType<typeof prepareGraph>;
type GraphEdge = Graph['edges'][number];

function zoomAt(view: View, between: Point, from: Point, factor: number, max: number): View {
  const zoom = Math.max(0.65, Math.min(max, view.zoom * factor));
  const ratio = zoom / view.zoom;
  return {
    zoom,
    x: between.x + (view.x - from.x) * ratio,
    y: between.y + (view.y - from.y) * ratio,
  };
}

function revealPoint(view: View, point: Point, size: Size, layout: Layout, fit: number): View {
  const scale = fit * view.zoom;
  const dx = (point.x - layout.width / 2) * scale;
  const dy = (point.y - layout.height / 2) * scale;
  if (Math.abs(dx + view.x) <= size.width / 2 - 12 && Math.abs(dy + view.y) <= size.height / 2 - 12)
    return view;
  return { ...view, x: -dx, y: -dy };
}

// Keep the CSS-pixel size of labels stable. Choose the most important labels that fit
// this viewport, trying both sides of each node before moving on to a lower priority.
function placeLabels(
  ranked: GraphNode[],
  size: Size,
  origin: Point,
  scale: number,
  view: View,
  spotlightIds: readonly string[],
  focusId?: string,
  neighborId?: string,
) {
  const important = ranked.filter((node) =>
    focusId ? node.id === focusId || node.id === neighborId : spotlightIds.includes(node.id),
  );
  const limit = Math.max(4, Math.ceil((size.width * size.height * view.zoom) / 18500));
  const labels: { node: GraphNode; x: number; y: number; width: number; text: string }[] = [];
  for (const node of [...important, ...ranked]) {
    if (labels.length >= limit) break;
    const x = origin.x + node.x * scale;
    const y = origin.y + node.y * scale;
    if (x < 0 || y < 9 || x > size.width || y > size.height - 9) continue;
    if (important.includes(node) && labels.some((label) => label.node === node)) continue;
    const chars = Array.from(node.name);
    const text = chars.length > 23 ? chars.slice(0, 22).join('') + '…' : node.name;
    const width = Array.from(text).reduce(
      (sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 12.5 : 8.3),
      4,
    );
    const gap = Math.max(3, node.r * scale) + 4;
    for (const left of [x + gap, x - gap - width]) {
      if (left < 3 || left + width > size.width - 3) continue;
      if (
        labels.some(
          (other) =>
            Math.abs(other.y - y) < 17 &&
            left < other.x + other.width + 3 &&
            left + width + 3 > other.x,
        )
      )
        continue;
      labels.push({ node, x: left, y, width, text });
      break;
    }
  }
  return labels;
}

const Markers = memo(function Markers({
  nodes,
  focusId,
  neighborId,
  neighbors,
  spotlightIds,
}: {
  nodes: Layout['nodes'];
  focusId: string | undefined;
  neighborId: string | undefined;
  neighbors: Set<string>;
  spotlightIds: readonly string[];
}) {
  return (
    <g>
      {nodes.map((node, i) => (
        <g
          key={node.id}
          className={styles.node}
          transform={`translate(${node.x} ${node.y})`}
          data-resource-node={node.id}
          data-kind={node.kind}
          data-muted={Boolean(focusId && node.id !== focusId && !neighbors.has(node.id))}
          data-highlight={node.id === focusId || node.id === neighborId}
          data-spotlight={spotlightIds.includes(node.id)}
          role="button"
          tabIndex={(focusId ? node.id === focusId : i === 0) ? 0 : -1}
          aria-label={`${kindNames[node.kind]}，${node.name}，${node.signalCount} 条关联信号`}
          aria-pressed={node.id === focusId}
        >
          <title>{`${node.name} · ${kindNames[node.kind]}`}</title>
          <circle className={styles.hit} r={node.r + 1} />
          <circle className={styles.ring} r={node.r + 4} />
          <circle className={styles.dot} r={node.r} />
        </g>
      ))}
    </g>
  );
});

function edgeDistance(edge: GraphEdge, p: Point) {
  const dx = edge.b.x - edge.a.x;
  const dy = edge.b.y - edge.a.y;
  const fraction = Math.max(
    0,
    Math.min(1, ((p.x - edge.a.x) * dx + (p.y - edge.a.y) * dy) / (dx * dx + dy * dy || 1)),
  );
  return Math.hypot(p.x - edge.a.x - fraction * dx, p.y - edge.a.y - fraction * dy);
}

export function ResourceNetworkFlat({
  layout,
  spotlightIds,
  focusId,
  selectedNeighborId,
  onFocus,
  onSelectRelation,
}: ResourceFigureProps) {
  const svg = useRef<SVGSVGElement>(null);
  const hintId = useId();
  const [size, setSize] = useState<Size>({ width: 800, height: 540 });
  const [view, setView] = useState<View>(initialView);
  const pointers = useRef(new Map<number, Point>());
  const start = useRef<Point>({ x: 0, y: 0 });
  const dragged = useRef(false);
  const [dragging, setDragging] = useState(false);
  const fit = Math.min((size.width - 24) / layout.width, (size.height - 24) / layout.height, 2);
  const maxZoom = Math.max(12, 2 / fit);
  const scale = fit * view.zoom;
  const origin = {
    x: (size.width - layout.width * scale) / 2 + view.x,
    y: (size.height - layout.height * scale) / 2 + view.y,
  };
  const graph = useMemo(() => prepareGraph(layout), [layout]);
  const incident = useMemo(
    () =>
      focusId
        ? graph.edges.filter((edge) => edge.source === focusId || edge.target === focusId)
        : [],
    [graph, focusId],
  );
  const neighbors = useMemo(
    () => new Set(incident.map((edge) => (edge.source === focusId ? edge.target : edge.source))),
    [incident, focusId],
  );
  const labels = placeLabels(
    graph.ranked,
    size,
    origin,
    scale,
    view,
    spotlightIds,
    focusId,
    selectedNeighborId,
  );

  // A selection from the directory or URL can be outside a zoomed viewport. Check
  // only when the selection or viewport changes so dragging stays under user control.
  useEffect(() => {
    const id = selectedNeighborId || focusId;
    if (!id) return;
    const node = layout.nodes.find((item) => item.id === id);
    if (node) setView((current) => revealPoint(current, node, size, layout, fit));
  }, [selectedNeighborId, focusId, fit, size, layout]);

  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 24 && entry.contentRect.height > 24) {
        setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const point = {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      };
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      const factor = Math.exp(Math.max(-1, Math.min(1, -event.deltaY * unit * 0.003)));
      setView((current) => zoomAt(current, point, point, factor, maxZoom));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [maxZoom]);

  function zoomBy(factor: number) {
    const center = { x: 0, y: 0 };
    setView((current) => zoomAt(current, center, center, factor, maxZoom));
  }

  function pointerDown(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0 || pointers.current.size >= 2) return;
    const point = { x: event.clientX, y: event.clientY };
    if (!pointers.current.size) {
      dragged.current = false;
      start.current = point;
    } else {
      dragged.current = true;
    }
    pointers.current.set(event.pointerId, point);
    (event.target as Element).setPointerCapture(event.pointerId);
  }

  function pointerMove(event: PointerEvent<SVGSVGElement>) {
    const active = pointers.current;
    const before = active.get(event.pointerId);
    if (!before) return;
    const point = { x: event.clientX, y: event.clientY };
    if (!dragged.current && Math.hypot(point.x - start.current.x, point.y - start.current.y) < 4)
      return;
    dragged.current = true;
    setDragging(true);
    active.set(event.pointerId, point);
    const other = [...active].find(([id]) => id !== event.pointerId)?.[1];
    if (!other) {
      setView((current) => ({
        ...current,
        x: current.x + point.x - before.x,
        y: current.y + point.y - before.y,
      }));
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const midpoint = (p: Point) => ({
      x: (p.x + other.x - rect.width) / 2 - rect.left,
      y: (p.y + other.y - rect.height) / 2 - rect.top,
    });
    const distance = (p: Point) => Math.max(1, Math.hypot(p.x - other.x, p.y - other.y));
    setView((current) =>
      zoomAt(
        current,
        midpoint(point),
        midpoint(before),
        distance(point) / distance(before),
        maxZoom,
      ),
    );
  }

  function releasePointer(event: PointerEvent<SVGSVGElement>) {
    pointers.current.delete(event.pointerId);
    if (!pointers.current.size) setDragging(false);
  }

  function handleKey(event: KeyboardEvent<SVGSVGElement>) {
    const element = event.target as SVGElement;
    const nodeId = element.dataset.resourceNode;
    const { relationSource, relationTarget } = element.dataset;
    if (event.key === '+' || event.key === '=') zoomBy(1.4);
    else if (event.key === '-') zoomBy(1 / 1.4);
    else if (event.key === 'Home') setView(initialView);
    else if (event.key === 'Enter' || event.key === ' ') {
      if (nodeId) onFocus(nodeId);
      else if (relationSource && relationTarget) onSelectRelation(relationSource, relationTarget);
      else return;
    } else if (event.key.startsWith('Arrow')) {
      const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
      if (
        (nodeId || relationSource) &&
        !event.shiftKey &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
      ) {
        const next = (
          step === 1
            ? (element.nextElementSibling ?? element.parentElement?.firstElementChild)
            : (element.previousElementSibling ?? element.parentElement?.lastElementChild)
        ) as SVGElement | null;
        next?.focus({ preventScroll: true });
        const index = Number(next?.dataset.edgeIndex);
        const edge = incident[index];
        if (edge)
          setView((current) =>
            revealPoint(
              current,
              { x: (edge.a.x + edge.b.x) / 2, y: (edge.a.y + edge.b.y) / 2 },
              size,
              layout,
              fit,
            ),
          );
        else {
          const node = layout.nodes.find((item) => item.id === next?.dataset.resourceNode);
          if (node) setView((current) => revealPoint(current, node, size, layout, fit));
        }
      } else {
        const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
        setView((current) => ({
          ...current,
          x: current.x + (horizontal ? -step * 48 : 0),
          y: current.y + (horizontal ? 0 : -step * 48),
        }));
      }
    } else return;
    event.preventDefault();
  }

  return (
    <figure className={styles.figure} aria-label="全局资源关系图" data-renderer="fallback">
      <div className={styles.controls}>
        <span className={styles.gestureHint}>二维视图 · 拖动平移，滚轮或双指缩放</span>
        <div className={styles.tools} role="group" aria-label="图形视图">
          <button
            type="button"
            aria-label="缩小"
            title="缩小"
            disabled={view.zoom <= 0.65}
            onClick={() => zoomBy(1 / 1.4)}
          >
            −
          </button>
          <output aria-label="缩放比例">{Math.round(view.zoom * 100)}%</output>
          <button
            type="button"
            aria-label="放大"
            title="放大"
            disabled={view.zoom >= maxZoom}
            onClick={() => zoomBy(1.4)}
          >
            +
          </button>
          <button type="button" className={styles.fit} onClick={() => setView(initialView)}>
            适应全图
          </button>
        </div>
      </div>
      <span className={styles.srOnly} id={hintId}>
        方向键平移，加减号缩放，Home 适应全图。Tab 进入节点或关系后，左右键切换，回车查看详情。
      </span>
      <svg
        ref={svg}
        className={styles.viewport}
        viewBox={`0 0 ${size.width} ${size.height}`}
        data-viewport=""
        data-dragging={dragging}
        role="group"
        aria-label="关系图画布"
        aria-describedby={hintId}
        tabIndex={0}
        onKeyDown={handleKey}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={releasePointer}
        onPointerCancel={releasePointer}
        onLostPointerCapture={releasePointer}
        onClick={(event) => {
          if (dragged.current && event.detail !== 0) return;
          const target = event.target as Element;
          const nodeId = target.closest<SVGElement>('[data-resource-node]')?.dataset.resourceNode;
          if (nodeId) {
            onFocus(nodeId);
            return;
          }
          const edge = target.closest<SVGElement>('[data-relation-source]')?.dataset;
          if (edge?.relationSource && edge.relationTarget) {
            onSelectRelation(edge.relationSource, edge.relationTarget);
            return;
          }
          const rect = event.currentTarget.getBoundingClientRect();
          const point = {
            x: (event.clientX - rect.left - origin.x) / scale,
            y: (event.clientY - rect.top - origin.y) / scale,
          };
          let nearest: GraphEdge | undefined;
          let distance = 6 / scale;
          for (const edge of graph.edges) {
            const gap = edgeDistance(edge, point);
            if (gap < distance) {
              distance = gap;
              nearest = edge;
            }
          }
          if (nearest) onSelectRelation(nearest.source, nearest.target);
        }}
      >
        <g data-world="" transform={`translate(${origin.x} ${origin.y}) scale(${scale})`}>
          <g className={styles.baseEdges} data-dimmed={Boolean(focusId)} aria-hidden="true">
            {graph.paths.map(({ kind, d }) => (
              <path key={kind} d={d} data-relation={kind} />
            ))}
          </g>
          <g className={styles.relatedEdges}>
            {incident.map((edge, i) => {
              const selected =
                edge.source === selectedNeighborId || edge.target === selectedNeighborId;
              return (
                <path
                  key={`${edge.source}\0${edge.target}`}
                  d={edge.d}
                  role="button"
                  tabIndex={selected || (!selectedNeighborId && i === 0) ? 0 : -1}
                  data-edge-index={i}
                  data-relation={edge.kind}
                  data-relation-source={edge.source}
                  data-relation-target={edge.target}
                  aria-label={`查看${edge.a.name}与${edge.b.name}的${relationNames[edge.kind]}，${edge.count} 条共同信号`}
                  aria-pressed={selected}
                />
              );
            })}
          </g>
          <Markers
            nodes={layout.nodes}
            focusId={focusId}
            neighborId={selectedNeighborId}
            neighbors={neighbors}
            spotlightIds={spotlightIds}
          />
        </g>
        <g aria-hidden="true" className={styles.labels}>
          {labels.map(({ node, x, y, text }) => (
            <text
              key={node.id}
              x={x}
              y={y}
              dy="0.35em"
              data-kind={node.kind}
              data-highlight={
                node.id === focusId ||
                node.id === selectedNeighborId ||
                spotlightIds.includes(node.id)
              }
            >
              {text}
            </text>
          ))}
        </g>
      </svg>
    </figure>
  );
}
