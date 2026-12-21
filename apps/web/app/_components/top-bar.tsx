'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, NotificationBell } from '@cog/design-system';
import type { HistoryItem, QuickCreateResponse } from '@cog/contracts';
import { shellProjectIdOf } from '../../lib/nav';
import { creatableFor, quickHref } from '../../lib/quick-create';
import { ThemeControl } from './theme';
import { signOut } from '../actions/session';

/**
 * The top bar — a 48px dark island across the whole window
 * (`docs/design/03-navigation.html`, `build/css-shell.mjs`).
 *
 * It carries `data-theme="dark"`, so every token on it resolves to the dark
 * set in both themes: navy from the brand's subtlest dark surface, the lifted
 * fill an alpha neutral over it. Left to right: the menu button (under 640px),
 * a 200px brand column over the sidebar, the project switcher, the recent
 * history clock, the search on the lifted fill with its scope; then at the
 * right the demo notice when the tenant is one, the tenant's name, a divider,
 * the quick-create square (the brand's mark colour under the light set's
 * inverse ink — two islands), the bell with its count, the gear, and a 28px
 * avatar opening the account menu.
 *
 * Every count on the bar is the server's, passed in. The three popovers here
 * — history, the square's menu, the account menu — are the browser's three
 * pieces of state; the switcher and the search own theirs.
 *
 * The bar folds on its own width (styles.css, the bar's ladder): under 1300
 * the tenant's name is only in the account menu and the demo note is its
 * dot; under 1000 the history goes; under 760 the search is its button;
 * under 640 the phone bar — menu, the project's code, search, bell, avatar.
 */
export function TopBar({
  projects,
  switcher,
  search,
  tenantName,
  demo,
  unread,
  inbox,
  history,
  quickCreate,
  who,
  settings,
  singleKey,
  onHelp,
  onMenu,
  menuOpen,
}: {
  /** The projects the layout read for this person: an address's `?projectId=` is the shell's project only when it is one (N-18). */
  projects: ReadonlyArray<{ readonly id: string }>;
  switcher: ReactNode;
  search: ReactNode;
  tenantName: string;
  demo: boolean;
  unread: number;
  inbox: ReactNode;
  history: readonly HistoryItem[];
  quickCreate: QuickCreateResponse | null;
  who: { readonly name: string; readonly role: string };
  /** Whether the person holds a power the Settings hub answers to: the gear is drawn only then. */
  settings: boolean;
  /** Whether single-key shortcuts are on: "New · C" is promised only then, and the shortcut list is reached from the account menu when they are not. */
  singleKey: boolean;
  /** Opens the keyboard list, which `?` does when shortcuts are on. */
  onHelp: () => void;
  onMenu: () => void;
  menuOpen: boolean;
}): ReactNode {
  const pathname = usePathname();
  // the project the shell is inside, by its path or as Measurements & imprest names it (N-18): the New menu offers its items
  const projectId = shellProjectIdOf(pathname, useSearchParams(), projects);
  const creatable = creatableFor(quickCreate, projectId);
  return (
    <header className="topbar" data-theme="dark" data-app="web">
      <button
        className="btn icon ghost nav-open"
        type="button"
        aria-label={menuOpen ? 'Close the menu' : 'Open menu'}
        aria-expanded={menuOpen}
        onClick={onMenu}
      >
        <Icon name={menuOpen ? 'x' : 'menu'} />
      </button>
      <Link className="brand-bar" href="/" aria-label={`${tenantName}, home`} title={tenantName}>
        <span
          className="mark"
          aria-hidden="true"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontWeight: 700,
            fontSize: 11,
            letterSpacing: '0.04em',
            borderRadius: 6,
          }}
        >
          {tenantName
            .split(/\s+/)
            .filter(Boolean)
            .slice(0, 2)
            .map((w) => w[0]?.toUpperCase() ?? '')
            .join('') || 'CG'}
        </span>
        <span
          className="brand-t"
          style={{
            maxWidth: 165,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {tenantName}
        </span>
      </Link>
      {switcher}
      {switcher !== null ? (
      <Popover
        className="history-wrap"
        button={(open, toggle) => (
          <button className="btn icon ghost history" type="button" aria-haspopup="dialog" aria-expanded={open} aria-label="Recent history" onClick={toggle}>
            <Icon name="clock" />
          </button>
        )}
      >
        <div className="popup history-pop page-theme" role="dialog" aria-label="Recent history">
          <p className="menu-t">Recently opened</p>
          {history.length === 0 ? (
            <p className="menu-none">Nothing opened yet. The records you open appear here, newest first.</p>
          ) : (
            <ul className="menu">
              {history.map((h) => (
                <li key={`${h.kind}-${h.id}`} role="none">
                  <Link className="menu-i" role="menuitem" href={h.href}>
                    <Icon name={ICON_OF[h.kind] ?? 'doc'} />
                    <span className="menu-c">
                      <span>{h.title}</span>
                      <small>
                        {[h.subtitle, h.projectCode].filter((s) => s !== null && s !== '').join(' · ')}
                      </small>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Popover>
      ) : null}
      {search}
      <span className="spacer" />
      {demo ? (
        <span className="demo-note" title="This organisation is a demonstration. Nothing in it is real.">
          <i className="dot" aria-hidden="true" />
          <span className="demo-t">Demo organisation</span>
        </span>
      ) : null}
      {quickCreate !== null ? (
      <>
      <span className="bar-div" role="presentation" />
      <Popover
        className="new-wrap"
        button={(open, toggle) => (
          <button className="new-sq" type="button" aria-haspopup="menu" aria-expanded={open} aria-label={singleKey ? 'New · C' : 'New'} title={singleKey ? 'New · C' : 'New'} onClick={toggle}>
            <span className="ico" data-theme="light">
              <Icon name="plus" />
            </span>
          </button>
        )}
      >
        <div className="popup new-menu page-theme" role="menu" aria-label="New">
          {creatable.length === 0 ? (
            <p className="menu-none">Nothing you can create from here.</p>
          ) : (
            creatable.map((g) => (
              <div key={g.section}>
                <p className="menu-t">{g.section}</p>
                <ul className="menu">
                  {g.items.map((item) => (
                    <li key={item.key} role="none">
                      <Link className="menu-i" role="menuitem" href={quickHref(item, projectId)}>
                        <span className="menu-c">
                          <span>{item.label}</span>
                          <small>{item.projectScoped ? (projectId === null ? 'on a project — you choose which' : 'on this project') : 'the firm’s'}</small>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </div>
      </Popover>
      </>
      ) : null}
      {inbox === null ? (
        <NotificationBell count={unread} href="/notifications" />
      ) : (
        <Popover
          className="bell-wrap"
          button={(open, toggle) => (
            <button className="btn icon ghost bell" type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={`Notifications, ${String(unread)} unread`} onClick={toggle}>
              <Icon name="bell" />
              {unread === 0 ? null : (
                <span className="badge important" aria-hidden="true">
                  {unread}
                </span>
              )}
            </button>
          )}
        >
          <div className="page-theme bell-pop">{inbox}</div>
        </Popover>
      )}
      {settings ? (
        <Link className="btn icon ghost settings-link" href="/settings" aria-label="Settings" {...(pathname.startsWith('/settings') ? { 'aria-current': 'page' as const } : {})}>
          <Icon name="settings" />
        </Link>
      ) : null}
      <Popover
        className="me-wrap"
        button={(open, toggle) => (
          <button className="me" type="button" aria-haspopup="menu" aria-expanded={open} aria-label={`Account menu for ${who.name}, ${who.role}`} onClick={toggle}>
            <span className="avatar">{who.name.slice(0, 1).toUpperCase()}</span>
          </button>
        )}
      >
        {(close) => (
        <div className="popup me-pop page-theme" role="menu" aria-label="Account">
          <p className="menu-t">{who.name}</p>
          <p className="menu-sub">{who.role}</p>
          <p className="menu-org" title="The organisation signed in">
            {tenantName}
          </p>
          <ul className="menu">
            <li role="none">
              <Link className="menu-i" role="menuitem" href="/preferences">
                <Icon name="cog" />
                <span className="menu-c">
                  <span>Your preferences</span>
                  <small>Keyboard, columns, the sidebar</small>
                </span>
              </Link>
            </li>
            {singleKey ? null : (
              <li role="none">
                <button
                  className="menu-i"
                  role="menuitem"
                  type="button"
                  onClick={() => {
                    close();
                    onHelp();
                  }}
                >
                  <Icon name="doc" />
                  <span className="menu-c">
                    <span>Keyboard shortcuts</span>
                    <small>The list <kbd>?</kbd> opens when shortcuts are on</small>
                  </span>
                </button>
              </li>
            )}
          </ul>
          <div className="menu-theme">
            <ThemeControl />
          </div>
          <form action={signOut} className="menu-foot">
            <button type="submit" className="btn sm ghost">
              Sign out
            </button>
          </form>
        </div>
        )}
      </Popover>
    </header>
  );
}

const ICON_OF: Readonly<Record<string, 'cart' | 'bill' | 'projects' | 'users' | 'doc' | 'sales' | 'rupee' | 'site' | 'check-sq'>> = {
  order: 'cart',
  bill: 'bill',
  invoice: 'bill',
  payment: 'rupee',
  holding: 'rupee',
  project: 'projects',
  vendor: 'users',
  lead: 'sales',
  document: 'doc',
  report: 'site',
  task: 'check-sq',
  'boq-line': 'doc',
  page: 'doc',
};

/** A button and the popover it opens; Esc or a click outside closes it and Esc returns focus. */
function Popover({
  className,
  button,
  children,
}: {
  className: string;
  button: (open: boolean, toggle: () => void) => ReactNode;
  /** What the popover holds; given a way to close it, for an item that does something other than navigate. */
  children: ReactNode | ((close: () => void) => ReactNode);
}): ReactNode {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const pathname = usePathname();
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (wrap.current !== null && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpen(false);
        wrap.current?.querySelector<HTMLElement>('button')?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={wrap} className={className}>
      {button(open, () => setOpen((o) => !o))}
      {open ? (typeof children === 'function' ? children(() => setOpen(false)) : children) : null}
    </div>
  );
}
