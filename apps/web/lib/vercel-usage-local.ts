import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { checkUsageDirectory } from './neon-usage-local.ts';
import { parseVercelUsage, vercelUsageSize } from './vercel-usage.ts';

// The authenticated local dashboard may read an operator export. It never writes
// files, invokes a CLI or falls back to cloud credentials.
export async function readLocalVercelUsage(directory: string | undefined) {
  if (!directory || !isAbsolute(directory) || basename(directory) !== '.hzense-local')
    throw new Error('invalid_state');
  try {
    await checkUsageDirectory(directory);
    const file = await open(
      join(directory, 'vercel-usage.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > vercelUsageSize
      )
        throw new Error('invalid_snapshot');
      const bytes = Buffer.alloc(vercelUsageSize + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== stat.size) throw new Error('invalid_snapshot');
      return parseVercelUsage(JSON.parse(bytes.toString('utf8', 0, bytesRead)), Date.now());
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
