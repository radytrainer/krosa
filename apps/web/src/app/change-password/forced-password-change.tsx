'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { AuthShell } from '@/components/app/auth-shell';
import { ChangePasswordForm } from '@/components/app/change-password-form';
import { PageLoading } from '@/components/app/states';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';
import { homeFor } from '@/lib/permissions';

/** Shown after signing in with a temporary password; every other page is blocked until done. */
export function ForcedPasswordChange() {
  const { me, loading, refresh, signOut, sessionEnding } = useAuth();
  const router = useRouter();

  useEffect(() => {
    // A session end in progress loads the login page with its reason itself.
    if (loading || sessionEnding) return;
    if (!me) router.replace('/login');
    else if (!me.mustChangePassword) router.replace(homeFor(me));
  }, [loading, me, router, sessionEnding]);

  if (!me?.mustChangePassword) return <PageLoading />;

  return (
    <AuthShell
      title="Choose a new password"
      description={`Signed in as ${me.student?.studentCode ?? me.username}. Replace your temporary password to continue.`}
    >
      <div className="space-y-4">
        <ChangePasswordForm
          currentLabel="Temporary password"
          submitLabel="Save and continue"
          onDone={async () => {
            toast.success('Password changed.');
            await refresh();
          }}
        />
        <Button variant="link" className="px-0" onClick={() => void signOut()}>
          Sign out instead
        </Button>
      </div>
    </AuthShell>
  );
}
