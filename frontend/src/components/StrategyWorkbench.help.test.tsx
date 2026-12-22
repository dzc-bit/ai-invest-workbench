import userEvent from "@testing-library/user-event";
import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { mockConditionValidation } from "../apiMocks";
import { defaultSettings, defaultStrategy } from "../strategyDefaults";
import type { ConditionValidationResult } from "../types";
import { StrategyWorkbench } from "./StrategyWorkbench";

function renderWorkbench() {
  const validateConditionText = vi.fn(async (text: string, mode: "entry" | "exit" = "entry") => mockConditionValidation(text, mode));
  const onStrategyChange = vi.fn();
  render(
    <StrategyWorkbench
      coverage={[]}
      settings={defaultSettings}
      strategy={defaultStrategy}
      onSettingsChange={() => {}}
      onStrategyChange={onStrategyChange}
      recommendedStrategies={[]}
      savedStrategies={[]}
      strategySaveMessage={null}
      validateConditionText={validateConditionText}
      onApplySavedStrategy={() => {}}
      onDeleteSavedStrategy={() => {}}
    />
  );
  return { validateConditionText, onStrategyChange };
}

it("uses the local calendar day as the backtest date limit after midnight", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(2026, 5, 8, 0, 15));
    renderWorkbench();
    expect(screen.getByLabelText("结束日期")).toHaveAttribute("max", "2026-06-08");
  } finally {
    vi.useRealTimers();
  }
});

it("shows structured entry and exit writing templates for condition help", async () => {
  const user = userEvent.setup();
  renderWorkbench();

  // 手工编辑器默认收起：先展开高级模式，再断言模板仍在其中。
  await user.click(screen.getByRole("button", { name: /高级模式/ }));

  expect(screen.getByRole("heading", { name: "可写入能力" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "入场条件模板" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "离场条件模板" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "套用入场条件：收盘价站上20日均线" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "套用离场条件：跌破20日低点" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "套用入场条件：近5日涨幅小于12%" })).not.toBeInTheDocument();
});

it.each([
  { mode: "entry", input: "新增条件表达式", check: "校验条件", add: "添加已校验条件", first: "收盘价站上20日均线", next: "突破20日新高" },
  { mode: "exit", input: "新增离场条件表达式", check: "校验离场条件", add: "添加离场条件", first: "MACD死叉", next: "资金流出" }
] as const)("invalidates $mode validation after edits or template changes and drops late results", async ({ mode, input, check, add, first, next }) => {
  const user = userEvent.setup();
  const { validateConditionText, onStrategyChange } = renderWorkbench();
  await user.click(screen.getByRole("button", { name: /高级模式/ }));
  const template = (text: string) => screen.getByRole("button", { name: `套用${mode === "entry" ? "入场" : "离场"}条件：${text}` });
  const validate = screen.getByRole("button", { name: check });
  const confirm = screen.getByRole("button", { name: add });
  const field = screen.getByLabelText(input);
  await user.click(template(first));
  await user.click(validate);
  expect(validateConditionText).toHaveBeenCalledWith(first, mode);
  expect(confirm).toBeEnabled();
  await user.click(template(next));
  expect(confirm).toBeDisabled();
  await user.click(confirm);
  expect(onStrategyChange).not.toHaveBeenCalled();

  let finish!: (value: ConditionValidationResult) => void;
  validateConditionText.mockReturnValueOnce(new Promise<ConditionValidationResult>((resolve) => { finish = resolve; }));
  await user.click(validate);
  expect(validate).toBeDisabled();
  await user.click(template(first));
  validateConditionText.mockResolvedValueOnce({ ...mockConditionValidation(first, mode), examples: ["服务端样例"] });
  await user.click(validate);
  expect(confirm).toBeEnabled();
  await act(async () => finish(mockConditionValidation(next, mode)));
  expect(screen.getByText("样例：服务端样例")).toBeInTheDocument();
  await user.click(confirm);
  const strategy = onStrategyChange.mock.calls[0][0];
  const rules = mode === "entry" ? strategy.entry_groups[0].conditions : strategy.exit_rules;
  expect(rules.at(-1).expression).toBe(first);
  await user.clear(field);
  expect(confirm).toBeDisabled();
  expect(screen.queryByText(/已加入.*条件。/)).not.toBeInTheDocument();
});
