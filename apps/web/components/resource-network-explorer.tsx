'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import styles from './resource-network.module.css';

export function ResourceNetworkExplorer({
  controls,
  children,
}: {
  controls: ReactNode;
  children: ReactNode;
}) {
  const explorer = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const entryScroll = useRef({ left: 0, top: 0 });
  const [mode, setMode] = useState<'inline' | 'native' | 'page'>('inline');
  const expanded = mode !== 'inline';

  useEffect(() => {
    const element = explorer.current;
    function syncNative() {
      if (document.fullscreenElement === element) setMode('native');
      else setMode((current) => (current === 'native' ? 'inline' : current));
    }
    document.addEventListener('fullscreenchange', syncNative);
    return () => document.removeEventListener('fullscreenchange', syncNative);
  }, []);

  useEffect(() => {
    if (!expanded || !explorer.current) return;
    // Keep keyboard and screen-reader navigation within the same graph in both modes.
    const background: HTMLElement[] = [];
    for (
      let node: HTMLElement = explorer.current;
      node !== document.body && node.parentElement;
      node = node.parentElement
    ) {
      for (const sibling of node.parentElement.children) {
        if (sibling !== node && sibling instanceof HTMLElement && !sibling.inert) {
          sibling.inert = true;
          background.push(sibling);
        }
      }
    }
    const button = toggle.current;
    button?.focus({ preventScroll: true });
    return () => {
      for (const sibling of background) sibling.inert = false;
      if (button?.isConnected) {
        button.focus({ preventScroll: true });
        window.scrollTo({ ...entryScroll.current, behavior: 'instant' });
      }
    };
  }, [expanded]);

  useEffect(() => {
    if (mode !== 'page') return;
    function exitOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setMode('inline');
      }
    }
    document.addEventListener('keydown', exitOnEscape);
    return () => document.removeEventListener('keydown', exitOnEscape);
  }, [mode]);

  async function toggleFullscreen() {
    const element = explorer.current;
    if (!element || pending.current) return;
    if (mode === 'page') {
      setMode('inline');
      return;
    }
    if (!expanded) entryScroll.current = { left: window.scrollX, top: window.scrollY };
    pending.current = true;
    try {
      if (document.fullscreenElement === element) {
        await document.exitFullscreen();
      } else if (document.fullscreenEnabled && element.requestFullscreen) {
        await element.requestFullscreen();
      } else {
        setMode('page');
      }
    } catch {
      // Some mobile browsers and embedded pages do not grant native fullscreen.
      if (element.isConnected && !document.fullscreenElement) {
        setMode(mode === 'native' ? 'inline' : 'page');
      }
    } finally {
      pending.current = false;
    }
  }

  return (
    <div
      className={styles.explorer}
      ref={explorer}
      data-fullscreen={expanded}
      role={expanded ? 'dialog' : undefined}
      aria-modal={expanded || undefined}
      aria-label={expanded ? '全屏资源关系图' : undefined}
    >
      <div className={styles.controls}>
        {controls}
        <button
          type="button"
          ref={toggle}
          className={styles.fullscreenButton}
          onClick={toggleFullscreen}
        >
          {expanded ? '退出全屏' : '全屏'}
        </button>
      </div>
      {children}
    </div>
  );
}
