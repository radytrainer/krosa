'use client';

import { Pencil, Plus, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { withPlainErrors } from '@/components/admin/account-errors';
import { STAFF_ROLES, roleName } from '@/components/admin/staff-roles';
import { Field, NativeSelect, fieldErrors, onSubmit } from '@/components/app/form';
import { Spinner } from '@/components/app/loading';
import { useVisitState } from '@/components/app/use-visit-state';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { apiFetch, errorCode } from '@/lib/api';
import { json, useApiMutation } from '@/lib/query';
import type { StaffAccount, StaffCredential, StaffRoleCode } from '@/lib/types';

const INVALIDATE = ['/admin/users', '/admin/audit-logs'];

/** An error no field shows, inside the dialog it belongs to. */
function FormError({ error, shown }: { error: Error | null; shown: boolean }) {
  if (!error || shown) return null;
  return (
    <p className="text-sm text-destructive" role="alert">
      {error.message}
    </p>
  );
}

function RoleOptions() {
  return STAFF_ROLES.map((r) => (
    <option key={r.code} value={r.code}>
      {r.name}
    </option>
  ));
}

const roleHint = (code: string) => STAFF_ROLES.find((r) => r.code === code)?.hint;

/** Creates a staff account; its temporary password is handed to `onCreated`, to show once. */
export function NewStaffDialog({ onCreated }: { onCreated(credential: StaffCredential): void }) {
  const [open, setOpen] = useVisitState(false);
  const [role, setRole] = useState('');
  const create = useApiMutation(
    (body: { username: string; displayName: string; role: StaffRoleCode }) =>
      withPlainErrors(() => apiFetch<StaffCredential>('/admin/users', json(body))),
    {
      invalidate: INVALIDATE,
      onSuccess: (credential) => {
        setOpen(false);
        onCreated(credential);
        // The password is only in the dialog that shows it, never kept with the request.
        create.reset();
      },
    },
  );
  const errors = fieldErrors(create.error);
  const usernameError =
    errors.username ??
    (errorCode(create.error) === 'USERNAME_TAKEN' ? create.error?.message : null);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (create.isPending) return;
        setOpen(next);
        if (next) {
          setRole('');
          create.reset();
        }
      }}
    >
      <DialogTrigger render={<Button />}>
        <Plus aria-hidden />
        New account
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={onSubmit((d) =>
            create.mutate({
              username: String(d.get('username')).trim(),
              displayName: String(d.get('displayName')).trim(),
              role: String(d.get('role')) as StaffRoleCode,
            }),
          )}
        >
          <DialogHeader>
            <DialogTitle>New staff account</DialogTitle>
            <DialogDescription>
              You get a temporary password to hand over. It must be changed at first sign-in.
            </DialogDescription>
          </DialogHeader>
          <Field label="Name" required error={errors.displayName}>
            {(p) => <Input {...p} name="displayName" maxLength={120} autoFocus />}
          </Field>
          <Field
            label="Username"
            required
            hint="3 to 64 characters, starting with a letter: letters, digits, dot, dash or underscore. Not a student ID. It cannot be changed later."
            error={usernameError}
          >
            {(p) => (
              <Input
                {...p}
                name="username"
                pattern="[A-Za-z][A-Za-z0-9._\-]{2,63}"
                title="3 to 64 characters, starting with a letter: letters, digits, dot, dash or underscore."
                minLength={3}
                maxLength={64}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
              />
            )}
          </Field>
          <Field label="Role" required hint={roleHint(role)} error={errors.role}>
            {(p) => (
              <NativeSelect
                {...p}
                name="role"
                value={role}
                onChange={(e) => setRole(e.target.value)}
              >
                <option value="" disabled>
                  Choose a role
                </option>
                <RoleOptions />
              </NativeSelect>
            )}
          </Field>
          <FormError
            error={create.error}
            shown={Boolean(usernameError || errors.displayName || errors.role)}
          />
          <DialogFooter>
            <Button type="submit" disabled={create.isPending} aria-busy={create.isPending}>
              {create.isPending ? <Spinner /> : null}
              Create account
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type Changes = { displayName?: string; role?: StaffRoleCode };

/** Edits a staff account's name and role. A role change is confirmed first: it ends the session. */
export function EditStaffDialog({ account }: { account: StaffAccount }) {
  const [open, setOpen] = useVisitState(false);
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [confirming, setConfirming] = useState(false);
  const update = useApiMutation(
    (body: Changes) =>
      withPlainErrors(() =>
        apiFetch<StaffAccount>(`/admin/users/${account.id}`, json(body, 'PATCH')),
      ),
    { success: 'Account updated.', invalidate: INVALIDATE, onSuccess: () => setOpen(false) },
  );
  const errors = fieldErrors(update.error);
  const roleChanged = role !== (account.role?.code ?? '');
  const changes: Changes = {
    ...(name.trim() !== (account.displayName ?? '') ? { displayName: name.trim() } : {}),
    ...(roleChanged ? { role: role as StaffRoleCode } : {}),
  };
  const shownName = account.displayName ?? account.username;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (update.isPending) return;
        setOpen(next);
        if (next) {
          setName(account.displayName ?? '');
          setRole(account.role?.code ?? '');
          setConfirming(false);
          update.reset();
        }
      }}
    >
      <DialogTrigger render={<Button variant="outline" size="sm" />}>
        <Pencil aria-hidden />
        Edit<span className="sr-only"> {account.username}</span>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={onSubmit(() => {
            if (roleChanged && !confirming) setConfirming(true);
            else update.mutate(changes);
          })}
        >
          <DialogHeader>
            <DialogTitle>
              {confirming ? `Change the role of ${shownName}?` : `Edit ${account.username}`}
            </DialogTitle>
            <DialogDescription>
              {confirming
                ? `From ${account.role?.name ?? 'no role'} to ${roleName(role)}.`
                : 'The username cannot be changed.'}
            </DialogDescription>
          </DialogHeader>
          {confirming ? (
            <Alert>
              <TriangleAlert aria-hidden />
              <AlertTitle>They are signed out everywhere</AlertTitle>
              <AlertDescription>
                Any page they have open closes, and work not saved there is lost. After signing in
                again with the same password they can do only what {roleName(role)} allows.{' '}
                {roleHint(role)}
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <Field label="Name" required error={errors.displayName}>
                {(p) => (
                  <Input
                    {...p}
                    maxLength={120}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                )}
              </Field>
              <Field
                label="Role"
                required={Boolean(account.role)}
                hint={account.isSelf ? 'Another Admin must change your role.' : roleHint(role)}
                error={errors.role}
              >
                {(p) => (
                  <NativeSelect
                    {...p}
                    value={role}
                    disabled={account.isSelf}
                    onChange={(e) => setRole(e.target.value)}
                  >
                    {account.role ? null : (
                      <option value="" disabled>
                        No role yet
                      </option>
                    )}
                    <RoleOptions />
                  </NativeSelect>
                )}
              </Field>
            </>
          )}
          <FormError
            error={update.error}
            shown={!confirming && Boolean(errors.displayName || errors.role)}
          />
          <DialogFooter>
            {confirming ? (
              <Button
                key="back"
                type="button"
                autoFocus
                variant="outline"
                disabled={update.isPending}
                onClick={() => {
                  setConfirming(false);
                  update.reset();
                }}
              >
                Back
              </Button>
            ) : null}
            <Button
              key={confirming ? 'confirm' : 'save'}
              type="submit"
              disabled={update.isPending || Object.keys(changes).length === 0 || !name.trim()}
              aria-busy={update.isPending}
            >
              {update.isPending ? <Spinner /> : null}
              {confirming ? 'Change role' : 'Save changes'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
