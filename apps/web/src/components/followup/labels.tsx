import type { FollowupCardStatus, FollowupTutor } from '@ssrs/shared';
import { Archive, CircleDot, Lock, TriangleAlert } from 'lucide-react';
import { StatusPill } from '@/components/app/status';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

export function CardStatusPill({ status }: { status: FollowupCardStatus }) {
  return status === 'OPEN' ? (
    <StatusPill tone="info" icon={<CircleDot aria-hidden />}>
      Open
    </StatusPill>
  ) : (
    <StatusPill tone="neutral" icon={<Archive aria-hidden />}>
      Moved out
    </StatusPill>
  );
}

export function TutorLabel({ tutor }: { tutor: FollowupTutor | null }) {
  if (!tutor) return <span className="text-muted-foreground">No tutor</span>;
  return (
    <span className="break-words">
      {tutor.name}{' '}
      {tutor.active ? null : (
        <StatusPill tone="warning" icon={<TriangleAlert aria-hidden />}>
          Inactive: needs a new tutor
        </StatusPill>
      )}
    </span>
  );
}

export function ReadOnlyNotice() {
  return (
    <Alert className="mb-6">
      <Lock aria-hidden />
      <AlertTitle>Read-only</AlertTitle>
      <AlertDescription>
        This generation has graduated or is archived. Its follow-up stays visible, but nothing can
        be added or changed.
      </AlertDescription>
    </Alert>
  );
}
