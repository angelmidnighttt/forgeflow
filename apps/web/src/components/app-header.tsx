'use client';

import { can } from '@forgeflow/contracts';
import { LogOut } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useAuth, useSignedInUser } from '@/features/auth/auth-provider';
import { OrgSwitcher } from '@/features/organizations/components/org-switcher';
import { useRouteOrganization } from '@/features/organizations/organizations-provider';
import { useAwaitingApprovals } from '@/features/remediation/use-awaiting-approvals';
import { cn } from '@/lib/utils';
import { Logo } from './logo';

/** Top bar of the signed-in pages: organization, its sections, the account and sign-out. */
export function AppHeader() {
  const user = useSignedInUser();
  const { signOut } = useAuth();
  const pathname = usePathname();
  const organization = useRouteOrganization();
  const [leaving, setLeaving] = useState(false);
  // Only those who may approve get the count of what awaits them.
  const awaiting = useAwaitingApprovals(
    organization && can(organization.role, 'remediation.approve') ? organization.id : null,
  );

  const nav: Array<{ href: string; label: string; count?: number | null }> = [
    ...(organization
      ? [
          { href: `/orgs/${organization.id}`, label: 'Tổng quan' },
          { href: `/orgs/${organization.id}/projects`, label: 'Project' },
          { href: `/orgs/${organization.id}/incidents`, label: 'Incident' },
          { href: `/orgs/${organization.id}/approvals`, label: 'Phê duyệt', count: awaiting },
          { href: `/orgs/${organization.id}/alerting`, label: 'Cảnh báo' },
          { href: `/orgs/${organization.id}/members`, label: 'Thành viên' },
          { href: `/orgs/${organization.id}/integrations`, label: 'Tích hợp' },
          ...(can(organization.role, 'workflows.read')
            ? [{ href: `/orgs/${organization.id}/workflows`, label: 'Workflow' }]
            : []),
          ...(can(organization.role, 'audit.read')
            ? [{ href: `/orgs/${organization.id}/audit`, label: 'Nhật ký' }]
            : []),
          { href: `/orgs/${organization.id}/settings`, label: 'Cài đặt' },
        ]
      : []),
    { href: '/account', label: 'Tài khoản' },
  ];
  // A section stays highlighted on its subpages (a project's page under Project); the overview,
  // which every organization page is under, only on itself.
  const overview = organization ? `/orgs/${organization.id}` : null;
  const isCurrent = (href: string) =>
    pathname === href || (href !== overview && pathname.startsWith(`${href}/`));

  return (
    <header className="border-b bg-background">
      <div className="mx-auto flex h-14 w-full max-w-5xl items-center gap-2 px-6">
        <Logo />
        <span className="text-muted-foreground">/</span>
        <OrgSwitcher />
        <div className="ml-auto flex min-w-0 items-center gap-3">
          <span className="hidden max-w-64 truncate text-sm text-muted-foreground md:inline">
            {user.email}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={leaving}
            onClick={() => {
              setLeaving(true);
              signOut().catch(() => setLeaving(false));
            }}
          >
            {leaving ? <Spinner /> : <LogOut />}
            Đăng xuất
          </Button>
        </div>
      </div>
      {/* The sections get a row of their own: ten of them do not fit beside the organization and
          the account, and later phases add more. Scrolls sideways when narrower than they are. */}
      <nav className="mx-auto flex w-full max-w-5xl gap-1 overflow-x-auto px-3 pb-2 text-sm">
        {nav.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            aria-current={isCurrent(item.href) ? 'page' : undefined}
            className={cn(
              'shrink-0 rounded-md px-3 py-1.5 whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-foreground',
              isCurrent(item.href) && 'bg-muted font-medium text-foreground',
            )}
          >
            {item.label}
            {item.count ? (
              <span
                className="ml-1.5 rounded-full bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground tabular-nums"
                aria-label={`${item.count} đề xuất chờ phê duyệt`}
              >
                {item.count}
              </span>
            ) : null}
          </Link>
        ))}
      </nav>
    </header>
  );
}
