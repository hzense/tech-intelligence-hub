import { AutomationError } from '../../../../packages/database/src/automation-contract.mjs';

export function automationLimits() {
  const limits = {
    batch: Number(process.env.HZENSE_AUTOMATION_BATCH_LIMIT_MICROUSD),
    daily: Number(process.env.HZENSE_AUTOMATION_DAILY_LIMIT_MICROUSD),
  };
  if (
    [limits.batch, limits.daily].some(
      (value) => !Number.isSafeInteger(value) || value < 1 || value > 50000000,
    ) ||
    limits.batch > limits.daily
  )
    throw new AutomationError('not_configured');
  return limits;
}
