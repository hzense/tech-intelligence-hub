'use client';

import dynamic from 'next/dynamic';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { ResourceNetworkLayout } from '@/lib/resource-network-layout';
import type { createResourceScene } from '@/lib/resource-network-scene';
import styles from './resource-network-figure.module.css';

export type ResourceFigureProps = {
  layout: ResourceNetworkLayout;
  rotating: boolean;
  spotlightIds: readonly string[];
  focusId?: string | undefined;
  selectedNeighborId?: string | undefined;
  onFocus: (id: string) => void;
  onSelectRelation: (source: string, target: string) => void;
};

const FlatFigure = dynamic(() =>
  import('./resource-network-flat').then((mod) => mod.ResourceNetworkFlat),
);

export function ResourceNetworkFigure(props: ResourceFigureProps & { reset: number }) {
  const [unavailable, setUnavailable] = useState(false);
  if (unavailable) return <FlatFigure key={props.reset} {...props} />;
  return <SpaceFigure {...props} onUnavailable={() => setUnavailable(true)} />;
}

function SpaceFigure({
  layout,
  rotating,
  spotlightIds,
  focusId,
  selectedNeighborId,
  onFocus,
  onSelectRelation,
  onUnavailable,
  reset,
}: ResourceFigureProps & { reset: number; onUnavailable: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<ReturnType<typeof createResourceScene> | null>(null);
  const [ready, setReady] = useState(false);
  const openNode = useEffectEvent(onFocus);
  const openRelation = useEffectEvent(onSelectRelation);
  const fallback = useEffectEvent(onUnavailable);
  const applySelection = useEffectEvent(() => scene.current?.select(focusId, selectedNeighborId));
  const applyTour = useEffectEvent(() => scene.current?.tour(rotating, spotlightIds));

  useEffect(() => {
    const element = host.current!;
    let active = true;
    let observer: ResizeObserver | undefined;
    async function start() {
      try {
        const { createResourceScene } = await import('@/lib/resource-network-scene');
        if (!active) return;
        const instance = createResourceScene(element, layout, {
          onFocus: openNode,
          onSelectRelation: openRelation,
          onError: () => {
            if (active) fallback();
          },
        });
        scene.current = instance;
        const resize = () => {
          if (element.clientWidth && element.clientHeight) {
            instance.resize(element.clientWidth, element.clientHeight);
          }
        };
        resize();
        observer = new ResizeObserver(resize);
        observer.observe(element);
        applySelection();
        applyTour();
        setReady(true);
      } catch {
        if (active) fallback();
      }
    }
    void start();
    return () => {
      active = false;
      observer?.disconnect();
      scene.current?.dispose();
      scene.current = null;
    };
  }, [layout]);

  useEffect(() => {
    applySelection();
  }, [focusId, selectedNeighborId]);
  useEffect(() => {
    applyTour();
  }, [rotating, spotlightIds]);
  useEffect(() => {
    if (reset) scene.current?.fit();
  }, [reset]);

  return (
    <figure
      className={styles.space}
      aria-label="全局资源关系图"
      data-renderer={ready ? '3d' : 'loading'}
    >
      <div className={styles.spaceToolbar}>
        <span className={styles.spaceHint}>拖动旋转 · 滚轮或双指缩放</span>
        <div className={styles.spaceTools} role="group" aria-label="图形视图">
          <button
            type="button"
            aria-label="缩小"
            title="缩小"
            disabled={!ready}
            onClick={() => scene.current?.zoom(1 / 1.4)}
          >
            −
          </button>
          <button
            type="button"
            aria-label="放大"
            title="放大"
            disabled={!ready}
            onClick={() => scene.current?.zoom(1.4)}
          >
            +
          </button>
          <button type="button" disabled={!ready} onClick={() => scene.current?.fit()}>
            适应全图
          </button>
        </div>
      </div>
      <div className={styles.spaceViewport} ref={host} />
      {!ready && (
        <span className={styles.loading} role="status">
          正在加载三维图谱…
        </span>
      )}
    </figure>
  );
}
