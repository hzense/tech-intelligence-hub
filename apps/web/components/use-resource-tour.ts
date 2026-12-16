'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { latestResourceSignals, type ResourceGraph } from '@/lib/resource-graph';

const slideDuration = 8_000;
const resumeDelay = 6_000;
const refreshInterval = 15 * 60_000;

export function useResourceTour(graph: ResourceGraph, focused: boolean, live: boolean) {
  const router = useRouter();
  const map = useRef<HTMLElement>(null);
  const latest = useMemo(() => latestResourceSignals(graph), [graph]);
  const [index, setIndex] = useState(0);
  const [enabled, setEnabled] = useState(false);
  const [visible, setVisible] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [reading, setReading] = useState(false);
  const active = enabled && visible && !focused && !interacting && !reading;
  const position = index % Math.max(1, latest.length);
  const signal = latest[position];
  const spotlightIds = useMemo(
    () =>
      signal && !focused
        ? [
            ...signal.resourceIds.map((id) => 'resource-' + id),
            ...signal.domainIds.map((id) => 'domain-' + id),
          ]
        : [],
    [signal, focused],
  );

  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncMotion = () => setEnabled(!motion.matches);
    syncMotion();
    motion.addEventListener('change', syncMotion);
    return () => motion.removeEventListener('change', syncMotion);
  }, []);

  useEffect(() => {
    const element = map.current;
    if (!element) return;
    let inView = false;
    const syncVisibility = () => setVisible(inView && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      inView = Boolean(entry?.isIntersecting);
      syncVisibility();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [graph]);

  // A gesture suspends both the camera and the signal timer, without changing
  // the reader's explicit play/pause preference or the selected node.
  useEffect(() => {
    const element = map.current;
    if (!element || !enabled || focused) return;
    let timer: number | undefined;
    const pressed = new Set<number>();
    const hold = () => {
      window.clearTimeout(timer);
      setInteracting(true);
    };
    const rest = () => {
      if (pressed.size || element.querySelector('figure :focus-visible')) return;
      hold();
      timer = window.setTimeout(() => setInteracting(false), resumeDelay);
    };
    // Delegate through the map so the same listeners survive WebGL fallback.
    const inFigure =
      <E extends Event>(handle: (e: E) => void) =>
      (e: E) => {
        if (e.target instanceof Element && e.target.closest('figure')) handle(e);
      };
    const down = inFigure((e: PointerEvent) => {
      pressed.add(e.pointerId);
      hold();
    });
    const release = (e: PointerEvent) => {
      if (pressed.delete(e.pointerId)) rest();
    };
    const move = inFigure((event: PointerEvent) => {
      if (!event.buttons && (event.movementX || event.movementY)) rest();
    });
    const abort = new AbortController();
    const options = { signal: abort.signal, capture: true };
    element.addEventListener('pointerdown', down, options);
    element.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', release, options);
    window.addEventListener('pointercancel', release, options);
    element.addEventListener('wheel', inFigure(rest), options);
    // On touch screens focusin can follow pointerup. Only keyboard focus
    // should cancel the pending return to automatic rotation.
    const focus = inFigure((event: FocusEvent) => {
      if (event.target instanceof Element && event.target.matches(':focus-visible')) hold();
    });
    element.addEventListener('focusin', focus, options);
    element.addEventListener('focusout', inFigure(rest), options);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      setInteracting(false);
      setReading(false);
    };
  }, [enabled, focused, graph]);

  useEffect(() => {
    if (!active || latest.length < 2) return;
    const timer = window.setTimeout(() => setIndex((position + 1) % latest.length), slideDuration);
    return () => window.clearTimeout(timer);
  }, [active, latest.length, position, signal?.id]);

  // Only an unattended, visible database-backed tour needs a fresh snapshot.
  // Changing slides stays entirely local, including when browsing static seeds.
  useEffect(() => {
    if (!active || !live) return;
    const timer = window.setInterval(() => router.refresh(), refreshInterval);
    return () => window.clearInterval(timer);
  }, [active, live, router]);

  useEffect(() => {
    setIndex(0);
  }, [latest[0]?.id]);

  return {
    map,
    signal,
    spotlightIds,
    position,
    count: latest.length,
    slideDuration,
    enabled,
    active,
    setReading,
    toggle: () => setEnabled(!enabled),
    step: (delta: number) => setIndex((position + delta + latest.length) % latest.length),
  };
}
