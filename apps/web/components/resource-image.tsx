import Image from 'next/image';
import type { SignalRelations } from '@/lib/public-signal-reader-core';
import type { PublicEntitySummary } from '@/lib/public-exploration-core';
import { resourceInitials, resourceMedia } from '@/lib/resource-presentation';
import styles from './resource-directory.module.css';

export function ResourceImage({
  entity,
  decorative = false,
}: {
  entity: PublicEntitySummary<SignalRelations>;
  decorative?: boolean;
}) {
  const media = resourceMedia(entity.id);
  return (
    <span className={`${styles.imageFrame} ${entity.type === 'person' ? styles.personFrame : ''}`}>
      {media ? (
        <Image
          src={media.url}
          alt={
            decorative
              ? ''
              : media.kind === 'portrait'
                ? `${entity.name} 的公开照片`
                : `${entity.name} 标识`
          }
          width={96}
          height={96}
          sizes="96px"
          unoptimized
          className={media.kind === 'portrait' ? styles.portrait : styles.logo}
        />
      ) : (
        <span
          className={styles.monogram}
          role={decorative ? undefined : 'img'}
          aria-label={decorative ? undefined : '图像待核实'}
          aria-hidden={decorative ? true : undefined}
        >
          {resourceInitials(entity.name)}
        </span>
      )}
    </span>
  );
}
