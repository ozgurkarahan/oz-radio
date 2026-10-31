import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { bindMedia, finishMedia, unregisterMedia, type MediaHandle } from '../services/telemetry';

/** The item key never leaves React; the observer receives only this in-memory handle. */
export function useMediaTelemetry(
  itemKey: string | null | undefined, category: MediaHandle['category'], kind: MediaHandle['kind'], failed = false,
) {
  const handle = useMemo<MediaHandle | null>(() => itemKey ? { category, kind } : null, [itemKey, category, kind]);
  const elementRef = useRef<HTMLMediaElement | null>(null);
  const ref = useCallback((element: HTMLMediaElement | null) => {
    elementRef.current = element;
    if (handle) bindMedia(handle, element);
  }, [handle]);
  useLayoutEffect(() => {
    if (handle) bindMedia(handle, elementRef.current);
    return () => { if (handle) unregisterMedia(handle); };
  }, [handle]);
  useLayoutEffect(() => { if (handle && failed) finishMedia(handle, 'error'); }, [handle, failed]);
  return ref;
}
