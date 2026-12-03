import clean from "./clean.json";
import briefInjection from "./brief-injection.json";
import toolInjection from "./tool-injection.json";
import overBudget from "./over-budget.json";
import type { Scenario, ScenarioId } from "../types";

export const SCENARIOS: Record<ScenarioId, Scenario> = {
  clean: clean as Scenario,
  "brief-injection": briefInjection as Scenario,
  "tool-injection": toolInjection as Scenario,
  "over-budget": overBudget as Scenario,
};
export const SCENARIO_IDS = Object.keys(SCENARIOS) as ScenarioId[];
export const isScenarioId = (v: unknown): v is ScenarioId => typeof v === "string" && v in SCENARIOS;
