const fields = [
  'inputTokens',
  'outputTokens',
  'inputPriceMicrousdPerMillion',
  'outputPriceMicrousdPerMillion',
  'requestFeeMicrousd',
];

/** Validate a private stored estimate, including the combined price rounded up to one microdollar. */
export function validInsightBudgetCalculation(calculation, estimatedMicrousd) {
  if (
    !Number.isSafeInteger(estimatedMicrousd) ||
    estimatedMicrousd < 0 ||
    !calculation ||
    typeof calculation !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(calculation)) ||
    Reflect.ownKeys(calculation).length !== fields.length
  )
    return false;
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(calculation, field);
    if (!descriptor?.enumerable || !Number.isSafeInteger(descriptor.value) || descriptor.value < 0)
      return false;
  }
  const tokenCost =
    (BigInt(calculation.inputTokens) * BigInt(calculation.inputPriceMicrousdPerMillion) +
      BigInt(calculation.outputTokens) * BigInt(calculation.outputPriceMicrousdPerMillion) +
      999999n) /
    1000000n;
  return tokenCost + BigInt(calculation.requestFeeMicrousd) === BigInt(estimatedMicrousd);
}
