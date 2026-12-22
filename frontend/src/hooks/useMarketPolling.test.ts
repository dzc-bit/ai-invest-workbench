import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { initialMarketRefreshMeta, DEGRADED_RETRY_MS } from "../marketRefresh";
import type { RealtimeMarketSnapshot } from "../types";
import { useMarketPolling } from "./useMarketPolling";

const api = vi.hoisted(() => ({
  loadRealtimeMarketSnapshotStream: vi.fn(),
  loadRealtimeMarketSnapshot: vi.fn()
}));
vi.mock("../api", () => api);

afterEach(() => {
  vi.useRealTimers();
});

it("uses the fallback snapshot for retry timing and keeps it if the next refresh is unavailable", async () => {
  vi.useFakeTimers();
  const fallback: RealtimeMarketSnapshot = {
    status: "stale", source: "local-latest", updated_at: "2026-09-10", market_phase: "trading",
    indexes: [], strong_sectors: [], breadth: null, message: "非实时"
  };
  api.loadRealtimeMarketSnapshotStream.mockRejectedValueOnce(new Error("stream ended"))
    .mockResolvedValueOnce({ ...fallback, status: "unavailable", message: "暂不可用" });
  api.loadRealtimeMarketSnapshot.mockResolvedValue(fallback);

  let snapshot: RealtimeMarketSnapshot | null = null;
  let meta = initialMarketRefreshMeta();
  renderHook(() => useMarketPolling({
    dataService: { running: true, base_url: "http://127.0.0.1:9011", port: 9011, cache_dir: "", message: "" },
    marketSnapshot: null,
    setMarketSnapshot: (update) => { snapshot = update(snapshot); },
    setMarketRefreshMeta: (update) => { meta = update(meta); },
    setIsLoadingMarket: vi.fn()
  }));

  await act(() => vi.advanceTimersByTimeAsync(DEGRADED_RETRY_MS - 1));
  expect(api.loadRealtimeMarketSnapshotStream).toHaveBeenCalledTimes(1);
  expect(snapshot).toBe(fallback);
  expect(meta).toMatchObject({ status: "idle", last_success_at: fallback.updated_at, next_refresh_ms: DEGRADED_RETRY_MS });
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(api.loadRealtimeMarketSnapshotStream).toHaveBeenCalledTimes(2);
  expect(snapshot).toBe(fallback);
  expect(meta).toMatchObject({ status: "using_last_success", last_success_at: fallback.updated_at });
});
