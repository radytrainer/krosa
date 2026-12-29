import { PageSkeleton } from '@/components/app/loading';

/** Shown while a follow-up page's code loads; the page then shows its own placeholders. */
export default function Loading() {
  return <PageSkeleton columns={4} />;
}
