'use client';

import { Info } from 'lucide-react';
import { toast } from 'sonner';
import { ChangePasswordForm } from '@/components/app/change-password-form';
import { PageHeader } from '@/components/app/page-header';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useAuth } from '@/lib/auth';
import { hasAnyPage } from '@/lib/permissions';

export default function AdminAccountPage() {
  const { me } = useAuth();
  return (
    <>
      <PageHeader title="Account" description="Your own account and password." />
      {me && !me.role ? (
        <Alert className="mb-6 max-w-3xl">
          <Info aria-hidden />
          <AlertTitle>No role yet</AlertTitle>
          <AlertDescription>
            Your account has no role, so there is nothing to open yet. Ask an administrator to give
            it one. Until then you can only change your password.
          </AlertDescription>
        </Alert>
      ) : me && !hasAnyPage(me) ? (
        <Alert className="mb-6 max-w-3xl">
          <Info aria-hidden />
          <AlertTitle>Your role has no pages yet</AlertTitle>
          <AlertDescription>
            You are signed in as {me.role?.name}. Pages for this role come in a later version. Until
            then you can only change your password.
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="grid max-w-3xl gap-6 md:grid-cols-[1fr_1.4fr]">
        <Card size="sm">
          <CardHeader>
            <CardTitle>Profile</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-muted-foreground">Username</dt>
                <dd className="font-medium">{me?.username}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Display name</dt>
                <dd className="font-medium">{me?.displayName ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Role</dt>
                <dd className="font-medium">{me?.role?.name ?? 'No role yet'}</dd>
              </div>
            </dl>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Change password</CardTitle>
            <CardDescription>
              Your other sessions are signed out when the password changes.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ChangePasswordForm
              onDone={() => void toast.success('Password changed. Other sessions were signed out.')}
            />
          </CardContent>
        </Card>
      </div>
    </>
  );
}
