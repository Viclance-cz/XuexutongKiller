import { ChaoxingAdapter } from '@/adapters/chaoxingAdapter';
import { UnipusAdapter } from '@/adapters/unipusAdapter';
import type { ILearningAdapter } from '@/types/contracts';

export { ChaoxingAdapter, UnipusAdapter };

export function resolveAdapterForUrl(url: string): ILearningAdapter | null {
  const chaoxing = new ChaoxingAdapter();
  if (chaoxing.matches(url)) {
    return chaoxing;
  }

  const unipus = new UnipusAdapter();
  if (unipus.matches(url)) {
    return unipus;
  }

  unipus.dispose();
  return null;
}
