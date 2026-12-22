import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataServiceStatus, DatasetCoverage } from "../types";
import { useMarketModules } from "./useMarketModules";

const api = vi.hoisted(() => ({
  loadMarketNews: vi.fn(),
  loadRiskAlerts: vi.fn(),
  loadRecommendedStrategies: vi.fn(),
  loadMarketBriefing: vi.fn(),
  loadMarketCommentary: vi.fn(),
  loadClsFinance: vi.fn(),
  loadNewsSummary: vi.fn()
}));
vi.mock("../api", () => api);
const loadAiNewsDigest = vi.hoisted(() => vi.fn());
vi.mock("../aiApi", () => ({ loadAiNewsDigest }));

const service: DataServiceStatus = { running: true, base_url: "http://127.0.0.1:9011", port: 9011, cache_dir: "", message: "" };
const coverage: DatasetCoverage[] = [];
const initial = { updated_at: "2026-09-10", source: "first", items: [], diagnostics: [] };
const fresh = { ...initial, source: "fresh" };

function pendingResponse() {
  let resolve!: (response: typeof initial) => void;
  const promise = new Promise<typeof initial>((done) => { resolve = done; });
  return { promise, resolve };
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("useMarketModules", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    api.loadMarketBriefing.mockResolvedValue({});
    api.loadMarketCommentary.mockResolvedValue({});
    api.loadClsFinance.mockResolvedValue({});
    api.loadNewsSummary.mockResolvedValue({});
    api.loadMarketNews.mockResolvedValue(initial);
    loadAiNewsDigest.mockResolvedValue({ items: [] });
    api.loadRiskAlerts.mockResolvedValue(initial);
    api.loadRecommendedStrategies.mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("replaces the scheduled news refresh and measures the next interval from completion", async () => {
    const { result } = renderHook(() => useMarketModules(service, coverage));
    await tick(119_999);
    const request = pendingResponse();
    api.loadMarketNews.mockReturnValueOnce(request.promise);
    act(() => result.current.refreshNews());
    await tick(1);
    expect(api.loadMarketNews).toHaveBeenCalledTimes(2);
    expect(result.current.isLoadingNews).toBe(true);
    expect(api.loadRiskAlerts).toHaveBeenCalledTimes(2);

    await act(async () => request.resolve(fresh));
    expect(result.current.marketNews).toBe(fresh);
    await tick(119_999);
    expect(api.loadMarketNews).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(api.loadMarketNews).toHaveBeenCalledTimes(3);
  });

  it("merges digest pushes, preserves the last digest on failure and never polls it on a timer", async () => {
    const request = pendingResponse();
    const items = [{ title: "最新简报" }];
    loadAiNewsDigest.mockReturnValueOnce(request.promise).mockResolvedValueOnce({ items });
    const { result } = renderHook(() => useMarketModules(service, coverage));
    act(() => {
      result.current.refreshAiDigest();
      result.current.refreshAiDigest();
    });
    expect(loadAiNewsDigest).toHaveBeenCalledTimes(1);
    await act(async () => request.resolve(initial));
    expect(loadAiNewsDigest).toHaveBeenCalledTimes(2);
    expect(result.current.aiDigest).toEqual(items);
    expect(api.loadMarketNews).toHaveBeenCalledTimes(1);
    loadAiNewsDigest.mockRejectedValueOnce(new Error("offline"));
    await act(async () => result.current.refreshAiDigest());
    await tick(120_000);
    expect(loadAiNewsDigest).toHaveBeenCalledTimes(3);
    expect(result.current.aiDigest).toEqual(items);
  });

  it("coalesces data_fresh signals during an active risk request into one follow-up", async () => {
    const request = pendingResponse();
    api.loadRiskAlerts.mockReturnValueOnce(request.promise).mockResolvedValue(fresh);
    const { result } = renderHook(() => useMarketModules(service, coverage));
    await act(async () => {
      result.current.refreshRiskAlerts();
      result.current.refreshRiskAlerts();
    });
    expect(api.loadRiskAlerts).toHaveBeenCalledTimes(1);
    await act(async () => request.resolve(initial));
    expect(api.loadRiskAlerts).toHaveBeenCalledTimes(2);
    expect(result.current.riskAlerts).toBe(fresh);
    expect(result.current.isLoadingRiskAlerts).toBe(false);
  });

  it("drops a late manual response and queued refresh when switching service", async () => {
    const { result, rerender } = renderHook((current) => useMarketModules(current, coverage), { initialProps: service });
    await tick(0);
    const request = pendingResponse();
    api.loadMarketNews.mockReturnValueOnce(request.promise).mockResolvedValue(fresh);
    act(() => {
      result.current.refreshNews();
      result.current.refreshNews();
    });
    rerender({ ...service, base_url: "http://127.0.0.1:9012", port: 9012 });
    await tick(0);
    await act(async () => request.resolve(initial));
    expect(result.current.marketNews).toBe(fresh);
    expect(api.loadMarketNews).toHaveBeenCalledTimes(3);
  });

  it("restarts recommendations alone when coverage changes and ignores the superseded result", async () => {
    const request = pendingResponse();
    const items = [{ name: "updated" }];
    api.loadRecommendedStrategies.mockReturnValueOnce(request.promise).mockResolvedValue({ items });
    const { result, rerender } = renderHook((current) => useMarketModules(service, current), { initialProps: coverage });
    rerender([{ dataset: "daily_bars", end_date: "2026-09-10", start_date: null, symbols: 1, missing_rows: 0, suspension_rows: 0 }]);
    await tick(0);
    await act(async () => request.resolve(initial));
    expect(result.current.recommendedStrategies).toEqual(items);
    expect(api.loadRecommendedStrategies).toHaveBeenCalledTimes(2);
    expect(api.loadMarketNews).toHaveBeenCalledTimes(1);
  });

  it("keeps the previous result and retries a failed manual request after three seconds", async () => {
    const { result } = renderHook(() => useMarketModules(service, coverage));
    await tick(0);
    api.loadRiskAlerts.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(fresh);
    await act(async () => result.current.refreshRiskAlerts());
    expect(result.current.riskAlerts).toBe(initial);
    expect(result.current.isLoadingRiskAlerts).toBe(false);
    await tick(2_999);
    expect(api.loadRiskAlerts).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(result.current.riskAlerts).toBe(fresh);
    expect(api.loadMarketNews).toHaveBeenCalledTimes(1);
  });
});
