/**
 * The tabs of one attempt, in the order they opened: which one is first
 * (`FIRST_SCREEN`, where the test's `screen` goes), and the id each has as a
 * screen of the engine contract. Which one is shown is the session binding's
 * page, so `AttemptSession` keeps it.
 */

import { FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import type { AttemptTab } from './attempt-session.ts';
import { invalidState } from './support.ts';
import { NO_PAGE_OPEN } from './tab-target.ts';

/** The attempt, the app, or an explicit replacement for a closed first tab. */
export type TabOrigin = 'attempt' | 'app' | 'first' | 'blank';

/** The failure of a call that names a tab that closed, or an id that names none: the two read the same once a tab is forgotten. */
export function closedScreen(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

/** What the set reads of a tab: whether its page closed, and the references it forgets with it. */
interface SetTab {
  readonly page: { isClosed(): boolean };
  readonly refs: { clear(): void };
}

export class TabSet<Tab extends SetTab = AttemptTab> {
  private list: Tab[] = [];
  private readonly ids = new Map<Tab, string>();
  private readonly byId = new Map<string, Tab>();
  /** Counts the tabs of the attempt, so an id is never given twice in it. */
  private ordinal = 0;
  /** Kept once it has closed, so a call naming it fails instead of reading another tab. */
  private first: Tab | undefined;

  /** The tabs whose close has not been read yet, in the order they opened. */
  get open(): readonly Tab[] {
    return this.list;
  }

  /** Whether any tab has a page that is still open: a page can close a turn before its tab is dropped. */
  get anyOpen(): boolean {
    return this.list.some((tab) => !tab.page.isClosed());
  }

  /**
   * Takes a tab that opened. One the attempt opened is the first when there
   * has been none, or none is open, whatever closed before it. One the app
   * opened never is: whether it opened before or after the last tab closed
   * is the browser's event order, which decides nothing here.
   */
  add(tab: Tab, origin: TabOrigin): void {
    if (origin === 'first' || (origin === 'attempt' && (this.first === undefined || !this.anyOpen))) this.first = tab;
    this.ordinal += 1;
    const id = `tab-${String(this.ordinal)}`;
    this.ids.set(tab, id);
    this.byId.set(id, tab);
    this.list.push(tab);
  }

  /** Only a navigation of the pinned screen replaces a closed first tab while others remain. */
  get firstOpen(): boolean {
    return this.first !== undefined && this.ids.has(this.first) && !this.first.page.isClosed();
  }

  /** Forgets a tab that closed, with the nodes read on it. */
  drop(tab: Tab): void {
    tab.refs.clear();
    const id = this.ids.get(tab);
    if (id === undefined) return;
    this.ids.delete(tab);
    this.byId.delete(id);
    this.list.splice(this.list.indexOf(tab), 1);
  }

  /** Forgets every tab, and with them the first: the next one the attempt opens is the first. */
  dropAll(): void {
    for (const tab of this.list) tab.refs.clear();
    this.list = [];
    this.ids.clear();
    this.byId.clear();
    this.first = undefined;
  }

  /**
   * The tab a screen id names, `FIRST_SCREEN` among them. A tab that closed
   * is never answered with another. With no tab open the first one is not
   * lost: the next one the attempt opens takes its place.
   */
  named(screen: string): Tab {
    if (screen === FIRST_SCREEN && (this.first === undefined || !this.anyOpen)) throw invalidState(NO_PAGE_OPEN);
    const tab = screen === FIRST_SCREEN ? this.first : this.byId.get(screen);
    if (tab === undefined || !this.ids.has(tab)) throw closedScreen(screen);
    return tab;
  }

  has(tab: Tab): boolean {
    return this.ids.has(tab);
  }

  /** The id an open tab has as a screen. */
  idOf(tab: Tab): string {
    const id = this.ids.get(tab);
    if (id === undefined) throw new TestError('ACTION_FAILED', 'the tab has closed');
    return id;
  }

  isFirst(tab: Tab): boolean {
    return this.first === tab;
  }
}
