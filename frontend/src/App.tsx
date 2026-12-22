import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Activity, Database, Flame, Gauge, ShieldAlert, Sparkles } from "lucide-react";
import { AiAssistantPanel } from "./components/AiAssistantPanel";
import { aiParseConditions, loadAiStatus } from "./aiApi";
import { isTauriRuntime } from "./tauriRuntime";
import { useAiEventStream } from "./hooks/useAiEventStream";
import { useMarketModules } from "./hooks/useMarketModules";
import type { AiConditionParseResult, AiInsight, AiStatus as AiStatusView, AiTask } from "./aiTypes";
import "./ai-panel.css";
import { useMarketPolling } from "./hooks/useMarketPolling";
import {
  BackendError,
  STREAM_INCOMPLETE_CODE,
  runBacktestStreamWithDataService,
  runConfiguredBacktest,
  validateConditionExpression,
  validateStockSymbols
} from "./api";
import { ClsFinancePanel } from "./components/ClsFinancePanel";
import { DataCenter } from "./components/DataCenter";
import { MarketDashboard } from "./components/MarketDashboard";
import { NewsPanel } from "./components/NewsPanel";
import { NewsSummaryPanel } from "./components/NewsSummaryPanel";
import { RiskAlertsModal } from "./components/RiskAlertsModal";
import {
  cloneStrategyConfig,
  createSavedStrategyPreset,
  hasSavableRules,
  strategySignature
} from "./savedStrategies";
import { useSavedStrategyStore } from "./useSavedStrategyStore";
import { StrategyWorkbench, symbolValidationMessage } from "./components/StrategyWorkbench";
import { tradeIdentity, TradesTable } from "./components/TradesTable";
import { TonghuashunBriefingPanel } from "./components/TonghuashunBriefingPanel";
import { UpdatePanel } from "./components/UpdatePanel";
import { initialMarketRefreshMeta } from "./marketRefresh";
import { defaultSettings, defaultStrategy } from "./strategyDefaults";
import { formatLocalDate, recentAShareTradingDateRangeEnding } from "./tradingCalendar";
import type {
  BacktestResult,
  BacktestSettingsConfig,
  DataServiceStatus,
  DatasetCoverage,
  ConditionValidationResult,
  MarketRefreshMeta,
  RealtimeMarketSnapshot,
  SavedStrategyPreset,
  StockSymbolValidationResult,
  StrategyConfig
} from "./types";

type PendingStrategySave = {
  strategy: StrategyConfig;
  name: string;
} | null;

const ResultsOverview = lazy(() => import("./components/ResultsOverview").then((module) => ({
  default: module.ResultsOverview
})));

function latestDailyCoverage(coverage: DatasetCoverage[]): DatasetCoverage | undefined {
  return coverage.find((item) => item.dataset === "daily_bars");
}

function formatPercent(value: number | null | undefined): string {
  return value == null ? "--" : `${(value * 100).toFixed(2)}%`;
}

function formatCompact(value: number): string {
  return new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

function formatMarketDegree(value: number | null | undefined): string {
  return value == null ? "--" : value.toFixed(1);
}

function marketDegreeCardClass(value: number | null | undefined): string {
  if (value == null) {
    return "";
  }
  if (value >= 5) {
    return "market-degree-card-high";
  }
  if (value < 4) {
    return "market-degree-card-low";
  }
  return "market-degree-card-neutral";
}

function marketDegreeTextClass(value: number | null | undefined): "up-text" | "down-text" | "flat-text" | undefined {
  if (value == null) {
    return undefined;
  }
  if (value >= 5) {
    return "up-text";
  }
  if (value < 4) {
    return "down-text";
  }
  return "flat-text";
}

function sameCoverage(a: DatasetCoverage[], b: DatasetCoverage[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  // 覆盖表是若干项的小数组：逐项比较关键字段比 JSON.stringify 便宜，也避免
  // 键顺序造成的假差异。
  return a.every((item, index) => {
    const other = b[index];
    return (
      item.dataset === other.dataset &&
      item.symbols === other.symbols &&
      item.start_date === other.start_date &&
      item.end_date === other.end_date &&
      item.missing_rows === other.missing_rows &&
      item.suspension_rows === other.suspension_rows
    );
  });
}

function translateError(error: unknown): string {
  // 稳定码优先于文案：stream_incomplete 的病因是"连接提前结束"，落到下面的
  // 兜底会变成"请检查数据中心覆盖范围和策略参数"，指向完全错误的方向。
  if (error instanceof BackendError && error.code === STREAM_INCOMPLETE_CODE) {
    return `${error.message}已算出的交易记录已保留，可稍后重试；若反复出现请检查本地服务是否仍在运行。`;
  }
  if (error instanceof BackendError && error.code === "no_local_data") {
    return "未找到已缓存的日线行情，请先确认 a-stock-data 数据包已导入到本地缓存。";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("No cached daily bars found")) {
    return "未找到已缓存的日线行情，请先确认 a-stock-data 数据包已导入到本地缓存。";
  }
  if (message.includes("Selected strategy requires capital-flow data")) {
    return "当前策略需要资金流向数据，请检查数据中心的资金流向覆盖情况。";
  }
  if (message.includes("Required column is missing")) {
    return "历史数据字段不完整，请在数据中心补齐所选策略需要的行情、资金或市值字段。";
  }
  if (message.includes("unknown condition_id")) {
    return "策略条件暂不支持，请从条件库中选择已注册的 A 股条件。";
  }
  if (
    message.includes("must be") ||
    message.includes("condition group") ||
    message.includes("strategy must") ||
    message.includes("end_date")
  ) {
    return "回测参数不合法，请检查日期、资金、持仓、费用和止盈止损设置。";
  }
  return "回测运行失败，请检查数据中心覆盖范围和策略参数。";
}

function validateBacktestSettings(settings: BacktestSettingsConfig, draftErrors: string[]): string[] {
  const errors = [...draftErrors];
  if (!settings.start_date) {
    errors.push("开始日期不能为空。");
  }
  if (!settings.end_date) {
    errors.push("结束日期不能为空。");
  }
  if (settings.start_date && settings.end_date && settings.start_date > settings.end_date) {
    errors.push("开始日期不能晚于结束日期。");
  }
  if (!Number.isFinite(settings.initial_cash) || settings.initial_cash <= 0) {
    errors.push("初始资金必须大于0。");
  }
  if (!Number.isFinite(settings.position_size_pct) || settings.position_size_pct <= 0 || settings.position_size_pct > 1) {
    errors.push("个股仓位上限必须大于0且不能超过100%。");
  }
  if (!Number.isInteger(settings.fixed_holding_days) || settings.fixed_holding_days < 1) {
    errors.push("固定持仓天数必须至少为1天。");
  }
  if (!Number.isInteger(settings.max_positions) || settings.max_positions < 1) {
    errors.push("最大持仓数必须至少为1。");
  }
  if (!Number.isInteger(settings.max_daily_buys) || settings.max_daily_buys < 1) {
    errors.push("每日最多买入必须至少为1。");
  }
  if (settings.take_profit_pct != null && (!Number.isFinite(settings.take_profit_pct) || settings.take_profit_pct <= 0)) {
    errors.push("止盈比例必须为正数。");
  }
  if (settings.stop_loss_pct != null && (!Number.isFinite(settings.stop_loss_pct) || settings.stop_loss_pct >= 0)) {
    errors.push("止损比例必须为负数。");
  }
  if (!Number.isFinite(settings.slippage_rate) || settings.slippage_rate < 0) {
    errors.push("滑点比例不能小于0。");
  }
  if (!Number.isFinite(settings.fee_rate) || settings.fee_rate < 0) {
    errors.push("手续费率不能小于0。");
  }
  if (!Number.isFinite(settings.stamp_tax_rate) || settings.stamp_tax_rate < 0) {
    errors.push("印花税率不能小于0。");
  }
  if (!Number.isInteger(settings.min_listing_days) || settings.min_listing_days < 0) {
    errors.push("最少上市天数不能小于0。");
  }
  if (settings.stock_pool === "custom" && settings.custom_symbols.length === 0) {
    errors.push("股票池为自选代码时，至少需要填写一个股票代码。");
  }
  return [...new Set(errors)];
}

type BacktestTrade = BacktestResult["trades"][number];

function mergeBacktestTrades(current: BacktestTrade[], incoming: BacktestTrade[]): BacktestTrade[] {
  // 同一批内可能先开仓再平仓。按交易身份保留最后一次更新，新批次仍排在前面。
  const updates = new Map(incoming.map((trade) => [tradeIdentity(trade), trade]));
  return [...updates.values(), ...current.filter((trade) => !updates.has(tradeIdentity(trade)))];
}

// 流式 trade 的合帧间隔：后端是逐行 flush 的 NDJSON，每读一批就 setState 一次
// 会把 App 整棵树连同工作台表单、覆盖表与交易表一起重渲染（数千行回测就是
// 数千次全树渲染）。按节奏批量 flush 后降到每秒几次，视觉上仍然实时。
const TRADE_FLUSH_INTERVAL_MS = 120;

export function App() {
  const [coverage, setCoverage] = useState<DatasetCoverage[]>([]);
  // 报告使用触发该次回测的参数，编辑器后续改动和覆盖日期刷新不能改写已完成的回测。
  const [completedRun, setCompletedRun] = useState<{
    result: BacktestResult;
    strategy: StrategyConfig;
    settings: BacktestSettingsConfig;
  } | null>(null);
  const result = completedRun?.result ?? null;
  const [visibleTrades, setVisibleTrades] = useState<BacktestResult["trades"]>([]);
  const [strategy, setStrategy] = useState<StrategyConfig>(defaultStrategy);
  const [settings, setSettings] = useState<BacktestSettingsConfig>(defaultSettings);
  const [error, setError] = useState<string | null>(null);
  const [dataService, setDataService] = useState<DataServiceStatus | null>(null);
  const [isRunningBacktest, setIsRunningBacktest] = useState(false);
  const [runPhases, setRunPhases] = useState<string[]>([]);
  const [runProgressMessage, setRunProgressMessage] = useState<string | null>(null);
  const [marketSnapshot, setMarketSnapshot] = useState<RealtimeMarketSnapshot | null>(null);
  const [marketRefreshMeta, setMarketRefreshMeta] = useState<MarketRefreshMeta>(() => initialMarketRefreshMeta());
  const [isLoadingMarket, setIsLoadingMarket] = useState(false);
  const [riskModalOpen, setRiskModalOpen] = useState(false);
  // Persistence lifecycle (loading/ready/failed), single initial load, serialized
  // mutations and out-of-order-load protection are all owned by the store.
  const {
    store: savedStrategyStore,
    strategies: savedStrategies,
    status: strategyLoadStatus,
    isMutating: isMutatingStrategies,
    error: strategyLoadError
  } = useSavedStrategyStore();
  // 流式 trade 的缓冲：只在合帧时刻写进 state，避免每条 trade 一次全树渲染。
  const pendingTradesRef = useRef<BacktestTrade[]>([]);
  const tradeFlushTimerRef = useRef<number | null>(null);
  const symbolCheckId = useRef(0);
  const [stockSymbolValidation, setStockSymbolValidation] = useState<StockSymbolValidationResult | null>(null);
  const [isValidatingStockSymbols, setIsValidatingStockSymbols] = useState(false);
  const [settingsDraftErrors, setSettingsDraftErrors] = useState<string[]>([]);
  const [strategySaveMessage, setStrategySaveMessage] = useState<string | null>(null);
  const [pendingStrategySave, setPendingStrategySave] = useState<PendingStrategySave>(null);
  const [settingsDateTouched, setSettingsDateTouched] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiTask, setAiTask] = useState<AiTask | null>(null);
  const [aiInsights, setAiInsights] = useState<AiInsight[]>([]);
  const [aiUnseenInsights, setAiUnseenInsights] = useState(0);
  const [aiStatus, setAiStatus] = useState<AiStatusView | null>(null);

  useEffect(() => {
    if (!dataService) {
      setAiStatus(null);
      return;
    }
    let cancelled = false;
    loadAiStatus(dataService.base_url)
      .then((status) => {
        if (!cancelled) {
          setAiStatus(status);
        }
      })
      .catch(() => {
        // AI 状态读取失败时按未配置处理，只影响 AI 点评入口的可用性。
        if (!cancelled) {
          setAiStatus(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [dataService]);

  // 卸载时收掉 trade 合帧定时器：它持有 setState 引用，泄漏会在卸载后继续渲染。
  useEffect(
    () => () => {
      if (tradeFlushTimerRef.current !== null) {
        window.clearTimeout(tradeFlushTimerRef.current);
        tradeFlushTimerRef.current = null;
      }
    },
    []
  );

  const handleParseConditions = useCallback(
    async (text: string): Promise<AiConditionParseResult> => {
      if (!dataService) {
        throw new Error("本地数据服务未连接，暂时无法使用 AI 条件解析。");
      }
      return aiParseConditions(dataService.base_url, text);
    },
    [dataService]
  );

  useEffect(() => {
    if (strategyLoadStatus === "failed" && strategyLoadError) {
      setStrategySaveMessage(`加载已保存策略失败，仅显示内置策略：${strategyLoadError}`);
    }
  }, [strategyLoadStatus, strategyLoadError]);

  const queueStrategySavePrompt = (currentStrategy: StrategyConfig) => {
    const hasCustomEntryRule = currentStrategy.entry_groups.some((group) =>
      group.conditions.some((condition) => Boolean(condition.expression?.trim()))
    );
    const hasCustomExitRule = currentStrategy.exit_rules.some((condition) => Boolean(condition.expression?.trim()));
    if (
      !hasSavableRules(currentStrategy) ||
      !hasCustomEntryRule ||
      !hasCustomExitRule ||
      strategySignature(currentStrategy) === strategySignature(defaultStrategy)
    ) {
      setPendingStrategySave(null);
      return;
    }
    const existing = savedStrategies.find((item) => strategySignature(item.strategy) === strategySignature(currentStrategy));
    if (existing) {
      setPendingStrategySave(null);
      setStrategySaveMessage(`当前策略已保存在“${existing.name}”中。`);
      return;
    }
    const nextPreset = createSavedStrategyPreset(currentStrategy, savedStrategies);
    setPendingStrategySave({
      strategy: cloneStrategyConfig(currentStrategy),
      name: nextPreset.name
    });
    setStrategySaveMessage("回测完成，可将当前入场与离场规则保存到策略配置。");
  };

  const confirmPendingStrategySave = async () => {
    if (!pendingStrategySave || isMutatingStrategies) {
      return;
    }
    // The store waits for the single initial load, refuses to persist unless the
    // load succeeded, and serializes this against any other save/delete.
    const result = await savedStrategyStore.save(pendingStrategySave.strategy);
    if (result.ok) {
      setStrategySaveMessage(`已保存策略：${result.savedName ?? pendingStrategySave.name}`);
      setPendingStrategySave(null);
    } else {
      setStrategySaveMessage(result.error ? `策略保存失败：${result.error}` : "策略保存失败。");
    }
  };

  const dismissPendingStrategySave = () => {
    setPendingStrategySave(null);
    setStrategySaveMessage("本次未保存策略，你可以继续调整后再次运行。");
  };

  // 覆盖数据每 1.2 秒会被后台刷新推一次，内容常常完全相同。不做相等跳过的话
  // 引用一变就会重启依赖 coverage 的 effect（DataCenter 的轮询倒计时被清零、
  // 推荐策略被立刻重打一次），覆盖刷新期间等于每 1.2 秒多一次全量请求。
  const handleCoverageChange = useCallback((nextCoverage: DatasetCoverage[]) => {
    setCoverage((current) => (sameCoverage(current, nextCoverage) ? current : nextCoverage));
  }, []);

  const handleSettingsChange = (next: BacktestSettingsConfig) => {
    if (next.start_date !== settings.start_date || next.end_date !== settings.end_date) {
      setSettingsDateTouched(true);
    }
    if (next.stock_pool !== settings.stock_pool || next.custom_symbols !== settings.custom_symbols) {
      symbolCheckId.current += 1;
      setStockSymbolValidation(null);
      setIsValidatingStockSymbols(false);
    }
    setSettings(next);
  };

  useEffect(() => {
    if (settingsDateTouched) {
      return;
    }
    const daily = latestDailyCoverage(coverage);
    if (!daily?.end_date) {
      return;
    }
    const today = formatLocalDate(new Date());
    const effectiveEndDate = daily.end_date < today ? daily.end_date : today;
    const range = recentAShareTradingDateRangeEnding(effectiveEndDate);
    setSettings((current) => {
      if (current.start_date === range.startDate && current.end_date === range.endDate) {
        return current;
      }
      return {
        ...current,
        start_date: range.startDate,
        end_date: range.endDate
      };
    });
  }, [coverage, settingsDateTouched]);

  const flushPendingTrades = useCallback(() => {
    if (tradeFlushTimerRef.current !== null) {
      window.clearTimeout(tradeFlushTimerRef.current);
      tradeFlushTimerRef.current = null;
    }
    const buffered = pendingTradesRef.current;
    if (buffered.length === 0) {
      return;
    }
    pendingTradesRef.current = [];
    setVisibleTrades((current) => mergeBacktestTrades(current, buffered));
  }, []);

  // 一条 trade 先入缓冲，到点才 flush：把"每批一次 setState"压成每秒几次。
  const bufferTrade = useCallback(
    (trade: BacktestTrade) => {
      pendingTradesRef.current.push(trade);
      if (tradeFlushTimerRef.current !== null) {
        return;
      }
      tradeFlushTimerRef.current = window.setTimeout(flushPendingTrades, TRADE_FLUSH_INTERVAL_MS);
    },
    [flushPendingTrades]
  );

  const runBacktest = async () => {
    const validationErrors = validateBacktestSettings(settings, settingsDraftErrors);
    if (validationErrors.length > 0) {
      setError(validationErrors.join(" "));
      setRunProgressMessage(null);
      setRunPhases([]);
      return;
    }
    setIsRunningBacktest(true);
    setError(null);
    setRunPhases(["校验参数"]);
    setRunProgressMessage("正在校验回测参数。");
    try {
      let runSettings = settings;
      if (settings.stock_pool === "custom") {
        const validation = await validateCustomStockSymbols(settings.custom_symbols);
        if (!validation.ok) {
          setError(symbolValidationMessage(validation));
          setRunProgressMessage(null);
          setRunPhases([]);
          return;
        }
        runSettings = { ...settings, custom_symbols: validation.normalized_symbols };
      }
      setCompletedRun(null);
      setVisibleTrades([]);
      setRunProgressMessage("正在准备历史数据与策略条件。");
      // 流式阶段由服务报告。预览和非流式回测也只在 Promise 完成时合并一次最终结果。
      const nextResult = dataService
        ? await runBacktestStreamWithDataService(dataService.base_url, strategy, runSettings, {
            onPhase: (phase) =>
              setRunPhases((current) => (current.includes(phase) ? current : [...current, phase])),
            onProgress: (event) => setRunProgressMessage(event.message),
            onTrade: bufferTrade
          })
        : await runConfiguredBacktest(strategy, runSettings);
      flushPendingTrades();
      setCompletedRun({ result: nextResult, strategy, settings: runSettings });
      setVisibleTrades((current) => mergeBacktestTrades(current, nextResult.trades));
      setRunProgressMessage("回测完成，已生成收益曲线和交易明细。");
      queueStrategySavePrompt(strategy);
    } catch (caught) {
      // 中断时也要显示最后一批已收到的交易。
      flushPendingTrades();
      setError(translateError(caught));
      setRunProgressMessage(null);
      setRunPhases([]);
    } finally {
      setIsRunningBacktest(false);
    }
  };

  useMarketPolling({
    dataService,
    marketSnapshot,
    setIsLoadingMarket,
    setMarketSnapshot,
    setMarketRefreshMeta
  });

  const {
    marketCommentary,
    marketNews,
    aiDigest,
    isLoadingNews,
    clsFinance,
    isLoadingClsFinance,
    newsSummary,
    isLoadingNewsSummary,
    fupanBriefing,
    zaopanBriefing,
    riskAlerts,
    isLoadingRiskAlerts,
    recommendedStrategies,
    refreshNews,
    refreshAiDigest,
    refreshRiskAlerts
  } = useMarketModules(dataService, coverage);

  useAiEventStream({
    baseUrl: dataService?.base_url ?? null,
    enabled: Boolean(dataService),
    onInsight: (insight) => {
      setAiInsights((current) => [insight, ...current.filter((item) => item.id !== insight.id)].slice(0, 20));
      setAiUnseenInsights((count) => count + 1);
    },
    onDataFresh: (module) => {
      // 推拉结合：后端提示有新数据时立即刷新对应模块，而不是死等轮询周期。
      if (module === "news") {
        refreshNews();
      } else if (module === "risk") {
        refreshRiskAlerts();
      } else if (module === "ai_news") {
        refreshAiDigest();
      }
    }
  });

  const validateConditionText = async (text: string, mode: "entry" | "exit" = "entry"): Promise<ConditionValidationResult> => {
    if (!dataService) {
      return {
        ok: false,
        normalized_text: text.trim(),
        condition: null,
        errors: [{ code: "service_unavailable", message: "本地数据服务未连接，暂时无法校验条件。" }],
        examples: mode === "exit" ? ["收盘价跌破3日均线", "跌破20日低点"] : ["收盘价站上20日均线", "量比2日介于1.2到2.5"]
      };
    }
    return validateConditionExpression(dataService.base_url, text, mode);
  };

  const validateCustomStockSymbols = async (symbols: string[]): Promise<StockSymbolValidationResult> => {
    const id = ++symbolCheckId.current;
    const unavailable: StockSymbolValidationResult = {
      ok: false,
      valid_symbols: [],
      invalid_symbols: [],
      normalized_symbols: [],
      source: dataService ? "request-failed" : "service-unavailable"
    };
    setIsValidatingStockSymbols(true);
    const response = dataService
      ? await validateStockSymbols(dataService.base_url, symbols).catch(() => unavailable)
      : unavailable;
    // 空代码（如仅输入市场前缀）可能在服务端规范化时被过滤，不能静默缩小股票池。
    const validation = response.ok && response.normalized_symbols.length !== symbols.length
      ? { ...response, ok: false, source: "incomplete" }
      : response;
    if (id === symbolCheckId.current) {
      setStockSymbolValidation(validation);
      setIsValidatingStockSymbols(false);
    }
    return validation;
  };

  const coverageSymbols = coverage.reduce((sum, item) => sum + item.symbols, 0);
  const liveHeatRatio = marketSnapshot?.breadth && marketSnapshot.breadth.total > 0
    ? marketSnapshot.breadth.up / marketSnapshot.breadth.total
    : null;
  const marketDegreeSource = clsFinance?.emotion?.market_degree_source;
  const hasTonghuashunMarketDegree = marketDegreeSource === "ths-market-summary";
  const marketDegree = hasTonghuashunMarketDegree ? clsFinance?.emotion?.market_degree : null;
  const marketDegreeLabel = hasTonghuashunMarketDegree
    ? clsFinance?.emotion?.market_degree_label ?? "同花顺大盘评级"
    : "同花顺大盘评级";
  const marketDegreeNote = marketDegree == null
    ? isLoadingClsFinance ? "正在读取同花顺大盘评分" : "同花顺评分暂不可用"
    : marketDegreeLabel;
  const issueCount = result?.preflight_issues.length ?? 0;
  const riskAlertCount = riskAlerts?.items.length ?? 0;
  const closedTrades = result?.metrics.trade_count ?? 0;
  const poolLabel = {
    all: "全A",
    main_board: "沪深主板",
    gem: "创业板",
    star: "科创板",
    beijing: "北交所",
    custom: settings.custom_symbols.length > 0 ? `自选 ${settings.custom_symbols.length} 只` : "自选代码"
  }[settings.stock_pool];
  const marketBreadthLabel = marketSnapshot?.breadth
    ? marketSnapshot.status === "live"
      ? `今日实时红盘 ${marketSnapshot.breadth.up} / 全市场 ${marketSnapshot.breadth.total}`
      : `本地最近交易日/非实时 红盘 ${marketSnapshot.breadth.up} / 样本 ${marketSnapshot.breadth.total}`
    : `${poolLabel} / 等待实时行情`;

  const applySavedStrategy = (preset: SavedStrategyPreset) => {
    setStrategy(cloneStrategyConfig(preset.strategy));
    setStrategySaveMessage(`已套用已保存策略：${preset.name}`);
  };

  const deleteSavedStrategy = async (presetId: string) => {
    if (isMutatingStrategies) {
      return;
    }
    // The store waits for the single initial load, refuses to persist unless the
    // load succeeded, and serializes this against any other save/delete.
    const result = await savedStrategyStore.remove(presetId);
    if (result.ok) {
      setStrategySaveMessage(result.removedName ? `已删除已保存策略：${result.removedName}` : "已删除已保存策略。");
    } else {
      setStrategySaveMessage(result.error ?? "删除策略失败。");
    }
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="topbar-copy">
          <span className="eyebrow">A股历史回测</span>
          <h1>A股策略回测工作台</h1>
          <p>基于本地 a-stock-data 历史数据，调参、回滚、查看策略预期收益。</p>
        </div>
        <div className="topbar-actions" aria-label="运行状态">
          <UpdatePanel />
          <span className="status-pill"><Activity size={16} aria-hidden="true" /> 保守日线撮合</span>
          <span className="status-pill"><Database size={16} aria-hidden="true" /> 本地缓存</span>
        </div>
      </header>
      {import.meta.env.DEV && !isTauriRuntime() ? (
        <div className="preview-banner" role="status">
          浏览器预览使用演示数据。请在桌面端查看真实行情、补齐数据和运行回测。
        </div>
      ) : null}
      <div className="market-news-layout">
        <MarketDashboard snapshot={marketSnapshot} commentary={marketCommentary} isLoading={isLoadingMarket} refreshMeta={marketRefreshMeta} />
        <NewsPanel
          news={marketNews}
          aiDigest={aiDigest}
          isLoading={isLoadingNews}
          onRefresh={() => {
            refreshNews();
            refreshAiDigest();
          }}
        />
      </div>
      <div className="market-insight-layout">
        <ClsFinancePanel finance={clsFinance} isLoading={isLoadingClsFinance} />
        <NewsSummaryPanel summary={newsSummary} isLoading={isLoadingNewsSummary} />
      </div>
      <TonghuashunBriefingPanel fupan={fupanBriefing} zaopan={zaopanBriefing} />
      <section className="summary-band" aria-label="工作台概览">
        <article className="summary-card heat-card">
          <div>
            <span>市场热度</span>
            <strong>{formatPercent(liveHeatRatio)}</strong>
          </div>
          <Flame size={24} aria-hidden="true" />
          <small>{marketBreadthLabel}</small>
        </article>
        <article className={`summary-card market-degree-card ${marketDegreeCardClass(marketDegree)}`.trim()}>
          <div>
            <span>大盘评分</span>
            <strong className={marketDegreeTextClass(marketDegree)}>{formatMarketDegree(marketDegree)}</strong>
          </div>
          <Gauge size={24} aria-hidden="true" />
          <small>{marketDegreeNote}</small>
        </article>
        <article className="summary-card">
          <div>
            <span>收益表现</span>
            <strong>{formatPercent(result?.metrics.total_return_pct)}</strong>
          </div>
          <Activity size={24} aria-hidden="true" />
          <small>最大回撤 {formatPercent(result?.metrics.max_drawdown_pct)} / {closedTrades} 笔交易</small>
        </article>
        <button
          className="summary-card summary-card-button"
          type="button"
          aria-label={`查看全市场风险提示，当前 ${riskAlertCount > 0 ? riskAlertCount : issueCount} 项`}
          onClick={() => setRiskModalOpen(true)}
        >
          <div>
            <span>风险提示</span>
            <strong>{riskAlertCount > 0 ? `${riskAlertCount}项` : issueCount === 0 ? "0项" : `${issueCount}项`}</strong>
          </div>
          <ShieldAlert size={24} aria-hidden="true" />
          <small>{riskAlertCount > 0 ? "全市场 ST / 退市风险清单" : `当前覆盖股票数 ${formatCompact(coverageSymbols)}`}</small>
        </button>
      </section>
      <div className="workspace">
        <StrategyWorkbench
          coverage={coverage}
          settings={settings}
          strategy={strategy}
          onSettingsChange={handleSettingsChange}
          onStrategyChange={setStrategy}
          disabled={isRunningBacktest}
          recommendedStrategies={recommendedStrategies}
          savedStrategies={savedStrategies}
          isMutatingStrategies={isMutatingStrategies}
          strategySaveMessage={strategySaveMessage}
          pendingStrategySaveName={pendingStrategySave?.name ?? null}
          validateConditionText={validateConditionText}
          onApplySavedStrategy={applySavedStrategy}
          onDeleteSavedStrategy={deleteSavedStrategy}
          onConfirmPendingStrategySave={confirmPendingStrategySave}
          onDismissPendingStrategySave={dismissPendingStrategySave}
          onSettingsDraftErrorsChange={setSettingsDraftErrors}
          stockSymbolValidation={stockSymbolValidation}
          isValidatingStockSymbols={isValidatingStockSymbols}
          onValidateStockSymbols={validateCustomStockSymbols}
          aiReady={Boolean(aiStatus?.configured)}
          onParseConditions={handleParseConditions}
          optimizeBaseUrl={dataService?.base_url ?? null}
        />
        {error ? <div className="error-banner" role="alert">{error}</div> : null}
        <div className="results-trades-grid">
          <Suspense fallback={(
            <section className="surface results-surface" aria-busy="true">
              <h2>收益概览</h2>
            </section>
          )}>
            <ResultsOverview
              result={result}
              isRunning={isRunningBacktest}
              phases={runPhases}
              progressMessage={runProgressMessage}
              onRun={runBacktest}
              riskAlertCount={riskAlertCount}
              onOpenRiskAlerts={() => setRiskModalOpen(true)}
              aiBaseUrl={aiStatus?.configured ? dataService?.base_url ?? null : null}
              strategy={completedRun?.strategy}
              settings={completedRun?.settings}
              onAskAi={(task) => {
                setAiTask(task);
                setAiOpen(true);
                setAiUnseenInsights(0);
              }}
            />
          </Suspense>
          <TradesTable trades={visibleTrades} />
        </div>
        <DataCenter
          cacheDir=".astock-cache"
          coverage={coverage}
          onCoverageChange={handleCoverageChange}
          onServiceReady={setDataService}
        />
      </div>
      <RiskAlertsModal
        open={riskModalOpen}
        alerts={riskAlerts}
        isLoading={isLoadingRiskAlerts}
        onClose={() => setRiskModalOpen(false)}
        onRefresh={refreshRiskAlerts}
        aiBaseUrl={aiStatus?.configured ? dataService?.base_url ?? null : null}
      />
      <AiAssistantPanel
        open={aiOpen}
        baseUrl={dataService?.base_url ?? null}
        insights={aiInsights}
        task={aiTask}
        onTaskConsumed={() => setAiTask(null)}
        onClose={() => setAiOpen(false)}
        onInsightsShown={() => setAiUnseenInsights(0)}
        onApplyStrategy={(strategy) => {
          setStrategy(cloneStrategyConfig(strategy));
          setStrategySaveMessage("已套用 AI 生成的策略，可在策略工作台继续调整。");
        }}
      />
      {/* 抽屉打开时悬浮球隐藏：它的位置正好压住抽屉输入区的发送按钮，
          且抽屉头部已有关闭按钮，双重关闭入口反而互相遮挡。 */}
      {!aiOpen && (
        <button
          className="ai-fab"
          type="button"
          aria-label={`打开 AI 投研助手${aiUnseenInsights > 0 ? `，${aiUnseenInsights} 条未读快讯` : ""}`}
          onClick={() => {
            setAiOpen(true);
            setAiUnseenInsights(0);
          }}
        >
          <Sparkles size={22} aria-hidden="true" />
          {aiUnseenInsights > 0 ? <span className="ai-fab-badge">{aiUnseenInsights}</span> : null}
        </button>
      )}
    </main>
  );
}
