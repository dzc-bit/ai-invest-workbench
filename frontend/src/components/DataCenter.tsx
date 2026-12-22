import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cancelSyncJob,
  ensureDataService,
  fetchCapitalFlow,
  fetchDailyBars,
  importDailyBars,
  loadDailyBarsCoverage,
  loadDataServiceHealth,
  loadDataServiceLogs,
  loadDiagnosticsDataGaps,
  loadDiagnosticsSources,
  startFullMarketSync
} from "../api";
import { aiInsightOneshot } from "../aiApi";
import { isSyncRunningJob as isSyncRunning, useSyncJobPolling } from "../hooks/useSyncJobPolling";
import { recentAShareTradingDateRange } from "../tradingCalendar";
import type {
  DailyBarsCoverageItem, DataServiceHealth, DataServiceStatus, DataSourceHealth, DatasetCoverage,
  DiagnosticsDataGapsResponse, DiagnosticsSourcesResponse, ServiceLogEntry, SyncJobStatus
} from "../types";

type Props = {
  cacheDir: string;
  coverage: DatasetCoverage[];
  onCoverageChange: (coverage: DatasetCoverage[]) => void;
  onServiceReady?: (service: DataServiceStatus) => void;
};

type BusyAction = "refresh" | "fetch" | "fetch-recent" | "capital-flow" | "sample" | "file" | "sync" | null;

const COVERAGE_REFRESH_RETRY_MS = 1200;
const COVERAGE_REFRESH_MAX_ATTEMPTS = 150;
function dailyBarsCoverage(coverage: DatasetCoverage[]): DatasetCoverage | undefined {
  return coverage.find((item) => item.dataset === "daily_bars");
}

function coverageFillDateRange(coverage: DatasetCoverage[]): { startDate: string; endDate: string } {
  const fallback = recentAShareTradingDateRange();
  const daily = dailyBarsCoverage(coverage);
  if (daily?.end_date && daily.symbols >= 100 && daily.end_date < fallback.endDate) {
    return { startDate: daily.end_date, endDate: fallback.endDate };
  }
  return fallback;
}

const datasetLabels: Record<string, { label: string; source: string }> = {
  daily_bars: { label: "日线行情", source: "a-stock-data / 本地缓存" },
  capital_flow: { label: "资金流向", source: "东方财富/百度资金流 / 本地缓存" },
  market_cap: { label: "市值数据", source: "A股基础指标 / 本地缓存" }
};

function formatList(values: string[]): string {
  return values.length === 0 ? "无" : values.join(", ");
}

type OperationResultMessage = {
  logs: { message: string }[];
  failures?: Array<Record<string, unknown>>;
  diagnostics?: Array<Record<string, unknown>>;
};

function operationMessage(result: OperationResultMessage): string {
  const failureSymbols = (result.failures ?? [])
    .map((item) => item.symbol)
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (failureSymbols.length > 0) {
    const diagnosticCodes = (result.diagnostics ?? [])
      .map((item) => item.code)
      .filter((value): value is string => typeof value === "string" && value.length > 0);
    const codeText = diagnosticCodes.length > 0 ? ` / ${Array.from(new Set(diagnosticCodes)).join(", ")}` : "";
    const logText = result.logs.at(-1)?.message;
    return `部分失败: ${Array.from(new Set(failureSymbols)).join(", ")}${codeText}${logText ? ` / ${logText}` : ""}`;
  }
  return result.logs.at(-1)?.message ?? "数据操作已完成";
}

function connectionErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  if (typeof error === "string" && error.trim()) {
    return error;
  }
  return "本地数据服务连接失败，请重试。";
}

function reusedPrefix(job: SyncJobStatus): string {
  // 准入是后端统一决定的：复用时不再重复抓，用户看到的进度属于那个在途任务。
  return job.admission === "reused" ? "已有同参数任务在跑，本次请求并入该任务：" : "";
}

function syncRunningMessage(job: SyncJobStatus): string {
  if (job.status === "cancelling") {
    return "正在停止任务，已导入的数据会保留";
  }
  return `${job.mode === "capital_flow_backfill" ? "正在补齐全市场资金流" : "正在下载全市场日线"}，已处理 ${job.processed_symbols ?? job.completed_symbols}/${job.total_symbols}`;
}

function syncFinishedMessage(job: SyncJobStatus): string {
  const task = job.mode === "capital_flow_backfill" ? "资金流补齐" : "全市场下载";
  if (job.status === "cancelled") return `${task}已停止`;
  const summary = `写入 ${job.imported_rows} 行${syncFilledText(job)}`;
  if (job.status === "failed") {
    const reason = job.errors.at(-1) || job.last_error;
    return `${task}失败，${summary}${reason ? `。原因是${reason}` : ""}`;
  }
  if (job.status === "completed_with_errors") {
    return `${task}部分失败，失败 ${job.failed_symbols} 只，${summary}`;
  }
  return `${task}完成，${summary}`;
}

function syncFilledText(job: SyncJobStatus): string {
  if (job.mode === "capital_flow_backfill") {
    return "";
  }
  const parts: string[] = [];
  const dailyRows = job.filled_daily_rows ?? 0;
  const marketCapRows = job.filled_market_cap_rows ?? 0;
  if (dailyRows > 0) {
    parts.push(`补齐日线 ${dailyRows} 行`);
  }
  if (marketCapRows > 0) {
    parts.push(`补齐市值 ${marketCapRows} 行`);
  }
  return parts.length > 0 ? `，${parts.join("，")}` : "";
}

function fieldText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return `${value}`;
  }
  return null;
}

function syncFailureText(item: Record<string, unknown>): string {
  const symbol = fieldText(item.symbol) ?? fieldText(item.code) ?? "未知股票";
  const code = fieldText(item.code);
  const reason = fieldText(item.error) ?? fieldText(item.message) ?? fieldText(item.reason) ?? "未返回失败原因";
  return code && code !== symbol ? `${symbol} / ${code} / ${reason}` : `${symbol} / ${reason}`;
}

function recentSyncFailureTexts(job: SyncJobStatus): string[] {
  return (job.recent_failures ?? []).slice(0, 5).map(syncFailureText);
}

function latestCoverageEndDate(coverage: DatasetCoverage[]): string | null {
  const dailyEndDate = dailyBarsCoverage(coverage)?.end_date;
  if (dailyEndDate) {
    return dailyEndDate;
  }
  const dates = coverage
    .map((item) => item.end_date)
    .filter((value): value is string => Boolean(value))
    .sort();
  return dates.at(-1) ?? null;
}

function isEmptyCoverageSnapshot(coverage: DatasetCoverage[]): boolean {
  return coverage.every((item) => item.symbols === 0 && item.missing_rows === 0 && !item.start_date && !item.end_date);
}

function isPendingEmptyHealthCoverage(coverage: DatasetCoverage[], refreshing: boolean | undefined): boolean {
  return Boolean(refreshing) && isEmptyCoverageSnapshot(coverage);
}

function lifecycleBadge(item: DailyBarsCoverageItem, windowStart: string): { label: string; tone: "good" | "warn" } | null {
  if (item.delisted_date || item.lifecycle_status === "delisted") {
    return { label: `已退市${item.delisted_date ? `（${item.delisted_date}）` : ""}`, tone: "warn" };
  }
  if (item.listing_date && windowStart && windowStart < item.listing_date) {
    return { label: `未上市（${item.listing_date} 起）`, tone: "good" };
  }
  return null;
}

function formatSecondsSinceSuccess(seconds: number | null | undefined): string {
  if (seconds == null) {
    return "尚无成功记录";
  }
  if (seconds < 60) {
    return `${Math.round(seconds)} 秒前成功`;
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)} 分钟前成功`;
  }
  return `${Math.round(seconds / 3600)} 小时前成功`;
}

function sourceHealthLabel(source: DataSourceHealth): string {
  if (source.source === "realtime") {
    return source.status === "live" ? "实时行情源" : source.status === "stale" ? "实时行情源（沿用最近成功）" : "实时行情源不可用";
  }
  if (source.source === "news") {
    return "市场新闻源";
  }
  if (source.source === "finance") {
    return "财联社行情源";
  }
  return source.source;
}

export function DataCenter(props: Props) {
  // 换仓时一起重置旧服务、任务、明细与待衔接的窗口。
  return <WarehouseDataCenter key={props.cacheDir} {...props} />;
}

function WarehouseDataCenter({ cacheDir, coverage, onCoverageChange, onServiceReady }: Props) {
  const active = useRef(false);
  const [service, setService] = useState<DataServiceStatus | null>(null);
  const [symbolsInput, setSymbolsInput] = useState("");
  const [dateRange, setDateRange] = useState(() => ({ ...coverageFillDateRange(coverage), touched: false }));
  const { startDate, endDate, touched: dateRangeTouched } = dateRange;
  const [importPath, setImportPath] = useState("");
  const [items, setItems] = useState<DailyBarsCoverageItem[]>([]);
  const [logs, setLogs] = useState<ServiceLogEntry[]>([]);
  const [syncJob, setSyncJob] = useState<SyncJobStatus | null>(null);
  const [cancelPending, setCancelPending] = useState(false);
  // 资金流结束后用原窗口衔接日线。停止任务或领取窗口后清空。
  const pendingRangeRef = useRef<{ start: string; end: string } | null>(null);
  const [message, setMessage] = useState("正在连接本地数据服务");
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const refreshId = useRef(0);
  const [coverageRefreshToken, setCoverageRefreshToken] = useState(0);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSourcesResponse | null>(null);
  const [dataGaps, setDataGaps] = useState<DiagnosticsDataGapsResponse | null>(null);
  const [isLoadingDataGaps, setIsLoadingDataGaps] = useState(false);
  const [isDiagnosing, setIsDiagnosing] = useState(false);
  const [aiCoverageDiagnosis, setAiCoverageDiagnosis] = useState<string | null>(null);
  const [diagnosisError, setDiagnosisError] = useState<string | null>(null);
  const syncRunning = isSyncRunning(syncJob);
  const stopping = cancelPending || syncJob?.status === "cancelling";
  const syncImportedRows = syncRunning && syncJob ? syncJob.imported_rows : 0;
  const busy = busyAction !== null || syncRunning;
  const recentSyncFailures = syncJob ? recentSyncFailureTexts(syncJob) : [];
  const syncProgressNote =
    syncImportedRows > 0
      ? `已写入 ${syncImportedRows} 行${syncJob ? syncFilledText(syncJob) : ""}，等待覆盖刷新确认`
      : null;

  const symbols = useMemo(
    () =>
      symbolsInput
        .split(/[,\s]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    [symbolsInput]
  );

  const refreshDetails = async (
    activeService: DataServiceStatus,
    selectedSymbols = symbols,
    selectedStartDate = startDate,
    selectedEndDate = endDate
  ) => {
    if (selectedSymbols.length === 0) {
      setItems([]);
      return;
    }
    const id = refreshId.current;
    const response = await loadDailyBarsCoverage(
      activeService.base_url,
      selectedSymbols,
      selectedStartDate,
      selectedEndDate
    );
    if (id === refreshId.current) setItems(response.items);
  };

  const applyHealth = useCallback((health: DataServiceHealth) => {
    if (isPendingEmptyHealthCoverage(health.coverage, health.coverage_refreshing)) return;
    onCoverageChange(health.coverage);
    const range = coverageFillDateRange(health.coverage);
    setDateRange((current) => current.touched ? current : { ...range, touched: false });
  }, [onCoverageChange]);

  const refreshServiceState = async (activeService: DataServiceStatus) => {
    if (!active.current) return false;
    // 一次刷新和它启动的后续轮询共用序号，手动刷新立即淘汰前一轮。
    const id = ++refreshId.current;
    void refreshLogs(activeService);
    try {
      const health = await loadDataServiceHealth(activeService.base_url);
      if (id !== refreshId.current) return false;
      applyHealth(health);
      setCoverageRefreshToken(health.coverage_refreshing ? id : 0);
      return true;
    } catch (error) {
      if (id !== refreshId.current) return false;
      throw error;
    }
  };

  const refreshAfterOperation = async (
    activeService: DataServiceStatus,
    selectedSymbols = symbols,
    selectedStartDate = startDate,
    selectedEndDate = endDate
  ) => {
    if (!(await refreshServiceState(activeService))) return;
    await refreshDetails(activeService, selectedSymbols, selectedStartDate, selectedEndDate);
    if (active.current) void refreshDataGaps(activeService);
  };

  const refreshLogs = async (activeService: DataServiceStatus) => {
    if (!active.current) return;
    const id = refreshId.current;
    try {
      const { items } = await loadDataServiceLogs(activeService.base_url);
      if (id === refreshId.current) setLogs(items);
    } catch {
      // 日志不可用时保留上一次内容，不阻塞覆盖更新或掩盖操作失败原因。
    }
  };

  const recoverAfterFailure = async (error: unknown, fallback: string) => {
    // 换仓后不能重连旧服务，否则桌面端可能停止当前仓库的进程。
    if (!active.current || !service) return;
    setMessage(error instanceof Error ? error.message : fallback);
    const status = await ensureDataService(cacheDir).catch(() => null);
    if (!active.current) return;
    if (!status) {
      void refreshLogs(service);
      return;
    }
    setService(status);
    onServiceReady?.(status);
    await refreshServiceState(status).catch(() => undefined);
  };

  const refreshDiagnostics = async (activeService: DataServiceStatus) => {
    try {
      setDiagnostics(await loadDiagnosticsSources(activeService.base_url));
    } catch {
      // 健康监控失败不影响数据中心其他能力，保留上一次结果。
    }
  };

  const refreshDataGaps = async (activeService: DataServiceStatus) => {
    if (isLoadingDataGaps) {
      return;
    }
    setIsLoadingDataGaps(true);
    try {
      setDataGaps(await loadDiagnosticsDataGaps(activeService.base_url));
    } catch {
      // 缺口画像失败保留上一次结果，不打扰主流程。
    } finally {
      setIsLoadingDataGaps(false);
    }
  };

  const handleDiagnoseCoverage = async () => {
    if (!service || isDiagnosing) {
      return;
    }
    setIsDiagnosing(true);
    setDiagnosisError(null);
    setAiCoverageDiagnosis(null);
    try {
      // 逐股明细按缺口降序取样：默认前 8 只往往是恰好完整的股票，
      // 会让模型误判“逐股缺口为空”。
      const worstItems = [...items]
        .sort((left, right) => {
          const leftMissing =
            (left.missing_trade_dates?.length ?? 0) +
            (left.missing_market_cap_dates?.length ?? 0) +
            (left.missing_capital_flow_dates?.length ?? 0);
          const rightMissing =
            (right.missing_trade_dates?.length ?? 0) +
            (right.missing_market_cap_dates?.length ?? 0) +
            (right.missing_capital_flow_dates?.length ?? 0);
          return rightMissing - leftMissing;
        })
        .slice(0, 8);
      const text = await aiInsightOneshot(service.base_url, "data_coverage", {
        coverage,
        details: worstItems
      });
      setAiCoverageDiagnosis(text);
    } catch (caught) {
      setDiagnosisError(
        caught instanceof Error ? caught.message : "AI 诊断失败，请稍后重试。"
      );
    } finally {
      setIsDiagnosing(false);
    }
  };

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    void ensureDataService(cacheDir)
      .then(async (status) => {
        if (cancelled) {
          return;
        }
        setService(status);
        onServiceReady?.(status);
        setMessage(status.message);
        await refreshServiceState(status);
        if (cancelled) return;
        void refreshDiagnostics(status);
        void refreshDataGaps(status);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setMessage(connectionErrorMessage(error));
        }
      });
    return () => {
      cancelled = true;
      active.current = false;
      refreshId.current += 1;
    };
    // 只在挂载/换仓路径时连接：这些 helper 每次渲染都是新闭包，把它们写进依赖
    // 会让 ensureDataService 反复重跑，整面板状态被反复刷新。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheDir]);

  useEffect(() => {
    if (!service || coverageRefreshToken === 0) {
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let timer: number | undefined;
    const pollCoverage = () => {
      timer = window.setTimeout(() => {
        if (coverageRefreshToken !== refreshId.current) return;
        attempts += 1;
        void loadDataServiceHealth(service.base_url)
          .then((health) => {
            if (cancelled || coverageRefreshToken !== refreshId.current) {
              return;
            }
            applyHealth(health);
            if (health.coverage_refreshing && attempts < COVERAGE_REFRESH_MAX_ATTEMPTS) {
              pollCoverage();
            } else {
              setCoverageRefreshToken(0);
            }
          })
          .catch(() => {
            // Keep the connected service usable; the next manual refresh will retry coverage.
          });
      }, COVERAGE_REFRESH_RETRY_MS);
    };
    pollCoverage();
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
  }, [service, coverageRefreshToken, applyHealth]);

  useSyncJobPolling({
    // 停止请求与轮询不能同时更新进度，收到 cancelling 后恢复轮询。
    baseUrl: cancelPending ? null : service?.base_url,
    job: syncJob,
    onSnapshot: (job) => {
      setSyncJob(job);
      setMessage(isSyncRunning(job) ? syncRunningMessage(job) : syncFinishedMessage(job));
    },
    onSettled: async (job) => {
      if (!service) {
        return;
      }
      const chainRange = job.status === "cancelled" ? null : pendingRangeRef.current;
      pendingRangeRef.current = null;
      // 终态会解除 syncRunning，刷新期间仍要阻止第二次启动。
      if (chainRange) setBusyAction("fetch");
      try {
        await refreshAfterOperation(service);
      } finally {
        if (chainRange) {
          await runFullMarketSync("fetch", "资金流补齐结束，继续补全全市场缺失数据", chainRange.start, chainRange.end);
        }
      }
    },
    onFailure: (error) => setMessage(error.message)
  });

  const handleRefreshDetails = async () => {
    if (!service) {
      return;
    }
    setBusyAction("refresh");
    setMessage("正在刷新覆盖范围");
    try {
      await refreshDetails(service);
      await refreshServiceState(service);
      setMessage("覆盖范围已刷新");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "刷新覆盖范围失败");
    } finally {
      setBusyAction(null);
    }
  };

  // 补齐入口共用编排（「补齐近期缺口」「按窗口补齐」同一套规则，只有窗口来源不同）：
  // 填了股票代码 → 只补这几只（/fetch/daily-bars）；留空 → 资金流优先衔接全市场（§9：空代码走 /sync/full-market）。
  const runFill = async (rangeStart: string, rangeEnd: string, action: BusyAction = "fetch", rangeTouched = dateRangeTouched) => {
    if (!service) {
      return;
    }
    if (symbols.length > 0) {
      await runSymbolFetch(rangeStart, rangeEnd, action, rangeTouched);
      return;
    }
    await runCapitalFlowFirstFullMarket(rangeStart, rangeEnd, action);
  };

  const handleFetch = async () => {
    await runFill(startDate, endDate);
  };

  // 「补齐近期缺口」：窗口自动取「上次覆盖日 → 最近交易日」（coverageFillDateRange 的默认窗口），
  // 并把日期输入同步回这个窗口作为可见反馈。窗口外的历史旧缺口不会被重抓——
  // 覆盖表里的旧缺口（停牌类/疑似写入失败日）不在本次补齐范围。
  const handleFillRecent = async () => {
    const range = resetToRecentWindow();
    await runFill(range.startDate, range.endDate, "fetch-recent", false);
  };

  const runSymbolFetch = async (rangeStart: string, rangeEnd: string, action: BusyAction, rangeTouched: boolean) => {
    if (!service) {
      return;
    }
    setBusyAction(action);
    setMessage("正在补全缺失数据");
    try {
      const result = await fetchDailyBars(service.base_url, symbols, rangeStart, rangeEnd);
      if (!active.current) return;
      setMessage(operationMessage(result));
      onCoverageChange(result.coverage);
      const nextRange = coverageFillDateRange(result.coverage);
      const fetchedEndDate = latestCoverageEndDate(result.coverage);
      const detailRange = rangeTouched
        ? { startDate: rangeStart, endDate: fetchedEndDate && fetchedEndDate > rangeEnd ? fetchedEndDate : rangeEnd }
        : nextRange;
      setDateRange((current) => current === dateRange ? { ...detailRange, touched: rangeTouched } : current);
      await refreshAfterOperation(service, symbols, detailRange.startDate, detailRange.endDate);
    } catch (error) {
      await recoverAfterFailure(error, "补全缺失数据失败");
    } finally {
      setBusyAction(null);
    }
  };

  // 全市场路径：资金流补齐速度快，先跑资金流，结束后自动衔接全市场日线。
  // 三种出口：①资金流返回 running job → 保存窗口，交给 syncJob 轮询结束时衔接；
  // ②资金流无缺口立即返回（无 job）→ 直接启动日线；③资金流失败 → 不阻断，照样启动日线。
  // 取消语义：handleCancelSyncJob 清空待衔接窗口，停止后不再启动日线。
  const runCapitalFlowFirstFullMarket = async (rangeStart: string, rangeEnd: string, action: BusyAction = "fetch") => {
    if (!service) {
      return;
    }
    pendingRangeRef.current = null;
    setBusyAction(action);
    setMessage("正在优先补齐资金流");
    let startMessage = "正在补全全市场缺失数据";
    try {
      const result = await fetchCapitalFlow(service.base_url, symbols, rangeStart, rangeEnd);
      if (!active.current) return;
      // 空代码启动的是后台任务，响应仅含启动前的缓存，不能覆盖更新的 /health。
      if (result.job && isSyncRunning(result.job)) {
        // 资金流 job 在跑：交给现有轮询，job 结束时自动衔接日线（见 syncJob effect）。
        // 释放 busyAction（syncRunning 仍让 busy=true 保持按钮禁用）——否则用户取消
        // 后 busyAction 卡在当前动作，按钮永远无法恢复。
        pendingRangeRef.current = { start: rangeStart, end: rangeEnd };
        setSyncJob(result.job);
        setMessage(syncRunningMessage(result.job));
        setBusyAction(null);
        return;
      }
      startMessage = result.job
        ? `${syncFinishedMessage(result.job)}，继续补全全市场缺失数据`
        : "资金流无缺口，继续补全全市场缺失数据";
    } catch (error) {
      startMessage = `资金流补齐失败，继续日线补齐（${connectionErrorMessage(error)}）`;
    }
    await runFullMarketSync("fetch", startMessage, rangeStart, rangeEnd);
  };

  const handleCapitalFlowBackfill = async () => {
    if (!service) {
      return;
    }
    setBusyAction("capital-flow");
    setMessage("正在补齐资金流");
    try {
      const result = await fetchCapitalFlow(service.base_url, symbols, startDate, endDate);
      if (!active.current) return;
      setMessage(operationMessage(result));
      if (symbols.length > 0) onCoverageChange(result.coverage);
      if (result.job) {
        setSyncJob(result.job);
        setMessage(isSyncRunning(result.job) ? syncRunningMessage(result.job) : syncFinishedMessage(result.job));
        if (isSyncRunning(result.job)) {
          return;
        }
      }
      await refreshAfterOperation(service, symbols, startDate, endDate);
    } catch (error) {
      await recoverAfterFailure(error, "补齐资金流失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleImport = async (source: "sample" | "file") => {
    if (!service || (source === "file" && !importPath.trim())) return;
    const label = source === "sample" ? "示例数据" : "本地文件";
    setBusyAction(source);
    setMessage(`正在导入${label}`);
    try {
      const result = source === "sample"
        ? await importDailyBars(service.base_url, source)
        : await importDailyBars(service.base_url, source, importPath.trim());
      if (!active.current) return;
      setMessage(operationMessage(result));
      onCoverageChange(result.coverage);
      await refreshAfterOperation(service);
    } catch (error) {
      await recoverAfterFailure(error, `导入${label}失败`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleFullMarketSync = async () => {
    if (!service) {
      return;
    }
    await runFullMarketSync("sync");
  };

  const resetToRecentWindow = () => {
    const range = coverageFillDateRange(coverage);
    setDateRange({ ...range, touched: false });
    return range;
  };

  const runFullMarketSync = async (action: "fetch" | "sync", startMessage?: string, rangeStart?: string, rangeEnd?: string) => {
    if (!service || !active.current) {
      return;
    }
    const windowStart = rangeStart ?? startDate;
    const windowEnd = rangeEnd ?? endDate;
    setBusyAction(action);
    setMessage(startMessage ?? (action === "fetch" ? "正在补全全市场缺失数据" : "正在下载日线历史"));
    try {
      const result = await startFullMarketSync(service.base_url, windowStart, windowEnd);
      setSyncJob(result.job);
      if (isSyncRunning(result.job)) {
        setMessage(`${reusedPrefix(result.job)}${syncRunningMessage(result.job)}`);
      } else {
        setMessage(syncFinishedMessage(result.job));
        await refreshAfterOperation(service);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "全市场下载失败");
      void refreshLogs(service);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelSyncJob = async () => {
    if (!service || !syncJob || !isSyncRunning(syncJob)) {
      return;
    }
    // 用户主动停止：撤销「资金流结束后自动衔接日线」的意图，衔接不得再触发。
    pendingRangeRef.current = null;
    setCancelPending(true);
    setMessage("正在停止任务，已导入的数据会保留");
    try {
      const result = await cancelSyncJob(service.base_url, syncJob.job_id);
      setSyncJob(result.job);
      setMessage(isSyncRunning(result.job) ? syncRunningMessage(result.job) : syncFinishedMessage(result.job));
      if (!isSyncRunning(result.job)) {
        await refreshAfterOperation(service);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "停止任务失败");
      void refreshLogs(service);
    } finally {
      setCancelPending(false);
    }
  };

  return (
    <section className="surface data-center">
      <div className="section-title">
        <div>
          <span className="section-kicker">数据健康</span>
          <h2>数据中心</h2>
        </div>
        <button className="secondary-button" type="button" onClick={handleRefreshDetails} disabled={!service || busy}>
          {busyAction === "refresh" ? "正在刷新覆盖范围" : "刷新覆盖范围"}
        </button>
      </div>

      <div className="data-service-panel">
        <div className="service-summary">
          <strong>{service ? "本地服务已连接" : "本地服务未连接"}</strong>
          <span>{service ? `${service.base_url} / ${service.cache_dir}` : message}</span>
        </div>
        <div className="service-form">
          <label>
            股票代码
            <input
              value={symbolsInput}
              onChange={(event) => setSymbolsInput(event.target.value)}
              placeholder="留空默认补全市场"
            />
          </label>
          <label>
            开始日期
            <input
              type="date"
              value={startDate}
              onChange={(event) => setDateRange({ ...dateRange, startDate: event.target.value, touched: true })}
            />
          </label>
          <label>
            结束日期
            <input
              type="date"
              value={endDate}
              onChange={(event) => setDateRange({ ...dateRange, endDate: event.target.value, touched: true })}
            />
          </label>
        </div>
        <div className="fill-window-note">
          <p className="muted-code">
            补齐规则：所有补齐只作用于上方窗口内的缺口（默认窗口＝上次覆盖日 → 最近交易日，即只补近期），
            窗口外的历史旧缺口不会被重抓；股票代码留空＝全市场，填了＝只补这几只。
          </p>
          {dateRangeTouched ? (
            <button className="secondary-button compact" type="button" onClick={resetToRecentWindow}>
              恢复近期窗口
            </button>
          ) : null}
        </div>
        <div className="service-actions">
          <button
            className="primary-button"
            type="button"
            title="窗口自动取「上次覆盖日 → 最近交易日」：先补资金流，再补全市场日线+市值；填了股票代码则只补这几只"
            onClick={handleFillRecent}
            disabled={!service || busy}
          >
            {busyAction === "fetch-recent" ? "正在补齐近期缺口" : "补齐近期缺口"}
          </button>
          <button
            className="secondary-button"
            type="button"
            title="用上方开始/结束日期作为补齐窗口：先补资金流，再补全市场日线+市值；填了股票代码则只补这几只"
            onClick={handleFetch}
            disabled={!service || busy}
          >
            {busyAction === "fetch" ? "正在按窗口补齐" : "按窗口补齐"}
          </button>
          <button
            className="secondary-button"
            type="button"
            title="只补窗口内的资金流缺口，不动日线；窗口内没有资金流缺口时不启动任务"
            onClick={handleCapitalFlowBackfill}
            disabled={!service || busy}
          >
            {busyAction === "capital-flow" ? "正在补齐资金流" : "只补资金流"}
          </button>
          <button
            className="secondary-button"
            type="button"
            title="按窗口从数据源下载全市场日线+市值（不抓资金流）；首次建仓或深度补历史时用，把开始日期改早即可下载更久"
            onClick={handleFullMarketSync}
            disabled={!service || busy}
          >
            {busyAction === "sync" ? "正在下载日线历史" : "下载日线历史"}
          </button>
        </div>
        <p className={`operation-status ${busy ? "is-busy" : ""}`} role="status" aria-label="数据中心状态">
          {message}
        </p>
        {syncJob ? (
          <div className="sync-progress" role="status">
            <strong>已处理 {syncJob.processed_symbols ?? syncJob.completed_symbols}/{syncJob.total_symbols}</strong>
            <span>
              完成 {syncJob.completed_symbols}，跳过 {syncJob.skipped_symbols ?? 0}，失败 {syncJob.failed_symbols}
            </span>
            <span>
              接口返回 {syncJob.returned_rows ?? 0} 行，写入 {syncJob.imported_rows} 行
              {syncFilledText(syncJob)}
            </span>
            {syncJob.current_symbol ? <span>当前 {syncJob.current_symbol}</span> : null}
            {syncJob.last_error ? <span>最近失败: {syncJob.last_error}</span> : null}
            {recentSyncFailures.length > 0 ? (
              <div className="sync-failure-list" aria-label="最近失败原因">
                {recentSyncFailures.map((item) => (
                  <span key={item}>{item}</span>
                ))}
              </div>
            ) : null}
            <progress value={syncJob.processed_symbols ?? syncJob.completed_symbols + syncJob.failed_symbols} max={syncJob.total_symbols || 1} />
            {isSyncRunning(syncJob) ? (
              <button className="secondary-button" type="button" onClick={handleCancelSyncJob} disabled={stopping}>
                {stopping ? "正在停止" : "停止任务"}
              </button>
            ) : null}
          </div>
        ) : null}
        {logs.length > 0 ? (
          <div className="service-log-list" aria-label="本地服务日志">
            {logs.slice(0, 5).map((entry, index) => (
              <span key={`${entry.timestamp ?? index}-${entry.message}`} className={`service-log ${entry.level}`}>
                {entry.message}
              </span>
            ))}
          </div>
        ) : null}
        <details className="source-health-card import-card">
          <summary>导入数据（示例 / 本地 CSV）</summary>
          <div className="service-form import-form">
            <label>
              导入文件路径
              <input
                value={importPath}
                onChange={(event) => setImportPath(event.target.value)}
                placeholder="请输入 CSV 文件的完整路径"
              />
            </label>
          </div>
          <div className="service-actions">
            <button className="secondary-button" type="button" onClick={() => handleImport("sample")} disabled={!service || busy}>
              {busyAction === "sample" ? "正在导入示例数据" : "导入示例数据"}
            </button>
            <button className="secondary-button" type="button" onClick={() => handleImport("file")} disabled={!service || busy || !importPath.trim()}>
              {busyAction === "file" ? "正在导入本地文件" : "导入本地文件"}
            </button>
          </div>
        </details>
      </div>

      {coverage.length === 0 ? (
        <div className="empty-state">
          <strong>等待数据覆盖信息</strong>
          <span>如果本地缓存为空，先用「下载日线历史」按窗口建立全市场数据；之后每天用「补齐近期缺口」只补最近的缺口。</span>
        </div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>数据集</th>
                <th>股票数</th>
                <th>覆盖日期</th>
                <th>缺失行</th>
                <th>来源状态</th>
              </tr>
            </thead>
            <tbody>
              {coverage.map((item) => {
                const meta = datasetLabels[item.dataset] ?? { label: "扩展数据", source: "本地缓存" };
                return (
                  <tr key={item.dataset}>
                    <td>
                      <strong>{meta.label}</strong>
                      <small className="muted-code">本地历史缓存</small>
                    </td>
                    <td>{item.symbols}</td>
                    <td>{item.start_date ?? "-"} 至 {item.end_date ?? "-"}</td>
                    <td>
                      <span>{item.missing_rows}</span>
                      {item.suspension_rows > 0 ? (
                        <small className="coverage-progress-note">停牌类缺行 {item.suspension_rows}（不可补）</small>
                      ) : null}
                      {syncJob && item.dataset === (syncJob.mode === "capital_flow_backfill" ? "capital_flow" : "daily_bars") && syncProgressNote ? (
                        <small className="coverage-progress-note">{syncProgressNote}</small>
                      ) : null}
                    </td>
                    <td>
                      <span className={item.missing_rows === 0 ? "health-pill good" : "health-pill warn"}>
                        {item.missing_rows === 0 ? "数据已就绪" : "建议补齐"}
                      </span>
                      <small>{meta.source}</small>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="coverage-details">
        {items.map((item) => {
          const badge = lifecycleBadge(item, startDate);
          return (
            <article key={item.symbol} className="coverage-item">
              <strong>
                {item.symbol}
                {badge ? <span className={`health-pill ${badge.tone}`}>{badge.label}</span> : null}
              </strong>
              <span>{item.start_date ?? "-"} 至 {item.end_date ?? "-"}，{item.rows} 行</span>
              <span>缺失交易日: {formatList(item.missing_trade_dates)}</span>
              <span>缺失资金流: {formatList(item.missing_capital_flow_dates)}</span>
              <span>缺失市值: {formatList(item.missing_market_cap_dates)}</span>
            </article>
          );
        })}
      </div>

      <details className="source-health-card">
        <summary>数据源健康监控</summary>
        {diagnostics ? (
          <div className="source-health-list" aria-label="数据源健康状态">
            {diagnostics.sources.map((source) => (
              <div className={`source-health-row ${source.ok ? "ok" : "bad"}`} key={source.source}>
                <strong>{sourceHealthLabel(source)}</strong>
                <span className={`health-pill ${source.ok ? "good" : "warn"}`}>
                  {source.ok ? "可用" : "不可用"}
                </span>
                <small>{formatSecondsSinceSuccess(source.seconds_since_success)}</small>
                {source.diagnostics.length > 0 ? (
                  <ul>
                    {source.diagnostics.slice(0, 3).map((message) => (
                      <li key={message}>{message}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <p className="muted-code">尚未获取数据源健康状态，连接本地服务后自动加载。</p>
        )}
        {service ? (
          <button className="secondary-button compact" type="button" onClick={() => void refreshDiagnostics(service)}>
            刷新数据源健康
          </button>
        ) : null}
      </details>

      <details className="source-health-card" aria-label="缺失数据监控">
        <summary>
          缺失数据监控
          {dataGaps?.profile?.daily_bars
            ? `（停更 ${dataGaps.profile.daily_bars.symbols_stale} 只）`
            : ""}
        </summary>
        {dataGaps?.warehouse_health && !dataGaps.warehouse_health.healthy ? (
          <div className="data-gap-section corrupt-partitions" role="alert">
            <strong>检测到损坏分区（先修损坏，再补数据——补齐无法修复损坏）</strong>
            <ul>
              {Object.entries(dataGaps.warehouse_health.corrupt_partitions).map(([partition, error]) => (
                <li key={partition}>
                  <span className="muted-code">{partition}</span>：{error}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {dataGaps?.profile?.available ? (
          <div className="data-gap-panel">
            <p className="muted-code">
              统计窗口 {dataGaps.profile.window?.start_date} ~ {dataGaps.profile.window?.end_date}
              （{dataGaps.profile.window?.partitions?.join("、")} 分区）
            </p>
            <div className="data-gap-section">
              <strong>
                日线停更：{dataGaps.profile.daily_bars?.symbols_current} 只最新 / {dataGaps.profile.daily_bars?.symbols_stale} 只停更
              </strong>
              <ul>
                {(dataGaps.profile.daily_bars?.stale_distribution ?? []).slice(0, 6).map((entry) => (
                  <li key={entry.last_date}>
                    {entry.symbols} 只股票的数据停在 {entry.last_date}
                  </li>
                ))}
              </ul>
            </div>
            {(dataGaps.profile.daily_bars?.thin_days?.length ?? 0) > 0 ? (
              <div className="data-gap-section">
                <strong>疑似写入失败日</strong>
                <ul>
                  {(dataGaps.profile.daily_bars?.thin_days ?? []).slice(0, 6).map((entry) => (
                    <li key={entry.trade_date}>
                      {entry.trade_date} 仅有 {entry.rows} 行
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="data-gap-section">
              <strong>市值/资金流停更</strong>
              <ul>
                {(dataGaps.profile.market_cap?.stale_distribution ?? []).slice(0, 3).map((entry) => (
                  <li key={`cap-${entry.last_date}`}>
                    市值 {entry.symbols} 只停在 {entry.last_date}
                  </li>
                ))}
                {(dataGaps.profile.capital_flow?.stale_distribution ?? []).slice(0, 3).map((entry) => (
                  <li key={`flow-${entry.last_date}`}>
                    资金流 {entry.symbols} 只停在 {entry.last_date}
                  </li>
                ))}
                {((dataGaps.profile.market_cap?.stale_distribution?.length ?? 0) +
                  (dataGaps.profile.capital_flow?.stale_distribution?.length ?? 0)) === 0 ? (
                  <li>市值与资金流均更新到最新</li>
                ) : null}
              </ul>
            </div>
            <small className="muted-code">该明细同时提供给 AI 助手（data_health_report 工具）。</small>
          </div>
        ) : (
          <p className="muted-code">
            {isLoadingDataGaps ? "正在扫描数据仓缺口…" : dataGaps?.profile?.reason ?? "尚未获取缺口画像，连接本地服务后自动加载。"}
          </p>
        )}
        {service ? (
          <div className="data-gap-section">
            <button className="secondary-button" type="button" aria-label="AI 诊断缺失" onClick={handleDiagnoseCoverage} disabled={!service || isDiagnosing}>
              {isDiagnosing ? "AI 诊断中…" : "AI 诊断缺失"}
            </button>
            {diagnosisError ? (
              <div className="condition-validation bad" role="alert">
                {diagnosisError}
              </div>
            ) : null}
            {aiCoverageDiagnosis ? (
              <p className="ai-oneshot-line" aria-label="AI 覆盖诊断">
                {aiCoverageDiagnosis}
              </p>
            ) : null}
          </div>
        ) : null}
        {service ? (
          <button
            className="secondary-button compact"
            type="button"
            disabled={isLoadingDataGaps}
            onClick={() => void refreshDataGaps(service)}
          >
            {isLoadingDataGaps ? "扫描中…" : "刷新缺口画像"}
          </button>
        ) : null}
      </details>
    </section>
  );
}
