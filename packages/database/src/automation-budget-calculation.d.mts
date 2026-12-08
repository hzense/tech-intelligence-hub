export interface InsightBudgetCalculation {
  inputTokens: number;
  outputTokens: number;
  inputPriceMicrousdPerMillion: number;
  outputPriceMicrousdPerMillion: number;
  requestFeeMicrousd: number;
}
export function validInsightBudgetCalculation(
  calculation: unknown,
  estimatedMicrousd: number,
): calculation is InsightBudgetCalculation;
