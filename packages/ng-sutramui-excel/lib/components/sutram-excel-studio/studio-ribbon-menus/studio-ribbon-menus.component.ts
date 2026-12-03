import {
  Component,
  Input,
  Output,
  EventEmitter,
  ViewChild,
  ElementRef,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  OnDestroy
} from '@angular/core';
import { OverlayPanel } from 'primeng/overlaypanel';

export type StudioTopTab = 'home' | 'tables' | 'reports' | 'settings';

@Component({
  selector: 'studio-ribbon-menus',
  templateUrl: './studio-ribbon-menus.component.html',
  styleUrls: ['./studio-ribbon-menus.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class StudioRibbonMenusComponent implements OnDestroy {
  @Input() activeTopTab: StudioTopTab = 'home';
  @Input() isRibbonCollapsed: boolean = false;
  @Input() permittedTablesCount: number = 0;
  @Input() reportsCount: number = 0;

  // Dynamic Catalog Data
  @Input() tables: Array<{ table: string; display_name: string }> = [];
  @Input() reports: any[] = [];
  @Input() openTableNames: Set<string> = new Set<string>();
  @Input() openReportIds: Set<string> = new Set<string>();
  @Input() favoriteTables: Set<string> = new Set<string>();
  @Input() favoriteReports: Set<string> = new Set<string>();

  // Active Context & State Flags
  @Input() isAdmin: boolean = false;
  @Input() canUseOcr: boolean = false;
  @Input() isCurrentSheetRough: boolean = true;
  @Input() isCurrentSheetTable: boolean = false;
  @Input() currentActiveSheetTitle: string = '';
  @Input() visibleHeadersCount: number = 0;
  @Input() isBoldActive: boolean = false;
  @Input() textAlign: 'left' | 'center' | 'right' = 'left';
  @Input() filtersEnabled: boolean = false;
  @Input() sortingEnabled: boolean = false;
  @Input() activeFilterCriteriaCount: number = 0;
  @Input() isHeaderFrozen: boolean = true;
  @Input() frozenColCount: number = 0;
  @Input() isExportingExcel: boolean = false;
  @Input() isPasswordColumnActive: boolean = false;
  @Input() isCurrentColumnUnmasked: boolean = false;
  @Input() isCurrentCellUnmasked: boolean = false;
  @Input() activeInSheetTool: 'ui_sutras' | 'db_triggers' | 'reminders' | 'filter_wizard' | null = null;
  @Input() booleanDisplayStyle: 'checkbox' | 'badge' = 'checkbox';

  // Tab Navigation & Action Emitters
  @Output() tabLabelClick = new EventEmitter<StudioTopTab>();
  @Output() action = new EventEmitter<{ type: string; payload?: any; event?: any; target?: any }>();
  @Output() openTable = new EventEmitter<string>();
  @Output() openTableActionMenu = new EventEmitter<{ event: MouseEvent; table: { table: string; display_name: string } }>();
  @Output() openReport = new EventEmitter<any>();
  @Output() toggleFavoriteReport = new EventEmitter<{ reportId: string; event: MouseEvent }>();

  @ViewChild('homePanel') homePanel?: OverlayPanel;
  @ViewChild('tablesPanel') tablesPanel?: OverlayPanel;
  @ViewChild('reportsPanel') reportsPanel?: OverlayPanel;
  @ViewChild('settingsPanel') settingsPanel?: OverlayPanel;
  @ViewChild('tablesSearchInput') tablesSearchInput?: ElementRef<HTMLInputElement>;
  @ViewChild('reportsSearchInput') reportsSearchInput?: ElementRef<HTMLInputElement>;

  public tableMenuFilter: string = '';
  public reportMenuFilter: string = '';
  public openMenuKey: StudioTopTab | null = null;
  public activeSubmenu: string | null = null;

  // Floating catalog submenu state (positioned outside scroll container so never clipped horizontally)
  public hoveredTable: { table: string; display_name: string } | null = null;
  public hoveredTableTop: number = 0;
  public hoveredReport: any | null = null;
  public hoveredReportTop: number = 0;

  private hoverTimer: any = null;
  private closeTimer: any = null;
  private lastAnchorEl: HTMLElement | null = null;

  constructor(private cdr: ChangeDetectorRef) {}

  public ngOnDestroy(): void {
    this.clearTimers();
  }

  public get filteredMenuTables(): Array<{ table: string; display_name: string }> {
    const q = (this.tableMenuFilter || '').toLowerCase().trim();
    if (!q) return this.tables || [];
    return (this.tables || []).filter(t =>
      t.table.toLowerCase().includes(q) ||
      (t.display_name && t.display_name.toLowerCase().includes(q))
    );
  }

  public get filteredMenuReports(): any[] {
    const q = (this.reportMenuFilter || '').toLowerCase().trim();
    if (!q) return this.reports || [];
    return (this.reports || []).filter(r =>
      (r.title && r.title.toLowerCase().includes(q)) ||
      (r.display_name && r.display_name.toLowerCase().includes(q)) ||
      (r.table && r.table.toLowerCase().includes(q))
    );
  }

  public onLabelClick(tab: StudioTopTab): void {
    this.hideAllPopups();
    this.tabLabelClick.emit(tab);
  }

  public onArrowClick(tab: StudioTopTab, event: MouseEvent): void {
    event.stopPropagation();
    event.preventDefault();
    this.clearTimers();
    const anchor = (event.currentTarget as HTMLElement)?.closest('.ribbon-split-tab') as HTMLElement || (event.currentTarget as HTMLElement);
    if (this.openMenuKey === tab) {
      this.hideAllPopups();
      return;
    }
    this.openMenuForTab(tab, anchor);
  }

  public onArrowMouseEnter(tab: StudioTopTab, event: MouseEvent): void {
    this.clearTimers();
    const anchor = (event.currentTarget as HTMLElement)?.closest('.ribbon-split-tab') as HTMLElement || (event.currentTarget as HTMLElement);
    if (this.openMenuKey && this.openMenuKey !== tab) {
      this.openMenuForTab(tab, anchor);
      return;
    }
    if (!this.openMenuKey) {
      this.hoverTimer = setTimeout(() => {
        this.openMenuForTab(tab, anchor);
      }, 110);
    }
  }

  public onArrowMouseLeave(): void {
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    this.scheduleAutoClose();
  }

  public cancelCloseTimer(): void {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  public scheduleAutoClose(): void {
    this.cancelCloseTimer();
    this.closeTimer = setTimeout(() => {
      const hovered = document.querySelector(
        '.sutram-studio-menu-panel:hover, .ribbon-tab-arrow:hover'
      );
      const activeEl = document.activeElement;
      const focusedInsideMenu = activeEl && activeEl.closest('.sutram-studio-menu-panel');
      if (!hovered && !focusedInsideMenu) {
        this.hideAllPopups();
      }
    }, 260);
  }

  public onPopupHide(tab: StudioTopTab): void {
    if (this.openMenuKey === tab) {
      this.openMenuKey = null;
      this.activeSubmenu = null;
      this.hoveredTable = null;
      this.hoveredReport = null;
      this.cdr.markForCheck();
    }
  }

  public focusCatalogSearch(tab: 'tables' | 'reports'): void {
    setTimeout(() => {
      const ref = tab === 'tables' ? this.tablesSearchInput : this.reportsSearchInput;
      ref?.nativeElement?.focus();
    }, 30);
  }

  public onTableRowHover(tbl: { table: string; display_name: string }, event: MouseEvent): void {
    const rowEl = event.currentTarget as HTMLElement;
    const wrapEl = rowEl?.closest('.catalog-menu-wrap') as HTMLElement;
    if (rowEl && wrapEl) {
      const rowRect = rowEl.getBoundingClientRect();
      const wrapRect = wrapEl.getBoundingClientRect();
      this.hoveredTableTop = Math.max(0, Math.min(rowRect.top - wrapRect.top - 4, wrapEl.clientHeight - 90));
    }
    this.hoveredTable = tbl;
  }

  public onReportRowHover(rep: any, event: MouseEvent): void {
    const rowEl = event.currentTarget as HTMLElement;
    const wrapEl = rowEl?.closest('.catalog-menu-wrap') as HTMLElement;
    if (rowEl && wrapEl) {
      const rowRect = rowEl.getBoundingClientRect();
      const wrapRect = wrapEl.getBoundingClientRect();
      this.hoveredReportTop = Math.max(0, Math.min(rowRect.top - wrapRect.top - 4, wrapEl.clientHeight - 70));
    }
    this.hoveredReport = rep;
  }

  public runAction(type: string, payload?: any, event?: MouseEvent, keepOpen: boolean = false): void {
    if (event) {
      event.stopPropagation();
    }
    const anchor = this.lastAnchorEl;
    if (!keepOpen) {
      this.hideAllPopups();
    }
    this.action.emit({
      type,
      payload,
      event,
      target: anchor
    });
  }

  public selectTableFromMenu(tableName: string, event?: MouseEvent): void {
    event?.stopPropagation();
    this.hideAllPopups();
    this.openTable.emit(tableName);
  }

  public triggerCreateTable(event?: MouseEvent): void {
    event?.stopPropagation();
    this.runAction('createTable', null, event);
  }

  public selectReportFromMenu(rep: any, event?: MouseEvent): void {
    event?.stopPropagation();
    this.hideAllPopups();
    this.openReport.emit(rep);
  }

  public onToggleFavReport(reportId: string, event: MouseEvent): void {
    event.stopPropagation();
    event.preventDefault();
    this.toggleFavoriteReport.emit({ reportId, event });
  }

  public hideAllPopups(): void {
    this.clearTimers();
    this.homePanel?.hide();
    this.tablesPanel?.hide();
    this.reportsPanel?.hide();
    this.settingsPanel?.hide();
    this.openMenuKey = null;
    this.activeSubmenu = null;
    this.hoveredTable = null;
    this.hoveredReport = null;
    this.cdr.detectChanges();
  }

  private openMenuForTab(tab: StudioTopTab, anchorEl: HTMLElement): void {
    this.hideOtherPopups(tab);
    this.lastAnchorEl = anchorEl;
    this.openMenuKey = tab;
    this.activeSubmenu = null;
    this.hoveredTable = null;
    this.hoveredReport = null;

    if (tab === 'home') {
      this.homePanel?.show(null, anchorEl);
    } else if (tab === 'tables') {
      this.tableMenuFilter = '';
      this.tablesPanel?.show(null, anchorEl);
    } else if (tab === 'reports') {
      this.reportMenuFilter = '';
      this.reportsPanel?.show(null, anchorEl);
    } else if (tab === 'settings') {
      this.settingsPanel?.show(null, anchorEl);
    }
    this.cdr.detectChanges();
  }

  private hideOtherPopups(except: StudioTopTab): void {
    if (except !== 'home') this.homePanel?.hide();
    if (except !== 'tables') this.tablesPanel?.hide();
    if (except !== 'reports') this.reportsPanel?.hide();
    if (except !== 'settings') this.settingsPanel?.hide();
  }

  private clearTimers(): void {
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    this.cancelCloseTimer();
  }
}

