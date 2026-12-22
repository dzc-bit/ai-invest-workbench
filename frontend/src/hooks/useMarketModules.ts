import { useCallback, useState } from "react";
import { loadAiNewsDigest } from "../aiApi";
import {
  loadClsFinance,
  loadMarketBriefing,
  loadMarketCommentary,
  loadMarketNews,
  loadNewsSummary,
  loadRecommendedStrategies,
  loadRiskAlerts
} from "../api";
import type { DataServiceStatus, DatasetCoverage, RecommendedStrategy } from "../types";
import { useIndependentModuleRefresh, type IndependentModuleLoader } from "./useIndependentModuleRefresh";

const loadFupan = (url: string) => loadMarketBriefing(url, "fupan");
const loadZaopan = (url: string) => loadMarketBriefing(url, "zaopan");
const emptyStrategies: RecommendedStrategy[] = [];

/** 请求失败时保留上次成功结果，切换服务后丢弃旧请求的结果与加载状态。 */
function useMarketModule<T>(
  service: DataServiceStatus | null,
  request: (baseUrl: string) => Promise<T>,
  { trackLoading = false, coverage, poll }: { trackLoading?: boolean; coverage?: DatasetCoverage[]; poll?: boolean } = {}
) {
  const [data, setData] = useState<T | null>(null);
  const [isLoading, setLoading] = useState(false);
  const load = useCallback<IndependentModuleLoader>(async (isCancelled) => {
    if (!service) return false;
    if (trackLoading) setLoading(true);
    try {
      const response = await request(service.base_url);
      if (isCancelled() || !response) return false;
      setData(response);
      return true;
    } finally {
      if (trackLoading && !isCancelled()) setLoading(false);
    }
  }, [service, request, trackLoading]);

  const refresh = useIndependentModuleRefresh(Boolean(service), load, { refreshKey: coverage, poll });
  return { data, isLoading: Boolean(service) && isLoading, refresh };
}

export function useMarketModules(dataService: DataServiceStatus | null, coverage: DatasetCoverage[]) {
  const commentary = useMarketModule(dataService, loadMarketCommentary);
  const news = useMarketModule(dataService, loadMarketNews, { trackLoading: true });
  // AI 聚合只在连接、推送和用户刷新时读取，不增加定时请求。
  const digest = useMarketModule(dataService, loadAiNewsDigest, { poll: false });
  const finance = useMarketModule(dataService, loadClsFinance, { trackLoading: true });
  const summary = useMarketModule(dataService, loadNewsSummary, { trackLoading: true });
  const fupan = useMarketModule(dataService, loadFupan);
  const zaopan = useMarketModule(dataService, loadZaopan);
  const risk = useMarketModule(dataService, loadRiskAlerts, { trackLoading: true });
  // 覆盖快照变化时仅重启推荐策略轮询，立即读取新推荐。
  const recommendations = useMarketModule(dataService, loadRecommendedStrategies, { coverage });

  return {
    marketCommentary: commentary.data,
    marketNews: news.data,
    aiDigest: digest.data?.items,
    isLoadingNews: news.isLoading,
    clsFinance: finance.data,
    isLoadingClsFinance: finance.isLoading,
    newsSummary: summary.data,
    isLoadingNewsSummary: summary.isLoading,
    fupanBriefing: fupan.data,
    zaopanBriefing: zaopan.data,
    riskAlerts: risk.data,
    isLoadingRiskAlerts: risk.isLoading,
    recommendedStrategies: recommendations.data?.items ?? emptyStrategies,
    refreshNews: news.refresh,
    refreshAiDigest: digest.refresh,
    refreshRiskAlerts: risk.refresh
  };
}
