import { automaticPublicationAvailable } from '../lib/automatic-publication';
import { isLocalAutomationSchedulerEnabled } from '../lib/local-development';
import { recheckRecentPublications } from '../lib/publication-recheck';
import { automationPool } from '../lib/server/automation-store-access';
import { editorialPool } from '../lib/server/editorial-database';
import { publishGeneratedSignals } from '../lib/server/editorial-review';
import { generationHistoryPool } from '../lib/server/generation-database';

export async function recheckPublicationStep(owner: string, tickId: string) {
  'use step';
  try {
    const counts = await recheckRecentPublications(owner, tickId, {
      automation: automationPool,
      generation: generationHistoryPool,
      editorial: editorialPool,
      enabled: () =>
        automaticPublicationAvailable(process.env) &&
        (process.env.HZENSE_LOCAL_DEVELOPMENT !== '1' || isLocalAutomationSchedulerEnabled()),
      publish: publishGeneratedSignals,
    });
    console.info(JSON.stringify({ event: 'publication_recheck', ...counts }));
    return counts;
  } catch {
    throw new Error('publication_recheck_unavailable');
  }
}
recheckPublicationStep.maxRetries = 0;
