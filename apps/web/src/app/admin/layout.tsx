'use client';

import {
  CalendarRange,
  FileSignature,
  ChartNoAxesColumn,
  ClipboardList,
  KeyRound,
  LayoutDashboard,
  RefreshCw,
  ScrollText,
  Search,
  UserCog,
  Users,
  UsersRound,
} from 'lucide-react';
import { AppShell, type NavItem } from '@/components/app/app-shell';

/** Each page's permission is in lib/permissions.ts; the shell shows only what the user may open. */
const NAV: NavItem[] = [
  { href: '/admin', label: 'Dashboard', icon: LayoutDashboard, exact: true },
  { href: '/admin/generations', label: 'Generations', icon: CalendarRange },
  { href: '/admin/students', label: 'Students', icon: Users },
  { href: '/admin/followup', label: 'Follow-up', icon: ClipboardList },
  {
    href: '/admin/followup/students',
    label: 'Find a student',
    icon: Search,
    insteadOf: '/admin/students',
  },
  { href: '/admin/monitoring', label: 'Subject monitoring', icon: ChartNoAxesColumn },
  { href: '/admin/sync', label: 'Sync center', icon: RefreshCw },
  { href: '/admin/transcript-settings', label: 'Transcript settings', icon: FileSignature },
  { href: '/admin/users', label: 'Staff accounts', icon: UsersRound },
  { href: '/admin/student-accounts', label: 'Student accounts', icon: KeyRound },
  { href: '/admin/audit', label: 'Audit log', icon: ScrollText },
];

const FOOTER: NavItem[] = [{ href: '/admin/account', label: 'Account', icon: UserCog }];

export default function AdminLayout({ children }: LayoutProps<'/admin'>) {
  return (
    <AppShell portal="staff" subtitle="Administration" nav={NAV} footerNav={FOOTER}>
      {children}
    </AppShell>
  );
}
