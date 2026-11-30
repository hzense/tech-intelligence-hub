import 'server-only';
import {
  readDueAutomationPage,
  enqueuePlannedAutomation,
  type ScheduledConfig,
  type ScheduleCursor,
} from '../../../../packages/database/src/automation-store.mjs';
import { automationExecutionConfigured } from './automation';
import { automationPool } from './automation-store-access';
import { automaticPublicationAvailable } from '../automatic-publication';
import { isLocalAutomationSchedulerEnabled } from '../local-development';

function availableKinds() {
  const kinds = ['source_collection', 'topic_insight'] as const;
  if (process.env.HZENSE_LOCAL_DEVELOPMENT === '1' && !isLocalAutomationSchedulerEnabled())
    return [];
  return kinds.filter(automationExecutionConfigured);
}

export async function readScheduledPage(cutoff: string, cursor: ScheduleCursor | null) {
  if (!availableKinds().length) return { configs: [], next: null };
  return readDueAutomationPage({ pool: automationPool, cutoff, cursor });
}

export async function prepareScheduledRun(
  plan: ScheduledConfig,
  cutoff: string,
  preparationId: string,
) {
  const kinds = availableKinds();
  if (!kinds.length) return { outcome: 'not_ready' as const };
  return enqueuePlannedAutomation({
    pool: automationPool,
    plan,
    cutoff,
    preparationId,
    kinds,
    allowAutomaticPublication: automaticPublicationAvailable(process.env),
  });
}
