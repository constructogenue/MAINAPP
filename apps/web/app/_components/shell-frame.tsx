'use client';

import Link from 'next/link';
import dynamic from 'next/dynamic';
import { usePathname, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import type { HistoryItem, Preferences, QuickCreateResponse } from '@cog/contracts';
import { ActionAnswers, Icon } from '@cog/design-system';
import type { Terms } from '@cog/design-system';
import type { Entitled, NavCounts } from '../../lib/nav';
import { shellProjectIdOf } from '../../lib/nav';
import { ArriveAtForm } from './arrive-at-form';
import { ExportRefused } from './export-refused';
import { ScopeSwitcher } from './scope-switcher';
import { Search } from './search';
import { SideNav, type ProjectLite } from './side-nav';
import { TopBar } from './top-bar';
import { KeyboardHelp } from './keyboard-help';
import { InstallPwa } from './install-pwa';

const HrmsPopupApp = dynamic(() => import('../(shell)/hrms/page'), { ssr: false });

/**
 * The frame: the bar across the window, the sidebar beside the page, the
 * sidebar as a sheet under a phone width, and the keyboard model's global keys.
 *
 * `13-decisions.html`, "Keyboard": `/` focuses the search (owned by `Search`),
 * `?` opens the list, Esc closes the top-most thing and never navigates. Both
 * single-character keys obey the person's switch (Your preferences › Keyboard,
 * WCAG 2.1.4): with it off they type themselves and the list stays in the
 * account menu. A decision is never a single keystroke — nothing here binds
 * Approve or Decline.
 */
export function ShellFrame({
  who,
  counts,
  projects,
  projectsRead,
  mine,
  recent,
  history,
  prefs,
  quickCreate,
  tenantName,
  demo,
  unread,
  inbox,
  person,
  terms,
  children,
}: {
  who: Entitled;
  counts: NavCounts | null;
  projects: readonly ProjectLite[];
  projectsRead: 'ok' | 'refused' | 'unreachable';
  mine: readonly string[];
  recent: readonly string[];
  history: readonly HistoryItem[];
  prefs: Preferences | null;
  quickCreate: QuickCreateResponse | null;
  tenantName: string;
  demo: boolean;
  unread: number;
  /** The panel the bell opens, rendered by the layout; null when the inbox could not be read. */
  inbox: ReactNode;
  person: { readonly name: string; readonly role: string };
  /** The firm's words (Settings › Terminology), read once by the layout. */
  terms: Terms;
  children: ReactNode;
}): ReactNode {
  const [menu, setMenu] = useState(false);
  const help = useRef<HTMLDialogElement>(null);
  const pathname = usePathname();
  const search = useSearchParams();
  const singleKey = prefs?.singleKeyShortcuts ?? true;

  useEffect(() => setMenu(false), [pathname]);

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const editing =
        target !== null &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (event.key === '?' && !editing && singleKey) {
        event.preventDefault();
        help.current?.showModal();
      } else if ((event.key ?? '').toLowerCase() === 'c' && !editing && singleKey && help.current?.open !== true) {
        // "New · C": the square's own button, so the menu is the one a click opens; a menu or dialog already up keeps the key
        const square = document.querySelector<HTMLButtonElement>('header.topbar button.new-sq');
        if (square !== null && square.getAttribute('aria-expanded') !== 'true' && document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') === null) {
          event.preventDefault();
          square.click();
        }
      } else if (event.key === 'Escape') {
        if (help.current?.open === true) help.current.close();
        else if (menu) setMenu(false);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, singleKey]);

  // the path names a project the server would not resolve: the switcher holds the server's words. On Measurements & imprest
  // the address names one by `?projectId=` (N-18), and the shell takes it only when it is one of these projects, so there it
  // is the project or the firm and never held; read as the sidebar, the bar, the switcher and the search read it
  const projectId = shellProjectIdOf(pathname, search, projects);
  const isHrmsOnly = !['projects', 'crm', 'purchase_orders', 'payments', 'client_billing', 'operations', 'vendors'].some((m) =>
    who.modules.includes(m),
  );
  const [hrmsOpen, setHrmsOpen] = useState(false);

  useEffect(() => {
    if (!hrmsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHrmsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hrmsOpen]);
  const held =
    projectId === null || projects.some((p) => p.id === projectId)
      ? null
      : projectsRead === 'unreachable'
        ? 'Can’t reach the server'
        : projectsRead === 'refused'
          ? 'A project you can’t open'
          : 'Project not found';

  return (
    <div className="app" {...(menu ? { 'data-menu': 'open' } : {})} data-shortcuts={singleKey ? 'on' : 'off'}>
      <a className="skip" href="#content">
        Skip to content
      </a>
      <TopBar
        projects={isHrmsOnly ? [] : projects}
        switcher={isHrmsOnly ? null : <ScopeSwitcher projects={projects} mine={mine} recent={recent} held={held} />}
        search={isHrmsOnly ? null : <Search projects={projects} singleKey={singleKey} terms={terms} />}
        tenantName={tenantName}
        demo={demo}
        unread={unread}
        inbox={inbox}
        history={isHrmsOnly ? [] : history}
        quickCreate={isHrmsOnly ? null : quickCreate}
        who={person}
        // the gear leads to the Settings hub, which answers to `manage_settings` (`lib/routes.ts`): drawn for who holds it
        settings={who.actions.includes('manage_settings')}
        singleKey={singleKey}
        onHelp={() => help.current?.showModal()}
        onMenu={() => setMenu((m) => !m)}
        menuOpen={menu}
      />
      <div className="body">
        {/* the page first, the sidebar after it in the DOM and before it on screen (`.side { order: -1 }`) —
            a person who lives on one screen tabs into the work far more often than into the navigation */}
        <div className="main">
          <main className="page" id="content" tabIndex={-1}>
            <ActionAnswers place={pathname} />
            <Suspense fallback={null}>
              <ArriveAtForm />
              <ExportRefused />
            </Suspense>
            {children}
            <InstallPwa />
            <footer
              style={{
                marginTop: 28,
                padding: '10px 16px 18px',
                textAlign: 'center',
                fontSize: 11,
                letterSpacing: '0.03em',
                opacity: 0.55,
              }}
            >
              Powered by Construct-O-Genie
            </footer>
          </main>
        </div>
        <div
          style={{ display: 'contents' }}
          onClickCapture={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
            const anchor = (e.target as HTMLElement | null)?.closest('a[href="/hrms"]');
            if (anchor) {
              e.preventDefault();
              setMenu(false);
              setHrmsOpen(true);
            }
          }}
        >
          <SideNav
            who={who}
            counts={counts}
            projects={projects}
            open={prefs?.sidebar.open ?? []}
            collapsed={prefs?.sidebar.collapsed ?? false}
            configureHref="/settings/modules"
            quickCreate={quickCreate}
            terms={terms}
          />
        </div>
      </div>
      {menu ? <div className="scrim" aria-hidden="true" onClick={() => setMenu(false)} /> : null}
      <nav className="mobile-dock" aria-label="Mobile navigation">
        {isHrmsOnly ? (
          <>
            <Link
              className="mobile-dock-item"
              href={who.modules.includes('hrms') ? '/hrms' : '/my-hrms'}
              {...(pathname === '/my-hrms' || pathname === '/hrms' ? { 'aria-current': 'page' as const } : {})}
            >
              <Icon name="users" />
              <span>{who.modules.includes('hrms') ? 'HRMS' : 'My HRMS'}</span>
            </Link>
            <Link className="mobile-dock-item" href="/notifications" {...(pathname === '/notifications' ? { 'aria-current': 'page' as const } : {})}>
              <Icon name="bell" />
              <span>Notices</span>
            </Link>
          </>
        ) : (
          <>
            <Link className="mobile-dock-item" href="/" {...(pathname === '/' ? { 'aria-current': 'page' as const } : {})}>
              <Icon name="home" />
              <span>Today</span>
            </Link>
            <Link className="mobile-dock-item" href="/projects" {...(pathname === '/projects' || pathname.startsWith('/projects/') ? { 'aria-current': 'page' as const } : {})}>
              <Icon name="projects" />
              <span>Projects</span>
            </Link>
            <Link className="mobile-dock-item" href="/purchase-orders" {...(pathname === '/purchase-orders' || pathname.startsWith('/purchase-orders/') ? { 'aria-current': 'page' as const } : {})}>
              <Icon name="cart" />
              <span>Orders</span>
            </Link>
            <Link className="mobile-dock-item" href="/money/payments" {...(pathname === '/money/payments' || pathname.startsWith('/money/payments/') ? { 'aria-current': 'page' as const } : {})}>
              <Icon name="rupee" />
              <span>Payments</span>
            </Link>
            <button type="button" className="mobile-dock-item" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              <Icon name={menu ? 'x' : 'menu'} />
              <span>Menu</span>
            </button>
          </>
        )}
      </nav>
      <KeyboardHelp ref={help} singleKey={singleKey} />
      {hrmsOpen ? (
        <div
          className="hrms-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="HRMS & Workforce"
          onClick={(e) => {
            if (e.target === e.currentTarget) setHrmsOpen(false);
          }}
        >
          <div className="hrms-modal">
            <div className="hrms-modal-head">
              <strong>HRMS &amp; Workforce</strong>
              <div className="erp-actions">
                <Link href="/hrms" className="erp-btn erp-btn-sm" onClick={() => setHrmsOpen(false)}>
                  Open full page
                </Link>
                <button type="button" className="erp-btn erp-btn-sm" onClick={() => setHrmsOpen(false)}>
                  Close (Esc)
                </button>
              </div>
            </div>
            <div className="hrms-modal-body">
              <HrmsPopupApp />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
