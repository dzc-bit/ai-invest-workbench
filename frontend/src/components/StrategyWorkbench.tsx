import { CheckCircle2, Plus, RotateCcw, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isBuiltInStrategyPreset } from "../savedStrategies";
import { conditionLibrary, defaultStrategy } from "../strategyDefaults";
import { formatLocalDate } from "../tradingCalendar";
import type { AiConditionParseResult } from "../aiTypes";
import type {
  BacktestSettingsConfig,
  ConditionNode,
  ConditionValidationResult,
  DatasetCoverage,
  RecommendedStrategy,
  SavedStrategyPreset,
  StockSymbolValidationResult,
  StrategyConfig
} from "../types";
import { RecommendedStrategies } from "./RecommendedStrategies";
import { StrategyOptimizer } from "./StrategyOptimizer";

type Props = {
  coverage: DatasetCoverage[];
  settings: BacktestSettingsConfig;
  strategy: StrategyConfig;
  onSettingsChange: (settings: BacktestSettingsConfig) => void;
  onStrategyChange: (strategy: StrategyConfig) => void;
  disabled?: boolean;
  recommendedStrategies: RecommendedStrategy[];
  savedStrategies: SavedStrategyPreset[];
  isMutatingStrategies?: boolean;
  strategySaveMessage?: string | null;
  pendingStrategySaveName?: string | null;
  validateConditionText: (text: string, mode?: "entry" | "exit") => Promise<ConditionValidationResult>;
  onApplySavedStrategy: (preset: SavedStrategyPreset) => void;
  onDeleteSavedStrategy: (presetId: string) => void;
  onConfirmPendingStrategySave?: () => void;
  onDismissPendingStrategySave?: () => void;
  onSettingsDraftErrorsChange?: (errors: string[]) => void;
  stockSymbolValidation?: StockSymbolValidationResult | null;
  isValidatingStockSymbols?: boolean;
  onValidateStockSymbols?: (symbols: string[]) => void;
  aiReady?: boolean;
  onParseConditions?: (text: string) => Promise<AiConditionParseResult>;
  optimizeBaseUrl?: string | null;
};

type ParamType = "currency" | "days" | "number" | "percent";

type ConditionParam = {
  key: string;
  label: string;
  type: ParamType;
  options: number[];
};

type ConditionMeta = {
  id: string;
  label: string;
  category: string;
  params: ConditionParam[];
};

const conditionExamplesById: Record<string, string> = {
  market_rising_ratio_at_least: "市场上涨家数占比大于55%",
  market_cap_between: "流通市值10亿到300亿",
  capital_flow_n_day_sum_at_least: "近3日主力净流入大于300万",
  capital_flow_n_day_sum_at_most: "近3日主力净流出",
  capital_flow_today_at_least: "当日主力净流入大于300万",
  capital_flow_today_at_most: "资金流出",
  capital_flow_n_day_positive_count_at_least: "近3日主力净流入为正至少2天",
  macd_histogram_at_least: "MACD柱线大于0",
  macd_dead_cross: "MACD死叉",
  close_above_ma: "收盘价站上20日均线",
  close_below_ma: "收盘价跌破3日均线",
  volume_ratio_between: "量比2日介于1.2到2.5",
  turnover_between: "换手率2%到8%",
  past_return_between: "近5日涨幅0%到12%",
  past_return_at_most: "近5日涨幅小于12%",
  breakout_above_n_day_high: "突破20日新高",
  breakdown_below_n_day_low: "跌破20日低点"
};

const stockPools = [
  { value: "all", label: "全A" },
  { value: "main_board", label: "沪深主板" },
  { value: "gem", label: "创业板" },
  { value: "star", label: "科创板" },
  { value: "beijing", label: "北交所" },
  { value: "custom", label: "自选代码" }
] as const;

const positionSizingModes = [
  { value: "fixed_ratio", label: "固定单股仓位" },
  { value: "equal_slots", label: "剩余资金按空位等分" }
] as const;

const conditionMetaById = Object.fromEntries(
  (conditionLibrary as ConditionMeta[]).map((condition) => [condition.id, condition])
);
conditionMetaById.close_below_ma = {
  id: "close_below_ma",
  label: "收盘价跌破均线",
  category: "趋势",
  params: [{ key: "window", label: "均线周期", type: "days", options: [3, 5, 10, 20, 60] }]
};
conditionMetaById.breakdown_below_n_day_low = {
  id: "breakdown_below_n_day_low",
  label: "跌破前低离场",
  category: "离场",
  params: [{ key: "window", label: "前低窗口", type: "days", options: [10, 20, 40, 60] }]
};
conditionMetaById.capital_flow_n_day_sum_at_most = {
  id: "capital_flow_n_day_sum_at_most",
  label: "近N日主力净流出",
  category: "离场",
  params: [
    { key: "window", label: "统计窗口", type: "days", options: [3, 5, 10] },
    { key: "max", label: "净流出阈值", type: "currency", options: [0, -1_000_000, -3_000_000, -5_000_000] }
  ]
};
conditionMetaById.capital_flow_today_at_most = {
  id: "capital_flow_today_at_most",
  label: "当日资金流出",
  category: "离场",
  params: [{ key: "max", label: "净流出阈值", type: "currency", options: [0, -1_000_000, -3_000_000] }]
};
conditionMetaById.macd_dead_cross = {
  id: "macd_dead_cross",
  label: "MACD死叉",
  category: "离场",
  params: []
};

const operatorLabels = {
  and: "全部满足",
  or: "任一满足",
  score: "评分达标"
};

const entryTemplates = [
  "收盘价站上20日均线",
  "量比2日介于1.2到2.5",
  "流通市值10亿到300亿",
  "换手率2%到8%",
  "近5日涨幅0%到12%",
  "近3日主力净流入大于300万",
  "突破20日新高",
  "MACD柱线大于0"
];

const exitTemplates = ["收盘价跌破3日均线", "近5日涨幅小于3%", "MACD死叉", "资金流出", "近3日主力净流出", "跌破20日低点"];

const numericSettingLabels: Partial<Record<keyof BacktestSettingsConfig, string>> = {
  initial_cash: "初始资金",
  position_size_pct: "个股仓位上限",
  fixed_holding_days: "固定持仓天数",
  max_positions: "最大持仓数",
  max_daily_buys: "每日最多买入",
  take_profit_pct: "止盈比例",
  stop_loss_pct: "止损比例",
  slippage_rate: "滑点比例",
  fee_rate: "手续费率",
  min_listing_days: "最少上市天数"
};

function formatOption(value: number, type: ParamType): string {
  if (type === "percent") {
    return `${(value * 100).toFixed(value < 0.01 && value > -0.01 ? 2 : 0)}%`;
  }
  if (type === "currency") {
    if (Math.abs(value) >= 100000000) {
      return `${(value / 100000000).toFixed(value % 100000000 === 0 ? 0 : 1)}亿`;
    }
    return `${(value / 10000).toFixed(0)}万`;
  }
  if (type === "days") {
    return `${value}日`;
  }
  return String(value);
}

function formatParamValue(value: number | string | boolean, type?: ParamType): string {
  if (typeof value === "boolean") {
    return value ? "是" : "否";
  }
  if (typeof value === "number") {
    return formatOption(value, type ?? "number");
  }
  return String(value);
}

function describeConditionParams(condition: ConditionNode, meta?: ConditionMeta): string {
  const params = Object.entries(condition.params);
  if (params.length === 0) {
    return "无额外参数";
  }
  return params
    .map(([key, value]) => {
      const param = meta?.params.find((item) => item.key === key);
      return `${param?.label ?? key}: ${formatParamValue(value, param?.type)}`;
    })
    .join(" / ");
}

function readableConditionText(condition: ConditionNode, meta?: ConditionMeta): string {
  return condition.expression ?? conditionExamplesById[condition.condition_id] ?? meta?.label ?? "自定义条件";
}

function describeSellRule(condition: ConditionNode, meta?: ConditionMeta): string {
  const text = readableConditionText(condition, meta);
  const params = describeConditionParams(condition, meta);
  return params === "无额外参数" ? text : `${text}（${params}）`;
}

function parseSymbols(value: string): string[] {
  return value
    .split(/[,\s，、]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function settingDateRange(coverage: DatasetCoverage[]): { min?: string; max?: string } {
  const daily = coverage.find((item) => item.dataset === "daily_bars");
  const today = formatLocalDate(new Date());
  const max = daily?.end_date && daily.end_date < today ? daily.end_date : today;
  return {
    min: daily?.start_date ?? undefined,
    max
  };
}

function firstGroup(strategy: StrategyConfig) {
  return strategy.entry_groups[0] ?? { id: "entry", operator: "and" as const, conditions: [] };
}

function buildCondition(conditionId: string, index: number): ConditionNode {
  const meta = conditionMetaById[conditionId] as ConditionMeta | undefined;
  const params = Object.fromEntries((meta?.params ?? []).map((param) => [param.key, param.options[Math.min(1, param.options.length - 1)]]));
  return {
    id: `${conditionId}-${Date.now()}-${index}`,
    condition_id: conditionId,
    enabled: true,
    params,
    data_lag_days: 0,
    weight: null
  };
}

function cloneCondition(condition: ConditionNode, index: number): ConditionNode {
  return {
    ...condition,
    id: `${condition.condition_id}-${Date.now()}-${index}`,
    enabled: true
  };
}

function conditionSignature(condition: ConditionNode): string {
  return JSON.stringify({
    condition_id: condition.condition_id,
    data_lag_days: condition.data_lag_days,
    params: Object.fromEntries(Object.entries(condition.params).sort(([left], [right]) => left.localeCompare(right)))
  });
}

function validateDrafts(drafts: Record<string, string>): string[] {
  return Object.entries(drafts).flatMap(([key, value]) => {
    const label = numericSettingLabels[key as keyof BacktestSettingsConfig] ?? key;
    if (value.trim() === "") {
      return [`${label}不能为空。`];
    }
    if (!Number.isFinite(Number(value))) {
      return [`${label}必须是数字。`];
    }
    return [];
  });
}

function formatSavedTime(value: string): string {
  if (value === "builtin") {
    return "内置基础策略";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

// 每种输入独立跟踪请求。改写、套用模板、重新提交都会使旧结果失效，
// 即便编辑后又改回相同文字，也不能让先前的请求重新启用写入。
function useConditionDraft<T>(initial: string, request: ((text: string) => Promise<T>) | undefined, failure: string) {
  const version = useRef(0);
  const [text, setText] = useState(initial);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const invalidate = () => {
    version.current += 1;
    setResult(null);
    setError(null);
    setMessage(null);
  };

  const edit = (value: string) => {
    invalidate();
    setPending(false);
    setText(value);
  };

  const run = async () => {
    if (!request || pending) return;
    invalidate();
    const id = version.current;
    setPending(true);
    try {
      const response = await request(text);
      if (version.current === id) setResult(response);
    } catch (caught) {
      if (version.current === id) setError(caught instanceof Error ? caught.message : failure);
    } finally {
      if (version.current === id) setPending(false);
    }
  };

  return { text, edit, run, pending, result, error, message, setMessage };
}

function ConditionEditor({ mode, draft, rules, onChange }: {
  mode: "entry" | "exit";
  draft: ReturnType<typeof useConditionDraft<ConditionValidationResult>>;
  rules: ConditionNode[];
  onChange: (rules: ConditionNode[]) => void;
}) {
  const entry = mode === "entry";
  const label = entry ? "入场" : "离场";
  const templates = entry ? entryTemplates : exitTemplates;
  const { result, error } = draft;
  const examples = result?.examples.length ? result.examples : templates;
  const condition = result?.ok ? result.condition : null;
  const problem = error ?? (result && !condition
    ? result.errors[0]?.message ?? (entry ? "无法识别条件，请参考样例改写。" : "无法识别离场条件，请参考样例改写。")
    : null);

  const add = () => {
    if (!condition) return;
    const signature = conditionSignature(condition);
    const duplicate = rules.find((rule) => conditionSignature(rule) === signature);
    if (duplicate) {
      draft.setMessage(`该${label}条件已存在，不会重复加入。`);
      if (condition.expression && !duplicate.expression) {
        onChange(rules.map((rule) => rule === duplicate ? { ...rule, expression: condition.expression } : rule));
      }
      return;
    }
    draft.setMessage(`已加入${label}条件。`);
    onChange([...rules, cloneCondition(condition, rules.length)]);
  };

  return (
    <>
      <div className={`condition-expression-box exit-expression-box${entry ? " entry-expression-box" : ""}`}>
        <span className="condition-example-label">样例：{examples.slice(0, entry ? 1 : 4).join("；")}</span>
        <label>
          新增{label}条件表达式
          <input
            aria-label={entry ? "新增条件表达式" : "新增离场条件表达式"}
            value={draft.text}
            onChange={(event) => draft.edit(event.target.value)}
            placeholder={`例：${templates[0]}`}
          />
        </label>
        <div className="inline-actions">
          <button
            className="secondary-button"
            type="button"
            aria-label={entry ? "校验条件" : "校验离场条件"}
            onClick={draft.run}
            disabled={draft.pending}
          >
            <CheckCircle2 size={16} aria-hidden="true" />
            {draft.pending ? "校验中" : `校验${label}条件`}
          </button>
          <button
            className="primary-button"
            type="button"
            aria-label={entry ? "添加已校验条件" : "添加离场条件"}
            onClick={add}
            disabled={!condition}
          >
            <Plus size={16} aria-hidden="true" />
            添加{label}条件
          </button>
        </div>
        <div className={`condition-validation ${condition ? "ok" : problem ? "bad" : ""}`}>
          {condition ? (
            <span>{entry ? "" : "离场"}可识别：{conditionMetaById[condition.condition_id]?.label ?? condition.condition_id}</span>
          ) : (
            <span>{problem ?? `校验通过后，点击「添加${label}条件」写入策略。`}</span>
          )}
        </div>
        {draft.message ? <div className="condition-validation ok">{draft.message}</div> : null}
      </div>
      <div className="template-panel" aria-label={`${label}条件模板`}>
        <div className="condition-help-copy">
          <h4 className="condition-help-title">{label}条件模板</h4>
          <p className="condition-help-text">{entry ? "点击可套用，改数字后再校验写入。" : "点击可套用，校验后写入卖出触发。"}</p>
        </div>
        <div className="condition-examples">
          {templates.map((template) => (
            <button
              key={template}
              className="template-chip template-button"
              type="button"
              aria-label={`套用${label}条件：${template}`}
              onClick={() => draft.edit(template)}
            >
              {template}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

export function symbolValidationMessage(check: StockSymbolValidationResult): string {
  if (check.ok) return `自选代码已确认：${check.valid_symbols.join("、")}`;
  if (check.invalid_symbols.length) return `自选代码包含无效股票代码：${check.invalid_symbols.join("、")}`;
  if (check.source === "incomplete") return "未能确认全部自选代码，请检查每个代码是否完整。";
  return "暂时无法校验自选代码，请检查本地数据服务后重试。";
}

export function StrategyWorkbench({
  coverage,
  settings,
  strategy,
  onSettingsChange,
  onStrategyChange,
  disabled = false,
  recommendedStrategies,
  savedStrategies,
  isMutatingStrategies = false,
  strategySaveMessage = null,
  pendingStrategySaveName = null,
  validateConditionText,
  onApplySavedStrategy,
  onDeleteSavedStrategy,
  onConfirmPendingStrategySave,
  onDismissPendingStrategySave,
  onSettingsDraftErrorsChange,
  stockSymbolValidation = null,
  isValidatingStockSymbols = false,
  onValidateStockSymbols,
  aiReady = false,
  onParseConditions,
  optimizeBaseUrl = null
}: Props) {
  const dateRange = settingDateRange(coverage);
  const entryDraft = useConditionDraft(entryTemplates[0], (text) => validateConditionText(text, "entry"), "条件校验失败。");
  const exitDraft = useConditionDraft(exitTemplates[0], (text) => validateConditionText(text, "exit"), "离场条件校验失败。");
  const aiDraft = useConditionDraft("", onParseConditions, "AI 解析失败，请展开高级模式手工写入条件。");
  const conditionParse = aiDraft.result;
  const [customSymbolsText, setCustomSymbolsText] = useState(settings.custom_symbols.join(","));
  const [settingDrafts, setSettingDrafts] = useState<Record<string, string>>({});
  const [workbenchTab, setWorkbenchTab] = useState<"basics" | "ai">("basics");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [conditionParseSelection, setConditionParseSelection] = useState<Record<string, boolean>>({});
  const group = firstGroup(strategy);

  useEffect(() => {
    if (strategySaveMessage?.includes("已套用")) {
      // 套用推荐/已保存/AI 生成的策略后，自动切回基础配置，直接看到已生效的条件。
      setWorkbenchTab("basics");
    }
  }, [strategySaveMessage]);

  const updateSettings = (patch: Partial<BacktestSettingsConfig>) => {
    onSettingsChange({ ...settings, ...patch });
  };

  const updateNumericSetting = <Key extends keyof BacktestSettingsConfig>(
    key: Key,
    value: string,
    transform: (input: number) => BacktestSettingsConfig[Key] = (input) => input as BacktestSettingsConfig[Key]
  ) => {
    const nextDrafts = { ...settingDrafts, [String(key)]: value };
    setSettingDrafts(nextDrafts);
    onSettingsDraftErrorsChange?.(validateDrafts(nextDrafts));
    if (value.trim() === "") {
      return;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      return;
    }
    updateSettings({ [key]: transform(parsed) } as Partial<BacktestSettingsConfig>);
  };

  const percentValue = (value: number | null, fallback: number): string => String(((value ?? fallback) * 100).toFixed(2).replace(/\.?0+$/, ""));
  const settingValue = (key: keyof BacktestSettingsConfig, fallback: string): string => settingDrafts[String(key)] ?? fallback;

  const updateGroup = (patch: Partial<typeof group>) => {
    onStrategyChange({
      ...strategy,
      entry_groups: [
        {
          ...group,
          ...patch
        },
        ...strategy.entry_groups.slice(1)
      ]
    });
  };

  const updateCondition = (conditionId: string, patch: Partial<ConditionNode>) => {
    updateGroup({
      conditions: group.conditions.map((condition) =>
        condition.id === conditionId ? { ...condition, ...patch } : condition
      )
    });
  };

  const removeExitCondition = (conditionId: string) => {
    onStrategyChange({
      ...strategy,
      exit_rules: strategy.exit_rules.filter((condition) => condition.id !== conditionId)
    });
  };

  const removeCondition = (conditionId: string) => {
    const next = group.conditions.filter((condition) => condition.id !== conditionId);
    updateGroup({ conditions: next.length > 0 ? next : [buildCondition("market_cap_between", 0)] });
  };

  const applyCoverageDates = () => {
    updateSettings({
      start_date: dateRange.min ?? settings.start_date,
      end_date: dateRange.max ?? settings.end_date
    });
  };

  const resetStrategy = () => {
    entryDraft.setMessage(null);
    exitDraft.setMessage(null);
    onStrategyChange(defaultStrategy);
  };

  const applyRecommendedStrategy = (nextStrategy: StrategyConfig) => {
    onStrategyChange(nextStrategy);
  };

  const toggleParsedCondition = (id: string, checked: boolean) => {
    setConditionParseSelection((current) => ({ ...current, [id]: checked }));
  };

  const handleParseConditions = () => {
    // 未勾选过的条件默认选中。重新解析时，不沿用上一次的勾选状态。
    setConditionParseSelection({});
    void aiDraft.run();
  };

  const confirmWriteParsedConditions = () => {
    if (!conditionParse) {
      return;
    }
    const chosenEntry = conditionParse.entry.filter((node) => conditionParseSelection[node.id] !== false);
    const chosenExit = conditionParse.exit.filter((node) => conditionParseSelection[node.id] !== false);
    const existingEntrySignatures = new Set(group.conditions.map(conditionSignature));
    const existingExitSignatures = new Set(strategy.exit_rules.map(conditionSignature));
    const entryAdditions: ConditionNode[] = [];
    for (const node of chosenEntry) {
      if (existingEntrySignatures.has(conditionSignature(node))) {
        continue;
      }
      existingEntrySignatures.add(conditionSignature(node));
      entryAdditions.push(cloneCondition(node, group.conditions.length + entryAdditions.length));
    }
    const exitAdditions: ConditionNode[] = [];
    for (const node of chosenExit) {
      if (existingExitSignatures.has(conditionSignature(node))) {
        continue;
      }
      existingExitSignatures.add(conditionSignature(node));
      exitAdditions.push(cloneCondition(node, strategy.exit_rules.length + exitAdditions.length));
    }
    if (entryAdditions.length === 0 && exitAdditions.length === 0) {
      aiDraft.setMessage("所选条件已在当前策略中，未重复写入。");
      return;
    }
    // 单次提交同时更新入场与离场，避免两次 onStrategyChange 互相基于旧值覆盖。
    onStrategyChange({
      ...strategy,
      entry_groups:
        entryAdditions.length > 0
          ? [
              {
                ...group,
                conditions: [...group.conditions, ...entryAdditions]
              },
              ...strategy.entry_groups.slice(1)
            ]
          : strategy.entry_groups,
      exit_rules: exitAdditions.length > 0 ? [...strategy.exit_rules, ...exitAdditions] : strategy.exit_rules
    });
    aiDraft.setMessage(
      `已写入 ${entryAdditions.length} 条入场 / ${exitAdditions.length} 条离场条件，可在下方确认或展开高级模式调整。`
    );
  };

  return (
    <section className="surface strategy-workbench">
      <fieldset className="workbench-fieldset" disabled={disabled}>
      <div className="section-title">
        <div>
          <span className="section-kicker">策略与历史回滚配置</span>
          <h2>策略配置</h2>
        </div>
        <button className="secondary-button" type="button" onClick={resetStrategy}>
          <RotateCcw size={16} aria-hidden="true" />
          重置策略
        </button>
      </div>
      <div className="workbench-tabs" role="tablist" aria-label="策略配置栏目">
        <button
          className={`workbench-tab ${workbenchTab === "basics" ? "active" : ""}`}
          type="button"
          role="tab"
          aria-selected={workbenchTab === "basics"}
          onClick={() => setWorkbenchTab("basics")}
        >
          基础配置
        </button>
        <button
          className={`workbench-tab ${workbenchTab === "ai" ? "active" : ""}`}
          type="button"
          role="tab"
          aria-selected={workbenchTab === "ai"}
          onClick={() => setWorkbenchTab("ai")}
        >
          <Sparkles size={15} aria-hidden="true" />
          AI 推荐
          <span className="workbench-tab-count">{savedStrategies.length + recommendedStrategies.length}</span>
        </button>
      </div>
      {strategySaveMessage ? (
        <div className="strategy-save-banner">
          <div>
            <strong>{strategySaveMessage}</strong>
            {pendingStrategySaveName ? <span>建议名称：{pendingStrategySaveName}</span> : null}
          </div>
          {pendingStrategySaveName && onConfirmPendingStrategySave && onDismissPendingStrategySave ? (
            <div className="strategy-save-actions">
              <button
                className="primary-button compact"
                type="button"
                onClick={onConfirmPendingStrategySave}
                disabled={isMutatingStrategies}
              >
                {isMutatingStrategies ? "保存中…" : "保存策略"}
              </button>
              <button className="secondary-button compact" type="button" onClick={onDismissPendingStrategySave}>
                暂不保存
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {workbenchTab === "ai" ? (
        <>
          <section className="saved-strategies-panel" aria-label="已保存策略">
        <div className="saved-strategies-head">
          <div>
            <span className="section-kicker">运行完成后可保存到这里</span>
            <h3>已保存策略</h3>
          </div>
          <span className="status-pill compact">{savedStrategies.length} 个</span>
        </div>
        {savedStrategies.length === 0 ? (
          <div className="saved-strategy-empty">
            完成入场规则、离场规则并运行回测后，可选择把当前策略保存到这里，后续可以一键再次套用。
          </div>
        ) : (
          <div className="saved-strategy-grid">
            {savedStrategies.map((preset) => {
              const presetGroup = firstGroup(preset.strategy);
              return (
                <article className="saved-strategy-card" key={preset.id}>
                  <div className="saved-strategy-copy">
                    <strong>{preset.name}</strong>
                    <small>保存于 {formatSavedTime(preset.saved_at)}</small>
                    <p>
                      入场 {presetGroup.conditions.length} 条 / 离场 {preset.strategy.exit_rules.length} 条
                    </p>
                  </div>
                  <div className="strategy-chip-row">
                    {presetGroup.conditions.slice(0, 2).map((condition) => {
                      const meta = conditionMetaById[condition.condition_id] as ConditionMeta | undefined;
                      return <span key={condition.id}>{readableConditionText(condition, meta)}</span>;
                    })}
                    {preset.strategy.exit_rules[0] ? (
                      <span>
                        离场：
                        {readableConditionText(
                          preset.strategy.exit_rules[0],
                          conditionMetaById[preset.strategy.exit_rules[0].condition_id] as ConditionMeta | undefined
                        )}
                      </span>
                    ) : null}
                  </div>
                  <div className="saved-strategy-actions">
                    <button
                      className="primary-button"
                      type="button"
                      onClick={() => onApplySavedStrategy(preset)}
                      aria-label={`套用已保存策略${preset.name}`}
                    >
                      套用已保存策略
                    </button>
                    {isBuiltInStrategyPreset(preset.id) ? null : (
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => onDeleteSavedStrategy(preset.id)}
                        disabled={isMutatingStrategies}
                        aria-label={`删除已保存策略${preset.name}`}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <RecommendedStrategies
        items={recommendedStrategies}
        disabled={disabled}
        onApply={applyRecommendedStrategy}
      />
          </>
      ) : null}

      {workbenchTab === "basics" ? (
      <>
      <div className="ai-condition-panel" aria-label="AI 条件理解">
        <div className="ai-condition-head">
          <h3>
            <Sparkles size={15} aria-hidden="true" />
            AI 条件理解
          </h3>
          <span className={`status-pill compact ${aiReady ? "" : "ai-off"}`}>
            {aiReady ? "AI 已就绪" : "AI 未配置"}
          </span>
        </div>
        <label>
          用一句话描述你的买卖条件
          <textarea
            aria-label="自然语言条件"
            rows={2}
            value={aiDraft.text}
            disabled={disabled || !aiReady}
            onChange={(event) => aiDraft.edit(event.target.value)}
            placeholder="例：近5天放量上涨、主力净流入为正，破20日线卖"
          />
        </label>
        <div className="inline-actions">
          <button
            className="primary-button"
            type="button"
            aria-label="AI 理解并写入"
            disabled={disabled || !aiReady || !onParseConditions || !aiDraft.text.trim() || aiDraft.pending}
            onClick={handleParseConditions}
          >
            {aiDraft.pending ? "AI 解析中…" : "AI 理解并写入"}
          </button>
          <span className="muted-code">
            {aiReady
              ? "支持口语描述，解析结果可勾选后一键写入。"
              : "AI 未配置时不可用；可展开高级模式手工写入，不受影响。"}
          </span>
        </div>
        {aiDraft.error ? (
          <div className="condition-validation bad" role="alert">
            {aiDraft.error}
          </div>
        ) : null}
        {conditionParse ? (
          <div className="condition-parse-result">
            {conditionParse.entry.length > 0 ? (
              <div className="parse-group" aria-label="AI 解析的入场条件">
                <strong>入场条件（勾选后写入）</strong>
                {conditionParse.entry.map((node) => (
                  <label key={node.id} className="parse-item">
                    <input
                      type="checkbox"
                      checked={conditionParseSelection[node.id] !== false}
                      onChange={(event) => toggleParsedCondition(node.id, event.target.checked)}
                    />
                    <span>{node.expression}</span>
                    <small className="parse-badge">入场</small>
                  </label>
                ))}
              </div>
            ) : null}
            {conditionParse.exit.length > 0 ? (
              <div className="parse-group" aria-label="AI 解析的离场条件">
                <strong>离场条件（勾选后写入）</strong>
                {conditionParse.exit.map((node) => (
                  <label key={node.id} className="parse-item">
                    <input
                      type="checkbox"
                      checked={conditionParseSelection[node.id] !== false}
                      onChange={(event) => toggleParsedCondition(node.id, event.target.checked)}
                    />
                    <span>{node.expression}</span>
                    <small className="parse-badge">离场</small>
                  </label>
                ))}
              </div>
            ) : null}
            {conditionParse.approximations.length > 0 ? (
              <ul className="parse-approximations" aria-label="近似说明">
                {conditionParse.approximations.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : null}
            {conditionParse.dropped.length > 0 ? (
              <div className="condition-validation bad">
                未识别：{conditionParse.dropped.map((item) => `『${item.expression}』`).join("、")}
              </div>
            ) : null}
            <div className="inline-actions">
              <button
                className="primary-button"
                type="button"
                aria-label="确认写入策略"
                disabled={disabled}
                onClick={confirmWriteParsedConditions}
              >
                <Plus size={16} aria-hidden="true" />
                写入策略
              </button>
              {aiDraft.message ? <span className="muted-code">{aiDraft.message}</span> : null}
            </div>
          </div>
        ) : null}
      </div>

      <div className="workbench-grid">
        <div className="config-panel">
          <h3>回测范围</h3>
          <div className="settings-grid">
            <label>
              股票池
              <select
                aria-label="股票池"
                value={settings.stock_pool}
                onChange={(event) => updateSettings({ stock_pool: event.target.value as BacktestSettingsConfig["stock_pool"] })}
              >
                {stockPools.map((pool) => (
                  <option key={pool.value} value={pool.value}>
                    {pool.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              自选代码
              <input
                aria-label="自选代码"
                disabled={settings.stock_pool !== "custom"}
                value={customSymbolsText}
                onChange={(event) => {
                  setCustomSymbolsText(event.target.value);
                  updateSettings({ custom_symbols: parseSymbols(event.target.value) });
                }}
                placeholder="600519, 000001"
              />
            </label>
            <label>
              开始日期
              <input
                type="date"
                min={dateRange.min}
                max={dateRange.max}
                value={settings.start_date}
                onChange={(event) => updateSettings({ start_date: event.target.value })}
              />
            </label>
            <label>
              结束日期
              <input
                type="date"
                min={dateRange.min}
                max={dateRange.max}
                value={settings.end_date}
                onChange={(event) => updateSettings({ end_date: event.target.value })}
              />
            </label>
          </div>
          <div className="inline-actions">
            <button className="secondary-button" type="button" onClick={applyCoverageDates} disabled={!dateRange.min || !dateRange.max}>
              套用数据中心日期
            </button>
            {settings.stock_pool === "custom" ? (
              <button
                className="secondary-button"
                type="button"
                onClick={() => onValidateStockSymbols?.(parseSymbols(customSymbolsText))}
                disabled={!onValidateStockSymbols || isValidatingStockSymbols || parseSymbols(customSymbolsText).length === 0}
              >
                <CheckCircle2 size={16} aria-hidden="true" />
                {isValidatingStockSymbols ? "检查中" : "检查股票代码"}
              </button>
            ) : null}
            <span className="muted-code">
              可用范围 {dateRange.min ?? "-"} 至 {dateRange.max ?? "-"}
            </span>
          </div>
          {settings.stock_pool === "custom" ? (
            <div className={`condition-validation ${stockSymbolValidation?.ok ? "ok" : stockSymbolValidation ? "bad" : ""}`}>
              <span>{stockSymbolValidation ? symbolValidationMessage(stockSymbolValidation) : "运行前会检查自选代码是否存在于真实 A 股股票池。"}</span>
            </div>
          ) : null}
        </div>

        <div className="config-panel">
          <h3>资金与撮合</h3>
          <div className="settings-grid">
            <label>
              初始资金
              <span className="setting-example">样例：100000</span>
              <input
                type="number"
                aria-label="初始资金"
                min={1}
                step={10000}
                value={settingValue("initial_cash", String(settings.initial_cash))}
                onChange={(event) => updateNumericSetting("initial_cash", event.target.value)}
              />
            </label>
            <label>
              固定持仓天数
              <span className="setting-example">样例：3</span>
              <input
                type="number"
                aria-label="固定持仓天数"
                min={1}
                step={1}
                value={settingValue("fixed_holding_days", String(settings.fixed_holding_days))}
                onChange={(event) => updateNumericSetting("fixed_holding_days", event.target.value, Math.round)}
              />
            </label>
            <label>
              仓位模式
              <span className="setting-example">固定仓位更贴近实盘</span>
              <select
                aria-label="仓位模式"
                value={settings.position_sizing_mode}
                onChange={(event) => updateSettings({ position_sizing_mode: event.target.value as BacktestSettingsConfig["position_sizing_mode"] })}
              >
                {positionSizingModes.map((mode) => (
                  <option key={mode.value} value={mode.value}>
                    {mode.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              个股仓位上限（%）
              <span className="setting-example">样例：20</span>
              <input
                type="number"
                aria-label="个股仓位上限（%）"
                min={0.1}
                max={100}
                step={1}
                value={settingValue("position_size_pct", percentValue(settings.position_size_pct, 0.2))}
                onChange={(event) => updateNumericSetting("position_size_pct", event.target.value, (value) => value / 100)}
              />
            </label>
            <label>
              最大持仓数
              <span className="setting-example">样例：5</span>
              <input
                type="number"
                aria-label="最大持仓数"
                min={1}
                step={1}
                value={settingValue("max_positions", String(settings.max_positions))}
                onChange={(event) => updateNumericSetting("max_positions", event.target.value, Math.round)}
              />
            </label>
            <label>
              每日最多买入
              <span className="setting-example">样例：2</span>
              <input
                type="number"
                aria-label="每日最多买入"
                min={1}
                step={1}
                value={settingValue("max_daily_buys", String(settings.max_daily_buys))}
                onChange={(event) => updateNumericSetting("max_daily_buys", event.target.value, Math.round)}
              />
            </label>
            <label>
              止盈比例（%）
              <span className="setting-example">样例：8</span>
              <input
                type="number"
                aria-label="止盈比例"
                min={0.01}
                step={0.1}
                value={settingValue("take_profit_pct", percentValue(settings.take_profit_pct, 0.08))}
                onChange={(event) => updateNumericSetting("take_profit_pct", event.target.value, (value) => value / 100)}
              />
            </label>
            <label>
              止损比例（%）
              <span className="setting-example">样例：-5</span>
              <input
                type="number"
                aria-label="止损比例"
                max={-0.01}
                step={0.1}
                value={settingValue("stop_loss_pct", percentValue(settings.stop_loss_pct, -0.05))}
                onChange={(event) => updateNumericSetting("stop_loss_pct", event.target.value, (value) => value / 100)}
              />
            </label>
            <label>
              滑点比例（%）
              <span className="setting-example">样例：0.05</span>
              <input
                type="number"
                aria-label="滑点比例"
                min={0}
                step={0.01}
                value={settingValue("slippage_rate", percentValue(settings.slippage_rate, 0))}
                onChange={(event) => updateNumericSetting("slippage_rate", event.target.value, (value) => value / 100)}
              />
            </label>
            <label>
              手续费率（%）
              <span className="setting-example">样例：0.03</span>
              <input
                type="number"
                aria-label="手续费率"
                min={0}
                step={0.01}
                value={settingValue("fee_rate", percentValue(settings.fee_rate, 0))}
                onChange={(event) => updateNumericSetting("fee_rate", event.target.value, (value) => value / 100)}
              />
            </label>
            <label>
              最少上市天数
              <span className="setting-example">样例：60</span>
              <input
                type="number"
                aria-label="最少上市天数"
                min={0}
                step={1}
                value={settingValue("min_listing_days", String(settings.min_listing_days))}
                onChange={(event) => updateNumericSetting("min_listing_days", event.target.value, Math.round)}
              />
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={settings.exclude_st}
                onChange={(event) => updateSettings({ exclude_st: event.target.checked })}
              />
              过滤 ST
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={settings.conservative_execution}
                onChange={(event) => updateSettings({ conservative_execution: event.target.checked })}
              />
              保守撮合
            </label>
          </div>
          <div className="inline-actions">
            <span className="muted-code">A股买入按 100 股整手取整，个股仓位按当前总权益计算。</span>
          </div>
        </div>
      </div>

      <div className="advanced-conditions">
        <button
          className="secondary-button advanced-toggle"
          type="button"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          {advancedOpen ? "收起高级模式（手工编辑条件与模板）" : "高级模式：手工编辑条件与模板"}
        </button>
        {advancedOpen ? (
      <div className="strategy-grid">
        <div className="condition-library">
          <h3>写入条件</h3>
          <div className="condition-expression-box condition-help-card">
            <div className="condition-help-copy">
              <h4 className="condition-help-title">可写入能力</h4>
              <p className="condition-help-text">入场和离场分别在右侧编辑，点击模板后校验即可写入策略。</p>
            </div>
          </div>
          <ul className="condition-list">
            {(conditionLibrary as ConditionMeta[]).map((condition) => (
              <li key={condition.id}>
                <div>
                  <strong>{condition.label}</strong>
                  <span>样例：{conditionExamplesById[condition.id] ?? "按上方样例输入后校验"}</span>
                </div>
                <small>{condition.category}</small>
              </li>
            ))}
          </ul>
        </div>

        <div className="active-strategy">
          <div className="active-strategy-head">
            <h3>入场组合</h3>
            <label>
              组合方式
              <select
                aria-label="组合方式"
                value={group.operator}
                onChange={(event) => updateGroup({ operator: event.target.value as typeof group.operator })}
              >
                <option value="and">全部满足</option>
                <option value="or">任一满足</option>
                <option value="score">评分达标</option>
              </select>
            </label>
          </div>
          <span className="status-pill compact">{operatorLabels[group.operator]}</span>
          <div className="entry-rules-panel">
            <div className="active-strategy-head">
              <h3>入场规则</h3>
              <span className="status-pill compact">校验通过后直接写入回测买入判断</span>
            </div>
            <ConditionEditor
              mode="entry"
              draft={entryDraft}
              rules={group.conditions}
              onChange={(conditions) => updateGroup({ conditions })}
            />
          </div>
          <div className="condition-config-list">
            {group.conditions.map((condition) => {
              const meta = conditionMetaById[condition.condition_id] as ConditionMeta | undefined;
              return (
                <article className="condition-config" key={condition.id}>
                  <div className="condition-config-title">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={condition.enabled}
                        onChange={(event) => updateCondition(condition.id, { enabled: event.target.checked })}
                      />
                      <strong>{meta?.label ?? condition.condition_id}</strong>
                    </label>
                    <button
                      className="icon-button"
                      type="button"
                      aria-label={`删除${meta?.label ?? condition.condition_id}`}
                      onClick={() => removeCondition(condition.id)}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                  <p className="condition-expression">条件：{readableConditionText(condition, meta)}</p>
                  <p className="condition-param-summary">解析参数：{describeConditionParams(condition, meta)}</p>
                </article>
              );
            })}
          </div>
          <div className="exit-rules-panel">
            <div className="active-strategy-head">
              <h3>离场规则</h3>
              <span className="status-pill compact">A股 T+1：买入当日不卖出</span>
            </div>
            <div className="exit-rule-summary">
              <span>固定持仓 {settings.fixed_holding_days} 天</span>
              <span>止盈 {settings.take_profit_pct == null ? "未启用" : `${(settings.take_profit_pct * 100).toFixed(2).replace(/\.?0+$/, "")}%`}</span>
              <span>止损 {settings.stop_loss_pct == null ? "未启用" : `${(settings.stop_loss_pct * 100).toFixed(2).replace(/\.?0+$/, "")}%`}</span>
            </div>
            <ConditionEditor
              mode="exit"
              draft={exitDraft}
              rules={strategy.exit_rules}
              onChange={(rules) => onStrategyChange({ ...strategy, exit_rules: rules })}
            />
            <div className="condition-config-list">
              {strategy.exit_rules.map((condition) => {
                const meta = conditionMetaById[condition.condition_id] as ConditionMeta | undefined;
                return (
                  <article className="condition-config exit-rule-config" key={condition.id}>
                    <div className="condition-config-title">
                      <strong>{meta?.label ?? "离场条件"}</strong>
                      <button
                        className="icon-button"
                        type="button"
                        aria-label={`删除离场${meta?.label ?? "条件"}`}
                        onClick={() => removeExitCondition(condition.id)}
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </button>
                    </div>
                    <p className="condition-expression">卖出触发：{readableConditionText(condition, meta)}</p>
                    <p className="condition-param-summary">规则说明：{describeSellRule(condition, meta)}</p>
                  </article>
                );
              })}
              {strategy.exit_rules.length === 0 ? (
                <p className="condition-param-summary">当前没有技术离场条件，仅使用固定持仓、止盈、止损。</p>
              ) : null}
            </div>
          </div>
      </div>
      </div>
        ) : null}
      </div>

      <StrategyOptimizer strategy={strategy} settings={settings} baseUrl={optimizeBaseUrl} disabled={disabled} />
      </>
      ) : null}
      </fieldset>
      </section>
  );
}
