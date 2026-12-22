import { useCallback, useEffect, useRef } from "react";

const INDEPENDENT_MODULE_REFRESH_MS = 120_000;
const INDEPENDENT_MODULE_RETRY_MS = 3_000;

export type IndependentModuleLoader = (isCancelled: () => boolean) => Promise<boolean>;

/** 每个模块独立调度。手动刷新和推送共用当前轮询，失败后提前重试。 */
export function useIndependentModuleRefresh(
  enabled: boolean,
  loader: IndependentModuleLoader,
  { refreshKey, poll = true }: { refreshKey?: unknown; poll?: boolean } = {}
) {
  const refreshRef = useRef<() => void>();

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let inFlight = false;
    let pending = false;
    let timer: number | undefined;

    const refresh = async () => {
      if (cancelled) return;
      if (inFlight) {
        // data_fresh 可能晚于当前请求读取的快照。连续信号只需在它结束后补读一次。
        pending = true;
        return;
      }
      window.clearTimeout(timer);
      inFlight = true;
      let succeeded = false;
      try {
        succeeded = await loader(() => cancelled);
      } catch {
        // 当前模块保留上一次成功结果。
      }
      inFlight = false;
      if (cancelled) return;
      if (pending) {
        pending = false;
        void refresh();
      } else if (poll) {
        timer = window.setTimeout(refresh, succeeded ? INDEPENDENT_MODULE_REFRESH_MS : INDEPENDENT_MODULE_RETRY_MS);
      }
    };

    refreshRef.current = refresh;
    void refresh();
    return () => {
      cancelled = true;
      refreshRef.current = undefined;
      window.clearTimeout(timer);
    };
  }, [enabled, loader, refreshKey, poll]);

  return useCallback(() => { refreshRef.current?.(); }, []);
}
