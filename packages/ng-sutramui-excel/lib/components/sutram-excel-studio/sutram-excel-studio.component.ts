/**
 * sutram-excel-studio.component.ts
 * ─────────────────────────────────────────────────────────────
 * Master Studio Component hosting the toolbar, audit metrics,
 * virtual grid, header scanner, correction sidebar, and streaming importer.
 * ─────────────────────────────────────────────────────────────
 */

import {
  Component,
  Input,
  Output,
  EventEmitter,
  OnInit,
  OnDestroy,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  HostListener,
  ViewChild,
  ElementRef
} from '@angular/core';
import { Subject, Subscription, firstValueFrom } from 'rxjs';
import { debounceTime, distinctUntilChanged } from 'rxjs/operators';
import * as XLSX from 'xlsx';
import { SutramExcelStateService, ImportProgressState } from '../../services/sutram-excel-state.service';
import { SutramExcelApiService } from '../../services/sutram-excel-api.service';
import { SutramExcelScannerService } from '../../services/sutram-excel-scanner.service';
import { SutramAuditService } from '../../services/sutram-audit.service';
import { SutramScanReport, SutramScanMatch, SutramTableConfig, SutramRow, SutramCell, SutramHeaderConfig } from '../../models/sutram-excel.model';
import { SutramGridComponent } from '../sutram-grid/sutram-grid.component';

import { SutramRefCacheService } from '../../services/sutram-ref-cache.service';

export interface StudioConfigColumn {
  key: string;
  name: string;
  short_name?: string;
  col_name?: string;
  group?: string | null;
  is_fk_main?: boolean;
  is_fk_subcol?: boolean;
  is_fk_raw?: boolean;
  ref_table?: string;
  ref_as?: string;
  sub_col_name?: string;
  ref_select?: string[];
  ref_data?: string;
  label?: string;
  display_format?: string | null;
  type: string;
  col_type?: string;
  not_null?: boolean;
  default_selected?: boolean;
  is_temp?: boolean;
  is_virtual?: boolean;
  readonly?: boolean;
}

export interface StudioFkGroup {
  name: string;
  refTable: string;
  columns: StudioConfigColumn[];
  totalCount: number;
  selectedCount: number;
  isAllChecked: boolean;
  isIndeterminate: boolean;
}

export interface StudioSheetTab {
  id: string;
  title: string;
  icon: string;
  type: 'rough' | 'table' | 'report' | 'reminder_inbox' | string;
  tableName?: string;
  reportId?: string;
  isLoaded: boolean;
  recordCount?: number;
  lastSaved?: string;
  isDirty?: boolean;
  isFilteredClone?: boolean;
  cloneContext?: {
    targetTable: string;
    fkCol: string;
    fkName: string;
    sourceTable: string;
    sourcePkVal: any;
    sourceDisplay: string;
  };
}

export interface SavedLocalSheetItem {
  sheetId: string;
  title: string;
  savedAt: string;
  rowCount: number;
  type?: string;
}

@Component({
  selector: 'sutram-excel-studio',
  templateUrl: './sutram-excel-studio.component.html',
  styleUrls: ['./sutram-excel-studio.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class SutramExcelStudioComponent implements OnInit, OnDestroy {
  @Input() set table(tableName: string) {
    if (tableName) {
      this.selectedTableName = tableName;
      if (!this._workspaceInitialized) {
        this._pendingInputTable = tableName;
        return;
      }
      if (this.activeSheetId !== tableName) {
        this.openTableInSheet(tableName);
      }
    }
  }
  @Input() set isDark(val: boolean) {
    this.isDarkMode = !!val;
    if (this.isDarkMode) {
      document.body.classList.add('dark-mode');
      document.body.classList.add('dark-theme');
      document.body.setAttribute('data-theme', 'dark');
      localStorage.setItem('sutram_dark_mode', 'true');
    } else {
      document.body.classList.remove('dark-mode');
      document.body.classList.remove('dark-theme');
      document.body.removeAttribute('data-theme');
      localStorage.setItem('sutram_dark_mode', 'false');
    }
    this.cdr.markForCheck();
  }
  @Input() mode: 'normal' | 'intelligent' = 'intelligent';

  private _apiBase: string = '/_sutram/excel';
  @Input() set apiBase(val: string) {
    this._apiBase = val || '/_sutram/excel';
    if (this.api) {
      this.api.setBaseUri(this._apiBase);
    }
  }
  get apiBase(): string {
    return this._apiBase;
  }

  public getActiveProjectSlug(): string {
    if (this.projectSlug) return this.projectSlug;
    if (this._apiBase && this._apiBase.includes('?')) {
      const q = this._apiBase.split('?')[1] || '';
      const params = new URLSearchParams(q);
      const p = params.get('project');
      if (p) return p;
    }
    try {
      const raw = sessionStorage.getItem('sutram_active_project');
      if (raw) {
        const p = JSON.parse(raw);
        if (p && p.project_slug) return p.project_slug;
      }
    } catch { }
    return 'default';
  }

  public getResolvedProjectSlug(): string {
    return this.getActiveProjectSlug();
  }

  @Output() public tableCreated = new EventEmitter<string>();
  @Output() public openProjectUsersModal = new EventEmitter<void>();

  public openUsersPermissionsModal(): void {
    if (!this.isAdmin) {
      alert('तालिका अधिकार प्रबंधन केवल एडमिन के लिए उपलब्ध है (Admin only).');
      return;
    }
    this.openProjectUsersModal.emit();
  }

  // ── Table Designer Modal State ──────────────────────────────
  public showTableDesignerModal: boolean = false;
  public editTableName: string | null = null;
  public tableActionMenu: {
    visible: boolean;
    x: number;
    y: number;
    table: string;
    displayName: string;
  } = { visible: false, x: 0, y: 0, table: '', displayName: '' };

  public openCreateTable(): void {
    if (!this.isAdmin) {
      alert('Creating tables is admin only.');
      return;
    }
    this.editTableName = null;
    this.showTableDesignerModal = true;
    this.cdr.markForCheck();
  }

  public openEditTable(tableName: string): void {
    this.closeTableActionMenu();
    if (!this.isAdmin) {
      alert('Editing tables is admin only.');
      return;
    }
    this.editTableName = tableName;
    this.showTableDesignerModal = true;
    this.cdr.markForCheck();
  }

  public openTableActionMenu(event: MouseEvent, tbl: { table: string; display_name: string }): void {
    event.preventDefault();
    event.stopPropagation();

    if (this.tableActionMenu.visible && this.tableActionMenu.table === tbl.table) {
      this.closeTableActionMenu();
      return;
    }

    const menuWidth = 170;
    const menuHeight = this.isAdmin ? 120 : 48;
    const target = (event.currentTarget || event.target) as HTMLElement;
    const rect = target?.getBoundingClientRect?.();

    let x = event.type === 'contextmenu' ? event.clientX : (rect ? rect.right - menuWidth : event.clientX);
    let y = event.type === 'contextmenu' ? event.clientY : (rect ? rect.bottom + 4 : event.clientY);

    x = Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8));
    y = y + menuHeight > window.innerHeight ? Math.max(8, y - menuHeight - 8) : y;

    this.tableActionMenu = {
      visible: true,
      x,
      y,
      table: tbl.table,
      displayName: tbl.display_name || tbl.table
    };
    this.cdr.markForCheck();
  }

  public closeTableActionMenu(): void {
    if (this.tableActionMenu.visible) {
      this.tableActionMenu.visible = false;
      this.tableActionMenu.table = '';
      this.cdr.markForCheck();
    }
  }

  public onTableCreated(tableName: string): void {
    this.editTableName = null;
    this.refreshStudioTables(tableName);
    this.tableCreated.emit(tableName);
    this.cdr.markForCheck();
  }

  public onTableUpdated(tableName: string): void {
    this.editTableName = null;
    this.refTablesCache.clear();
    // Clear cached workbook & header caches so updated schema, new columns, and default values render immediately
    const existingTab = this.sheetTabs.find(t => t.id === tableName || (t.tableName === tableName && !t.isFilteredClone));
    if (existingTab && this.sheetWorkbooks[existingTab.id]) {
      delete this.sheetWorkbooks[existingTab.id];
    }
    if (this.sheetWorkbooks[tableName]) {
      delete this.sheetWorkbooks[tableName];
    }

    // Refresh FK reference cache for this table in case another sheet references it
    try {
      this.refCache.preloadTables([tableName]);
    } catch { }

    const isCurrentlyActive = this.activeSheetId === tableName || this.selectedTableName === tableName;

    this.api.getRegisteredTables().subscribe({
      next: (tables: any[]) => {
        this.tablesList = (tables || []).filter(t => !t.table.startsWith('sys_') && !t.table.startsWith('sqlite_'));
        const updatedInfo = this.tablesList.find(t => t.table === tableName);
        if (existingTab && updatedInfo?.display_name) {
          existingTab.title = updatedInfo.display_name;
        }

        if (isCurrentlyActive) {
          // Force full, immediate Excel grid recreation from fresh backend schema + rows
          this._cachedVisibleHeaders = [];
          this._lastAllColsRef = null;
          this.allConfigColumns = [];
          this.state.setRows([]);
          this.onTableSelect(tableName, true, this.activeSheetId);
        } else if (existingTab) {
          this.openTableInSheet(tableName);
        }
        this.cdr.markForCheck();
      },
      error: (err: any) => {
        console.error('[SutramStudio] Refresh after table update failed:', err);
        if (isCurrentlyActive) {
          this._cachedVisibleHeaders = [];
          this._lastAllColsRef = null;
          this.allConfigColumns = [];
          this.state.setRows([]);
          this.onTableSelect(tableName, true);
        }
        this.cdr.markForCheck();
      }
    });
  }

  public confirmDeleteTable(tableName: string, displayName?: string): void {
    this.closeTableActionMenu();
    if (!this.isAdmin) {
      alert('Deleting tables is admin only.');
      return;
    }

    this.api.getTableDetail(tableName).subscribe({
      next: (res) => {
        const d = res?.result || {};
        const rows = d.rowCount || 0;
        const refs: Array<{ table_name: string; column_name: string }> = d.referencingTables || [];

        // STRICT DDL FK RESTRICTION: Block deletion if any other table references this table
        if (refs.length > 0) {
          const refList = refs.map(r => `• ${r.table_name} (column: ${r.column_name})`).join('\n');
          alert(
            `Cannot delete table "${displayName || tableName}" (${tableName}).\n\n` +
            `This table is referenced by the following table(s):\n${refList}\n\n` +
            `Delete the referencing table(s) or remove their foreign key columns first.`
          );
          return;
        }

        const warn = `Are you sure you want to permanently delete table "${displayName || tableName}" (${tableName})?\n\n• Existing rows to be lost: ${rows}\n\nThis action cannot be undone.`;

        if (!window.confirm(warn)) return;

        this.api.deleteTable(tableName).subscribe({
          next: (delRes) => {
            if (delRes && delRes.success) {
              // Remove from favorites if starred
              if (this.favoriteTables.has(tableName)) {
                this.favoriteTables.delete(tableName);
                localStorage.setItem('sutram_studio_favorites', JSON.stringify(Array.from(this.favoriteTables)));
              }
              // Close open tab if open
              const openTab = this.sheetTabs.find(t => t.id === tableName || t.tableName === tableName);
              if (openTab) {
                this.deleteSheet(openTab);
              }
              this.refreshStudioTables();
            } else {
              alert('Error deleting table: ' + (delRes?.error || 'Unknown error'));
            }
            this.cdr.markForCheck();
          },
          error: (err) => {
            alert('Error deleting table: ' + (err?.error?.error || err?.message || 'Server error'));
            this.cdr.markForCheck();
          }
        });
      },
      error: (err) => {
        alert('Error inspecting table: ' + (err?.error?.error || err?.message || 'Server error'));
      }
    });
  }

  // ── Declarative Feature Flags (Batteries-Included: All ON by default, toggleable by user flags) ──
  @Input() enableFilters: boolean = true;
  @Input() enableSorting: boolean = true;
  @Input() enableSearch: boolean = true;
  @Input() enableControlBar: boolean = true;
  @Input() enableAuth: boolean = false;
  @Input() projectSlug: string = '';

  @Output() sessionAuthenticated = new EventEmitter<{ projectSlug: string; user: any; rights: any[]; token: string }>();
  @Output() sessionLocked = new EventEmitter<string>();
  @Output() exitToHub = new EventEmitter<void>();
  @Output() emergencyReset = new EventEmitter<void>();

  public showAuthDialog: boolean = false;
  public authDialogCanDismiss: boolean = true;
  public projectSessionToken: string = '';
  public lockUsername: string = '';
  public lockPassword: string = '';
  public lockErrorMessage: string = '';
  public isLockAuthenticating: boolean = false;
  public isCheckingAuth: boolean = false;
  private _manualLockTriggered: boolean = false;

  public get isProjectAuthenticated(): boolean {
    if (!this.enableAuth) return true;
    return !!(this.currentUser && this.projectSessionToken);
  }
  @Input() enableStatsBar: boolean = true;
  @Input() enableUpload: boolean = true;
  @Input() enableAudit: boolean = true;
  @Input() enableAddRow: boolean = true;
  @Input() enableCorrections: boolean = true;
  @Input() enableLoadData: boolean = true;
  @Input() enableVerify: boolean = true;
  @Input() enableSync: boolean = true;
  @Input() enableDelete: boolean = true;
  @Input() enableTabs: boolean = true;
  @Input() enableZoom: boolean = true;

  @ViewChild('grid') public gridComponent?: SutramGridComponent;
  @ViewChild('fileInput') public fileInputRef?: ElementRef<HTMLInputElement>;
  public savedSheetsList: SavedLocalSheetItem[] = [];

  // ── Top Ribbon Navigation & Catalogs State ───────────────────
  public activeTopTab: 'home' | 'tables' | 'reports' | 'settings' = 'home';
  public isRibbonCollapsed: boolean = false;
  public tableSearchQuery: string = '';
  public reportSearchQuery: string = '';
  public favoriteTables: Set<string> = new Set<string>();
  public favoriteReports: Set<string> = new Set<string>();

  // ── Configurable Boolean Display Settings ────────────────────
  public booleanDisplayStyle: 'checkbox' | 'badge' = 'checkbox';



  // ── Dynamic Reports & Views Catalog ──────────────────────────
  @Input() public reportsList: any[] = [];

  public tablesList: Array<{ table: string; display_name: string }> = [];
  public selectedTableName: string = '';
  public isLoadingConfig: boolean = false;

  // Active Session Sheet Tabs (Rough & Favorites only)
  public sheetTabs: StudioSheetTab[] = [];
  public activeSheetId: string = 'rough_1';
  public sheetWorkbooks: {
    [sheetId: string]: {
      rows: any[];
      config?: SutramTableConfig;
      totalDbRecords?: number;
      loadedDbRecordCount?: number;
      deletedRowIds?: any[];
      deletedRowsQueue?: any[];
      allConfigColumns?: StudioConfigColumn[];
      selectedColumnKeys?: Set<string>;
      inSheetTool?: 'ui_sutras' | 'db_triggers' | 'reminders' | 'filter_wizard' | null;
      frozenColKeys?: string[];
      isHeaderFrozen?: boolean;
      originalSchemaOrder?: Map<string, number>;
      columnFilters?: Record<string, Set<any>>;
      filtersEnabled?: boolean;
      dbSearchQuery?: string;
      activeFilterRawQuery?: string;
      activeFilterCriteriaCount?: number;
      activeSort?: any;
      referencingTables?: Array<{ table: string; display_name: string; fkCol: string; fkName: string; fkLabel: string; refCol: string; hasMultipleFks?: boolean }>;
    };
  } = {};

  // ── Column & Header Freeze Panes State ────────────────────────
  public originalSchemaOrder = new Map<string, number>();
  public frozenColKeys: string[] = [];
  public isHeaderFrozen: boolean = true;

  // ── In-Sheet Contextual Workbench & Security State ────────────
  public activeInSheetTool: 'ui_sutras' | 'db_triggers' | 'reminders' | 'filter_wizard' | null = null;
  public showOmniSearchModal: boolean = false;
  public showDefaultFilterModal: boolean = false;
  public showFilterWizardModal: boolean = false;
  public activeFilterCriteriaCount: number = 0;
  public activeFilterRawQuery: string = '';

  // ── Referencing Tables (Context Menu) & Adaptive Table Order ───
  public currentReferencingTables: Array<{ table: string; display_name: string; fkCol: string; fkName: string; fkLabel: string; refCol: string; hasMultipleFks?: boolean }> = [];
  private refTablesCache: Map<string, Array<{ table: string; display_name: string; fkCol: string; fkName: string; fkLabel: string; refCol: string; hasMultipleFks?: boolean }>> = new Map();
  private tableUsageStats: Record<string, { count: number; lastUsedAt: number }> = {};
  public showVisionModal: boolean = false;
  public unmaskedColumnsSet: Set<string> = new Set<string>();
  public unmaskedCellsSet: Set<string> = new Set<string>();
  public unmaskDialogState = {
    visible: false,
    tableName: '',
    columnName: '',
    targetType: 'column' as 'column' | 'cell',
    rowIdx: undefined as number | undefined,
    isSubmitting: false,
    errorMessage: ''
  };
  public currentUserRightsMap: Map<string, { can_view: boolean; can_edit: boolean; can_delete: boolean; can_unmask: boolean }> = new Map();
  public isSheetReadOnly: boolean = false;
  public currentSheetCanImport: boolean = true;
  public currentSheetCanDelete: boolean = true;
  public loadedDbRecordCount: number = 0;

  // Tab Renaming & Tab Context Menu State
  public renamingTabId: string | null = null;
  public renamingTabTitle: string = '';
  public tabContextMenu: { visible: boolean; x: number; y: number; tab: StudioSheetTab | null } = {
    visible: false,
    x: 0,
    y: 0,
    tab: null
  };

  // Zoom / Scale state
  public zoomLevel: number = 1.0;

  // ── Reminders & Smart Watchdog State ─────────────────────────
  public activeAlerts: any[] = [];
  public unreadReminderCount: number = 0;
  public currentAlertIndex: number = 0;
  public showReminderPopup: boolean = false;
  public isSnoozingAlert: boolean = false;
  public isDismissingAlert: boolean = false;
  private reminderPollingTimer: any = null;

  // Dark Mode State
  public isDarkMode: boolean = false;

  // Text Formatting State
  public isBoldActive: boolean = false;
  public textAlign: 'left' | 'center' | 'right' = 'left';

  // Hidden Columns Set (legacy support)
  public hiddenColumnKeys: Set<string> = new Set<string>();

  // Rich Column Configuration Dropdown State (Matching Legacy Studio)
  public allConfigColumns: StudioConfigColumn[] = [];
  public selectedColumnKeys: Set<string> = new Set<string>();
  private _cachedVisibleHeaders: any[] = [];
  private _lastAllColsRef: any[] | null = null;
  private _lastSelectedKeysVer: string = '';
  private _lastHiddenKeysVer: string = '';
  public expandedFkGroups: Set<string> = new Set<string>();
  public colSearchQuery: string = '';
  public isExportingExcel: boolean = false;

  // Floating Sync Toast HUD State (Live toastr & result notification)
  public syncToast = {
    visible: false,
    inProgress: false,
    percentage: 0,
    title: '',
    hasError: false,
    inserted: 0,
    updated: 0,
    deleted: 0,
    failed: 0,
    errors: [] as string[]
  };

  // Last database sync status per sheet (rendered in bottom status bar)
  public lastSyncPerSheet: { [sheetId: string]: { time: string; summary: string; hasError: boolean } } = {};

  // Scanner modal state & Dual-Mode Open File
  public showScannerModal: boolean = false;
  public scanReport: SutramScanReport | null = null;
  public uploadedWorkbook: any = null;
  public uploadedFileName: string = '';
  public uploadedFileSize: number = 0;
  public uploadedSheetNames: string[] = [];
  public selectedUploadedSheet: string = '';
  public uploadedAllRawRows: any[][] = [];
  public uploadedSheetHeaders: string[] = [];
  public uploadedRawRows: any[][] = [];
  public uploadedSampleRows: any[][] = [];
  public uploadedTotalRows: number = 0;
  public scannerTargetTable: string = '';
  public scannerTableConfig: SutramTableConfig | null = null;
  public scannerAvailableHeaders: SutramHeaderConfig[] = [];
  public isScannerConfigLoading: boolean = false;
  private pendingRawRows: any[] = [];

  // Correction sidebar state
  public showSidebar: boolean = false;

  // Import progress modal state
  public showProgressModal: boolean = false;
  public rejectedRowsDuringImport: any[] = [];
  private isCancelRequested: boolean = false;

  // DB Search & Ref Cache Subscriptions
  private searchSubject: Subject<string> = new Subject<string>();
  private searchSub?: Subscription;
  private refLoadedSub?: Subscription;

  // Computed Active Cell Coordinate, Column Chip, and Formula Value
  public get activeCoord(): string {
    const sel = this.state.selectedCell();
    if (!sel) return 'A1';
    const cols = this.visibleHeaders;
    const colIdx = cols.findIndex(c => (c.key || c.name) === sel.colKey);
    const letter = this.getColLetter(colIdx >= 0 ? colIdx : 0);
    return `${letter}${sel.rowIdx + 1}`;
  }

  public get activeColChip(): string {
    const sel = this.state.selectedCell();
    return sel ? sel.colKey : '--';
  }

  public get formulaValue(): string {
    const sel = this.state.selectedCell();
    if (!sel) return '';
    const rows = this.state.rows();
    return rows[sel.rowIdx]?.cells[sel.colKey]?.value ?? '';
  }

  public get visibleHeaders(): any[] {
    const allCols = this.allConfigColumns;
    const selectedKeys = this.selectedColumnKeys;
    const hiddenKeys = this.hiddenColumnKeys;

    const selVer = `${selectedKeys.size}_${Array.from(selectedKeys).join(',')}`;
    const hidVer = `${hiddenKeys.size}_${Array.from(hiddenKeys).join(',')}`;

    if (
      this._lastAllColsRef === allCols &&
      this._lastSelectedKeysVer === selVer &&
      this._lastHiddenKeysVer === hidVer &&
      this._cachedVisibleHeaders.length > 0
    ) {
      return this._cachedVisibleHeaders;
    }

    this._lastAllColsRef = allCols;
    this._lastSelectedKeysVer = selVer;
    this._lastHiddenKeysVer = hidVer;

    if (allCols.length > 0) {
      this._cachedVisibleHeaders = allCols.filter(c => selectedKeys.has(c.key));
    } else {
      const headers = this.state.headers();
      this._cachedVisibleHeaders = headers.filter(h => !hiddenKeys.has(h.name));
    }

    return this._cachedVisibleHeaders;
  }

  public get visibleHeadersCount(): number {
    return this.visibleHeaders.length;
  }

  public getColLetter(idx: number): string {
    let letter = '';
    let temp = idx;
    while (temp >= 0) {
      letter = String.fromCharCode((temp % 26) + 65) + letter;
      temp = Math.floor(temp / 26) - 1;
    }
    return letter;
  }

  private isTechnicalCol(name: string): boolean {
    const n = (name || '').toLowerCase();
    return n.includes('_by_dept_id') || n === 'verify' || n === 'hl';
  }

  public buildConfigColumns(cfg: SutramTableConfig): void {
    this.allConfigColumns = [];
    this.selectedColumnKeys.clear();
    this.expandedFkGroups.clear();

    const rawHeaders = cfg.headers || [];
    const allSchemaCols: any[] = (cfg as any).all_schema_columns || [];
    const headerList: any[] = Array.isArray(rawHeaders) ? rawHeaders : Object.values(rawHeaders);
    const processedCols = new Set<string>();

    for (const h of headerList) {
      const colName = h.col_name || h.name;
      if (this.isTechnicalCol(colName)) continue;
      processedCols.add(colName);

      if (h.ref_table || h.type === 'ref') {
        const refTbl = h.ref_table;
        const refAs = h.ref_as || refTbl;
        const refCols: any[] = (h as any).ref_columns || [];

        // 1. Composite / Human-Readable FK Display
        const mainCol: StudioConfigColumn = {
          key: refAs,
          name: h.name || refAs,
          short_name: `${refAs} (display)`,
          col_name: colName,
          group: refTbl,
          is_fk_main: true,
          ref_table: refTbl,
          ref_as: refAs,
          ref_select: h.ref_select,
          ref_data: h.ref_data,
          type: 'ref',
          not_null: !!h.not_null,
          default_selected: true
        };
        this.allConfigColumns.push(mainCol);
        this.selectedColumnKeys.add(refAs);
        this.expandedFkGroups.add(refTbl);

        // 2. Reference Table Sub-columns
        if (Array.isArray(refCols)) {
          refCols.forEach((rc: any) => {
            const subColName = rc.col_name || rc.name;
            if (this.isTechnicalCol(subColName)) return;
            this.allConfigColumns.push({
              key: `${refAs}.${subColName}`,
              name: `${refAs}.${subColName}`,
              short_name: rc.name || subColName,
              col_name: subColName,
              group: refTbl,
              is_fk_subcol: true,
              readonly: true,
              ref_table: refTbl,
              ref_as: refAs,
              sub_col_name: subColName,
              type: rc.type || 'string',
              not_null: false,
              default_selected: false
            });
          });
        }

        // 3. Raw Numeric ID Column
        this.allConfigColumns.push({
          key: colName,
          name: colName,
          short_name: `${colName} (id)`,
          col_name: colName,
          group: refTbl,
          is_fk_raw: true,
          ref_table: refTbl,
          ref_as: refAs,
          type: 'id',
          not_null: !!h.not_null,
          default_selected: false
        });
      } else {
        // Direct Standard Column
        const isPwd = this.isPasswordCol(h) || this.isPasswordCol({ key: colName });
        this.allConfigColumns.push({
          key: colName,
          name: h.name || colName,
          short_name: h.name || colName,
          col_name: colName,
          group: null,
          is_fk_subcol: false,
          is_fk_main: false,
          is_fk_raw: false,
          type: isPwd ? 'password' : (h.type || h.col_type || 'string'),
          col_type: isPwd ? 'password' : (h.col_type || h.type || 'string'),
          not_null: !!h.not_null,
          default_selected: true
        });
        this.selectedColumnKeys.add(colName);
      }
    }

    // Additional Schema Columns if any
    if (Array.isArray(allSchemaCols)) {
      for (const sc of allSchemaCols) {
        let colName = sc.col_name || sc.name;
        const isPk = !!sc.pk || colName === '_id' || colName === 'id';
        if (isPk) colName = '_id';
        if (this.isTechnicalCol(colName) || processedCols.has(colName)) continue;
        processedCols.add(colName);
        const isPwd = this.isPasswordCol(sc) || this.isPasswordCol({ key: colName });
        this.allConfigColumns.push({
          key: colName,
          name: colName === '_id' ? '_id' : (sc.name || colName),
          short_name: isPk ? `_id (id)` : (sc.name || colName),
          col_name: colName,
          group: null,
          type: isPk ? 'id' : (isPwd ? 'password' : (sc.type || sc.col_type || 'string')),
          col_type: isPk ? 'id' : (isPwd ? 'password' : (sc.col_type || sc.type || 'string')),
          not_null: !!sc.not_null,
          default_selected: false
        });
      }
    }

    // Ensure _id primary key is always available for any table
    if (!processedCols.has('_id')) {
      this.allConfigColumns.unshift({
        key: '_id',
        name: '_id',
        short_name: '_id (id)',
        col_name: '_id',
        group: null,
        type: 'id',
        not_null: false,
        default_selected: false
      });
      processedCols.add('_id');
    }

    // Strip any redundant standalone 'id' column if it was just an alias for primary key
    this.allConfigColumns = this.allConfigColumns.filter(c => !(c.key === 'id' && c.type === 'id'));
    this.selectedColumnKeys.delete('id');

    if (this.selectedColumnKeys.size === 0 && this.allConfigColumns.length > 0) {
      const first = this.allConfigColumns.find(c => !c.group && c.key !== '_id') || this.allConfigColumns[0];
      this.selectedColumnKeys.add(first.key);
    }

    // Always merge temporary formula columns from active uiSutrasList
    this.syncTempColumnsToGrid();

    // Record original schema order for freeze sorting
    this.originalSchemaOrder.clear();
    this.allConfigColumns.forEach((c, idx) => {
      this.originalSchemaOrder.set(c.key, idx);
    });

    if (this.frozenColKeys.length > 0) {
      this.reorderColumnsForFreeze();
    }
  }

  public get filteredDirectCols(): StudioConfigColumn[] {
    const q = (this.colSearchQuery || '').trim().toLowerCase();
    return this.allConfigColumns.filter(c => {
      if (c.group) return false;
      if (!q) return true;
      return (c.name && c.name.toLowerCase().includes(q)) ||
        (c.short_name && c.short_name.toLowerCase().includes(q)) ||
        (c.label && c.label.toLowerCase().includes(q)) ||
        (c.key && c.key.toLowerCase().includes(q));
    });
  }

  public get filteredFkGroups(): StudioFkGroup[] {
    const q = (this.colSearchQuery || '').trim().toLowerCase();
    const groupsMap = new Map<string, StudioConfigColumn[]>();

    this.allConfigColumns.forEach(c => {
      if (c.group) {
        if (!groupsMap.has(c.group)) groupsMap.set(c.group, []);
        groupsMap.get(c.group)!.push(c);
      }
    });

    const result: StudioFkGroup[] = [];

    for (const [groupName, cols] of groupsMap.entries()) {
      const matchingCols = cols.filter(c => {
        if (!q) return true;
        return groupName.toLowerCase().includes(q) ||
          (c.name && c.name.toLowerCase().includes(q)) ||
          (c.short_name && c.short_name.toLowerCase().includes(q)) ||
          (c.label && c.label.toLowerCase().includes(q)) ||
          (c.key && c.key.toLowerCase().includes(q));
      });

      if (q && matchingCols.length === 0) continue;

      const selectedInGroup = cols.filter(c => this.selectedColumnKeys.has(c.key)).length;
      const totalInGroup = cols.length;

      result.push({
        name: groupName,
        refTable: cols[0]?.ref_table || groupName,
        columns: q ? matchingCols : cols,
        totalCount: totalInGroup,
        selectedCount: selectedInGroup,
        isAllChecked: selectedInGroup === totalInGroup && totalInGroup > 0,
        isIndeterminate: selectedInGroup > 0 && selectedInGroup < totalInGroup
      });
    }

    return result;
  }



  public get selectedOrderedColumns(): StudioConfigColumn[] {
    return this.allConfigColumns.filter(c => this.selectedColumnKeys.has(c.key));
  }

  public moveSelectedColUp(colKey: string): void {
    const selKeys = this.selectedOrderedColumns.map(c => c.key);
    const selIdx = selKeys.indexOf(colKey);
    if (selIdx <= 0) return;
    const prevSelKey = selKeys[selIdx - 1];

    const curIdx = this.allConfigColumns.findIndex(c => c.key === colKey);
    if (curIdx === -1) return;
    const [removed] = this.allConfigColumns.splice(curIdx, 1);

    const targetIdx = this.allConfigColumns.findIndex(c => c.key === prevSelKey);
    if (targetIdx !== -1) {
      this.allConfigColumns.splice(targetIdx, 0, removed);
    } else {
      this.allConfigColumns.unshift(removed);
    }
    this.allConfigColumns = [...this.allConfigColumns];
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  // ── Column Freeze & Reordering Algorithm ────────────────────────
  public reorderColumnsForFreeze(): void {
    const frozenSet = new Set(this.frozenColKeys);

    // Split into frozen and unfrozen
    const frozenCols = this.allConfigColumns.filter(c => frozenSet.has(c.key));
    const unfrozenCols = this.allConfigColumns.filter(c => !frozenSet.has(c.key));

    // Sort frozen columns by original schema order so left-shift preserves natural sequence
    frozenCols.sort((a, b) => {
      const orderA = this.originalSchemaOrder.has(a.key) ? this.originalSchemaOrder.get(a.key)! : 9999;
      const orderB = this.originalSchemaOrder.has(b.key) ? this.originalSchemaOrder.get(b.key)! : 9999;
      return orderA - orderB;
    });

    // Sort unfrozen columns by original schema order so unfrozen columns preserve natural sequence
    unfrozenCols.sort((a, b) => {
      const orderA = this.originalSchemaOrder.has(a.key) ? this.originalSchemaOrder.get(a.key)! : 9999;
      const orderB = this.originalSchemaOrder.has(b.key) ? this.originalSchemaOrder.get(b.key)! : 9999;
      return orderA - orderB;
    });

    // Update frozenColKeys array to match the sorted order
    this.frozenColKeys = frozenCols.map(c => c.key);

    // All frozen columns are placed strictly to the left!
    this.allConfigColumns = [...frozenCols, ...unfrozenCols];
    this.cdr.markForCheck();
  }

  public onGridColumnFreezeChange(event: { colKey: string; action: string }): void {
    if (!event) return;
    const { colKey, action } = event;

    if (action === 'freeze') {
      if (colKey && !this.frozenColKeys.includes(colKey)) {
        this.frozenColKeys = [...this.frozenColKeys, colKey];
      }
    } else if (action === 'unfreeze') {
      this.frozenColKeys = this.frozenColKeys.filter(k => k !== colKey);
    } else if (action === 'unfreeze_all') {
      this.frozenColKeys = [];
    } else if (action === 'freeze_to_here') {
      const vHeaders = this.visibleHeaders;
      const targetIdx = vHeaders.findIndex(c => (c.key || c.name) === colKey);
      if (targetIdx >= 0) {
        const toFreeze: string[] = [];
        for (let i = 0; i <= targetIdx; i++) {
          const k = vHeaders[i].key || vHeaders[i].name;
          if (k) toFreeze.push(k);
        }
        const combined = new Set([...this.frozenColKeys, ...toFreeze]);
        this.frozenColKeys = Array.from(combined);
      }
    }

    this.reorderColumnsForFreeze();
    if (this.gridComponent) {
      this.gridComponent.frozenColKeys = [...this.frozenColKeys];
      this.gridComponent.cdr.markForCheck();
      this.gridComponent.recalculateFrozenColumns();
    }
    this.autoSaveColumnConfig();
  }

  public onGridHeaderFreezeChange(isFrozen: boolean): void {
    this.isHeaderFrozen = isFrozen;
    if (this.gridComponent) {
      this.gridComponent.isHeaderFrozen = isFrozen;
      this.gridComponent.cdr.markForCheck();
    }
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public onGridColumnFormatSelected(event: { col: any; colKey: string; format: string }): void {
    if (!event) return;
    const { colKey, format } = event;
    const col = this.allConfigColumns.find(c => c.key === colKey);
    if (col) {
      col.display_format = format;
    }
    const vCol = this.visibleHeaders.find(c => (c.key || c.name) === colKey);
    if (vCol) {
      vCol.display_format = format;
    }
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public toggleHeaderFreeze(): void {
    this.isHeaderFrozen = !this.isHeaderFrozen;
    if (this.gridComponent) {
      this.gridComponent.isHeaderFrozen = this.isHeaderFrozen;
      this.gridComponent.cdr.markForCheck();
    }
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public toggleActiveColumnFreeze(): void {
    const sel = this.state.selectedCell();
    const activeKey = sel ? sel.colKey : (this.visibleHeaders[0]?.key || this.visibleHeaders[0]?.name);
    if (!activeKey) return;
    if (this.frozenColKeys.includes(activeKey)) {
      this.frozenColKeys = this.frozenColKeys.filter(k => k !== activeKey);
    } else {
      this.frozenColKeys = [...this.frozenColKeys, activeKey];
    }
    this.reorderColumnsForFreeze();
    if (this.gridComponent) {
      this.gridComponent.frozenColKeys = [...this.frozenColKeys];
      this.gridComponent.cdr.markForCheck();
      this.gridComponent.recalculateFrozenColumns();
    }
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public moveSelectedColDown(colKey: string): void {
    const selKeys = this.selectedOrderedColumns.map(c => c.key);
    const selIdx = selKeys.indexOf(colKey);
    if (selIdx === -1 || selIdx >= selKeys.length - 1) return;
    const nextSelKey = selKeys[selIdx + 1];

    const curIdx = this.allConfigColumns.findIndex(c => c.key === colKey);
    if (curIdx === -1) return;
    const [removed] = this.allConfigColumns.splice(curIdx, 1);

    const targetIdx = this.allConfigColumns.findIndex(c => c.key === nextSelKey);
    if (targetIdx !== -1) {
      this.allConfigColumns.splice(targetIdx + 1, 0, removed);
    } else {
      this.allConfigColumns.push(removed);
    }
    this.allConfigColumns = [...this.allConfigColumns];
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public isDateCol(col: any): boolean {
    if (!col) return false;
    const t = (col.type || col.field_type || col.col_type || '').toLowerCase();
    const k = (col.key || col.name || col.col_name || '').toLowerCase();
    return t === 'date' || t === 'datetime' || k.endsWith('_date') || k === 'date';
  }

  public isPasswordCol(col: any): boolean {
    if (!col) return false;
    const t = (col.type || col.field_type || col.col_type || '').toLowerCase();
    const k = (col.key || col.name || col.col_name || '').toLowerCase();
    return t === 'password' ||
      k === 'password' ||
      k.endsWith('_password') ||
      k.includes('password') ||
      k === 'pwd' ||
      k.endsWith('_pwd') ||
      k === 'pin' ||
      k.endsWith('_pin') ||
      k === 'secret' ||
      k === 'secret_hash';
  }

  public isNumberCol(col: any): boolean {
    if (!col) return false;
    const t = (col.type || col.field_type || '').toLowerCase();
    const k = (col.key || col.name || col.col_name || '').toLowerCase();
    return t === 'number' || t === 'integer' || t === 'numeric' || t === 'float' || t === 'decimal' ||
      k === 'price' || k === 'amount' || k === 'total' || k === 'rate' || k === 'qty' || k === 'quantity';
  }

  private saveColConfigTimeout: any = null;

  public onColumnLabelChange(col: StudioConfigColumn): void {
    this.cdr.markForCheck();
    if (this.saveColConfigTimeout) clearTimeout(this.saveColConfigTimeout);
    this.saveColConfigTimeout = setTimeout(() => {
      this.autoSaveColumnConfig();
    }, 600);
  }

  public onColumnFormatChange(col: StudioConfigColumn): void {
    this.cdr.markForCheck();
    this.autoSaveColumnConfig();
  }

  public autoSaveColumnConfig(): void {
    const tbl = this.currentActiveTableName;
    if (!tbl || this.isCurrentSheetReport || this.isCurrentSheetRough) return;

    const selectedKeys = Array.from(this.selectedColumnKeys);
    const columnsPayload = this.allConfigColumns.map((c, i) => ({
      key: c.key,
      name: c.name,
      col_name: c.col_name || c.name || c.key,
      short_name: c.short_name,
      label: c.label || c.short_name || c.name,
      type: c.type,
      field_type: c.type || 'text',
      visible_list: this.selectedColumnKeys.has(c.key),
      display_format: c.display_format || null,
      ref_select: c.ref_select || null,
      sort_order: i
    }));

    const payload = {
      table_name: tbl,
      columns: columnsPayload,
      selected_keys: selectedKeys,
      frozen_columns: this.frozenColKeys,
      is_header_frozen: this.isHeaderFrozen
    };

    // Save to localStorage immediately as local cache
    try {
      localStorage.setItem(`sutram_table_col_config_${tbl}`, JSON.stringify(payload));
    } catch { }

    // Save to backend sys_meta
    this.api.saveTableUiConfig(tbl, payload).subscribe({
      next: () => { },
      error: (err) => console.warn('[SutramStudio] Auto-saving col config error:', err)
    });
  }

  public applySavedUiConfig(savedConfig: any): void {
    if (!savedConfig) return;
    const savedCols: any[] = savedConfig.columns || (Array.isArray(savedConfig) ? savedConfig : []);
    let selectedKeys: string[] = savedConfig.selected_keys || [];

    // Fallback if selected_keys is empty but columns array has visible_list items
    if ((!selectedKeys || selectedKeys.length === 0) && savedCols.length > 0) {
      selectedKeys = savedCols
        .filter((sc: any) => sc.visible_list !== false && sc.visible !== false)
        .map((sc: any) => sc.key || sc.col_name || sc.name || sc.column_name)
        .filter(Boolean);
    }

    // Track which column keys existed when savedConfig was stored vs live schema columns
    const liveKeys = new Set<string>(this.allConfigColumns.map(c => c.key));
    const savedKnownKeys = new Set<string>();
    savedCols.forEach((sc: any) => {
      const k = sc.key || sc.col_name || sc.name || sc.column_name;
      if (k) savedKnownKeys.add(k);
    });
    if (Array.isArray(selectedKeys)) {
      selectedKeys.forEach(k => savedKnownKeys.add(k));
    }

    // 1. Restore exact visibility selection for existing columns + auto-show brand-new schema columns
    let hasNewSchemaCols = false;
    if (Array.isArray(selectedKeys) && selectedKeys.length > 0) {
      const nextSelected = new Set<string>(selectedKeys.filter(k => liveKeys.has(k)));
      this.allConfigColumns.forEach(c => {
        if (!c.is_fk_subcol && !savedKnownKeys.has(c.key)) {
          nextSelected.add(c.key);
          hasNewSchemaCols = true;
        }
      });
      this.selectedColumnKeys = nextSelected;
      this.selectedColumnKeys.forEach(k => this.ensureRowCellsForColumn(k));
    }

    // 2. Restore custom label and display_format by exact key
    const colMap = new Map<string, any>();
    savedCols.forEach(sc => {
      const k = sc.key || sc.name || sc.column_name;
      if (k) colMap.set(k, sc);
    });

    this.allConfigColumns.forEach(c => {
      const saved = colMap.get(c.key);
      if (saved) {
        if (saved.label !== undefined && saved.label !== null && String(saved.label).trim() !== '') {
          c.label = saved.label;
        }
        if (saved.display_format !== undefined) c.display_format = saved.display_format;
      }
    });

    // 3. Restore column order if sort_order was specified
    if (savedCols.some((sc: any) => sc.sort_order !== undefined)) {
      const orderMap = new Map<string, number>();
      savedCols.forEach((sc, idx) => {
        const k = sc.key || sc.name || sc.column_name;
        if (k) orderMap.set(k, sc.sort_order !== undefined ? sc.sort_order : idx);
      });

      this.allConfigColumns.sort((a, b) => {
        const orderA = orderMap.has(a.key) ? orderMap.get(a.key)! : 9999;
        const orderB = orderMap.has(b.key) ? orderMap.get(b.key)! : 9999;
        return orderA - orderB;
      });
    }

    this.allConfigColumns = [...this.allConfigColumns];
    this.selectedColumnKeys = new Set(this.selectedColumnKeys);

    // 4. Restore frozen columns and header freeze
    if (savedConfig.frozen_columns && Array.isArray(savedConfig.frozen_columns)) {
      this.frozenColKeys = [...savedConfig.frozen_columns];
    }
    if (savedConfig.is_header_frozen !== undefined) {
      this.isHeaderFrozen = !!savedConfig.is_header_frozen;
    }
    if (this.frozenColKeys.length > 0) {
      this.reorderColumnsForFreeze();
    }

    // Invalidate visible headers cache and persist if brand-new schema columns were auto-enabled
    this._cachedVisibleHeaders = [];
    this._lastAllColsRef = null;
    if (hasNewSchemaCols) {
      setTimeout(() => this.autoSaveColumnConfig(), 50);
    }

    this.cdr.markForCheck();
  }

  public isColumnSelected(key: string): boolean {
    return this.selectedColumnKeys.has(key);
  }

  public trackByGroupName(index: number, grp: StudioFkGroup): string {
    return grp.name;
  }

  public trackByColKey(index: number, col: StudioConfigColumn): string {
    return col.key;
  }

  public isFkGroupExpanded(groupName: string): boolean {
    if (this.colSearchQuery && this.colSearchQuery.trim()) return true;
    return this.expandedFkGroups.has(groupName);
  }

  public toggleFkGroupExpand(groupName: string): void {
    if (this.expandedFkGroups.has(groupName)) {
      this.expandedFkGroups.delete(groupName);
    } else {
      this.expandedFkGroups.add(groupName);
    }
    this.expandedFkGroups = new Set(this.expandedFkGroups);
    this.cdr.markForCheck();
  }

  public toggleColumnSelection(key: string): void {
    this.toggleColumnCheckbox(key);
  }

  public toggleColumnCheckbox(key: string): void {
    if (this.selectedColumnKeys.has(key)) {
      if (this.selectedColumnKeys.size <= 1) {
        return; // At least 1 column must remain visible
      }
      this.selectedColumnKeys.delete(key);
    } else {
      this.selectedColumnKeys.add(key);
      this.ensureRowCellsForColumn(key);
    }
    this.selectedColumnKeys = new Set(this.selectedColumnKeys);
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public toggleFkGroupAll(groupName: string): void {
    const groupCols = this.allConfigColumns.filter(c => c.group === groupName);
    const selectedCount = groupCols.filter(c => this.selectedColumnKeys.has(c.key)).length;
    const shouldSelectAll = selectedCount < groupCols.length;

    if (shouldSelectAll) {
      groupCols.forEach(c => {
        this.selectedColumnKeys.add(c.key);
        this.ensureRowCellsForColumn(c.key);
      });
    } else {
      groupCols.forEach(c => this.selectedColumnKeys.delete(c.key));
      if (this.selectedColumnKeys.size === 0) {
        const fallback = this.allConfigColumns.find(c => !c.group) || this.allConfigColumns[0];
        if (fallback) {
          this.selectedColumnKeys.add(fallback.key);
          this.ensureRowCellsForColumn(fallback.key);
        }
      }
    }
    this.selectedColumnKeys = new Set(this.selectedColumnKeys);
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public selectAllColumns(selectAll: boolean = true): void {
    if (selectAll) {
      this.allConfigColumns.forEach(c => {
        this.selectedColumnKeys.add(c.key);
        this.ensureRowCellsForColumn(c.key);
      });
    } else {
      this.selectedColumnKeys.clear();
      if (this.allConfigColumns.length > 0) {
        const fallback = this.allConfigColumns.find(c => !c.group) || this.allConfigColumns[0];
        if (fallback) {
          this.selectedColumnKeys.add(fallback.key);
          this.ensureRowCellsForColumn(fallback.key);
        }
      }
    }
    this.selectedColumnKeys = new Set(this.selectedColumnKeys);
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public resetDefaultColumns(): void {
    this.selectedColumnKeys.clear();
    this.allConfigColumns.forEach(c => {
      if (c.default_selected) {
        this.selectedColumnKeys.add(c.key);
        this.ensureRowCellsForColumn(c.key);
      }
    });
    if (this.selectedColumnKeys.size === 0 && this.allConfigColumns.length > 0) {
      this.selectedColumnKeys.add(this.allConfigColumns[0].key);
      this.ensureRowCellsForColumn(this.allConfigColumns[0].key);
    }
    this.selectedColumnKeys = new Set(this.selectedColumnKeys);
    this.autoSaveColumnConfig();
    this.cdr.markForCheck();
  }

  public ensureRowCellsForColumn(key: string): void {
    const colDef = this.allConfigColumns.find(c => c.key === key);
    if (!colDef) return;
    const rows = this.state.rows();
    let updated = false;

    if (colDef.is_temp) {
      rows.forEach((r, idx) => {
        if (!r.cells) r.cells = {};
        if (!r.cells[key]) {
          r.cells[key] = { value: '', isValid: true, isModified: false };
        }
        this.evaluateUiSutrasForRow(r, idx, true);
      });
      this.state.rows.set([...rows]);
      this.cdr.markForCheck();
      return;
    }

    rows.forEach(r => {
      if (r.cells && !r.cells[key] && r._rawOriginal) {
        const dr = r._rawOriginal;
        let rawVal: any;
        if (colDef.is_fk_subcol) {
          const refObj = dr[colDef.ref_as || colDef.ref_table!];
          if (refObj && typeof refObj === 'object') {
            rawVal = refObj[colDef.sub_col_name!];
          }
          if (rawVal === undefined) {
            rawVal = dr[key] ?? dr[`${colDef.ref_as || colDef.ref_table}.${colDef.sub_col_name}`] ?? dr[`${colDef.ref_table}_${colDef.sub_col_name}`] ?? dr[colDef.sub_col_name!];
          }
          if (rawVal === undefined && colDef.ref_table) {
            const rawFkId = dr[colDef.col_name!] ?? dr[`${colDef.ref_table}_id`] ?? dr[colDef.ref_table!];
            if (rawFkId !== undefined && rawFkId !== null && rawFkId !== '') {
              const match = this.refCache.findRefMatch(colDef.ref_table, '', undefined, rawFkId);
              if (match.found && match.item && match.item[colDef.sub_col_name!] !== undefined) {
                rawVal = match.item[colDef.sub_col_name!];
              }
            }
          }
        } else if (colDef.is_fk_main || colDef.type === 'ref') {
          const joined = dr[colDef.ref_as || colDef.name || colDef.ref_table!];
          if (joined && typeof joined === 'object') {
            const formatted = this.refCache.formatOption(colDef.ref_table!, joined, colDef.ref_select);
            rawVal = formatted?.display;
          } else {
            const rawFkId = dr[colDef.col_name!] ?? dr[colDef.key] ?? dr[`${colDef.ref_table}_id`];
            if (rawFkId !== undefined && rawFkId !== null && rawFkId !== '') {
              const match = this.refCache.findRefMatch(colDef.ref_table!, '', undefined, rawFkId);
              if (match.found && match.display) {
                rawVal = match.display;
              }
            }
          }
        } else if (colDef.is_fk_raw) {
          rawVal = dr[colDef.col_name!] ?? dr[colDef.key];
        } else {
          rawVal = dr[colDef.col_name!] ?? dr[colDef.name] ?? dr[colDef.key];
        }

        // Safe unwrapping for JSON / nested objects to prevent "[object Object]"
        if (rawVal !== null && typeof rawVal === 'object') {
          if (rawVal.display) rawVal = rawVal.display;
          else if (rawVal.name) rawVal = rawVal.name;
          else if (rawVal.title) rawVal = rawVal.title;
          else if (rawVal.label) rawVal = rawVal.label;
          else if (rawVal.url) rawVal = rawVal.url;
          else if (Array.isArray(rawVal)) rawVal = rawVal.length > 0 ? JSON.stringify(rawVal) : '';
          else if (Object.keys(rawVal).length === 0) rawVal = '';
          else rawVal = JSON.stringify(rawVal);
        }

        r.cells[key] = {
          value: String(rawVal ?? ''),
          isValid: true,
          refId: dr[colDef.col_name!] !== undefined ? dr[colDef.col_name!] : rawVal
        };
        updated = true;
      }
    });

    if (updated) {
      this.state.setRows([...rows]);
    }
  }

  public get statusStripClass(): string {
    if (this.isCurrentSheetReport) return 'strip-clean';
    if (this.state.stats().errorRows > 0) return 'strip-error';
    if (this.mode === 'intelligent') return 'strip-suggestion';
    return 'strip-clean';
  }

  public get statusStripIcon(): string {
    if (this.isCurrentSheetReport) return 'pi-chart-bar text-primary';
    if (this.state.stats().errorRows > 0) return 'pi-exclamation-triangle text-danger';
    if (this.mode === 'intelligent') return 'pi-bolt text-primary';
    return 'pi-info-circle text-primary';
  }

  public get statusStripMessage(): string {
    if (this.isCurrentSheetReport) {
      return 'Report view loaded. Filter, sort, or export to Excel anytime.';
    }
    if (this.state.stats().errorRows > 0) {
      return `शीट में ${this.state.stats().errorRows} पंक्तियों में अमान्य मान मिले हैं। कृपया सुधारें या 'गलतियाँ' साइडबार देखें।`;
    }
    if (this.mode === 'intelligent') {
      return 'Smart Mode ON. Live foreign key validation and dictionary learning active.';
    }
    return 'Normal mode ready. Type or paste data. Turn on Smart Mode for live FK validation.';
  }

  constructor(
    public state: SutramExcelStateService,
    private api: SutramExcelApiService,
    private scanner: SutramExcelScannerService,
    private audit: SutramAuditService,
    public refCache: SutramRefCacheService,
    private cdr: ChangeDetectorRef
  ) { }

  public ngOnInit(): void {
    if (this.apiBase) {
      this.api.setBaseUri(this.apiBase);
    }
    this.audit.setRefCache(this.refCache);

    // Initialize & persist dark mode preference
    const savedTheme = localStorage.getItem('sutram_dark_mode');
    if (savedTheme === 'true' || document.body.classList.contains('dark-mode')) {
      this.isDarkMode = true;
      document.body.classList.add('dark-mode');
    }

    // Load persisted boolean display settings
    const savedBoolStyle = localStorage.getItem('sutram_boolean_style');
    if (savedBoolStyle && ['checkbox', 'badge'].includes(savedBoolStyle)) {
      this.booleanDisplayStyle = savedBoolStyle as any;
    }

    // Never restore project auth from permanent localStorage
    try { localStorage.removeItem('sutram_active_user'); } catch { }

    this.state.isAuditMode.set(this.mode === 'intelligent');
    this.state.filtersEnabled.set(this.enableFilters);
    this.state.sortingEnabled.set(this.enableSorting);

    if (this.enableAuth) {
      this._restoreOrLockProjectSession();
      return;
    }

    // Standalone unauthenticated demo mode (only when [enableAuth]="false")
    this.currentUser = { username: 'admin', display_name: 'Administrator', role: 'admin', can_ocr: 1 };
    this._initializeAuthenticatedWorkspace();
  }

  private _workspaceInitialized: boolean = false;
  private _pendingInputTable: string = '';
  private _activeSheetLoadToken: number = 0;
  private _inFlightSelectKey: string = '';
  private _activeTableConfigSub?: Subscription;
  private _activeDataChunkSub?: Subscription;

  private _restoreOrLockProjectSession(): void {
    const slug = this.getResolvedProjectSlug();
    try {
      const rawSessions = sessionStorage.getItem('sutram_project_sessions');
      if (rawSessions) {
        const parsed = JSON.parse(rawSessions);
        const sess = parsed?.[slug];
        if (sess && sess.token && sess.user) {
          this._manualLockTriggered = false;
          // Optimistically restore session immediately so ng serve/page refresh never flashes lock screen
          this._applyAuthenticatedResult({
            user: sess.user,
            rights: sess.rights || [],
            token: sess.token
          }, false);

          // Verify live user & refresh permissions quietly in background
          this.api.getMe().subscribe({
            next: (res) => {
              if (res && res.success && res.result?.user) {
                this._syncLiveSessionUser(res.result.user, res.result.rights || [], sess.token);
              }
            },
            error: (err) => {
              // Only lock out on explicit 401 unauthorized; survive transient reload/proxy hiccups
              if (err?.status === 401) {
                this.lockSession();
              }
            }
          });
          return;
        }
      }
    } catch { }

    // No valid session in sessionStorage -> attempt blank-password auto-login unless user explicitly locked
    this.currentUser = null;
    this.projectSessionToken = '';
    this.tablesList = [];

    if (!this._manualLockTriggered) {
      this.isCheckingAuth = true;
      this.cdr.markForCheck();
      this.api.autoLogin().subscribe({
        next: (res) => {
          this.isCheckingAuth = false;
          if (res && res.success && res.autoLogin && res.result?.user && res.result?.token) {
            this._applyAuthenticatedResult(res.result, true);
          } else {
            this.cdr.markForCheck();
          }
        },
        error: () => {
          this.isCheckingAuth = false;
          this.cdr.markForCheck();
        }
      });
      return;
    }

    this.cdr.markForCheck();
  }

  private _syncLiveSessionUser(user: any, rights: any[], token: string): void {
    const slug = this.getResolvedProjectSlug();
    this.currentUser = {
      _id: user._id,
      username: user.username,
      display_name: user.display_name || user.username,
      role: user.role || 'author',
      can_ocr: user.can_ocr !== undefined ? user.can_ocr : 1
    };
    this._syncUserRightsMap(rights);
    this.applyUserRightsToCurrentView();

    if (slug && token) {
      try {
        const raw = sessionStorage.getItem('sutram_project_sessions');
        const map = raw ? JSON.parse(raw) : {};
        map[slug] = {
          projectSlug: slug,
          user: this.currentUser,
          rights: rights || [],
          token
        };
        sessionStorage.setItem('sutram_project_sessions', JSON.stringify(map));
      } catch { }
    }
    this.cdr.markForCheck();
  }

  private _syncUserRightsMap(rights: any[]): void {
    this.currentUserRightsMap.clear();
    if (Array.isArray(rights)) {
      rights.forEach((r: any) => {
        this.currentUserRightsMap.set(r.table_name, {
          can_view: r.can_view !== 0 && r.can_view !== false,
          can_edit: r.can_edit !== 0 && r.can_edit !== false,
          can_delete: r.can_delete !== 0 && r.can_delete !== false,
          can_unmask: r.can_unmask !== 0 && r.can_unmask !== false
        });
      });
    }
  }

  private _initializeAuthenticatedWorkspace(): void {
    this.loadCurrentUserRights();
    this.refreshSavedSheetsList();
    try {
      const slug = this.getActiveProjectSlug();
      this.isRibbonCollapsed = localStorage.getItem(`sutram_studio_ribbon_collapsed_${slug}`) === 'true';
    } catch { }

    if (!this._workspaceInitialized) {
      this._workspaceInitialized = true;

      // Debounced direct database search
      this.searchSub = this.searchSubject.pipe(
        debounceTime(300),
        distinctUntilChanged()
      ).subscribe((query: string) => {
        this.state.dbSearchQuery.set(query);
        if (this.selectedTableName) {
          this.loadDataChunk(this.selectedTableName, 0, 100, true);
        }
      });

      // Reactive listener: automatically re-audit current grid rows whenever a referenced FK dataset finishes caching
      this.refLoadedSub = this.refCache.tableLoaded$.subscribe((loadedTable: string) => {
        const cfg = this.state.config();
        if (!cfg || !cfg.headers) return;
        const cleanLoaded = (loadedTable || '').toLowerCase().trim();
        const hasRef = cfg.headers.some((h: any) => (h.ref_table || '').toLowerCase().trim() === cleanLoaded);
        if (hasRef) {
          const rows = this.state.rows();
          if (rows && rows.length > 0) {
            this.allConfigColumns
              .filter(c => c.is_fk_subcol && (c.ref_table || '').toLowerCase().trim() === cleanLoaded && this.selectedColumnKeys.has(c.key))
              .forEach(c => this.ensureRowCellsForColumn(c.key));
            this.audit.auditAll(rows, cfg.headers);
            this.state.setRows([...rows]);
            this.cdr.markForCheck();
          }
        }
      });
    }

    this.loadTablesList();

    // Check active reminders on startup & pulse every 45s (only while authenticated)
    if (this.reminderPollingTimer) {
      clearInterval(this.reminderPollingTimer);
    }
    this.checkActiveReminders(true);
    this.reminderPollingTimer = setInterval(() => {
      if (!this.enableAuth || this.isProjectAuthenticated) {
        this.checkActiveReminders(false);
      }
    }, 45000);
  }

  public ngOnDestroy(): void {
    this.searchSub?.unsubscribe();
    this.refLoadedSub?.unsubscribe();
    this._activeTableConfigSub?.unsubscribe();
    this._activeDataChunkSub?.unsubscribe();
    if (this.reminderPollingTimer) {
      clearInterval(this.reminderPollingTimer);
      this.reminderPollingTimer = null;
    }
  }

  public setStudioMode(newMode: 'normal' | 'intelligent'): void {
    this.mode = newMode;
    this.state.isAuditMode.set(newMode === 'intelligent');
    this.cdr.markForCheck();
  }

  public toggleTheme(): void {
    this.isDarkMode = !this.isDarkMode;
    if (this.isDarkMode) {
      document.body.classList.add('dark-mode');
      localStorage.setItem('sutram_dark_mode', 'true');
    } else {
      document.body.classList.remove('dark-mode');
      localStorage.setItem('sutram_dark_mode', 'false');
    }
    this.cdr.markForCheck();
  }

  public onFormulaChange(val: string): void {
    const sel = this.state.selectedCell();
    if (!sel) return;
    this.state.updateCellValue(sel.rowIdx, sel.colKey, val);
    this.cdr.markForCheck();
  }

  public toggleColumnVisibility(colName: string): void {
    if (this.hiddenColumnKeys.has(colName)) {
      this.hiddenColumnKeys.delete(colName);
    } else {
      this.hiddenColumnKeys.add(colName);
    }
    this.cdr.markForCheck();
  }

  public exportExcel(): void {
    if (this.isExportingExcel) return;

    const curTab = this.sheetTabs.find(t => t.id === this.activeSheetId);
    const targetTable = curTab?.tableName || this.selectedTableName;
    const isRough = this.isCurrentSheetRough;

    // Case 1: Rough / Blank Sheet (In-Memory Export)
    if (isRough || !targetTable) {
      const rows = this.state.rows().filter(r => this.isRowPopulated(r));
      if (!rows || rows.length === 0) {
        alert('डाउनलोड करने के लिए शीट में कोई डेटा नहीं है (No data to export)');
        return;
      }
      this.downloadExcelWorkbook(rows, this.activeSheetId || 'Sheet1');
      return;
    }

    // Case 2: Database Table / Report -> Fetch ALL matching rows based on active filters, search & sort
    const cfg = this.state.config();
    if (!cfg) {
      alert('तालिका कॉन्फ़िगरेशन अभी लोड नहीं हुआ है (Configuration not ready)');
      return;
    }

    this.isExportingExcel = true;
    this.cdr.markForCheck();

    const activeSort = this.state.activeSort();
    const columnFilters = this.state.columnFilters();
    const searchQuery = this.state.dbSearchQuery().trim();

    let sortColKey = activeSort?.colKey;
    if (sortColKey && cfg) {
      const foundCol = this.allConfigColumns.find(c => c.key === sortColKey || c.name === sortColKey);
      if (foundCol && foundCol.col_name) {
        sortColKey = foundCol.col_name;
      } else {
        const foundHeader = (cfg.headers || []).find((h: any) => h.name === sortColKey || h.col_name === sortColKey);
        if (foundHeader && foundHeader.col_name) {
          sortColKey = foundHeader.col_name;
        }
      }
    }

    const apiFilters = this.buildApiFilters();

    this.api.getTableDataChunk(targetTable, {
      export: true,
      search: searchQuery || undefined,
      sort: sortColKey,
      order: activeSort?.order,
      filters: Object.keys(apiFilters).length > 0 ? apiFilters : undefined
    }).subscribe({
      next: (res: { rows: any[]; total: number }) => {
        this.isExportingExcel = false;
        const dbRows = res.rows || [];
        if (dbRows.length === 0) {
          alert('फिल्टर के अनुसार कोई डेटा नहीं मिला (No matching records to export)');
          this.cdr.markForCheck();
          return;
        }

        // Convert db records to SutramRow format for clean column mapping & FK display
        const builtRows: SutramRow[] = dbRows.map((dr: any, idx: number) => {
          return this.convertDbRecordToSutramRow(dr, idx + 1, cfg);
        });

        // Overlay any unsaved in-memory edits for modified rows
        const currentMemoryRows = this.state.rows();
        const modifiedMemoryMap = new Map<any, SutramRow>();
        for (const mr of currentMemoryRows) {
          if (mr.isModified) {
            const idVal = mr.cells['_id']?.value || mr.cells['id']?.value;
            if (idVal) modifiedMemoryMap.set(String(idVal), mr);
          }
        }

        if (modifiedMemoryMap.size > 0) {
          builtRows.forEach(br => {
            const idVal = br.cells['_id']?.value || br.cells['id']?.value;
            if (idVal && modifiedMemoryMap.has(String(idVal))) {
              const memRow = modifiedMemoryMap.get(String(idVal))!;
              Object.keys(memRow.cells).forEach(k => {
                if (memRow.cells[k]?.isModified) {
                  br.cells[k] = { ...memRow.cells[k] };
                }
              });
            }
          });
        }

        // Include any newly added un-synced rows
        const newMemoryRows = currentMemoryRows.filter(r => r.isNew && this.isRowPopulated(r));
        const allFinalRows = [...newMemoryRows, ...builtRows];

        const sheetTitle = curTab?.title || targetTable;
        this.downloadExcelWorkbook(allFinalRows, sheetTitle);
        this.cdr.markForCheck();
      },
      error: (err: any) => {
        this.isExportingExcel = false;
        console.error('[SutramStudio] Export failed:', err);
        alert('एक्सेल निर्यात विफल रहा (Export failed): ' + (err?.message || 'Server error'));
        this.cdr.markForCheck();
      }
    });
  }

  private downloadExcelWorkbook(rows: SutramRow[], sheetName: string): void {
    const headers = this.visibleHeaders;
    const exportData = rows.map(r => {
      const obj: any = {};
      headers.forEach(h => {
        const colTitle = h.name || h.col_name || h.key;
        let cellVal = r.cells[h.key]?.value ?? r.cells[h.name]?.value ?? r.cells[h.col_name]?.value ?? '';
        if (this.isBooleanColumn(h)) {
          cellVal = this.isCellTrue(cellVal) ? 'Yes' : 'No';
        }
        obj[colTitle] = cellVal;
      });
      return obj;
    });

    const ws = XLSX.utils.json_to_sheet(exportData);
    const wb = XLSX.utils.book_new();
    const cleanSheetName = (sheetName || 'Sheet1').replace(/[*?:/\\\[\]]/g, '').slice(0, 31);
    XLSX.utils.book_append_sheet(wb, ws, cleanSheetName);
    const filename = `${sheetName || 'export'}_${new Date().toISOString().slice(0, 10)}.xlsx`;
    XLSX.writeFile(wb, filename);
  }

  public isBooleanColumn(col: any): boolean {
    if (!col) return false;
    const t = (col.type || '').toLowerCase();
    if (t === 'boolean' || t === 'bool') return true;
    const colName = (col.col_name || col.name || col.key || '').toLowerCase();
    return (
      colName === 'active' ||
      colName === 'verify' ||
      colName.startsWith('is_') ||
      colName.startsWith('has_') ||
      colName.endsWith('_status') ||
      colName.endsWith('_flag')
    );
  }

  public isCellTrue(val: any): boolean {
    return (
      val === true ||
      val === 1 ||
      val === '1' ||
      val === 'true' ||
      val === 'TRUE' ||
      val === 'yes' ||
      val === 'YES' ||
      val === 'y' ||
      val === 'Y' ||
      val === 'सक्रिय'
    );
  }

  private _openTablesSig: string = '';
  private _openTablesSetCache: Set<string> = new Set<string>();
  public get openTableNamesSet(): Set<string> {
    const sig = (this.sheetTabs || []).map(t => t.tableName || '').join('|');
    if (sig !== this._openTablesSig) {
      this._openTablesSig = sig;
      this._openTablesSetCache = new Set(
        (this.sheetTabs || []).filter(t => t.type === 'table' && t.tableName).map(t => t.tableName!)
      );
    }
    return this._openTablesSetCache;
  }

  private _openReportsSig: string = '';
  private _openReportsSetCache: Set<string> = new Set<string>();
  public get openReportIdsSet(): Set<string> {
    const sig = (this.sheetTabs || []).map(t => t.reportId || '').join('|');
    if (sig !== this._openReportsSig) {
      this._openReportsSig = sig;
      this._openReportsSetCache = new Set(
        (this.sheetTabs || []).filter(t => t.type === 'report' && t.reportId).map(t => t.reportId!)
      );
    }
    return this._openReportsSetCache;
  }

  public setTopTab(tab: 'home' | 'tables' | 'reports' | 'settings'): void {
    if (!this.isRibbonCollapsed && this.activeTopTab === tab) {
      this.isRibbonCollapsed = true;
    } else {
      this.activeTopTab = tab;
      this.isRibbonCollapsed = false;
    }
    try {
      const slug = this.getActiveProjectSlug();
      localStorage.setItem(`sutram_studio_ribbon_collapsed_${slug}`, String(this.isRibbonCollapsed));
    } catch { }
    this.cdr.markForCheck();
  }

  public onRibbonMenuAction(
    ev: { type: string; payload?: any; event?: any; target?: any },
    colConfigOp?: any
  ): void {
    const handlers: Record<string, () => void> = {
      createTable: () => this.openCreateTable(),
      editTable: () => this.openEditTable(ev.payload),
      toggleFavoriteTable: () => this.toggleFavoriteTable(ev.payload),
      deleteTable: () => this.confirmDeleteTable(ev.payload?.table, ev.payload?.displayName),
      openColumns: () => colConfigOp?.toggle(ev.event, ev.target),
      toggleBold: () => this.toggleBold(),
      setAlign: () => this.setTextAlign(ev.payload),
      openOmniSearch: () => this.openOmniSearch(),
      toggleFilters: () => this.state.toggleFiltersEnabled(),
      openFilterWizard: () => this.openFilterWizard(),
      toggleSorting: () => this.state.toggleSortingEnabled(),
      refreshData: () => this.onRefreshData(),
      openFileManager: () => this.openFileManager(),
      exportExcel: () => this.exportExcel(),
      clearSheet: () => this.onClearSheet(),
      toggleHeaderFreeze: () => this.toggleHeaderFreeze(),
      toggleActiveColFreeze: () => this.toggleActiveColumnFreeze(),
      toggleActiveColumnMask: () => this.toggleActiveColumnMask(),
      toggleActiveCellMask: () => this.toggleActiveCellMask(),
      openDefaultFilters: () => this.openDefaultFiltersModal(),
      toggleInSheetTool: () => this.toggleInSheetTool(ev.payload),
      openVision: () => this.openVisionModal(),
      setBooleanStyle: () => this.setBooleanStyle(ev.payload),
      openUsersPermissions: () => this.openUsersPermissionsModal(),
      openReminderManager: () => this.openReminderManagerModal(),
      openReminderResults: () => this.openReminderResultsSheet()
    };
    const fn = handlers[ev.type];
    if (fn) {
      fn();
    }
  }

  public setBooleanStyle(style: 'checkbox' | 'badge'): void {
    this.booleanDisplayStyle = style;
    localStorage.setItem('sutram_boolean_style', style);
    this.cdr.markForCheck();
  }

  public get isCurrentSheetRough(): boolean {
    const cur = this.sheetTabs.find(t => t.id === this.activeSheetId);
    return !cur || cur.type === 'rough' || this.activeSheetId === 'blank' || this.activeSheetId.startsWith('rough_') || this.activeSheetId.startsWith('sheet_');
  }

  public get isCurrentSheetReport(): boolean {
    const cur = this.sheetTabs.find(t => t.id === this.activeSheetId);
    return !!cur && cur.type === 'report';
  }

  public get isCurrentSheetTable(): boolean {
    const cur = this.sheetTabs.find(t => t.id === this.activeSheetId);
    return !!cur && cur.type === 'table';
  }

  public get currentActiveTableName(): string {
    const cur = this.sheetTabs.find(t => t.id === this.activeSheetId);
    return cur?.tableName || (cur?.type === 'table' ? cur.id : '') || this.selectedTableName || '';
  }

  public get currentActiveSheetTitle(): string {
    const cur = this.sheetTabs.find(t => t.id === this.activeSheetId);
    if (!cur || cur.type === 'rough') return 'Rough Sheet';
    return cur.title || cur.tableName || cur.id;
  }

  // ── Settings Modals State ─────────────────────────────────────
  public showTableConfigModal: boolean = false;
  public showUiSutrasModal: boolean = false;
  public showBackendSutrasModal: boolean = false;

  // 1. Table & Column Configuration
  public tableConfigColumns: any[] = [];
  public isSavingTableConfig: boolean = false;
  public dateFormatOptions = [
    { label: 'DD/MM/YYYY (e.g. 10/11/2026)', value: 'DD/MM/YYYY' },
    { label: 'YYYY-MM-DD (e.g. 2026-11-10)', value: 'YYYY-MM-DD' },
    { label: 'DD-MMM-YYYY (e.g. 10-Nov-2026)', value: 'DD-MMM-YYYY' },
    { label: 'MM/DD/YYYY (e.g. 11/10/2026)', value: 'MM/DD/YYYY' }
  ];
  public numberDecimalOptions = [
    { label: '0 Decimals (पूर्णांक / Integer)', value: '0' },
    { label: '2 Decimals (0.00)', value: '2' },
    { label: '4 Decimals (0.0000)', value: '4' },
    { label: 'मुद्रा प्रारूप (₹ Currency)', value: 'currency' }
  ];

  // 2. UI Sutras (Client-side Reactive Formulas & Temp Display Columns)
  public uiSutrasList: Array<{ target_col: string; display_name?: string; formula: string; is_temp?: boolean; desc?: string }> = [];
  public isSavingUiSutras: boolean = false;
  public selectedTargetColValue: string | null = null;
  public newUiSutra: { target_col: string; display_name: string; formula: string; is_temp: boolean; desc?: string } = {
    target_col: '',
    display_name: '',
    formula: '',
    is_temp: false
  };

  public targetColDropdownOptions: Array<{ value: string; label: string; isTemp?: boolean }> = [];

  public buildTargetColDropdownOptions(): void {
    const list: Array<{ value: string; label: string; isTemp?: boolean }> = [
      { value: '__temp__', label: '➕ Temp Column (Virtual / स्क्रीन-ओनली Read-Only)', isTemp: true }
    ];

    // Gather ONLY direct physical columns of the CURRENT table:
    // Exclude temp/virtual columns and exclude reference table sub-columns (is_fk_subcol, dot notation)
    let sourceCols: any[] = [];
    if (this.allConfigColumns && this.allConfigColumns.length > 0) {
      sourceCols = this.allConfigColumns.filter(c =>
        !c.is_temp &&
        !c.is_virtual &&
        !c.is_fk_subcol &&
        !(c.key && c.key.includes('.')) &&
        !c.sub_col_name
      );
    }
    if (sourceCols.length === 0 && this.state.headers().length > 0) {
      sourceCols = this.state.headers().filter((h: any) =>
        !h.is_temp &&
        !h.is_virtual &&
        !h.is_fk_subcol &&
        !(h.key && h.key.includes('.')) &&
        !h.sub_col_name
      );
    }
    if (sourceCols.length === 0) {
      const cfg = this.state.config();
      if (cfg && cfg.headers) {
        sourceCols = cfg.headers.filter((h: any) =>
          !h.is_temp &&
          !h.is_virtual &&
          !h.is_fk_subcol &&
          !(h.key && h.key.includes('.')) &&
          !h.sub_col_name
        );
      }
    }

    const seen = new Set<string>();
    for (const col of sourceCols) {
      if (col.is_fk_subcol || (col.key && col.key.includes('.')) || col.sub_col_name) continue;
      const colId = col.name || col.col_name || col.key;
      if (!colId || seen.has(colId)) continue;
      seen.add(colId);
      const displayLabel = col.name
        ? (col.col_name && col.col_name !== col.name ? `${col.name} (${col.col_name})` : col.name)
        : colId;
      list.push({
        value: colId,
        label: `${displayLabel} (DB Column)`
      });
    }
    this.targetColDropdownOptions = list;
  }

  public get currentTableColumns(): any[] {
    const list: any[] = [];
    const sourceCols: any[] = (this.allConfigColumns && this.allConfigColumns.length > 0)
      ? this.allConfigColumns
      : (this.state.headers() || []);

    const seen = new Set<string>();
    for (const c of sourceCols) {
      if (c.is_temp || c.is_virtual || c.is_fk_subcol || (c.key && c.key.includes('.')) || c.sub_col_name) continue;
      const colId = c.name || c.col_name || c.key;
      if (!colId || seen.has(colId)) continue;
      seen.add(colId);
      list.push(c);
    }
    return list;
  }

  public get referenceColumns(): any[] {
    const list: any[] = [];
    if (!this.allConfigColumns || this.allConfigColumns.length === 0) return list;

    const seen = new Set<string>();
    for (const c of this.allConfigColumns) {
      if (c.is_fk_subcol || (c.key && c.key.includes('.')) || c.sub_col_name) {
        const colId = c.key || c.name || c.col_name;
        if (!colId || seen.has(colId)) continue;
        seen.add(colId);
        list.push(c);
      }
    }
    return list;
  }

  public onTargetColChange(event: any): void {
    const val = (event && typeof event === 'object' && 'value' in event) ? event.value : event;
    this.selectedTargetColValue = val;
    if (val === '__temp__') {
      this.newUiSutra.is_temp = true;
      this.newUiSutra.target_col = '';
      this.newUiSutra.display_name = '';
    } else if (val) {
      this.newUiSutra.is_temp = false;
      this.newUiSutra.target_col = val;
      this.newUiSutra.display_name = val;
    } else {
      this.newUiSutra.is_temp = false;
      this.newUiSutra.target_col = '';
      this.newUiSutra.display_name = '';
    }
    this.cdr.markForCheck();
  }

  // 3. Backend Sutras (Server-side Triggers)
  public backendTriggersList: any[] = [];
  public isLoadingTriggers: boolean = false;
  public newTriggerDef: any = {
    trigger_name: '',
    event: 'INSERT',
    action_type: 'raw_sql',
    raw_sql: '',
    target_table: '',
    field_map_str: '{}'
  };

  // 4. Role & User Management (Frontend Rights Control)
  public currentUser: { _id?: number; username: string; display_name: string; role: 'admin' | 'author'; can_ocr?: number | boolean } | null = null;
  public showUserManagementModal: boolean = false;
  public usersList: any[] = [];
  public isLoadingUsers: boolean = false;
  public isSavingUser: boolean = false;
  public editingUserId: number | null = null;
  public userFormData: {
    username: string;
    password: string;
    display_name: string;
    role: 'admin' | 'author';
    active: number;
    can_ocr?: number;
  } = {
      username: '',
      password: '',
      display_name: '',
      role: 'author',
      active: 1,
      can_ocr: 1
    };
  public roleDropdownOptions = [
    { label: '👑 Admin (पूर्ण नियंत्रण - Triggers, Schema, Rules)', value: 'admin' },
    { label: '👤 Author (ऑपरेशनल - View, Edit, Column Visibility & Style)', value: 'author' }
  ];

  public get isAdmin(): boolean {
    return this.currentUser?.role === 'admin';
  }

  public get isAuthor(): boolean {
    return this.currentUser?.role === 'author';
  }

  public get canUseOcr(): boolean {
    if (this.isAdmin) return true;
    return this.currentUser?.can_ocr !== 0 && this.currentUser?.can_ocr !== false;
  }

  public openAuthDialog(canDismiss: boolean = true): void {
    this.authDialogCanDismiss = canDismiss;
    this.showAuthDialog = true;
    this.cdr.markForCheck();
  }

  public lockSession(): void {
    this._manualLockTriggered = true;
    const slug = this.getResolvedProjectSlug();
    this.currentUser = null;
    this.projectSessionToken = '';
    this.lockPassword = '';
    this.lockErrorMessage = '';
    this.currentUserRightsMap.clear();
    this.tablesList = [];
    this.sheetTabs = [];
    this.activeAlerts = [];
    this.showAuthDialog = false;
    if (this.reminderPollingTimer) {
      clearInterval(this.reminderPollingTimer);
      this.reminderPollingTimer = undefined;
    }
    try {
      const raw = sessionStorage.getItem('sutram_project_sessions');
      if (raw && slug) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed[slug]) {
          delete parsed[slug];
          sessionStorage.setItem('sutram_project_sessions', JSON.stringify(parsed));
        }
      }
      const rawUnmask = sessionStorage.getItem('sutram_project_unmask_tokens');
      if (rawUnmask && slug) {
        const parsedU = JSON.parse(rawUnmask);
        if (parsedU && parsedU[slug]) {
          delete parsedU[slug];
          sessionStorage.setItem('sutram_project_unmask_tokens', JSON.stringify(parsedU));
        }
      }
    } catch { }
    this.sessionLocked.emit(slug);
    this.cdr.markForCheck();
  }

  public onLockGateLogin(): void {
    this.lockErrorMessage = '';
    if (!this.lockUsername || !this.lockUsername.trim()) {
      this.lockErrorMessage = 'यूज़रनेम आवश्यक है (Username is required)';
      this.cdr.markForCheck();
      return;
    }

    this.isLockAuthenticating = true;
    this.cdr.markForCheck();

    this.api.login({
      username: this.lockUsername.trim(),
      password: (this.lockPassword ?? '').trim()
    }).subscribe({
      next: (res: any) => {
        this.isLockAuthenticating = false;
        if (res && res.success && res.result) {
          this.lockPassword = '';
          this._applyAuthenticatedResult(res.result, true);
        } else {
          this.lockErrorMessage = res?.error || 'अमान्य यूज़रनेम या पासवर्ड (Invalid username or password)';
        }
        this.cdr.markForCheck();
      },
      error: (err: any) => {
        this.isLockAuthenticating = false;
        this.lockErrorMessage = err?.error?.error || err?.message || 'सर्वर से कनेक्ट करने में त्रुटि (Connection error)';
        this.cdr.markForCheck();
      }
    });
  }

  public onLockExitToHub(): void {
    this.exitToHub.emit();
  }

  public onLockEmergencyReset(): void {
    this.emergencyReset.emit();
  }

  private _applyAuthenticatedResult(result: { user: any; rights: any[]; token?: string }, emitEvent: boolean = true): void {
    if (!result || !result.user) return;
    this._manualLockTriggered = false;
    this.isCheckingAuth = false;
    const slug = this.getResolvedProjectSlug();
    const token = result.token || result.user?.token || this.projectSessionToken || '';
    this.currentUser = {
      _id: result.user._id,
      username: result.user.username,
      display_name: result.user.display_name || result.user.username,
      role: result.user.role || 'author',
      can_ocr: result.user.can_ocr !== undefined ? result.user.can_ocr : 1
    };
    this.projectSessionToken = token;

    if (slug && token) {
      try {
        const raw = sessionStorage.getItem('sutram_project_sessions');
        const map = raw ? JSON.parse(raw) : {};
        map[slug] = {
          projectSlug: slug,
          user: this.currentUser,
          rights: result.rights || [],
          token
        };
        sessionStorage.setItem('sutram_project_sessions', JSON.stringify(map));
      } catch { }
    }

    this._syncUserRightsMap(result.rights || []);

    if (emitEvent && slug) {
      this.sessionAuthenticated.emit({
        projectSlug: slug,
        user: this.currentUser,
        rights: result.rights || [],
        token
      });
    }

    this._initializeAuthenticatedWorkspace();
    this.applyUserRightsToCurrentView();
    this.showAuthDialog = false;
    this.cdr.markForCheck();
  }

  public onAuthenticated(event: { user: any; rights: any[]; token?: string }): void {
    if (event && event.user) {
      // Clear previous user's open tabs and unmask tokens when switching account
      this.sheetTabs = [];
      this.selectedTableName = '';
      this.unmaskedColumnsSet.clear();
      this.unmaskedCellsSet.clear();
      this._applyAuthenticatedResult(event, true);
    }
  }

  public switchRole(_role: 'admin' | 'author'): void {
    // Switching role requires real credential verification via auth dialog
    this.openAuthDialog(true);
  }

  public toggleRole(): void {
    this.openAuthDialog(true);
  }

  // ── Table Config Actions ─────────────────────────────────────
  public openTableConfigModal(): void {
    if (!this.isAdmin) {
      alert('तालिका विन्यास केवल एडमिन द्वारा बदला जा सकता है (Table configuration is admin only).');
      return;
    }
    const tbl = this.currentActiveTableName;
    if (!tbl) return;
    this.api.getTableUiConfig(tbl).subscribe({
      next: (res) => {
        if (res && res.columns) {
          this.tableConfigColumns = res.columns.filter((c: any) => c.name !== 'hl' && c.column_name !== 'hl');
        } else {
          this.tableConfigColumns = (this.allConfigColumns.length > 0 ? this.allConfigColumns : this.visibleHeaders)
            .filter(c => c.name !== 'hl')
            .map(c => ({
              column_name: c.name,
              label: c.label || c.short_name || c.name,
              field_type: c.type || 'text',
              visible_list: this.selectedColumnKeys.has(c.key || c.name),
              display_format: c.display_format || null,
              ref_select: c.ref_select || null,
              sort_order: 0
            }));
        }
        this.showTableConfigModal = true;
        this.cdr.markForCheck();
      },
      error: () => {
        this.tableConfigColumns = (this.allConfigColumns.length > 0 ? this.allConfigColumns : this.visibleHeaders)
          .filter(c => c.name !== 'hl')
          .map(c => ({
            column_name: c.name,
            label: c.label || c.short_name || c.name,
            field_type: c.type || 'text',
            visible_list: this.selectedColumnKeys.has(c.key || c.name),
            display_format: c.display_format || null,
            ref_select: c.ref_select || null,
            sort_order: 0
          }));
        this.showTableConfigModal = true;
        this.cdr.markForCheck();
      }
    });
  }

  public moveConfigColUp(idx: number): void {
    if (idx <= 0) return;
    const temp = this.tableConfigColumns[idx];
    this.tableConfigColumns[idx] = this.tableConfigColumns[idx - 1];
    this.tableConfigColumns[idx - 1] = temp;
    this.tableConfigColumns.forEach((c, i) => c.sort_order = i);
  }

  public moveConfigColDown(idx: number): void {
    if (idx >= this.tableConfigColumns.length - 1) return;
    const temp = this.tableConfigColumns[idx];
    this.tableConfigColumns[idx] = this.tableConfigColumns[idx + 1];
    this.tableConfigColumns[idx + 1] = temp;
    this.tableConfigColumns.forEach((c, i) => c.sort_order = i);
  }

  public saveTableConfig(): void {
    const tbl = this.currentActiveTableName;
    if (!tbl) return;
    this.isSavingTableConfig = true;
    this.api.saveTableUiConfig(tbl, { columns: this.tableConfigColumns }).subscribe({
      next: () => {
        this.isSavingTableConfig = false;
        this.showTableConfigModal = false;
        const newSelected = new Set<string>();
        this.tableConfigColumns.forEach(c => {
          if (c.visible_list !== false) {
            newSelected.add(c.column_name || c.name);
          }
        });
        this.selectedColumnKeys = newSelected;
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isSavingTableConfig = false;
        console.error('[SutramStudio] Error saving table config:', err);
      }
    });
  }

  public get nonTempHeaders(): any[] {
    return this.visibleHeaders.filter(h => !h.is_temp && !h.is_virtual);
  }

  // ── UI Sutras Actions ────────────────────────────────────────
  public loadUiSutras(tableName: string, callback?: () => void): void {
    if (!tableName) return;
    this.api.getUiSutras(tableName).subscribe({
      next: (list) => {
        this.uiSutrasList = list || [];
        this.syncTempColumnsToGrid();
        if (callback) callback();
        const rows = this.state.rows();
        if (rows && rows.length > 0 && this.uiSutrasList.length > 0) {
          rows.forEach((r, idx) => this.evaluateUiSutrasForRow(r, idx, true));
          this.state.rows.set([...rows]);
        }
        this.cdr.markForCheck();
        this.cdr.detectChanges();
      },
      error: () => {
        this.uiSutrasList = [];
        if (callback) callback();
        this.cdr.markForCheck();
      }
    });
  }

  public syncTempColumnsToGrid(): void {
    if (!this.uiSutrasList || this.uiSutrasList.length === 0) return;
    let anyAdded = false;

    for (const s of this.uiSutrasList) {
      if (s.is_temp) {
        const colKey = s.target_col;
        const exists = this.allConfigColumns.some(c => c.key === colKey);
        if (!exists) {
          const tempCol: StudioConfigColumn = {
            key: colKey,
            name: colKey,
            short_name: s.display_name || colKey,
            col_name: colKey,
            group: 'Computed (fx)',
            is_temp: true,
            is_virtual: true,
            readonly: true,
            type: 'string',
            not_null: false,
            default_selected: true
          };
          this.allConfigColumns.push(tempCol);
          this.selectedColumnKeys.add(colKey);
          anyAdded = true;
        } else {
          if (!this.selectedColumnKeys.has(colKey)) {
            this.selectedColumnKeys.add(colKey);
            anyAdded = true;
          }
        }

        // Initialize cell in all loaded rows if missing
        const rows = this.state.rows();
        for (const r of rows) {
          if (r.cells && !r.cells[colKey]) {
            r.cells[colKey] = { value: '', isValid: true, isModified: false };
          }
        }
      }
    }

    if (anyAdded) {
      this.allConfigColumns = [...this.allConfigColumns];
      this.selectedColumnKeys = new Set(this.selectedColumnKeys);
    }

    const rows = this.state.rows();
    if (rows && rows.length > 0) {
      rows.forEach((r, idx) => this.evaluateUiSutrasForRow(r, idx, true));
      this.state.rows.set([...rows]);
    }

    this.cdr.markForCheck();
    this.cdr.detectChanges();
  }

  public openUiSutrasModal(): void {
    const tbl = this.currentActiveTableName;
    if (!tbl) return;
    this.loadUiSutras(tbl, () => {
      this.buildTargetColDropdownOptions();
      this.newUiSutra = { target_col: '', display_name: '', formula: '', is_temp: false };
      this.selectedTargetColValue = null;
      this.showUiSutrasModal = true;
      this.cdr.markForCheck();
    });
  }

  public addUiSutra(): void {
    if (!this.newUiSutra.formula) return;
    if (this.newUiSutra.is_temp) {
      if (!this.newUiSutra.display_name?.trim()) return;
      const cleanKey = this.newUiSutra.display_name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '');
      this.newUiSutra.target_col = cleanKey ? `col_${cleanKey}` : `temp_${Date.now()}`;
    } else {
      if (!this.newUiSutra.target_col) return;
      this.newUiSutra.display_name = this.newUiSutra.target_col;
    }

    this.uiSutrasList.push({ ...this.newUiSutra });
    this.newUiSutra = { target_col: '', display_name: '', formula: '', is_temp: false };
    this.selectedTargetColValue = null;
    this.buildTargetColDropdownOptions();
  }

  public removeUiSutra(idx: number): void {
    const removed = this.uiSutrasList[idx];
    this.uiSutrasList.splice(idx, 1);
    if (removed && removed.is_temp) {
      this.allConfigColumns = this.allConfigColumns.filter(c => c.key !== removed.target_col);
      this.selectedColumnKeys.delete(removed.target_col);
      this.buildTargetColDropdownOptions();
      this.cdr.markForCheck();
    }
  }

  public insertColIntoFormula(colName: string): void {
    this.newUiSutra.formula = (this.newUiSutra.formula || '') + `[${colName}]`;
  }

  public insertFnIntoFormula(fnText: string): void {
    this.newUiSutra.formula = (this.newUiSutra.formula || '') + fnText;
  }

  public saveUiSutras(): void {
    const tbl = this.currentActiveTableName;
    if (!tbl) return;
    this.isSavingUiSutras = true;
    this.api.saveUiSutras(tbl, this.uiSutrasList).subscribe({
      next: () => {
        this.isSavingUiSutras = false;
        this.showUiSutrasModal = false;
        this.syncTempColumnsToGrid();
        const rows = this.state.rows();
        rows.forEach((r, idx) => this.evaluateUiSutrasForRow(r, idx, false));
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isSavingUiSutras = false;
        console.error('[SutramStudio] Error saving UI sutras:', err);
      }
    });
  }

  // ── Backend Sutras Actions ───────────────────────────────────
  public openBackendSutrasModal(): void {
    const tbl = this.currentActiveTableName;
    if (!tbl) return;
    this.isLoadingTriggers = true;
    this.api.getTableTriggers(tbl).subscribe({
      next: (res) => {
        this.isLoadingTriggers = false;
        this.backendTriggersList = res || [];
        this.newTriggerDef = {
          trigger_name: `trg_${tbl}_sync`,
          event: 'INSERT',
          action_type: 'raw_sql',
          raw_sql: '',
          target_table: this.tablesList.length > 0 ? this.tablesList[0].table : '',
          field_map_str: '{}'
        };
        this.showBackendSutrasModal = true;
        this.cdr.markForCheck();
      },
      error: () => {
        this.isLoadingTriggers = false;
        this.backendTriggersList = [];
        this.newTriggerDef = {
          trigger_name: `trg_${tbl}_sync`,
          event: 'INSERT',
          action_type: 'raw_sql',
          raw_sql: '',
          target_table: this.tablesList.length > 0 ? this.tablesList[0].table : '',
          field_map_str: '{}'
        };
        this.showBackendSutrasModal = true;
        this.cdr.markForCheck();
      }
    });
  }

  public insertColIntoTriggerSql(colName: string, prefix: string = ':new.'): void {
    const snippet = `${prefix}${colName}`;
    this.newTriggerDef.raw_sql = (this.newTriggerDef.raw_sql || '') + snippet;
  }

  public insertTextIntoTriggerSql(text: string): void {
    this.newTriggerDef.raw_sql = (this.newTriggerDef.raw_sql || '') + text;
  }

  public createBackendTrigger(): void {
    const tbl = this.currentActiveTableName;
    if (!tbl || !this.newTriggerDef.trigger_name) return;
    let fieldMap = {};
    try {
      fieldMap = JSON.parse(this.newTriggerDef.field_map_str || '{}');
    } catch { }

    const payload = {
      trigger_name: this.newTriggerDef.trigger_name,
      label: this.newTriggerDef.trigger_name,
      source_table: tbl,
      event: this.newTriggerDef.event,
      actions: [
        {
          sort_order: 0,
          action_type: this.newTriggerDef.action_type || 'raw_sql',
          target_table: this.newTriggerDef.target_table || null,
          field_map: fieldMap,
          raw_sql: this.newTriggerDef.raw_sql ? this.newTriggerDef.raw_sql.trim() : null
        }
      ]
    };

    this.api.createTrigger(payload).subscribe({
      next: () => {
        this.openBackendSutrasModal();
      },
      error: (err) => console.error('[SutramStudio] Create trigger error:', err)
    });
  }

  public deleteBackendTrigger(id: number | string): void {
    this.api.deleteTrigger(id).subscribe({
      next: () => {
        this.backendTriggersList = this.backendTriggersList.filter(t => t._id !== id);
        this.cdr.markForCheck();
      },
      error: (err) => console.error('[SutramStudio] Delete trigger error:', err)
    });
  }

  // ── User Management Actions ──────────────────────────────────
  public openUserManagementModal(): void {
    this.showUserManagementModal = true;
    this.editingUserId = null;
    this.userFormData = {
      username: '',
      password: '',
      display_name: '',
      role: 'author',
      active: 1
    };
    this.loadUsers();
    this.cdr.markForCheck();
  }

  public loadUsers(): void {
    this.isLoadingUsers = true;
    this.api.getUsers().subscribe({
      next: (users) => {
        this.usersList = users || [];
        this.isLoadingUsers = false;
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isLoadingUsers = false;
        console.error('[SutramStudio] Error loading users:', err);
        this.cdr.markForCheck();
      }
    });
  }

  public openAddUser(): void {
    this.editingUserId = null;
    this.userFormData = {
      username: '',
      password: '',
      display_name: '',
      role: 'author',
      active: 1
    };
  }

  public editUser(u: any): void {
    this.editingUserId = u._id;
    this.userFormData = {
      username: u.username,
      password: '', // Blank unless modifying
      display_name: u.display_name || u.username,
      role: u.role || 'author',
      active: u.active !== undefined ? u.active : 1
    };
  }

  public cancelUserEdit(): void {
    this.editingUserId = null;
    this.userFormData = { username: '', password: '', display_name: '', role: 'author', active: 1 };
  }

  public saveUser(): void {
    if (!this.userFormData.username?.trim()) return;
    if (!this.editingUserId && !this.userFormData.password?.trim()) return;

    this.isSavingUser = true;
    if (this.editingUserId) {
      this.api.updateUser(this.editingUserId, this.userFormData).subscribe({
        next: () => {
          this.isSavingUser = false;
          this.cancelUserEdit();
          this.loadUsers();
        },
        error: (err) => {
          this.isSavingUser = false;
          alert('Error updating user: ' + (err?.error?.error || err.message));
        }
      });
    } else {
      this.api.createUser(this.userFormData).subscribe({
        next: () => {
          this.isSavingUser = false;
          this.cancelUserEdit();
          this.loadUsers();
        },
        error: (err) => {
          this.isSavingUser = false;
          alert('Error creating user: ' + (err?.error?.error || err.message));
        }
      });
    }
  }

  public deleteUser(u: any): void {
    if (!confirm(`Are you sure you want to delete user "${u.username}"?`)) return;
    this.api.deleteUser(u._id).subscribe({
      next: () => {
        this.loadUsers();
      },
      error: (err) => {
        alert('Error deleting user: ' + (err?.error?.error || err.message));
      }
    });
  }

  public setCurrentActiveUser(_u: any): void {
    this.openAuthDialog(true);
  }

  // ── Reactive Cell Changed & Highlight Auto-persistence ────────
  public onGridCellChanged(event: { rowIdx: number; colKey: string; value: any }): void {
    const rows = this.state.rows();
    const row = rows[event.rowIdx];
    if (!row) return;

    // Foreign Key Reference Auto-Cascading (Feature 4):
    // When main FK column changes, auto-update all linked read-only subcolumns from refCache
    const colDef = this.allConfigColumns.find(c => c.key === event.colKey);
    if (colDef && (colDef.ref_table || colDef.is_fk_main)) {
      const refTbl = colDef.ref_table;
      const refAs = colDef.ref_as || refTbl;
      if (refTbl) {
        const rawFkId = typeof event.value === 'number' ? event.value : undefined;
        const match = this.refCache.findRefMatch(refTbl, typeof event.value === 'string' ? event.value : '', undefined, rawFkId);
        if (match && match.found && match.item) {
          const subCols = this.allConfigColumns.filter(c => c.is_fk_subcol && (c.ref_as === refAs || c.ref_table === refTbl));
          subCols.forEach(sc => {
            const propName = sc.sub_col_name || sc.col_name;
            if (propName && match.item[propName] !== undefined) {
              const newVal = match.item[propName];
              if (!row.cells[sc.key]) {
                row.cells[sc.key] = { value: newVal, isValid: true };
              } else {
                row.cells[sc.key].value = newVal;
              }
              if (row._rawOriginal) {
                row._rawOriginal[sc.key] = newVal;
                row._rawOriginal[propName] = newVal;
              }
            }
          });
          const rawIdCol = this.allConfigColumns.find(c => c.is_fk_raw && (c.ref_as === refAs || c.ref_table === refTbl));
          if (rawIdCol && match.id !== undefined) {
            if (!row.cells[rawIdCol.key]) {
              row.cells[rawIdCol.key] = { value: match.id, isValid: true };
            } else {
              row.cells[rawIdCol.key].value = match.id;
            }
            if (row._rawOriginal) {
              row._rawOriginal[rawIdCol.col_name || rawIdCol.key] = match.id;
            }
          }
          this.cdr.markForCheck();
        }
      }
    }

    // Filtered Clone Sheet: auto-populate locked FK on first user edit of a brand-new row
    const activeCloneTab = this.sheetTabs.find(t => t.id === this.activeSheetId);
    if (
      activeCloneTab?.isFilteredClone &&
      activeCloneTab.cloneContext &&
      row.isNew &&
      event.colKey !== 'hl' &&
      event.value !== '' &&
      event.value !== null &&
      event.value !== undefined
    ) {
      const ctx = activeCloneTab.cloneContext;
      const fkColDef = this.allConfigColumns.find(
        c => !c.is_fk_subcol && !c.is_fk_raw && (c.col_name === ctx.fkCol || c.key === ctx.fkName || c.name === ctx.fkName || c.key === ctx.fkCol)
      );
      if (fkColDef && event.colKey !== fkColDef.key) {
        const curVal = row.cells?.[fkColDef.key]?.value;
        if (curVal === undefined || curVal === null || String(curVal).trim() === '') {
          const fkDisplayVal = ctx.sourceDisplay || ctx.sourcePkVal;
          row.cells[fkColDef.key] = { value: fkDisplayVal, isValid: true };
          const refAs = fkColDef.ref_as || fkColDef.ref_table;
          const rawIdCol = this.allConfigColumns.find(
            c => c.is_fk_raw && (c.col_name === ctx.fkCol || c.ref_as === refAs || c.ref_table === ctx.sourceTable)
          );
          if (rawIdCol) {
            row.cells[rawIdCol.key] = { value: ctx.sourcePkVal, isValid: true };
          }
          const refMatch = this.refCache.findRefMatch(ctx.sourceTable, String(ctx.sourceDisplay || ''), undefined, ctx.sourcePkVal);
          if (refMatch?.found && refMatch.item) {
            const subCols = this.allConfigColumns.filter(c => c.is_fk_subcol && (c.ref_as === refAs || c.ref_table === ctx.sourceTable));
            subCols.forEach(sc => {
              const propName = sc.sub_col_name || sc.col_name;
              if (propName && refMatch.item[propName] !== undefined) {
                row.cells[sc.key] = { value: refMatch.item[propName], isValid: true };
              }
            });
          }
          this.cdr.markForCheck();
        }
      }
    }

    if (event.colKey === 'hl') {
      const headers = this.state.headers() || [];
      const pkHeader = headers.find((h: any) => h.is_pk || h.pk);
      const pkCol = pkHeader ? (pkHeader.col_name || pkHeader.name) : null;
      const rowId = (pkCol && row.cells?.[pkCol]?.value !== undefined && row.cells[pkCol].value !== null)
        ? row.cells[pkCol].value
        : (row._rawOriginal?._id ?? row._rawOriginal?.id ?? (row as any)._id ?? (row as any).id ?? row.cells?.['_id']?.value ?? row.cells?.['id']?.value);
      if (rowId !== undefined && rowId !== null && this.currentActiveTableName && !this.isCurrentSheetRough) {
        const updatePayload: any = {
          hl: event.value ? 1 : 0
        };
        if (pkCol) updatePayload[pkCol] = rowId;
        updatePayload._id = rowId;
        updatePayload.id = rowId;
        this.api.updateRow(this.currentActiveTableName, updatePayload).subscribe({
          next: () => {
            if (row._rawOriginal) row._rawOriginal.hl = event.value ? 1 : 0;
            this.cdr.markForCheck();
          },
          error: (err) => console.warn('[SutramStudio] Error persisting row highlight:', err)
        });
      }
      return;
    }

    if (this.uiSutrasList.length > 0) {
      this.evaluateUiSutrasForRow(row, event.rowIdx);
    }
  }

  public evaluateUiSutrasForRow(row: SutramRow, rowIdx: number, isInitialOrDisplayLoad: boolean = false): void {
    if (!row || !row.cells || this.uiSutrasList.length === 0) return;
    let anyChanged = false;

    const helpers = {
      AGE: (dobVal: any) => {
        if (!dobVal) return '';
        const birth = new Date(dobVal);
        if (isNaN(birth.getTime())) return '';
        const today = new Date();
        let age = today.getFullYear() - birth.getFullYear();
        const m = today.getMonth() - birth.getMonth();
        if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) {
          age--;
        }
        return age >= 0 ? age : 0;
      },
      DAYS: (d1: any, d2: any) => {
        if (!d1 || !d2) return 0;
        const t1 = new Date(d1).getTime();
        const t2 = new Date(d2).getTime();
        if (isNaN(t1) || isNaN(t2)) return 0;
        return Math.round(Math.abs(t2 - t1) / (1000 * 60 * 60 * 24));
      },
      YEAR: (d: any) => {
        if (!d) return '';
        const dt = new Date(d);
        return isNaN(dt.getTime()) ? '' : dt.getFullYear();
      },
      MONTH: (d: any) => {
        if (!d) return '';
        const dt = new Date(d);
        return isNaN(dt.getTime()) ? '' : dt.getMonth() + 1;
      },
      DAY: (d: any) => {
        if (!d) return '';
        const dt = new Date(d);
        return isNaN(dt.getTime()) ? '' : dt.getDate();
      },
      IF: (cond: any, a: any, b: any) => (cond ? a : b),
      ROUND: (num: any, decimals: number = 2) => {
        const n = Number(num);
        if (isNaN(n)) return 0;
        const factor = Math.pow(10, decimals);
        return Math.round(n * factor) / factor;
      },
      UPPER: (str: any) => (str !== null && str !== undefined ? String(str).toUpperCase() : ''),
      LOWER: (str: any) => (str !== null && str !== undefined ? String(str).toLowerCase() : ''),
      COALESCE: (...args: any[]) => args.find(v => v !== null && v !== undefined && v !== '') ?? ''
    };

    const colNames = Object.keys(row.cells);

    // Helper to get raw or cell value across all aliases (col_name, name, key, short_name)
    const getColValue = (colIdentifier: string): any => {
      if (!colIdentifier) return undefined;
      // 1. Direct cell match in row.cells
      if (row.cells[colIdentifier] && row.cells[colIdentifier].value !== undefined) {
        return row.cells[colIdentifier].value;
      }
      // 2. Match in allConfigColumns or cfg.headers by name, col_name, key, or short_name
      const match = this.allConfigColumns.find(c =>
        c.name === colIdentifier ||
        c.col_name === colIdentifier ||
        c.key === colIdentifier ||
        c.short_name === colIdentifier
      );
      if (match) {
        if (match.col_name && row.cells[match.col_name]?.value !== undefined) {
          return row.cells[match.col_name].value;
        }
        if (match.name && row.cells[match.name]?.value !== undefined) {
          return row.cells[match.name].value;
        }
        if (match.key && row.cells[match.key]?.value !== undefined) {
          return row.cells[match.key].value;
        }
      }
      // 3. Fallback to row root property or raw original
      if ((row as any)[colIdentifier] !== undefined) {
        return (row as any)[colIdentifier];
      }
      if (row._rawOriginal && row._rawOriginal[colIdentifier] !== undefined) {
        return row._rawOriginal[colIdentifier];
      }
      return undefined;
    };

    for (const sutra of this.uiSutrasList) {
      if (!sutra.target_col || !sutra.formula) continue;

      // RULE: On initial/display load, ONLY calculate temp/virtual columns!
      // Never overwrite stored database values in physical columns!
      if (isInitialOrDisplayLoad && !sutra.is_temp) {
        continue;
      }

      try {
        const rawFormula = sutra.formula.trim();
        let finalVal: any = undefined;

        // 1. Direct Column Copy: e.g. [colB] or colB
        const directBracketMatch = rawFormula.match(/^\[([^\]]+)\]$/);
        const directColName = directBracketMatch ? directBracketMatch[1] : (colNames.includes(rawFormula) ? rawFormula : null);

        if (directColName) {
          const srcVal = getColValue(directColName);
          finalVal = (srcVal !== undefined) ? srcVal : null;
        } else {
          // 2. Computed Expression / Function block
          const rowData: Record<string, any> = {};
          for (const c of colNames) {
            rowData[c] = row.cells[c]?.value;
          }
          this.allConfigColumns.forEach(c => {
            const cell = (c.col_name ? row.cells[c.col_name] : undefined) || row.cells[c.name] || (c.key ? row.cells[c.key] : undefined);
            if (cell && cell.value !== undefined) {
              if (c.col_name) rowData[c.col_name] = cell.value;
              if (c.name) rowData[c.name] = cell.value;
              if (c.key) rowData[c.key] = cell.value;
            }
          });
          for (const k of Object.keys(row)) {
            if (k !== 'cells' && !(k in rowData)) {
              rowData[k] = (row as any)[k];
            }
          }

          let code = rawFormula;
          code = code.replace(/\[([^\]]+)\]/g, "row['$1']");

          if (code.includes('return ')) {
            const fn = new Function('row', 'helpers', `
              'use strict';
              const { AGE, DAYS, YEAR, MONTH, DAY, IF, ROUND, UPPER, LOWER, COALESCE } = helpers;
              ${code}
            `);
            finalVal = fn(rowData, helpers);
          } else {
            const fn = new Function('row', 'helpers', `
              'use strict';
              const { AGE, DAYS, YEAR, MONTH, DAY, IF, ROUND, UPPER, LOWER, COALESCE } = helpers;
              return (${code});
            `);
            finalVal = fn(rowData, helpers);
          }
        }

        if (finalVal !== undefined) {
          const currentVal = row.cells[sutra.target_col]?.value;
          if (currentVal !== finalVal) {
            if (sutra.is_temp) {
              // Temp column: In-memory only, never marks row modified/dirty
              if (row.cells[sutra.target_col]) {
                row.cells[sutra.target_col].value = finalVal;
                row.cells[sutra.target_col].refId = finalVal;
                row.cells[sutra.target_col].isModified = false;
              } else {
                row.cells[sutra.target_col] = { value: finalVal, refId: finalVal, isValid: true, isModified: false };
              }
              anyChanged = true;
            } else {
              // Real DB column: update all alias keys in row.cells and mark modified so it persists to DB
              const matchingCol = this.allConfigColumns.find(c =>
                c.name === sutra.target_col ||
                c.col_name === sutra.target_col ||
                c.key === sutra.target_col
              );
              const keysToUpdate = new Set<string>();
              keysToUpdate.add(sutra.target_col);
              if (matchingCol?.col_name) keysToUpdate.add(matchingCol.col_name);
              if (matchingCol?.name) keysToUpdate.add(matchingCol.name);
              if (matchingCol?.key) keysToUpdate.add(matchingCol.key);

              keysToUpdate.forEach(k => {
                if (row.cells[k]) {
                  row.cells[k].value = finalVal;
                  row.cells[k].refId = finalVal;
                  row.cells[k].isModified = true;
                } else {
                  row.cells[k] = { value: finalVal, refId: finalVal, isValid: true, isModified: true };
                }
              });
              row.isModified = true;

              this.state.updateCellValue(rowIdx, sutra.target_col, finalVal, finalVal);
              if (matchingCol?.col_name && matchingCol.col_name !== sutra.target_col) {
                this.state.updateCellValue(rowIdx, matchingCol.col_name, finalVal, finalVal);
              }
              anyChanged = true;
            }
          }
        }
      } catch (e) {
        console.warn('[SutramStudio] UI Sutra eval error for col', sutra.target_col, e);
      }
    }
    if (anyChanged) {
      this.cdr.markForCheck();
    }
  }

  public get permittedTablesCount(): number {
    let list = (this.tablesList || []).filter(t => !t.table.startsWith('sys_') && !t.table.startsWith('sqlite_'));
    if (!this.isAdmin) {
      list = list.filter(t => {
        const rights = this.currentUserRightsMap.get(t.table);
        return !rights || rights.can_view;
      });
    }
    return list.length;
  }

  private getOpenTableNamesSet(): Set<string> {
    const openSet = new Set<string>();
    for (const tab of this.sheetTabs || []) {
      if (tab.type === 'table' && tab.tableName) {
        openSet.add(tab.tableName);
      }
    }
    return openSet;
  }

  private getAdaptiveScore(tableName: string): number {
    const stat = this.tableUsageStats[tableName];
    if (!stat) return 0;
    const freqScore = Math.log1p(stat.count || 0) * 40;
    const ageHours = Math.max(0, (Date.now() - (stat.lastUsedAt || 0)) / 3600000);
    const recencyScore = 60 / (1 + ageHours / 24);
    return freqScore + recencyScore;
  }

  private sortTablesOpenAndAdaptive(list: Array<{ table: string; display_name: string }>): Array<{ table: string; display_name: string }> {
    const openSet = this.getOpenTableNamesSet();
    return [...list].sort((a, b) => {
      const aOpen = openSet.has(a.table) ? 1 : 0;
      const bOpen = openSet.has(b.table) ? 1 : 0;
      if (aOpen !== bOpen) return bOpen - aOpen;

      const scoreDiff = this.getAdaptiveScore(b.table) - this.getAdaptiveScore(a.table);
      if (Math.abs(scoreDiff) > 0.001) return scoreDiff;

      const labelA = (a.display_name || a.table || '').toLowerCase();
      const labelB = (b.display_name || b.table || '').toLowerCase();
      return labelA.localeCompare(labelB);
    });
  }

  private loadTableUsageStats(): void {
    try {
      const slug = this.getActiveProjectSlug();
      const raw = localStorage.getItem(`sutram_table_usage_${slug}`);
      this.tableUsageStats = raw ? JSON.parse(raw) : {};
    } catch {
      this.tableUsageStats = {};
    }
  }

  private recordTableUsage(tableName: string): void {
    if (!tableName || tableName.startsWith('sys_') || tableName.startsWith('sqlite_')) return;
    const prev = this.tableUsageStats[tableName] || { count: 0, lastUsedAt: 0 };
    this.tableUsageStats[tableName] = {
      count: (prev.count || 0) + 1,
      lastUsedAt: Date.now()
    };
    try {
      const slug = this.getActiveProjectSlug();
      localStorage.setItem(`sutram_table_usage_${slug}`, JSON.stringify(this.tableUsageStats));
    } catch { }
  }

  public get orderedTablesForOmni(): Array<{ table: string; display_name: string }> {
    let list = (this.tablesList || []).filter(t => !t.table.startsWith('sys_') && !t.table.startsWith('sqlite_'));
    if (!this.isAdmin) {
      list = list.filter(t => {
        const rights = this.currentUserRightsMap.get(t.table);
        return !rights || rights.can_view;
      });
    }
    return this.sortTablesOpenAndAdaptive(list);
  }

  public get filteredTables(): Array<{ table: string; display_name: string }> {
    const list = this.orderedTablesForOmni;
    const q = (this.tableSearchQuery || '').toLowerCase().trim();
    if (!q) return list;
    return list.filter(t =>
      t.table.toLowerCase().includes(q) ||
      (t.display_name && t.display_name.toLowerCase().includes(q))
    );
  }

  public get filteredReports(): any[] {
    const q = (this.reportSearchQuery || '').toLowerCase().trim();
    if (!q) return this.reportsList;
    return this.reportsList.filter(r =>
      r.title.toLowerCase().includes(q) ||
      r.desc.toLowerCase().includes(q) ||
      r.category.toLowerCase().includes(q)
    );
  }

  public toggleFavoriteTable(tableName: string, event?: MouseEvent): void {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    const next = new Set(this.favoriteTables);
    if (next.has(tableName)) {
      next.delete(tableName);
    } else {
      next.add(tableName);
    }
    this.favoriteTables = next;
    localStorage.setItem('sutram_studio_favorites', JSON.stringify(Array.from(this.favoriteTables)));
    this.cdr.markForCheck();
  }

  public toggleFavoriteReport(reportId: string, event?: MouseEvent): void {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    const next = new Set(this.favoriteReports);
    if (next.has(reportId)) {
      next.delete(reportId);
    } else {
      next.add(reportId);
    }
    this.favoriteReports = next;
    localStorage.setItem('sutram_favorite_reports', JSON.stringify(Array.from(this.favoriteReports)));
    this.cdr.markForCheck();
  }

  public isTableOpen(tableName: string): boolean {
    return this.sheetTabs.some(t => t.id === tableName || t.tableName === tableName);
  }

  public isReportOpen(reportId: string): boolean {
    return this.sheetTabs.some(t => t.id === 'rep_' + reportId || t.reportId === reportId);
  }

  public openTableInSheet(tableName: string): void {
    if (!this.isAdmin) {
      const rights = this.currentUserRightsMap.get(tableName);
      if (rights && !rights.can_view) {
        alert(`Access Restricted: You do not have permission to view table "${tableName}".`);
        return;
      }
    }
    const foundTab = this.sheetTabs.find(t => !t.isFilteredClone && (t.id === tableName || t.tableName === tableName));
    if (foundTab) {
      this.switchSheet(foundTab.id);
    } else {
      const tableInfo = this.tablesList.find(t => t.table === tableName);
      const tabTitle = tableInfo?.display_name || tableName;
      const newTab: StudioSheetTab = {
        id: tableName,
        title: tabTitle,
        icon: 'pi-table',
        type: 'table',
        tableName: tableName,
        isLoaded: false,
        recordCount: 0
      };
      this.sheetTabs.push(newTab);
      this.switchSheet(newTab.id);
    }
    this.cdr.markForCheck();
  }

  public openReferenceCloneSheet(event: {
    table: string;
    display_name: string;
    fkCol: string;
    fkName: string;
    sourcePkVal: any;
    sourceDisplay: string;
  }): void {
    if (!event?.table || event.sourcePkVal === undefined || event.sourcePkVal === null) return;
    if (!this.isAdmin) {
      const rights = this.currentUserRightsMap.get(event.table);
      if (rights && !rights.can_view) {
        alert(`Access Restricted: You do not have permission to view table "${event.table}".`);
        return;
      }
    }

    const cloneTabId = `ref__${event.table}__${event.fkCol}__${String(event.sourcePkVal)}`;
    const existingClone = this.sheetTabs.find(t => t.id === cloneTabId);
    if (existingClone) {
      this.switchSheet(existingClone.id);
      this.cdr.markForCheck();
      return;
    }

    const sourceTable = this.currentActiveTableName || this.selectedTableName;
    const rawLabel = (event.sourceDisplay || String(event.sourcePkVal)).trim();
    const shortLabel = rawLabel.length > 22 ? rawLabel.slice(0, 21) + '…' : rawLabel;
    const targetTitle = event.display_name || event.table;

    const cloneTab: StudioSheetTab = {
      id: cloneTabId,
      title: `${targetTitle} · ${shortLabel}`,
      icon: 'pi-filter',
      type: 'table',
      tableName: event.table,
      isLoaded: false,
      recordCount: 0,
      isFilteredClone: true,
      cloneContext: {
        targetTable: event.table,
        fkCol: event.fkCol,
        fkName: event.fkName,
        sourceTable,
        sourcePkVal: event.sourcePkVal,
        sourceDisplay: rawLabel
      }
    };

    const activeIdx = this.sheetTabs.findIndex(t => t.id === this.activeSheetId);
    const insertIdx = activeIdx >= 0 ? activeIdx + 1 : this.sheetTabs.length;
    this.sheetTabs.splice(insertIdx, 0, cloneTab);
    this.switchSheet(cloneTab.id);
    this.cdr.markForCheck();
  }

  public openReportInSheet(report: any): void {
    this.mode = 'normal';
    this.state.isAuditMode.set(false);
    const tabId = 'rep_' + report.id;
    const foundTab = this.sheetTabs.find(t => t.id === tabId);
    if (foundTab) {
      this.switchSheet(foundTab.id);
    } else {
      const reportTitle = report.display_name || report.title || report.table || report.id;
      const newTab: StudioSheetTab = {
        id: tabId,
        title: reportTitle,
        icon: report.icon || 'pi-chart-bar',
        type: 'report',
        tableName: report.table,
        reportId: report.id,
        isLoaded: false,
        recordCount: 0
      };
      this.sheetTabs.push(newTab);
      this.switchSheet(newTab.id);
    }
    this.cdr.markForCheck();
  }

  public closeSheet(tabId: string, event: MouseEvent): void {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    if (this.sheetTabs.length <= 1) return;

    const idx = this.sheetTabs.findIndex(t => t.id === tabId);
    if (idx < 0) return;

    const wasActive = this.activeSheetId === tabId;
    this.sheetTabs.splice(idx, 1);

    if (wasActive) {
      const nextTab = this.sheetTabs[Math.max(0, idx - 1)] || this.sheetTabs[0];
      if (nextTab) {
        this.switchSheet(nextTab.id);
      }
    }
    if (this.sheetWorkbooks[tabId]) {
      delete this.sheetWorkbooks[tabId];
    }
    this.persistOpenTabs();
    this.cdr.markForCheck();
  }

  public persistOpenTabs(): void {
    try {
      const slug = this.getActiveProjectSlug();
      if (this.activeSheetId) {
        const activeTabObj = this.sheetTabs.find(t => t.id === this.activeSheetId);
        const persistActiveId = activeTabObj?.isFilteredClone
          ? (this.sheetTabs.find(t => !t.isFilteredClone)?.id || 'rough_1')
          : this.activeSheetId;
        localStorage.setItem(`sutram_studio_last_active_tab_${slug}`, persistActiveId);
      }
      if (Array.isArray(this.sheetTabs) && this.sheetTabs.length > 0) {
        const toSave = this.sheetTabs
          .filter(t => !t.isFilteredClone && !t.tableName?.startsWith('sys_') && !t.tableName?.startsWith('sqlite_'))
          .map(t => ({
            id: t.id,
            title: t.title,
            type: t.type,
            tableName: t.tableName,
            reportId: t.reportId
          }));
        localStorage.setItem(`sutram_studio_open_tabs_${slug}`, JSON.stringify(toSave));
      }
    } catch { }
  }

  // ── Sheet Tab Inline Renaming & Context Menu ──────────────────

  public startRenameTab(tab: StudioSheetTab, event?: MouseEvent): void {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    this.renamingTabId = tab.id;
    this.renamingTabTitle = tab.title;
    this.closeTabContextMenu();
    this.cdr.markForCheck();
    setTimeout(() => {
      const el = document.getElementById(`tab-rename-input-${tab.id}`) as HTMLInputElement;
      if (el) {
        el.focus();
        el.select();
      }
    }, 50);
  }

  public saveTabRename(tab: StudioSheetTab): void {
    if (this.renamingTabId !== tab.id) return;
    const trimmed = (this.renamingTabTitle || '').trim();
    if (trimmed && trimmed !== tab.title) {
      tab.title = trimmed;
      if (this.sheetWorkbooks[tab.id]?.config) {
        this.sheetWorkbooks[tab.id].config!.display_name = trimmed;
      }
      if (this.activeSheetId === tab.id) {
        const currentCfg = this.state.config();
        if (currentCfg) {
          this.state.setConfig({
            ...currentCfg,
            display_name: trimmed
          });
        }
      }
      try {
        const parsed = this.getRoughSheetData(tab.id);
        if (parsed) {
          parsed.title = trimmed;
          localStorage.setItem(this.getRoughSheetStorageKey(tab.id), JSON.stringify(parsed));
        }
      } catch (e) {
        console.warn('Could not update localStorage title:', e);
      }
    }
    this.renamingTabId = null;
    this.renamingTabTitle = '';
    this.cdr.markForCheck();
  }

  public cancelTabRename(): void {
    this.renamingTabId = null;
    this.renamingTabTitle = '';
    this.cdr.markForCheck();
  }

  public openTabContextMenu(event: MouseEvent, tab: StudioSheetTab): void {
    event.preventDefault();
    event.stopPropagation();
    const menuHeight = 85;
    const menuWidth = 190;
    const x = Math.min(event.clientX, window.innerWidth - menuWidth - 10);
    const y = event.clientY + menuHeight > window.innerHeight
      ? Math.max(10, event.clientY - menuHeight)
      : event.clientY;
    this.tabContextMenu = {
      visible: true,
      x,
      y,
      tab
    };
    this.cdr.markForCheck();
  }

  public closeTabContextMenu(): void {
    if (this.tabContextMenu.visible) {
      this.tabContextMenu.visible = false;
      this.tabContextMenu.tab = null;
      this.cdr.markForCheck();
    }
  }

  public deleteSheet(tab: StudioSheetTab, event?: MouseEvent): void {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    this.closeTabContextMenu();

    const tabId = tab.id;

    // 1. Remove from localStorage
    try {
      localStorage.removeItem(this.getRoughSheetStorageKey(tabId));
      localStorage.removeItem(`sutram_rough_${tabId}`);
    } catch (e) {
      console.warn('Could not remove rough sheet from localStorage:', e);
    }

    // 2. Remove from in-memory cache and sync tracking
    delete this.sheetWorkbooks[tabId];
    delete this.lastSyncPerSheet[tabId];

    // 3. Remove from sheetTabs
    const idx = this.sheetTabs.findIndex(t => t.id === tabId);
    if (idx >= 0) {
      this.sheetTabs.splice(idx, 1);
    }

    // 4. If active sheet was deleted, switch to adjacent sheet or create new blank sheet
    if (this.activeSheetId === tabId) {
      if (this.sheetTabs.length > 0) {
        const nextTab = this.sheetTabs[Math.max(0, idx - 1)] || this.sheetTabs[0];
        this.switchSheet(nextTab.id);
      } else {
        this.addNewBlankSheet();
      }
    }

    // 5. If this tab was a table tab pinned from favorites, unpin it
    if (tab.type === 'table' && tab.tableName) {
      this.favoriteTables.delete(tab.tableName);
      localStorage.setItem('sutram_studio_favorites', JSON.stringify(Array.from(this.favoriteTables)));
    }

    this.refreshSavedSheetsList();
    this.cdr.markForCheck();
  }

  // ── Saved Local Sheets Management & File Manager (Project-Scoped) ─

  public getRoughSheetStorageKey(sheetId: string): string {
    const slug = this.getActiveProjectSlug();
    return `sutram_rough_${slug}_${sheetId}`;
  }

  public getRoughSheetData(sheetId: string): any {
    const slug = this.getActiveProjectSlug();
    const scopedKey = `sutram_rough_${slug}_${sheetId}`;
    let raw = localStorage.getItem(scopedKey);
    if (!raw) {
      // Check legacy unscoped key if project matches or is default
      const legacyKey = `sutram_rough_${sheetId}`;
      const legacyRaw = localStorage.getItem(legacyKey);
      if (legacyRaw) {
        try {
          const parsed = JSON.parse(legacyRaw);
          if (!parsed.projectSlug || parsed.projectSlug === slug) {
            raw = legacyRaw;
          }
        } catch { }
      }
    }
    if (raw) {
      try {
        return JSON.parse(raw);
      } catch { }
    }
    return null;
  }

  public refreshSavedSheetsList(): void {
    const slug = this.getActiveProjectSlug();
    const prefix = `sutram_rough_${slug}_`;
    const list: SavedLocalSheetItem[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith(prefix)) {
          const sheetId = key.replace(prefix, '');
          const raw = localStorage.getItem(key);
          if (raw) {
            const parsed = JSON.parse(raw);
            list.push({
              sheetId,
              title: parsed.title || sheetId,
              savedAt: parsed.savedAt ? `${parsed.savedAtDate ? parsed.savedAtDate + ' • ' : ''}${parsed.savedAt}` : '',
              rowCount: Array.isArray(parsed.rows) ? parsed.rows.length : 0,
              type: parsed.type || 'rough'
            });
          }
        } else if (key && key.startsWith('sutram_rough_')) {
          // Backward compatibility check for legacy keys created before project-scoping
          const rest = key.replace('sutram_rough_', '');
          if (!rest.includes('_rough_') && !rest.includes('_sheet_')) {
            const raw = localStorage.getItem(key);
            if (raw) {
              try {
                const parsed = JSON.parse(raw);
                if (parsed.projectSlug === slug || (!parsed.projectSlug && slug === 'default')) {
                  list.push({
                    sheetId: rest,
                    title: parsed.title || rest,
                    savedAt: parsed.savedAt ? `${parsed.savedAtDate ? parsed.savedAtDate + ' • ' : ''}${parsed.savedAt}` : '',
                    rowCount: Array.isArray(parsed.rows) ? parsed.rows.length : 0,
                    type: parsed.type || 'rough'
                  });
                }
              } catch { }
            }
          }
        }
      }
    } catch (e) {
      console.warn('Error reading saved sheets from localStorage:', e);
    }
    this.savedSheetsList = list;
    this.cdr.markForCheck();
  }

  public openFileManager(): void {
    this.refreshSavedSheetsList();
    this.showScannerModal = true;
    this.cdr.markForCheck();
  }

  public triggerBrowseFile(): void {
    if (this.fileInputRef?.nativeElement) {
      this.fileInputRef.nativeElement.click();
    }
  }

  public onOpenSavedSheet(sheetId: string): void {
    this.showScannerModal = false;
    let existingTab = this.sheetTabs.find(t => t.id === sheetId);
    if (!existingTab) {
      let sheetTitle = 'Saved Sheet';
      const parsed = this.getRoughSheetData(sheetId);
      if (parsed && parsed.title) {
        sheetTitle = parsed.title;
      }

      existingTab = {
        id: sheetId,
        title: sheetTitle,
        icon: 'pi-file',
        type: 'rough',
        isLoaded: true
      };
      this.sheetTabs.push(existingTab);
    }

    this.switchSheet(sheetId);
    this.cdr.markForCheck();
  }

  public onDeleteSavedSheet(sheetId: string): void {
    const slug = this.getActiveProjectSlug();
    try {
      localStorage.removeItem(`sutram_rough_${slug}_${sheetId}`);
      localStorage.removeItem(`sutram_rough_${sheetId}`);
    } catch (e) {
      console.warn('Could not remove sheet from localStorage:', e);
    }
    delete this.sheetWorkbooks[sheetId];
    delete this.lastSyncPerSheet[sheetId];

    const idx = this.sheetTabs.findIndex(t => t.id === sheetId);
    if (idx >= 0) {
      this.sheetTabs.splice(idx, 1);
      if (this.activeSheetId === sheetId) {
        if (this.sheetTabs.length > 0) {
          const nextTab = this.sheetTabs[Math.max(0, idx - 1)] || this.sheetTabs[0];
          this.switchSheet(nextTab.id);
        } else {
          this.addNewBlankSheet();
        }
      }
    }

    this.refreshSavedSheetsList();
    this.cdr.markForCheck();
  }

  public initBlankRoughSheet(): void {
    this.state.clearGrid();
    const defaultCols: StudioConfigColumn[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(c => ({
      key: c,
      name: c,
      short_name: c,
      col_name: c,
      type: 'string',
      default_selected: true
    }));
    this.allConfigColumns = defaultCols;
    this.selectedColumnKeys = new Set(defaultCols.map(c => c.key));

    const roughHeaders: any[] = defaultCols.map(c => ({
      name: c.name,
      col_name: c.col_name,
      type: 'string'
    }));

    const mockCfg: SutramTableConfig = {
      table: 'rough',
      display_name: 'Sheet 1',
      headers: roughHeaders,
      duplicateOn: []
    };
    this.state.setConfig(mockCfg);

    const blankRow = this.createBlankRow(1, mockCfg);
    this.state.setRows([blankRow]);
  }

  public saveRoughSheetLocally(): void {
    const currentRows = this.state.rows();
    const cleanRows = currentRows.map(r => ({
      rowNum: r.rowNum,
      cells: r.cells,
      hasError: r.hasError,
      isNew: r.isNew,
      isModified: r.isModified
    }));

    const curTab = this.sheetTabs.find(t => t.id === this.activeSheetId);
    const now = new Date();
    const slug = this.getActiveProjectSlug();
    const dataToSave = {
      sheetId: this.activeSheetId,
      projectSlug: slug,
      title: curTab?.title,
      savedAt: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      savedAtDate: now.toLocaleDateString(),
      type: curTab?.type || 'rough',
      rows: cleanRows,
      allConfigColumns: this.allConfigColumns,
      selectedColumnKeys: Array.from(this.selectedColumnKeys)
    };

    try {
      localStorage.setItem(this.getRoughSheetStorageKey(this.activeSheetId), JSON.stringify(dataToSave));
      const curTab = this.sheetTabs.find(t => t.id === this.activeSheetId);
      const isReport = curTab?.type === 'report';
      if (curTab) {
        curTab.lastSaved = new Date().toLocaleTimeString();
        curTab.recordCount = currentRows.length;
      }

      this.lastSyncPerSheet[this.activeSheetId] = {
        time: new Date().toLocaleTimeString(),
        summary: isReport
          ? `${currentRows.length} पंक्तियाँ रिपोर्ट सुरक्षित (Report saved locally)`
          : `${currentRows.length} पंक्तियाँ सुरक्षित (Saved locally)`,
        hasError: false
      };

      this.syncToast = {
        visible: true,
        inProgress: false,
        percentage: 100,
        title: isReport ? 'रिपोर्ट स्थानीय रूप से सुरक्षित (Report Saved Locally)' : 'रफ शीट स्थानीय रूप से सुरक्षित (Saved Locally)',
        hasError: false,
        inserted: currentRows.length,
        updated: 0,
        deleted: 0,
        failed: 0,
        errors: []
      };
      this.refreshSavedSheetsList();
      this.cdr.detectChanges();

      setTimeout(() => {
        if (this.syncToast.visible && !this.syncToast.inProgress && !this.syncToast.hasError) {
          this.syncToast = { ...this.syncToast, visible: false };
          this.cdr.detectChanges();
        }
      }, 2500);
    } catch (e: any) {
      console.error('[SutramStudio] Local save failed:', e);
    }
  }

  /**
   * Refreshes the list of tables in Sutram Studio (e.g. after dynamic table creation).
   * Optionally opens and activates the specified table sheet.
   */
  public refreshStudioTables(activeTableName?: string): void {
    this.api.getRegisteredTables().subscribe({
      next: (tables: any[]) => {
        this.tablesList = (tables || []).filter(t => !t.table.startsWith('sys_') && !t.table.startsWith('sqlite_'));
        if (activeTableName) {
          this.openTableInSheet(activeTableName);
        }
        this.cdr.markForCheck();
      },
      error: (err: any) => {
        console.error('[SutramStudio] Refresh tables failed:', err);
        if (activeTableName) {
          this.openTableInSheet(activeTableName);
        }
        this.cdr.markForCheck();
      }
    });
  }

  public loadTablesList(): void {
    if (this.enableAuth && !this.isProjectAuthenticated) {
      return;
    }
    const savedFavs = localStorage.getItem('sutram_studio_favorites');
    if (savedFavs) {
      try {
        this.favoriteTables = new Set(JSON.parse(savedFavs));
      } catch { }
    } else {
      this.favoriteTables = new Set<string>();
    }

    const savedFavReps = localStorage.getItem('sutram_favorite_reports');
    if (savedFavReps) {
      try {
        this.favoriteReports = new Set(JSON.parse(savedFavReps));
      } catch { }
    }
    this.loadTableUsageStats();

    // Dynamic Reports fetching from API
    if (!this.reportsList || this.reportsList.length === 0) {
      this.api.getReports().subscribe({
        next: (reps: any[]) => {
          this.reportsList = reps || [];
          this.cdr.markForCheck();
        },
        error: (err) => {
          console.warn('[SutramStudio] Dynamic reports load warning:', err?.message || err);
          this.reportsList = [];
          this.cdr.markForCheck();
        }
      });
    }

    this.api.getRegisteredTables().subscribe({
      next: (tables: any[]) => {
        this.tablesList = (tables || []).filter(t => !t.table.startsWith('sys_') && !t.table.startsWith('sqlite_'));

        // Build active session sheets:
        // 1. Always start with Sheet 1
        const activeTabs: StudioSheetTab[] = [
          { id: 'rough_1', title: 'Sheet 1', icon: 'pi-file', type: 'rough', isLoaded: true }
        ];

        const existingTabIds = new Set(activeTabs.map(t => t.id));

        // 2. Restore previously opened sheets/tabs if any (excluding system tables)
        try {
          const slug = this.getActiveProjectSlug();
          const raw = localStorage.getItem(`sutram_studio_open_tabs_${slug}`);
          if (raw) {
            const savedTabs: any[] = JSON.parse(raw);
            if (Array.isArray(savedTabs)) {
              savedTabs.forEach((st: any) => {
                if (st.id && !existingTabIds.has(st.id)) {
                  const tblName = st.tableName || st.id;
                  if (tblName.startsWith('sys_') || tblName.startsWith('sqlite_')) return;
                  if (st.type === 'table') {
                    const tableInfo = this.tablesList.find(t => t.table === tblName);
                    activeTabs.push({
                      id: st.id,
                      title: st.title || tableInfo?.display_name || tblName,
                      icon: 'pi-table',
                      type: 'table',
                      tableName: tblName,
                      isLoaded: false,
                      recordCount: 0
                    });
                    existingTabIds.add(st.id);
                  } else if (st.type === 'rough' && st.id !== 'rough_1') {
                    activeTabs.push({
                      id: st.id,
                      title: st.title || 'Sheet',
                      icon: 'pi-file',
                      type: 'rough',
                      isLoaded: false
                    });
                    existingTabIds.add(st.id);
                  }
                }
              });
            }
          }
        } catch { }

        // 3. Add pinned / favorite tables not already opened
        tables.forEach((t: any) => {
          if (this.favoriteTables.has(t.table) && !existingTabIds.has(t.table)) {
            activeTabs.push({
              id: t.table,
              title: t.display_name || t.table,
              icon: 'pi-table',
              type: 'table',
              tableName: t.table,
              isLoaded: false,
              recordCount: 0
            });
            existingTabIds.add(t.table);
          }
        });

        this.sheetTabs = activeTabs;

        // Choose initial active sheet: Input table first, then project-scoped lastActive, else first table, else rough_1
        const slug = this.getActiveProjectSlug();
        const preferredTable = this._pendingInputTable || this.table;
        this._pendingInputTable = '';
        const lastActive = localStorage.getItem(`sutram_studio_last_active_tab_${slug}`)
          || localStorage.getItem('sutram_studio_last_active_tab');

        const targetTab = (preferredTable && activeTabs.find(t => t.tableName === preferredTable))
          ? activeTabs.find(t => t.tableName === preferredTable)!
          : (lastActive && activeTabs.find(t => t.id === lastActive || t.tableName === lastActive))
            ? activeTabs.find(t => t.id === lastActive || t.tableName === lastActive)!
            : (activeTabs.find(t => t.type === 'table') || activeTabs[0]);

        if (targetTab.type === 'table' && targetTab.tableName) {
          this.activeSheetId = targetTab.id;
          this.selectedTableName = targetTab.tableName;
          localStorage.setItem(`sutram_studio_last_active_tab_${slug}`, targetTab.tableName);
          this.onTableSelect(targetTab.tableName, true, targetTab.id);
        } else {
          this.activeSheetId = targetTab.id;
          this.selectedTableName = '';
          this.switchSheet(targetTab.id);
        }
        this.persistOpenTabs();
        this.cdr.markForCheck();
      },
      error: (err: any) => {
        console.error('[SutramStudio] Load tables failed:', err);
        this.cdr.markForCheck();
      }
    });
  }

  private loadReferencingTables(tableName: string): void {
    if (!tableName || tableName.startsWith('sys_') || tableName.startsWith('sqlite_')) {
      this.currentReferencingTables = [];
      return;
    }
    const cached = this.refTablesCache.get(tableName);
    if (cached) {
      this.currentReferencingTables = cached;
      return;
    }
    this.currentReferencingTables = [];
    this.api.getReferencingTables(tableName).subscribe({
      next: (refs) => {
        const list = Array.isArray(refs) ? refs : [];
        this.refTablesCache.set(tableName, list);
        if (this.selectedTableName === tableName) {
          this.currentReferencingTables = list;
          this.cdr.markForCheck();
        }
      },
      error: () => {
        if (this.selectedTableName === tableName) {
          this.currentReferencingTables = [];
        }
      }
    });
  }

  public onTableSelect(tableName: string, autoLoadData: boolean = true, targetSheetId?: string): void {
    if (!tableName) return;
    const resolvedSheetId = targetSheetId || tableName;
    const selectKey = `${resolvedSheetId}::${tableName}::${autoLoadData ? '1' : '0'}`;
    if (this._inFlightSelectKey === selectKey) {
      return;
    }

    this._activeTableConfigSub?.unsubscribe();
    this._activeDataChunkSub?.unsubscribe();

    const loadToken = ++this._activeSheetLoadToken;
    this._inFlightSelectKey = selectKey;

    this.selectedTableName = tableName;
    this.activeSheetId = resolvedSheetId;
    this.state.setActiveTable(tableName);
    this.recordTableUsage(tableName);
    this.loadReferencingTables(tableName);
    this.persistOpenTabs();

    if (autoLoadData) {
      this.state.clearGrid();
      this.loadedDbRecordCount = 0;
      this.state.totalDbRecords.set(0);
    }

    this.isLoadingConfig = true;
    this.cdr.markForCheck();

    this._activeTableConfigSub = this.api.getTableConfig(tableName).subscribe({
      next: (cfg: SutramTableConfig) => {
        if (loadToken !== this._activeSheetLoadToken) return;
        this.state.setConfig(cfg);
        this.applyUserRightsToCurrentView();
        this.isLoadingConfig = false;

        // Initialize immediately with one trailing blank row so user always sees the editable sheet
        if (this.state.rows().length === 0) {
          const initialBlank = this.ensureTrailingBlankRow([], cfg);
          this.state.setRows(initialBlank);
        }

        // Build rich column configuration matching legacy studio only if not already built or fresh load
        if (autoLoadData || this.allConfigColumns.length === 0) {
          this.buildConfigColumns(cfg);
        }

        // Check localStorage first for instant restore
        let restoredFromLocal = false;
        try {
          const cached = localStorage.getItem(`sutram_table_col_config_${tableName}`);
          if (cached) {
            const parsed = JSON.parse(cached);
            if (parsed && ((Array.isArray(parsed.selected_keys) && parsed.selected_keys.length > 0) || (Array.isArray(parsed.columns) && parsed.columns.length > 0))) {
              this.applySavedUiConfig(parsed);
              restoredFromLocal = true;
            }
          }
        } catch { }

        // Apply any saved UI column preferences from backend sys_meta
        const uiConfigPromise = firstValueFrom(this.api.getTableUiConfig(tableName))
          .then((uiRes) => {
            if (loadToken !== this._activeSheetLoadToken) return;
            if (uiRes && ((Array.isArray(uiRes.selected_keys) && uiRes.selected_keys.length > 0) || (Array.isArray(uiRes.columns) && uiRes.columns.length > 0))) {
              this.applySavedUiConfig(uiRes);
              try {
                localStorage.setItem(`sutram_table_col_config_${tableName}`, JSON.stringify(uiRes));
              } catch { }
            } else if (restoredFromLocal) {
              // Sync local preferences to backend sys_meta if backend was clean
              this.autoSaveColumnConfig();
            }
          })
          .catch(() => { });

        // Auto-load UI reactive sutras / formulas for this table and sync temp columns
        const sutrasPromise = new Promise<void>((resolve) => {
          this.loadUiSutras(tableName, () => {
            if (loadToken === this._activeSheetLoadToken) {
              this.syncTempColumnsToGrid();
            }
            resolve();
          });
        });

        // Preload all referenced FK tables and register their display configurations
        let refPreloadPromise: Promise<any> = Promise.resolve();
        if (cfg && cfg.headers) {
          const refHeaders = cfg.headers.filter((h: any) => h.ref_table || h.type === 'ref');
          for (const h of refHeaders) {
            const cols = h.ref_select || (h.ref_data ? [h.ref_data] : []);
            if (h.ref_table && cols.length > 0) {
              this.refCache.registerTableConfig(h.ref_table, {
                ref_select: cols,
                ref_data: h.ref_data
              });
            }
          }
          const refTables = Array.from(new Set(
            refHeaders
              .map((h: any) => h.ref_table)
              .filter(Boolean)
          )) as string[];
          if (refTables.length > 0) {
            refPreloadPromise = Promise.allSettled(
              refTables.map(rt => firstValueFrom(this.refCache.loadRefData(rt)))
            );
          }
        }

        // Filtered Clone Sheet: auto-apply the FK filter before fetching rows
        const activeCloneTab = this.sheetTabs.find(t => t.id === resolvedSheetId);
        if (activeCloneTab?.isFilteredClone && activeCloneTab.cloneContext) {
          const ctx = activeCloneTab.cloneContext;
          const matchingCol = this.allConfigColumns.find(
            c => c.col_name === ctx.fkCol || c.key === ctx.fkName || c.name === ctx.fkName || c.key === ctx.fkCol
          );
          const filterKey = matchingCol?.key || ctx.fkName || ctx.fkCol;
          const filterDisplay = ctx.sourceDisplay || String(ctx.sourcePkVal);
          this.state.columnFilters.set({ [filterKey]: new Set([filterDisplay]) });
          this.state.filtersEnabled.set(true);
          this.state.dbSearchQuery.set('');
          this.activeFilterRawQuery = '';
          this.state.activeSort.set(null);
          this.updateActiveFilterBadgeCount();
        }

        const dataPromise = autoLoadData
          ? new Promise<void>((resolve) => {
            this.loadDataChunk(tableName, 0, 100, true, () => resolve());
          })
          : Promise.resolve();

        Promise.allSettled([uiConfigPromise, sutrasPromise, refPreloadPromise, dataPromise]).then(() => {
          if (loadToken !== this._activeSheetLoadToken) return;
          if (!this.isCurrentSheetReport && cfg?.headers) {
            const currentRows = this.state.rows();
            if (currentRows && currentRows.length > 0) {
              this.audit.auditAll(currentRows, cfg.headers);
              if (this.uiSutrasList && this.uiSutrasList.length > 0) {
                currentRows.forEach((r, idx) => this.evaluateUiSutrasForRow(r, idx, true));
              }
              this.state.setRows([...currentRows]);
            }
          }
          this._inFlightSelectKey = '';
          this.cdr.markForCheck();
          this.cdr.detectChanges();
        });

        this.cdr.markForCheck();
      },
      error: (err: any) => {
        if (loadToken !== this._activeSheetLoadToken) return;
        this.isLoadingConfig = false;
        this._inFlightSelectKey = '';
        console.error('[SutramStudio] Load config failed:', err);
        this.cdr.markForCheck();
      }
    });
  }

  private cloneColumnFilters(cf: Record<string, Set<any>> | undefined | null): Record<string, Set<any>> {
    const copy: Record<string, Set<any>> = {};
    if (!cf) return copy;
    for (const [k, s] of Object.entries(cf)) {
      copy[k] = new Set(s instanceof Set ? Array.from(s) : (Array.isArray(s) ? s : []));
    }
    return copy;
  }

  public switchSheet(tabId: string): void {
    if (this.activeSheetId === tabId) {
      const curTab = this.sheetTabs.find(t => t.id === tabId);
      if (curTab?.type === 'table' && curTab.tableName && (this.state.rows().length === 0 || !this.state.config() || this.selectedTableName !== curTab.tableName)) {
        this.onTableSelect(curTab.tableName, true, tabId);
      }
      return;
    }

    // Preserve current sheet state
    if (this.activeSheetId) {
      this.sheetWorkbooks[this.activeSheetId] = {
        rows: this.state.rows(),
        config: this.state.config() || undefined,
        totalDbRecords: this.state.totalDbRecords(),
        loadedDbRecordCount: this.loadedDbRecordCount,
        deletedRowIds: this.state.deletedRowIds(),
        deletedRowsQueue: this.state.deletedRowsQueue(),
        allConfigColumns: [...this.allConfigColumns],
        selectedColumnKeys: new Set(this.selectedColumnKeys),
        inSheetTool: this.activeInSheetTool,
        frozenColKeys: [...this.frozenColKeys],
        isHeaderFrozen: this.isHeaderFrozen,
        originalSchemaOrder: new Map(this.originalSchemaOrder),
        columnFilters: this.cloneColumnFilters(this.state.columnFilters()),
        filtersEnabled: this.state.filtersEnabled(),
        dbSearchQuery: this.state.dbSearchQuery(),
        activeFilterRawQuery: this.activeFilterRawQuery,
        activeFilterCriteriaCount: this.activeFilterCriteriaCount,
        activeSort: this.state.activeSort() ? { ...this.state.activeSort()! } : null,
        referencingTables: [...this.currentReferencingTables]
      };
    }

    this.activeSheetId = tabId;
    const targetSaved = this.sheetWorkbooks[tabId];
    this.activeInSheetTool = targetSaved?.inSheetTool ?? null;
    this.applyUserRightsToCurrentView();

    if (tabId === 'blank' || tabId.startsWith('rough_') || tabId.startsWith('sheet_')) {
      this.selectedTableName = '';
      this.state.setActiveTable(null);
      const saved = this.sheetWorkbooks[tabId];
      if (saved && saved.rows && saved.rows.length > 0) {
        this.state.setRows(saved.rows);
        this.state.deletedRowIds.set(saved.deletedRowIds || []);
        this.state.deletedRowsQueue.set(saved.deletedRowsQueue || []);
        if (saved.allConfigColumns) this.allConfigColumns = [...saved.allConfigColumns];
        if (saved.selectedColumnKeys) this.selectedColumnKeys = new Set(saved.selectedColumnKeys);
        this.frozenColKeys = saved.frozenColKeys ? [...saved.frozenColKeys] : [];
        this.isHeaderFrozen = saved.isHeaderFrozen !== undefined ? saved.isHeaderFrozen : true;
        this.originalSchemaOrder = saved.originalSchemaOrder ? new Map(saved.originalSchemaOrder) : new Map();
        if (this.frozenColKeys.length > 0) {
          this.reorderColumnsForFreeze();
          this.gridComponent?.recalculateFrozenColumns();
        }
      } else {
        const parsed = this.getRoughSheetData(tabId);
        if (parsed) {
          try {
            if (parsed.title) {
              const currentTab = this.sheetTabs.find(t => t.id === tabId);
              if (currentTab) currentTab.title = parsed.title;
            }
            if (parsed.rows && parsed.rows.length > 0) {
              this.state.setRows(parsed.rows);
              if (parsed.allConfigColumns) this.allConfigColumns = parsed.allConfigColumns;
              if (parsed.selectedColumnKeys) this.selectedColumnKeys = new Set(parsed.selectedColumnKeys);

              const roughHeaders: any[] = (this.allConfigColumns || []).map(c => ({
                name: c.name,
                col_name: c.col_name,
                type: c.type || 'string'
              }));
              const mockCfg: SutramTableConfig = {
                table: 'rough',
                display_name: parsed.title || 'Sheet',
                headers: roughHeaders,
                duplicateOn: []
              };
              this.state.setConfig(mockCfg);
              this.mode = 'normal';
              this.state.isAuditMode.set(false);
              this.selectedTableName = '';
              this.state.setActiveTable(null);
            } else {
              this.initBlankRoughSheet();
            }
          } catch {
            this.initBlankRoughSheet();
          }
        } else {
          this.initBlankRoughSheet();
        }
      }
      this.currentReferencingTables = [];
      this.state.columnFilters.set(this.cloneColumnFilters(saved?.columnFilters));
      this.state.dbSearchQuery.set(saved?.dbSearchQuery || '');
      this.activeFilterRawQuery = saved?.activeFilterRawQuery || '';
      this.activeFilterCriteriaCount = saved?.activeFilterCriteriaCount || 0;
      this.state.activeSort.set(saved?.activeSort ? { ...saved.activeSort } : null);
      this.state.totalDbRecords.set(0);
      this.loadedDbRecordCount = 0;
      this._activeSheetLoadToken++;
      this._inFlightSelectKey = '';
      this.gridComponent?.resetScroll();
      this.cdr.markForCheck();
    } else {
      const curTab = this.sheetTabs.find(t => t.id === tabId);
      if (curTab?.type === 'report') {
        this.mode = 'normal';
        this.state.isAuditMode.set(false);
      }
      const targetTable = curTab?.tableName || tabId;
      const saved = this.sheetWorkbooks[tabId];
      if (saved && saved.rows && saved.rows.length > 0) {
        // Instant in-memory restoration for previously visited sheets!
        this._activeSheetLoadToken++;
        this._inFlightSelectKey = '';
        this.selectedTableName = targetTable;
        this.state.setActiveTable(targetTable);
        if (saved.config) {
          this.state.setConfig(saved.config);
        }
        if (saved.allConfigColumns && saved.selectedColumnKeys) {
          this.allConfigColumns = [...saved.allConfigColumns];
          this.selectedColumnKeys = new Set(saved.selectedColumnKeys);
        }
        this.frozenColKeys = saved.frozenColKeys ? [...saved.frozenColKeys] : [];
        this.isHeaderFrozen = saved.isHeaderFrozen !== undefined ? saved.isHeaderFrozen : true;
        this.originalSchemaOrder = saved.originalSchemaOrder ? new Map(saved.originalSchemaOrder) : new Map();
        if (this.frozenColKeys.length > 0) {
          this.reorderColumnsForFreeze();
          this.gridComponent?.recalculateFrozenColumns();
        }
        this.state.columnFilters.set(this.cloneColumnFilters(saved.columnFilters));
        this.state.filtersEnabled.set(saved.filtersEnabled ?? (Object.keys(saved.columnFilters || {}).length > 0));
        this.state.dbSearchQuery.set(saved.dbSearchQuery || '');
        this.activeFilterRawQuery = saved.activeFilterRawQuery || '';
        this.activeFilterCriteriaCount = saved.activeFilterCriteriaCount || 0;
        this.state.activeSort.set(saved.activeSort ? { ...saved.activeSort } : null);
        this.updateActiveFilterBadgeCount();
        if (saved.referencingTables && saved.referencingTables.length > 0) {
          this.currentReferencingTables = [...saved.referencingTables];
        } else {
          this.loadReferencingTables(targetTable);
        }
        this.state.setRows(saved.rows);
        this.state.deletedRowIds.set(saved.deletedRowIds || []);
        this.state.deletedRowsQueue.set(saved.deletedRowsQueue || []);
        if (saved.totalDbRecords !== undefined) {
          this.state.totalDbRecords.set(saved.totalDbRecords);
        }
        if (saved.loadedDbRecordCount !== undefined) {
          this.loadedDbRecordCount = saved.loadedDbRecordCount;
        }
        this.gridComponent?.resetScroll();
      } else {
        // First visit: reset freeze & filter state for clean load
        this.state.columnFilters.set({});
        this.state.dbSearchQuery.set('');
        this.activeFilterRawQuery = '';
        this.activeFilterCriteriaCount = 0;
        this.state.activeSort.set(null);
        this.updateActiveFilterBadgeCount();
        this.frozenColKeys = [];
        this.isHeaderFrozen = true;
        this.originalSchemaOrder.clear();
        this.gridComponent?.resetScroll();
        this.onTableSelect(targetTable, true, tabId);
      }
    }
    this.persistOpenTabs();
    this.cdr.markForCheck();
  }

  public addNewBlankSheet(): void {
    const roughCount = this.sheetTabs.filter(t => t.type === 'rough').length + 1;
    const newId = `rough_${Date.now()}`;
    const newTab: StudioSheetTab = {
      id: newId,
      title: `Sheet ${roughCount}`,
      icon: 'pi-file',
      type: 'rough',
      isLoaded: true
    };
    this.sheetTabs.push(newTab);
    this.switchSheet(newId);
  }

  /**
   * Converts a database row object into a verified SutramRow.
   * Utilizes SutramRefCacheService for Rule 8 bilingual formatting.
   */
  public convertDbRecordToSutramRow(dr: any, rowNum: number, cfg: SutramTableConfig): SutramRow {
    const cells: Record<string, any> = {};

    const colsToPopulate: any[] = this.allConfigColumns.length > 0
      ? this.allConfigColumns
      : (cfg.headers || []).map((h: any) => ({
        key: h.col_name || h.name,
        name: h.name,
        short_name: h.name,
        col_name: h.col_name,
        type: h.type || 'string',
        ref_table: h.ref_table,
        ref_as: h.ref_as || h.ref_table,
        is_fk_main: !!h.ref_table,
        is_fk_subcol: false,
        is_fk_raw: false
      }));

    colsToPopulate.forEach((col: any) => {
      let rawVal: any;

      if (col.is_fk_subcol) {
        const refObj = dr[col.ref_as || col.ref_table];
        if (refObj && typeof refObj === 'object') {
          rawVal = refObj[col.sub_col_name];
        }
        if (rawVal === undefined) {
          rawVal = dr[col.key] ?? dr[`${col.ref_as || col.ref_table}.${col.sub_col_name}`] ?? dr[`${col.ref_table}_${col.sub_col_name}`] ?? dr[col.sub_col_name];
        }
        if (rawVal === undefined && col.ref_table) {
          const rawFkId = dr[col.col_name] ?? dr[`${col.ref_table}_id`] ?? dr[col.ref_table];
          if (rawFkId !== undefined && rawFkId !== null && rawFkId !== '') {
            const match = this.refCache.findRefMatch(col.ref_table, '', undefined, rawFkId);
            if (match.found && match.item && match.item[col.sub_col_name] !== undefined) {
              rawVal = match.item[col.sub_col_name];
            }
          }
        }
      } else if (col.is_fk_main || col.type === 'ref') {
        const joined = dr[col.ref_as || col.name || col.ref_table];
        if (joined && typeof joined === 'object') {
          const formatted = this.refCache.formatOption(col.ref_table, joined, col.ref_select);
          if (formatted && formatted.display) {
            rawVal = formatted.display;
          }
        } else {
          // If not joined object, match by foreign key ID
          const rawFkId = dr[col.col_name] ?? dr[col.key] ?? dr[`${col.ref_table}_id`];
          if (rawFkId !== undefined && rawFkId !== null && rawFkId !== '') {
            const match = this.refCache.findRefMatch(col.ref_table, '', undefined, rawFkId);
            if (match.found && match.display) {
              rawVal = match.display;
            }
          }
        }
      } else if (col.is_fk_raw) {
        rawVal = dr[col.col_name] ?? dr[col.key];
      } else {
        rawVal = dr[col.col_name];
        if (rawVal === undefined) rawVal = dr[col.name];
        if (rawVal === undefined && col.key) rawVal = dr[col.key];
      }

      if (rawVal === undefined) {
        const matchKey = Object.keys(dr).find((k: string) => k.toLowerCase() === (col.col_name || col.name || '').toLowerCase());
        if (matchKey) rawVal = dr[matchKey];
      }

      // Safe unwrapping for JSON / nested objects to prevent "[object Object]"
      if (rawVal !== null && typeof rawVal === 'object') {
        if (rawVal.display) rawVal = rawVal.display;
        else if (rawVal.name) rawVal = rawVal.name;
        else if (rawVal.title) rawVal = rawVal.title;
        else if (rawVal.label) rawVal = rawVal.label;
        else if (rawVal.url) rawVal = rawVal.url;
        else if (Array.isArray(rawVal)) rawVal = rawVal.length > 0 ? JSON.stringify(rawVal) : '';
        else if (Object.keys(rawVal).length === 0) rawVal = '';
        else rawVal = JSON.stringify(rawVal);
      }

      const cellKey = col.key || col.name;
      const strVal = String(rawVal ?? '');

      // Resolve true DB Foreign Key ID hint
      let refIdVal: any = undefined;
      if (col.is_fk_main || col.type === 'ref' || col.ref_table) {
        const fkCol = col.col_name || `${col.ref_table}_id` || col.key;
        if (dr[fkCol] !== undefined) {
          refIdVal = dr[fkCol];
        } else if (dr[`${col.key}_id`] !== undefined) {
          refIdVal = dr[`${col.key}_id`];
        } else if (dr[col.key] !== undefined && typeof dr[col.key] !== 'object') {
          refIdVal = dr[col.key];
        }
      }

      cells[cellKey] = {
        value: strVal,
        originalValue: strVal,
        isValid: true,
        isModified: false,
        refId: refIdVal !== undefined ? refIdVal : (col.col_name && dr[col.col_name] !== undefined ? dr[col.col_name] : rawVal)
      };
      if (col.name && col.name !== cellKey) {
        cells[col.name] = cells[cellKey];
      }
      if (col.col_name && col.col_name !== cellKey) {
        cells[col.col_name] = cells[cellKey];
      }
    });

    const isHl = !!(dr.hl === 1 || dr.hl === true || dr.hl === '1');
    if (!cells['hl']) {
      cells['hl'] = {
        value: isHl ? 1 : 0,
        originalValue: isHl ? 1 : 0,
        isValid: true,
        isModified: false
      };
    }

    return {
      rowNum,
      cells,
      hasError: false,
      errorCount: 0,
      isHighlighted: isHl,
      hl: isHl ? 1 : 0,
      _rawOriginal: dr
    };
  }

  /**
   * Helper to check if a row contains any non-empty cell values
   */
  public isRowPopulated(row: SutramRow): boolean {
    if (!row || !row.cells) return false;
    for (const k in row.cells) {
      const val = row.cells[k]?.value;
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return true;
      }
    }
    return false;
  }

  /**
   * Creates an empty blank SutramRow initialized with column structure
   */
  public createBlankRow(rowNum: number, cfg: SutramTableConfig): SutramRow {
    const cells: Record<string, any> = {};
    const colsToPopulate: any[] = this.allConfigColumns.length > 0
      ? this.allConfigColumns
      : (cfg.headers || []).map((h: any) => ({
        key: h.col_name || h.name,
        name: h.name
      }));

    colsToPopulate.forEach((col: any) => {
      const cellKey = col.key || col.name;
      cells[cellKey] = {
        value: '',
        originalValue: '',
        isValid: true,
        isModified: false,
        isNew: true
      };
      if (col.name && col.name !== cellKey) {
        cells[col.name] = cells[cellKey];
      }
      if (col.col_name && col.col_name !== cellKey) {
        cells[col.col_name] = cells[cellKey];
      }
    });

    return {
      rowNum,
      cells,
      hasError: false,
      errorCount: 0,
      isNew: true
    };
  }

  /**
   * Guarantees there is always one trailing blank row at the very end of the sheet
   */
  public ensureTrailingBlankRow(rows: SutramRow[], cfg: SutramTableConfig): SutramRow[] {
    if (!rows || rows.length === 0) {
      return [this.createBlankRow(1, cfg)];
    }
    const lastRow = rows[rows.length - 1];
    if (this.isRowPopulated(lastRow)) {
      return [...rows, this.createBlankRow(rows.length + 1, cfg)];
    }
    return rows;
  }

  /**
   * Serializes active column filters into an API-ready filter object,
   * automatically resolving FK display values to numeric/underlying IDs if applicable.
   */
  private buildApiFilters(): Record<string, any> {
    const columnFilters = this.state.columnFilters();
    const apiFilters: Record<string, any> = {};
    const activeTab = this.sheetTabs.find(t => t.id === this.activeSheetId);
    const cloneCtx = activeTab?.isFilteredClone ? activeTab.cloneContext : undefined;

    for (const [colKey, valSet] of Object.entries(columnFilters)) {
      if (valSet && (valSet as Set<any>).size > 0) {
        let dbKey = colKey;
        const foundCol = this.allConfigColumns.find(c => c.key === colKey || c.name === colKey);
        if (foundCol && foundCol.col_name) {
          dbKey = foundCol.col_name;
        }

        const rawVals = Array.from(valSet as Set<any>);
        if (foundCol && (foundCol.is_fk_main || foundCol.type === 'ref' || foundCol.ref_table) && foundCol.ref_table) {
          const options = this.refCache.getOptions(foundCol.ref_table);
          apiFilters[dbKey] = rawVals.map(val => {
            if (val === '__BLANK__') return '__BLANK__';
            const match = options.find(o => o.display === val || String(o.id) === String(val));
            if (match) return match.id;
            if (cloneCtx && (dbKey === cloneCtx.fkCol || colKey === cloneCtx.fkName || colKey === cloneCtx.fkCol) && val === cloneCtx.sourceDisplay) {
              return cloneCtx.sourcePkVal;
            }
            return val;
          });
        } else if (cloneCtx && (dbKey === cloneCtx.fkCol || colKey === cloneCtx.fkName || colKey === cloneCtx.fkCol)) {
          apiFilters[cloneCtx.fkCol] = rawVals.map(val =>
            val === cloneCtx.sourceDisplay ? cloneCtx.sourcePkVal : val
          );
        } else {
          apiFilters[dbKey] = rawVals;
        }
      }
    }

    return apiFilters;
  }

  /**
   * Chunked lazy loading with direct database search, sort, and filters.
   */
  public loadDataChunk(
    tableName: string,
    offset: number = 0,
    limit: number = 100,
    isReset: boolean = true,
    onDone?: () => void
  ): void {
    const cfg = this.state.config();
    if (!cfg || !tableName) {
      if (onDone) onDone();
      return;
    }

    if (this.state.isLoadingDb() && !isReset) {
      if (onDone) onDone();
      return;
    }
    this.state.isLoadingDb.set(true);
    const requestSheetId = this.activeSheetId;

    const activeSort = this.state.activeSort();
    const columnFilters = this.state.columnFilters();
    const searchQuery = this.state.dbSearchQuery().trim();

    let sortColKey = activeSort?.colKey;
    if (sortColKey && cfg) {
      const foundCol = this.allConfigColumns.find(c => c.key === sortColKey || c.name === sortColKey);
      if (foundCol && foundCol.col_name) {
        sortColKey = foundCol.col_name;
      } else {
        const foundHeader = (cfg.headers || []).find((h: any) => h.name === sortColKey || h.col_name === sortColKey);
        if (foundHeader && foundHeader.col_name) {
          sortColKey = foundHeader.col_name;
        }
      }
    }

    // Serialize column filters for backend API (resolving FK display values if needed)
    const apiFilters = this.buildApiFilters();

    if (isReset) {
      this._activeDataChunkSub?.unsubscribe();
    }

    const sub = this.api.getTableDataChunk(tableName, {
      limit,
      offset,
      search: searchQuery || undefined,
      sort: sortColKey,
      order: activeSort?.order,
      filters: Object.keys(apiFilters).length > 0 ? apiFilters : undefined
    }).subscribe({
      next: (res: { rows: any[]; total: number; offset: number; limit: number }) => {
        this.state.isLoadingDb.set(false);
        this.state.totalDbRecords.set(res.total);

        if (isReset) {
          this.loadedDbRecordCount = res.rows ? res.rows.length : 0;
          this.gridComponent?.resetScroll();
        } else {
          this.loadedDbRecordCount += res.rows ? res.rows.length : 0;
        }

        const existingRows = isReset ? [] : this.state.rows();
        // Remove trailing empty blank row before appending next chunk so it doesn't get stuck in the middle
        const cleanExisting = (!isReset && existingRows.length > 0 && !this.isRowPopulated(existingRows[existingRows.length - 1]))
          ? existingRows.slice(0, -1)
          : existingRows;

        const startIndex = cleanExisting.length;
        const builtRows: SutramRow[] = (res.rows || []).map((dr: any, idx: number) => {
          return this.convertDbRecordToSutramRow(dr, startIndex + idx + 1, cfg);
        });

        if (!this.isCurrentSheetReport) {
          this.audit.auditAll(builtRows, cfg.headers);
        } else {
          builtRows.forEach(r => {
            r.hasError = false;
            if (r.cells) {
              Object.values(r.cells).forEach((c: any) => {
                c.isValid = true;
                c.errorMessage = undefined;
              });
            }
          });
        }

        let combined = isReset ? builtRows : [...cleanExisting, ...builtRows];
        // Always ensure one trailing blank row at the very end (whether 0, 10, or 250+ records)
        combined = this.ensureTrailingBlankRow(combined, cfg);

        // Evaluate UI reactive sutras on loaded rows (initial display load: only temp columns)
        if (this.uiSutrasList && this.uiSutrasList.length > 0) {
          combined.forEach((r, idx) => this.evaluateUiSutrasForRow(r, idx, true));
        }

        const tab = this.sheetTabs.find((t: any) => t.id === requestSheetId)
          || this.sheetTabs.find((t: any) => !t.isFilteredClone && t.id === tableName);
        if (tab) {
          tab.isLoaded = true;
          tab.recordCount = res.total !== undefined ? res.total : this.loadedDbRecordCount;
        }

        if (this.activeSheetId === requestSheetId) {
          this.state.setRows(combined);
        } else if (this.sheetWorkbooks[requestSheetId]) {
          this.sheetWorkbooks[requestSheetId].rows = combined;
          this.sheetWorkbooks[requestSheetId].totalDbRecords = res.total;
        }

        if (onDone) onDone();
        this.cdr.detectChanges();
      },
      error: (err: any) => {
        this.state.isLoadingDb.set(false);
        console.error('[SutramStudio] Load DB data chunk failed:', err);
        this.syncToast = {
          visible: true,
          inProgress: false,
          percentage: 100,
          title: 'डेटा लोड करने में त्रुटि (Data Load Failed)',
          hasError: true,
          inserted: 0,
          updated: 0,
          deleted: 0,
          failed: 1,
          errors: [err.error?.message || err.message || 'Failed to load table records from database.']
        };
        // Always guarantee at least 1 blank row is present so user can enter data
        if (this.state.rows().length === 0 && cfg) {
          const blank = this.ensureTrailingBlankRow([], cfg);
          this.state.setRows(blank);
        }
        if (onDone) onDone();
        this.cdr.detectChanges();
      }
    });
    if (isReset) {
      this._activeDataChunkSub = sub;
    }
  }

  /**
   * Infinite scroll trigger emitted from grid when scrolling near bottom
   */
  public onLoadMore(): void {
    if (this.state.isLoadingDb()) return;
    const loadedCount = this.loadedDbRecordCount;
    const totalCount = this.state.totalDbRecords();
    if (totalCount > 0 && loadedCount < totalCount && this.selectedTableName) {
      this.loadDataChunk(this.selectedTableName, loadedCount, 100, false);
    }
  }

  /**
   * Direct Database Searchbox Handlers
   */
  public onDbSearchInput(query: string): void {
    this.state.dbSearchQuery.set(query);
    this.activeFilterRawQuery = query;
    this.updateActiveFilterBadgeCount();
    this.searchSubject.next(query);
  }

  public clearDbSearch(): void {
    this.state.dbSearchQuery.set('');
    this.activeFilterRawQuery = '';
    this.updateActiveFilterBadgeCount();
    this.searchSubject.next('');
    if (this.selectedTableName) {
      this.loadDataChunk(this.selectedTableName, 0, 100, true);
    }
    this.cdr.markForCheck();
  }

  public toggleBold(): void {
    this.isBoldActive = !this.isBoldActive;
    this.cdr.markForCheck();
  }

  public setTextAlign(align: 'left' | 'center' | 'right'): void {
    this.textAlign = align;
    this.cdr.markForCheck();
  }

  /**
   * Refresh Button Handler:
   * Reloads table data from DB with a warning confirmation if tracked changes are unsynced.
   */
  public onRefreshData(): void {
    if (!this.selectedTableName) return;

    const pendingCount = this.state.pendingChangesCount();
    if (pendingCount > 0) {
      const confirmDiscard = window.confirm(
        `Warning: You have ${pendingCount} unsaved change(s) in this sheet that will be lost.\n\nDo you want to discard your changes and reload from database?`
      );
      if (!confirmDiscard) {
        return;
      }
    }

    // Discard tracking and reload freshly from database
    this.state.deletedRowIds.set([]);
    this.state.deletedRowsQueue.set([]);
    this.loadTableDataFromDb();
  }

  /**
   * Clear Active Sheet Handler:
   * Empties the current sheet's local view (creates 1 fresh blank row for data entry).
   * Does NOT delete database records. Warns user if pending unsynced changes exist.
   */
  public onClearSheet(): void {
    const pendingCount = this.state.pendingChangesCount();
    if (pendingCount > 0) {
      const confirmClear = window.confirm(
        `चेतावनी (Warning): इस शीट में ${pendingCount} अनसेव्ड बदलाव (unsaved changes) हैं जो खाली करने पर खो जाएंगे।\n\nक्या आप वाकई शीट को खाली करना चाहते हैं?\n(डेटाबेस का पुराना डेटा सुरक्षित रहेगा, डेटा पुनः लोड करने के लिए Refresh दबाएं)`
      );
      if (!confirmClear) {
        return;
      }
    }

    // 1. Reset pending deleted queues and modified state
    this.state.deletedRowIds.set([]);
    this.state.deletedRowsQueue.set([]);

    // 2. Clear rows and set 1 clean blank row ready for input
    const cfg = this.state.config();
    if (cfg && cfg.table !== 'rough') {
      const blankRow = this.createBlankRow(1, cfg);
      this.state.setRows([blankRow]);
    } else {
      this.initBlankRoughSheet();
    }

    // 3. Update active sheet's cached workbook state
    if (this.activeSheetId && this.sheetWorkbooks[this.activeSheetId]) {
      this.sheetWorkbooks[this.activeSheetId].rows = this.state.rows();
      this.sheetWorkbooks[this.activeSheetId].deletedRowIds = [];
      this.sheetWorkbooks[this.activeSheetId].deletedRowsQueue = [];
    }

    // 4. Reset scroll
    this.gridComponent?.resetScroll();
    this.cdr.markForCheck();

    // 5. Notify user that sheet is cleared and DB is untouched
    this.syncToast = {
      visible: true,
      inProgress: false,
      percentage: 100,
      title: 'शीट खाली कर दी गई (Sheet Cleared - DB Safe)',
      hasError: false,
      inserted: 0,
      updated: 0,
      deleted: 0,
      failed: 0,
      errors: []
    };
    this.lastSyncPerSheet[this.activeSheetId] = {
      time: new Date().toLocaleTimeString(),
      summary: 'शीट खाली है (Sheet Cleared)',
      hasError: false
    };

    setTimeout(() => {
      if (this.syncToast.visible && !this.syncToast.inProgress && !this.syncToast.hasError) {
        this.syncToast = { ...this.syncToast, visible: false };
        this.cdr.detectChanges();
      }
    }, 2500);
  }

  /**
   * Clear All Active Column Filters
   */
  public clearAllFilters(): void {
    this.state.clearAllColumnFilters();
    this.updateActiveFilterBadgeCount();
    if (this.selectedTableName) {
      this.loadDataChunk(this.selectedTableName, 0, 100, true);
    }
  }

  public onGridFilterChanged(): void {
    this.updateActiveFilterBadgeCount();
    if (this.selectedTableName) {
      this.loadDataChunk(this.selectedTableName, 0, 100, true);
    }
  }

  public updateActiveFilterBadgeCount(): void {
    const colFilters = this.state.columnFilters() || {};
    const activeColKeys = Object.keys(colFilters).filter(k => {
      const s = colFilters[k];
      return s && (s as Set<any>).size > 0;
    });
    const q = String(this.activeFilterRawQuery || '').trim();
    const directiveMatches = q ? (q.match(/@[a-zA-Z0-9_,]+/g) || []).length : 0;
    const hasFreeform = q && directiveMatches === 0 ? 1 : 0;
    this.activeFilterCriteriaCount = activeColKeys.length + directiveMatches + hasFreeform;
  }

  public onGridSortChanged(): void {
    if (this.selectedTableName) {
      this.loadDataChunk(this.selectedTableName, 0, 100, true);
    }
  }

  public loadTableDataFromDb(): void {
    if (this.selectedTableName) {
      this.loadDataChunk(this.selectedTableName, 0, 100, true);
    }
  }

  public zoomIn(): void {
    if (this.zoomLevel < 1.6) {
      this.zoomLevel = Math.min(1.6, Math.round((this.zoomLevel + 0.1) * 10) / 10);
      this.cdr.markForCheck();
    }
  }

  public zoomOut(): void {
    if (this.zoomLevel > 0.6) {
      this.zoomLevel = Math.max(0.6, Math.round((this.zoomLevel - 0.1) * 10) / 10);
      this.cdr.markForCheck();
    }
  }

  public resetZoom(): void {
    this.zoomLevel = 1.0;
    this.cdr.markForCheck();
  }

  // ── File Parsing & Dual-Mode Open File ───────────────────────────

  public getExcelColLetter(colIdx: number): string {
    let letter = '';
    let temp = colIdx + 1;
    while (temp > 0) {
      const mod = (temp - 1) % 26;
      letter = String.fromCharCode(65 + mod) + letter;
      temp = Math.floor((temp - mod) / 26);
    }
    return letter;
  }

  public parseCurrentUploadedSheet(): void {
    if (!this.uploadedWorkbook || !this.selectedUploadedSheet) return;
    const worksheet = this.uploadedWorkbook.Sheets[this.selectedUploadedSheet];
    if (!worksheet) return;

    const rawJson: any[][] = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
    if (!rawJson || rawJson.length === 0) {
      this.uploadedAllRawRows = [];
      this.uploadedSheetHeaders = [];
      this.uploadedRawRows = [];
      this.uploadedSampleRows = [];
      this.uploadedTotalRows = 0;
      this.scanReport = null;
      return;
    }

    this.uploadedAllRawRows = rawJson;
    this.uploadedTotalRows = rawJson.length;

    // Intelligently detect the real header row for Format Matcher (handles merged/title row 0)
    const detected = this.scanner.detectBestHeaderRow(rawJson, this.scannerTableConfig);
    this.uploadedSheetHeaders = detected.headers;
    this.uploadedRawRows = detected.dataRows;
    this.uploadedSampleRows = this.uploadedRawRows.slice(0, 3);
    this.pendingRawRows = this.uploadedRawRows;

    if (this.scannerTableConfig) {
      this.scanReport = this.scanner.scan(this.uploadedSheetHeaders, this.scannerTableConfig, this.uploadedSampleRows);
      this.scanReport.headerRowIndex = detected.headerRowIndex;
    }
  }

  public loadScannerTableConfig(tableName: string): void {
    if (!tableName) return;
    this.scannerTargetTable = tableName;

    const applyTableCfg = (cfg: SutramTableConfig) => {
      this.scannerTableConfig = cfg;
      this.scannerAvailableHeaders = cfg.headers || [];

      // Re-detect best header row now that we have the target table's schema
      if (this.uploadedAllRawRows && this.uploadedAllRawRows.length > 0) {
        const detected = this.scanner.detectBestHeaderRow(this.uploadedAllRawRows, cfg);
        this.uploadedSheetHeaders = detected.headers;
        this.uploadedRawRows = detected.dataRows;
        this.uploadedSampleRows = this.uploadedRawRows.slice(0, 3);
        this.pendingRawRows = this.uploadedRawRows;
      }

      this.scanReport = this.scanner.scan(this.uploadedSheetHeaders, cfg, this.uploadedSampleRows);
      this.isScannerConfigLoading = false;
      this.cdr.markForCheck();
    };

    const currentCfg = this.state.config();
    if (currentCfg && currentCfg.table === tableName) {
      applyTableCfg(currentCfg);
      return;
    }

    this.isScannerConfigLoading = true;
    this.api.getTableConfig(tableName).subscribe({
      next: (cfg: SutramTableConfig) => {
        applyTableCfg(cfg);
      },
      error: (err: any) => {
        this.isScannerConfigLoading = false;
        console.error('[SutramStudio] Load scanner table config failed:', err);
        this.cdr.markForCheck();
      }
    });
  }

  public processLoadedFile(file: File): void {
    if (!file) return;
    this.uploadedFileSize = file.size || 0;

    const reader = new FileReader();
    reader.onload = (e: any) => {
      const data = new Uint8Array(e.target.result);
      const workbook = XLSX.read(data, { type: 'array' });
      if (!workbook || !workbook.SheetNames || workbook.SheetNames.length === 0) return;

      this.uploadedFileName = file.name;
      this.uploadedWorkbook = workbook;
      this.uploadedSheetNames = [...workbook.SheetNames];
      this.selectedUploadedSheet = workbook.SheetNames[0];

      this.parseCurrentUploadedSheet();

      // Determine default target table for Mode 2
      let defaultTable = this.selectedTableName;
      if (!defaultTable && this.tablesList && this.tablesList.length > 0) {
        defaultTable = this.tablesList[0].table;
      }

      if (defaultTable) {
        this.loadScannerTableConfig(defaultTable);
      } else {
        this.scanReport = null;
        this.scannerTableConfig = null;
        this.scannerAvailableHeaders = [];
      }

      this.refreshSavedSheetsList();
      this.showScannerModal = true;
      this.cdr.markForCheck();
    };

    reader.readAsArrayBuffer(file);
  }

  public onFileUpload(event: any): void {
    const file = event?.target?.files?.[0] || event?.files?.[0];
    if (file) {
      this.processLoadedFile(file);
    }
    if (event?.target) event.target.value = '';
  }

  public onFileDropped(file: File): void {
    if (file) {
      this.processLoadedFile(file);
    }
  }

  public onScannerHeaderRowChange(rowIndex: number): void {
    if (!this.uploadedAllRawRows || this.uploadedAllRawRows.length <= rowIndex) return;
    const detectedHeaders = (this.uploadedAllRawRows[rowIndex] || []).map((h: any) => String(h || '').trim());
    const dataRows = this.uploadedAllRawRows.slice(rowIndex + 1);
    this.uploadedSheetHeaders = detectedHeaders;
    this.uploadedRawRows = dataRows;
    this.uploadedSampleRows = dataRows.slice(0, 3);
    this.pendingRawRows = dataRows;

    if (this.scannerTableConfig) {
      this.scanReport = this.scanner.scan(this.uploadedSheetHeaders, this.scannerTableConfig, this.uploadedSampleRows);
      this.scanReport.headerRowIndex = rowIndex;
    }
    this.cdr.markForCheck();
  }

  public onUploadedSheetChange(sheetName: string): void {
    if (!sheetName || sheetName === this.selectedUploadedSheet) return;
    this.selectedUploadedSheet = sheetName;
    this.parseCurrentUploadedSheet();
    this.cdr.markForCheck();
  }

  public onScannerTargetTableChange(tableName: string): void {
    this.loadScannerTableConfig(tableName);
  }

  public onDirectOpenAsNormalSheet(data?: { sheetName: string; headers: string[] }): void {
    const rawAllRows = this.uploadedAllRawRows || [];
    if (rawAllRows.length === 0) return;

    // 1. Calculate max columns across all rows in the raw sheet
    let maxCols = 8;
    for (const r of rawAllRows) {
      if (Array.isArray(r) && r.length > maxCols) {
        maxCols = r.length;
      }
    }
    // At least 10 columns for comfortable spreadsheet view
    maxCols = Math.max(maxCols, 10);

    // 2. Generate standard Excel column definitions (A, B, C, D...)
    const cols: StudioConfigColumn[] = [];
    for (let c = 0; c < maxCols; c++) {
      const letter = this.getExcelColLetter(c);
      cols.push({
        key: letter,
        name: letter,
        short_name: letter,
        col_name: letter,
        type: 'string',
        default_selected: true
      });
    }

    this.allConfigColumns = cols;
    this.selectedColumnKeys = new Set(cols.map(c => c.key));

    const roughHeaders: any[] = cols.map(c => ({
      name: c.name,
      col_name: c.col_name,
      type: 'string'
    }));

    // Create unique tab for this rough sheet
    const roughCount = this.sheetTabs.filter(t => t.type === 'rough').length + 1;
    const sheetTitle = data?.sheetName || this.selectedUploadedSheet || this.uploadedFileName?.replace(/\.[^/.]+$/, '') || `Sheet ${roughCount}`;
    const newId = `rough_${Date.now()}`;
    const newTab: StudioSheetTab = {
      id: newId,
      title: sheetTitle,
      icon: 'pi-file',
      type: 'rough',
      isLoaded: true
    };
    this.sheetTabs.push(newTab);

    const mockCfg: SutramTableConfig = {
      table: 'rough',
      display_name: sheetTitle,
      headers: roughHeaders,
      duplicateOn: []
    };
    this.state.setConfig(mockCfg);

    // 3. Populate all rows as-is starting from row 0!
    // No row is discarded as a header: row 0 (e.g. merge & center title) appears in row 1!
    const sutramRows: SutramRow[] = rawAllRows.map((rawRow: any[], rIdx: number) => {
      const cells: Record<string, SutramCell> = {};
      cols.forEach((col, cIdx) => {
        const rawVal = Array.isArray(rawRow) ? rawRow[cIdx] : '';
        const valStr = rawVal !== undefined && rawVal !== null ? String(rawVal) : '';
        cells[col.key] = {
          value: valStr,
          originalValue: valStr,
          isValid: true,
          isModified: false
        };
      });
      return {
        rowNum: rIdx + 1,
        cells,
        hasError: false,
        errorCount: 0,
        _rawOriginal: rawRow
      };
    });

    // Append 1 trailing blank row for immediate spreadsheet typing
    const blankRow = this.createBlankRow(sutramRows.length + 1, mockCfg);
    sutramRows.push(blankRow);

    // 4. Switch to this new sheet tab in normal mode (audit mode disabled)
    this.mode = 'normal';
    this.state.isAuditMode.set(false);
    this.selectedTableName = '';
    this.state.setActiveTable(null);
    this.activeSheetId = newId;
    this.state.setRows(sutramRows);

    // Save as local rough sheet immediately so it is tracked in saved sheets
    this.saveRoughSheetLocally();

    this.showScannerModal = false;
    this.gridComponent?.resetScroll();
    this.cdr.markForCheck();
  }

  public onScannerConfirmedMapped(event: { targetTable: string; matches: SutramScanMatch[]; defaultValues?: Record<string, any> }): void {
    const targetTable = event.targetTable;
    if (!targetTable) return;

    let foundTab = this.sheetTabs.find(t => !t.isFilteredClone && (t.id === targetTable || t.tableName === targetTable));
    if (!foundTab) {
      const tableInfo = this.tablesList.find(t => t.table === targetTable);
      foundTab = {
        id: targetTable,
        title: tableInfo?.display_name || targetTable,
        icon: 'pi-table',
        type: 'table',
        tableName: targetTable,
        isLoaded: true
      };
      this.sheetTabs.push(foundTab);
    }

    const applyMappedData = (cfg: SutramTableConfig) => {
      this.selectedTableName = targetTable;
      this.activeSheetId = targetTable;
      this.state.setActiveTable(targetTable);
      this.state.setConfig(cfg);
      this.buildConfigColumns(cfg);

      const builtRows = this.scanner.buildSutramRows(this.uploadedRawRows, event.matches, cfg.headers, event.defaultValues || {});
      this.audit.auditAll(builtRows, cfg.headers);
      const withBlank = this.ensureTrailingBlankRow(builtRows, cfg);
      this.state.setRows(withBlank);

      this.showScannerModal = false;
      this.uploadedRawRows = [];
      this.gridComponent?.resetScroll();
      this.cdr.markForCheck();
    };

    if (this.scannerTableConfig && this.scannerTableConfig.table === targetTable) {
      applyMappedData(this.scannerTableConfig);
    } else {
      this.api.getTableConfig(targetTable).subscribe({
        next: (cfg: SutramTableConfig) => {
          this.scannerTableConfig = cfg;
          applyMappedData(cfg);
        },
        error: (err: any) => {
          console.error('[SutramStudio] Failed to load table config for mapping:', err);
        }
      });
    }
  }

  public onScannerConfirmed(matches: SutramScanMatch[]): void {
    if (this.scannerTargetTable) {
      this.onScannerConfirmedMapped({ targetTable: this.scannerTargetTable, matches });
    }
  }

  // ── Server-Side Verification ─────────────────────────────────

  public verifyData(): void {
    const cfg = this.state.config();
    if (!cfg || !this.selectedTableName) return;

    if (this.isSheetReadOnly || !this.currentSheetCanImport) {
      alert(`Access Restricted: Table "${this.selectedTableName}" is read-only; syncing/importing is disabled.`);
      return;
    }

    const rows = this.state.rows();
    if (rows.length === 0) return;

    this.state.isVerifying.set(true);

    // Extract raw objects for verify API
    const rawObjects = rows.map((r: any) => {
      const obj: any = {};
      cfg.headers.forEach((h: any) => (obj[h.name] = r.cells[h.name]?.value));
      return obj;
    });

    this.api.verifyRows(this.selectedTableName, rawObjects).subscribe({
      next: (res: any) => {
        this.state.isVerifying.set(false);
        this.state.setCorrections(res.correctionList || []);

        // If corrections exist, open sidebar
        if (res.correctionList && res.correctionList.length > 0) {
          this.showSidebar = true;
        }

        // Re-audit with server resolved IDs
        if (res.rows && res.rows.length === rows.length) {
          const updatedRows = [...rows];
          res.rows.forEach((resolvedObj: any, idx: number) => {
            cfg.headers.forEach((h: any) => {
              if (resolvedObj[h.col_name] !== undefined) {
                updatedRows[idx].cells[h.name].refId = resolvedObj[h.col_name];
              }
            });
          });
          this.state.setRows(updatedRows);
        }

        this.cdr.markForCheck();
      },
      error: (err: any) => {
        this.state.isVerifying.set(false);
        console.error('[SutramStudio] Verify failed:', err);
        this.cdr.markForCheck();
      }
    });
  }

  public addNewRow(): void {
    const row = this.state.addNewBlankRow();
    this.cdr.markForCheck();
  }

  // ── Streaming Import Pipeline ────────────────────────────────

  public async startImport(): Promise<void> {
    // 0. Commit any active in-cell edit before gathering rows to sync
    if (this.gridComponent && (this.gridComponent as any).editingCell) {
      (this.gridComponent as any).commitCellEdit();
    }

    const cfg = this.state.config();
    if (!cfg || !this.selectedTableName) return;

    if (this.isSheetReadOnly || !this.currentSheetCanImport) {
      alert(`Access Restricted: Table "${this.selectedTableName}" is read-only; syncing/importing is disabled.`);
      return;
    }

    const rows = this.state.rows();
    const deletedIds = [...this.state.deletedRowIds()];

    if (rows.length === 0 && deletedIds.length === 0) return;

    // 1. Identify rows to sync: only modified or newly added rows!
    const rowsToSync = rows.filter((r: any) => (r.isNew || r.isModified) && this.audit.rowHasData(r, cfg.headers));

    if (rowsToSync.length === 0 && deletedIds.length === 0) {
      alert('सिंक करने के लिए कोई नया, संशोधित या हटाया गया डेटा नहीं मिला (No modified, new, or deleted rows found to sync)।');
      return;
    }

    // 2. Mandatory Pre-Sync Audit: Check foreign keys and required constraints
    if (rowsToSync.length > 0) {
      const preSyncAudit = this.audit.auditRowsBeforeSync(rows, cfg.headers);
      if (!preSyncAudit.canSync) {
        const firstErr = preSyncAudit.errorDetails[0];
        const errMsg = `डेटाबेस सिंक रोका गया! कुल ${preSyncAudit.totalErrors} त्रुटियां पाई गईं (पंक्ति ${firstErr.rowNum}: ${firstErr.message})। केवल शुद्ध डेटा ही सिंक किया जा सकता है।`;
        console.warn('[SutramStudio] DB Sync Blocked:', errMsg);
        alert(errMsg);
        this.cdr.detectChanges();
        return;
      }
    }

    this.isCancelRequested = false;
    this.rejectedRowsDuringImport = [];
    this.showProgressModal = false; // Status is shown via live toastr & bottom status bar
    this.state.isImporting.set(true);

    const totalOps = rowsToSync.length + (deletedIds.length > 0 ? deletedIds.length : 0);

    const progress: ImportProgressState = {
      current: 0,
      total: totalOps,
      percentage: 0,
      inserted: 0,
      updated: 0,
      deleted: 0,
      duplicate: 0,
      rejected: 0,
      isActive: true
    };
    this.state.importProgress.set({ ...progress });

    // Live Toastr initialization
    this.syncToast = {
      visible: true,
      inProgress: true,
      percentage: 0,
      title: 'डेटाबेस में सिंक हो रहा है (Syncing to Database)...',
      hasError: false,
      inserted: 0,
      updated: 0,
      deleted: 0,
      failed: 0,
      errors: []
    };
    this.cdr.detectChanges();

    const syncedRowNums: number[] = [];

    try {
      // 3. Dispatch deleted rows if any exist
      if (deletedIds.length > 0) {
        try {
          const delRes = await firstValueFrom(this.api.deleteRows(this.selectedTableName, deletedIds));
          const delCount = delRes?.count || deletedIds.length;
          progress.deleted = delCount;
          this.syncToast = { ...this.syncToast, deleted: delCount };
          this.state.totalDbRecords.update((n: number) => Math.max(0, n - delCount));
          this.state.clearDeletedRowIds();
        } catch (delErr: any) {
          const errMsg = delErr?.error?.error || delErr?.error?.message || delErr?.message || 'Delete failed';
          progress.rejected += deletedIds.length;
          this.syncToast = {
            ...this.syncToast,
            failed: this.syncToast.failed + deletedIds.length,
            errors: [...(this.syncToast.errors || []), errMsg]
          };
          this.rejectedRowsDuringImport.push({ _id: deletedIds.join(', '), _error: errMsg });
          alert(errMsg);
          // Deletion failed: restore deleted rows back to normal in grid and clear delete queue
          const queue = this.state.deletedRowsQueue();
          if (queue.length > 0) {
            const currentRows = [...this.state.rows()];
            queue.forEach((item: { row: SutramRow; id: any; index: number }) => {
              const cleanRow: SutramRow = {
                ...item.row,
                isNew: false,
                isModified: false,
                hasError: false,
                errorCount: 0
              };
              const insertIdx = item.index >= 0 ? Math.min(item.index, currentRows.length) : currentRows.length;
              currentRows.splice(insertIdx, 0, cleanRow);
            });
            this.state.setRows(currentRows);
          }
          this.state.clearDeletedRowIds();
        }
        progress.current += deletedIds.length;
        progress.percentage = Math.round((progress.current / progress.total) * 100);
        this.syncToast = { ...this.syncToast, percentage: progress.percentage };
        this.state.importProgress.set({ ...progress });
        this.cdr.detectChanges();
      }

      // 4. Dispatch rows to sync (insert / update)
      for (let i = 0; i < rowsToSync.length; i++) {
        if (this.isCancelRequested) break;

        const r = rowsToSync[i];
        const payload: any = {};

        cfg.headers.forEach((h: any) => {
          if (h.is_temp || h.is_virtual) return;
          const cell = r.cells[h.col_name] || r.cells[h.name] || (h.key ? r.cells[h.key] : undefined);
          let val: any;
          const isFk = !!(h.ref_table || h.type === 'ref');
          if (isFk) {
            val = (cell?.refId !== undefined && cell?.refId !== null && cell?.refId !== '')
              ? cell.refId
              : (cell?.value ?? null);
          } else {
            val = (cell?.value !== undefined && cell?.value !== null)
              ? cell.value
              : (cell?.refId !== undefined && cell?.refId !== null ? cell.refId : null);
          }

          if (val === '') {
            const colType = (h.type || '').toLowerCase();
            if (['number', 'integer', 'int', 'float', 'double', 'decimal', 'date', 'datetime', 'timestamp'].includes(colType)) {
              val = null;
            }
          }
          payload[h.col_name] = val;
        });

        const pkHeader: any = (cfg.headers || []).find((h: any) => h.is_pk || h.pk);
        const pkCol = pkHeader ? (pkHeader.col_name || pkHeader.name) : null;
        const rowId = (pkCol && r.cells?.[pkCol]?.value !== undefined && r.cells[pkCol].value !== null && r.cells[pkCol].value !== '')
          ? r.cells[pkCol].value
          : ((r as any)._id || (r as any).id || r._rawOriginal?._id || r._rawOriginal?.id || r.cells?.['_id']?.value || r.cells?.['id']?.value);
        const isUpdate = !r.isNew && (rowId !== undefined && rowId !== null && rowId !== '');
        if (isUpdate) {
          if (pkCol) payload[pkCol] = rowId;
          payload._id = rowId;
          payload.id = rowId;
        } else {
          if (pkCol) delete payload[pkCol];
          delete payload._id;
          delete payload.id;
        }
        if (r.hl !== undefined) {
          payload.hl = r.hl ? 1 : 0;
        }

        try {
          const res = isUpdate
            ? await firstValueFrom(this.api.updateRow(this.selectedTableName, payload))
            : await firstValueFrom(this.api.importRow(this.selectedTableName, payload));

          if (res?.status === 'inserted') {
            progress.inserted++;
            syncedRowNums.push(r.rowNum);
            const anyRes = res as any;
            const newInsertedId = anyRes?.newData?._id || anyRes?.newData?.id || (pkCol && anyRes?.newData?.[pkCol]) || anyRes?.data?._id || anyRes?.data?.id || (typeof anyRes?.newData === 'number' ? anyRes.newData : null);
            if (newInsertedId) {
              (r as any)._id = newInsertedId;
              (r as any).id = newInsertedId;
              if (r._rawOriginal) {
                r._rawOriginal._id = newInsertedId;
                r._rawOriginal.id = newInsertedId;
                if (pkCol) r._rawOriginal[pkCol] = newInsertedId;
              }
              if (r.cells && r.cells['_id']) r.cells['_id'].value = newInsertedId;
              if (r.cells && r.cells['id']) r.cells['id'].value = newInsertedId;
              if (pkCol && r.cells && r.cells[pkCol]) r.cells[pkCol].value = newInsertedId;
              syncedRowNums.push(newInsertedId);
            }
            if (rowId) syncedRowNums.push(rowId);
            this.state.totalDbRecords.update((n: number) => n + 1);
            r.isNew = false;
            r.isModified = false;
          } else if (res?.status === 'updated') {
            progress.updated++;
            syncedRowNums.push(r.rowNum);
            if (rowId) syncedRowNums.push(rowId);
            r.isModified = false;
          } else if (res?.status === 'duplicate') {
            progress.duplicate++;
            syncedRowNums.push(r.rowNum);
            if (rowId) syncedRowNums.push(rowId);
          } else {
            progress.rejected++;
            this.rejectedRowsDuringImport.push({ ...payload, _error: res?.error || 'Rejected' });
          }
        } catch (err: any) {
          progress.rejected++;
          this.rejectedRowsDuringImport.push({ ...payload, _error: err?.message || 'Network error' });
        }

        progress.current = deletedIds.length + i + 1;
        progress.percentage = Math.round((progress.current / progress.total) * 100);
        this.syncToast = {
          ...this.syncToast,
          percentage: progress.percentage,
          title: `सिंक जारी है (${progress.current}/${progress.total})...`,
          inserted: progress.inserted,
          updated: progress.updated,
          deleted: progress.deleted || 0,
          failed: progress.rejected
        };
        this.state.importProgress.set({ ...progress });
        this.cdr.detectChanges();
      }

      // Mark successfully synced rows as clean
      if (syncedRowNums.length > 0) {
        this.state.markRowsSynced(syncedRowNums);
      }

      progress.isActive = false;
      this.state.importProgress.set({ ...progress });

      const hasErr = progress.rejected > 0;
      this.syncToast = {
        visible: true,
        inProgress: false,
        percentage: 100,
        title: hasErr
          ? 'सिंक चेतावनी के साथ संपन्न (Sync Finished with Warnings)'
          : 'सिंक सफलतापूर्वक संपन्न (Sync Completed Successfully)',
        hasError: hasErr,
        inserted: progress.inserted,
        updated: progress.updated,
        deleted: progress.deleted || 0,
        failed: progress.rejected,
        errors: this.rejectedRowsDuringImport.map(x => x._error || 'Row operation failed')
      };

      this.recordSheetLastSync(progress, hasErr);
      this.cdr.detectChanges();

      // Auto-dismiss toast after 3.5 seconds if successful
      if (!hasErr) {
        setTimeout(() => {
          if (this.syncToast.visible && !this.syncToast.inProgress && !this.syncToast.hasError) {
            this.syncToast = { ...this.syncToast, visible: false };
            this.cdr.detectChanges();
          }
        }, 3500);
      }
    } catch (globalErr: any) {
      console.error('[SutramStudio] DB Sync Error:', globalErr);
      this.syncToast = {
        visible: true,
        inProgress: false,
        percentage: 100,
        title: 'सिंक में त्रुटि (Sync Failed)',
        hasError: true,
        inserted: progress.inserted,
        updated: progress.updated,
        deleted: progress.deleted || 0,
        failed: progress.rejected + 1,
        errors: [globalErr?.message || 'Database sync encountered an unexpected error.']
      };
      this.recordSheetLastSync(progress, true);
      this.cdr.detectChanges();
    } finally {
      this.state.isImporting.set(false);
      this.cdr.detectChanges();
    }
  }

  private recordSheetLastSync(progress: ImportProgressState, hasErr: boolean): void {
    const now = new Date();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const parts: string[] = [];
    if (progress.updated > 0) parts.push(`${progress.updated} Updated`);
    if (progress.inserted > 0) parts.push(`${progress.inserted} Inserted`);
    if ((progress.deleted || 0) > 0) parts.push(`${progress.deleted} Deleted`);
    if (progress.rejected > 0) parts.push(`${progress.rejected} Failed`);
    const summary = parts.length > 0 ? parts.join(', ') : 'All in sync';

    this.lastSyncPerSheet[this.activeSheetId] = {
      time: timeStr,
      summary,
      hasError: hasErr
    };
  }

  public dismissSyncToast(): void {
    this.syncToast = { ...this.syncToast, visible: false, inProgress: false };
    this.cdr.detectChanges();
  }

  @HostListener('document:click', ['$event'])
  public onStudioGlobalClick(): void {
    if (this.tabContextMenu.visible) {
      this.closeTabContextMenu();
    }
    if (this.tableActionMenu.visible) {
      this.closeTableActionMenu();
    }
  }

  @HostListener('document:keydown', ['$event'])
  public onStudioGlobalKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.renamingTabId) {
        this.cancelTabRename();
        return;
      }
      if (this.tabContextMenu.visible) {
        this.closeTabContextMenu();
        return;
      }
      if (this.tableActionMenu.visible) {
        this.closeTableActionMenu();
        return;
      }
    }

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      event.stopPropagation();
      this.openOmniSearch();
      return;
    }

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      event.stopPropagation();
      this.toggleBold();
      return;
    }

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      event.stopPropagation();
      if (this.isCurrentSheetRough || this.isCurrentSheetReport) {
        this.saveRoughSheetLocally();
        return;
      }
      if (this.state.isImporting()) return;

      if (this.state.hasErrors()) {
        this.syncToast = {
          visible: true,
          inProgress: false,
          percentage: 0,
          title: 'कृपया पहले त्रुटियों को ठीक करें (Fix errors before syncing)',
          hasError: true,
          inserted: 0,
          updated: 0,
          deleted: 0,
          failed: this.state.stats().errorRows,
          errors: ['शीट में अमान्य डेटा या त्रुटियाँ मौजूद हैं।']
        };
        this.cdr.detectChanges();
        return;
      }

      if (this.state.pendingChangesCount() > 0) {
        this.startImport();
      } else {
        this.syncToast = {
          visible: true,
          inProgress: false,
          percentage: 100,
          title: 'डेटाबेस पहले से सिंक है (Already in sync)',
          hasError: false,
          inserted: 0,
          updated: 0,
          deleted: 0,
          failed: 0,
          errors: []
        };
        this.cdr.detectChanges();
        setTimeout(() => {
          if (this.syncToast.visible && !this.syncToast.inProgress && !this.syncToast.hasError) {
            this.syncToast = { ...this.syncToast, visible: false };
            this.cdr.detectChanges();
          }
        }, 2500);
      }
    }
  }

  public cancelImport(): void {
    this.isCancelRequested = true;
  }

  // ── "Solve All" Handler from Grid ────────────────────────────

  public onGridSolveAll(event: {
    colKey: string;
    badValue: string;
    resolvedDisplay: string;
    resolvedId?: any;
    saveToDict: boolean;
  }): void {
    this.state.applyBatchCorrection(
      event.colKey,
      event.badValue,
      event.resolvedDisplay,
      event.resolvedId
    );

    if (event.saveToDict) {
      const header = this.state.headers().find((h: any) => h.name === event.colKey);
      const refType = header?.ref_table || event.colKey;

      this.api.addDictionaryEntry({
        type: refType,
        name: event.badValue,
        ref_id: event.resolvedId !== undefined ? event.resolvedId : event.resolvedDisplay
      }).subscribe();
    }
  }

  // ── Feature 1: In-Sheet Contextual Workbench Actions ──────────
  public reminderRulesList: any[] = [];
  public isSavingReminderRule: boolean = false;
  public showReminderDialog: boolean = false;

  public openReminderDialog(): void {
    this.showReminderDialog = true;
    this.loadReminderRules();
    this.cdr.markForCheck();
  }

  public toggleInSheetTool(tool: 'ui_sutras' | 'db_triggers' | 'reminders' | 'filter_wizard'): void {
    if (tool === 'filter_wizard') {
      this.openFilterWizard();
      return;
    }
    if (this.activeInSheetTool === tool) {
      this.closeInSheetWorkbench();
      return;
    }

    this.activeInSheetTool = tool;
    if (this.sheetWorkbooks[this.activeSheetId]) {
      this.sheetWorkbooks[this.activeSheetId].inSheetTool = tool;
    }

    const tbl = this.currentActiveTableName;
    if (tool === 'ui_sutras') {
      if (tbl && !this.isCurrentSheetRough) {
        this.loadUiSutras(tbl, () => {
          this.buildTargetColDropdownOptions();
          this.cdr.markForCheck();
        });
      }
    } else if (tool === 'db_triggers') {
      if (tbl && !this.isCurrentSheetRough) {
        this.isLoadingTriggers = true;
        this.api.getTableTriggers(tbl).subscribe({
          next: (res) => {
            this.isLoadingTriggers = false;
            this.backendTriggersList = res || [];
            this.cdr.markForCheck();
          },
          error: () => {
            this.isLoadingTriggers = false;
            this.backendTriggersList = [];
            this.cdr.markForCheck();
          }
        });
      }
    } else if (tool === 'reminders') {
      this.loadReminderRules();
    }
    this.cdr.markForCheck();
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // UNIVERSAL OMNI-SEARCH & FILTER WIZARD CONTROLS
  // ═══════════════════════════════════════════════════════════════════════════

  public openOmniSearch(): void {
    this.showOmniSearchModal = true;
    this.cdr.markForCheck();
  }

  public openDefaultFiltersModal(): void {
    this.showDefaultFilterModal = true;
    this.cdr.markForCheck();
  }

  public openFilterWizard(): void {
    this.showFilterWizardModal = true;
    this.cdr.markForCheck();
  }

  public closeFilterWizard(): void {
    this.showFilterWizardModal = false;
    this.cdr.markForCheck();
  }

  public onOmniSearchResultSelected(event: { table: string; row: any; pk_val?: any; query?: string }): void {
    if (!event || !event.table) return;
    if (event.query) {
      this.state.dbSearchQuery.set(event.query);
      this.activeFilterRawQuery = event.query;
      this.state.columnFilters.set({});
    }
    this.openTableInSheet(event.table);
    if (event.query) {
      setTimeout(() => {
        this.loadDataChunk(event.table, 0, 100, true);
        this.cdr.markForCheck();
      }, 100);
    }
    this.cdr.markForCheck();
  }

  public onApplyFilterWizard(event: { criteria: any[]; rawQuery: string; searchQuery?: string }): void {
    const nextColFilters: { [colKey: string]: Set<any> } = {};
    const criteriaList = Array.isArray(event?.criteria) ? event.criteria : [];

    for (const rule of criteriaList) {
      if (!rule || !rule.column) continue;

      if (rule.type === 'reference' && Array.isArray(rule.selectedValues) && rule.selectedValues.length > 0) {
        const displaySet = new Set<any>();
        const colMeta = this.allConfigColumns.find(c => c.name === rule.column || c.key === rule.column || c.col_name === rule.column);
        const refTable = rule.refTable || colMeta?.ref_table;

        for (const idVal of rule.selectedValues) {
          const idStr = String(idVal).trim();
          if (!idStr) continue;

          // Match exact display string used by Grid Column Filter (SutramRefCacheService)
          const optMatch = Array.isArray(rule.options)
            ? rule.options.find((o: any) => String(o.value) === idStr)
            : null;
          let displayStr = optMatch?.display;

          if (!displayStr && refTable) {
            const refMatch = this.refCache.findRefMatch(refTable, idVal);
            if (refMatch.found && refMatch.display) {
              displayStr = refMatch.display;
            }
          }

          displaySet.add(displayStr || idStr);
        }

        if (displaySet.size > 0) {
          nextColFilters[rule.column] = displaySet;
        }
      } else if (rule.operator === 'in' && Array.isArray(rule.selectedValues) && rule.selectedValues.length > 0) {
        nextColFilters[rule.column] = new Set(rule.selectedValues.map((v: any) => String(v)));
      } else if (rule.type === 'text' && rule.operator === 'exact' && rule.value !== null && rule.value !== undefined && String(rule.value).trim() !== '') {
        nextColFilters[rule.column] = new Set([String(rule.value).trim()]);
      }
    }

    this.state.columnFilters.set(nextColFilters);
    if (Object.keys(nextColFilters).length > 0 && !this.state.filtersEnabled()) {
      this.state.filtersEnabled.set(true);
    }

    const effectiveSearch = event?.searchQuery !== undefined ? event.searchQuery : (event?.rawQuery || '');
    this.activeFilterRawQuery = effectiveSearch;
    this.state.dbSearchQuery.set(effectiveSearch);
    this.updateActiveFilterBadgeCount();

    this.loadDataChunk(this.currentActiveTableName, 0, 100, true);
    this.cdr.markForCheck();
  }

  public onClearFilterWizard(): void {
    this.state.clearAllColumnFilters();
    this.activeFilterCriteriaCount = 0;
    this.activeFilterRawQuery = '';
    this.state.dbSearchQuery.set('');
    this.loadDataChunk(this.currentActiveTableName, 0, 100, true);
    this.cdr.markForCheck();
  }

  public onSuperiorFiltersChanged(): void {
    this.loadDataChunk(this.currentActiveTableName, 0, 100, true);
    this.cdr.markForCheck();
  }

  public loadReminderRules(): void {
    this.api.getReminderRules().subscribe({
      next: (rules) => {
        this.reminderRulesList = Array.isArray(rules) ? rules : [];
        this.cdr.markForCheck();
      },
      error: (err) => console.warn('[SutramStudio] Error loading reminder rules:', err)
    });
  }

  public onWorkbenchCreateReminderRule(rule: any): void {
    this.isSavingReminderRule = true;
    this.api.createReminderRule(rule).subscribe({
      next: () => {
        this.isSavingReminderRule = false;
        this.loadReminderRules();
        this.checkActiveReminders(false);
        this.triggerReminderEvaluation();
        alert('रिमाइंडर नियम सफलतापूर्वक सुरक्षित किया गया (Reminder rule created successfully)');
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isSavingReminderRule = false;
        console.error('[SutramStudio] Error creating reminder rule:', err);
        alert('त्रुटि: रिमाइंडर सुरक्षित नहीं हो सका: ' + (err?.error?.error || err.message));
        this.cdr.markForCheck();
      }
    });
  }

  public onWorkbenchUpdateReminderRule(event: { id: any; rule?: any; data?: any }): void {
    this.isSavingReminderRule = true;
    this.api.updateReminderRule(event.id, event.rule ?? event.data).subscribe({
      next: () => {
        this.isSavingReminderRule = false;
        this.loadReminderRules();
        this.checkActiveReminders(false);
        this.triggerReminderEvaluation();
        alert('रिमाइंडर नियम अपडेट किया गया (Reminder rule updated)');
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isSavingReminderRule = false;
        console.error('[SutramStudio] Error updating reminder rule:', err);
        alert('त्रुटि: रिमाइंडर अपडेट नहीं हो सका: ' + (err?.error?.error || err.message));
        this.cdr.markForCheck();
      }
    });
  }

  public onWorkbenchDeleteReminderRule(ruleId: any): void {
    this.api.deleteReminderRule(ruleId).subscribe({
      next: () => {
        this.reminderRulesList = this.reminderRulesList.filter(r => r._id !== ruleId);
        this.checkActiveReminders(false);
        this.cdr.markForCheck();
      },
      error: (err) => {
        console.error('[SutramStudio] Error deleting reminder rule:', err);
        alert('हटाने में त्रुटि: ' + (err?.error?.error || err.message));
      }
    });
  }

  public closeInSheetWorkbench(): void {
    this.activeInSheetTool = null;
    if (this.sheetWorkbooks[this.activeSheetId]) {
      this.sheetWorkbooks[this.activeSheetId].inSheetTool = null;
    }
    this.cdr.markForCheck();
  }

  public openVisionModal(): void {
    if (!this.canUseOcr) {
      alert('आपको OCR स्कैनर का उपयोग करने की अनुमति नहीं है (OCR access restricted).');
      return;
    }
    this.showVisionModal = true;
    this.cdr.markForCheck();
  }

  public onVisionSheetCreated(event: { title: string; rows: any[]; columns: any[] }): void {
    if (!event || !event.rows || event.rows.length === 0) return;
    this.createOcrSheetTab(event.title, event.rows, event.columns);
  }

  public createOcrSheetTab(sheetTitle: string, rows: any[], columns: any[]): void {
    const ocrCount = this.sheetTabs.filter(t => t.id.startsWith('ocr_')).length + 1;
    const newId = `ocr_${Date.now()}`;
    const title = sheetTitle || `OCR Scan ${ocrCount}`;

    // Derive column keys
    const colKeys = columns && columns.length > 0
      ? columns.map(c => typeof c === 'string' ? c : (c.key || c.header_text))
      : (rows.length > 0 ? Object.keys(rows[0]) : ['col1', 'col2']);

    // Derive column keys and bilingual headers
    const allConfigCols: StudioConfigColumn[] = columns && columns.length > 0
      ? columns.map((c: any, idx: number) => ({
        key: c.key || c.header_text || `col_${idx}`,
        name: c.header_text || c.name || c.key,
        short_name: c.header_text || c.name || c.key,
        col_name: c.key || c.col_name || `col_${idx}`,
        type: c.type || 'string',
        visible: true,
        display_order: idx + 1
      }))
      : colKeys.map((k, idx) => ({
        key: k,
        name: k,
        short_name: k,
        col_name: k,
        type: 'string',
        visible: true,
        display_order: idx + 1
      }));

    const mockHeaders = allConfigCols.map(c => ({
      name: c.name,
      col_name: c.col_name || c.name,
      type: 'string'
    }));

    const mockCfg: SutramTableConfig = {
      table: newId,
      display_name: title,
      headers: mockHeaders,
      duplicateOn: []
    };

    // Transform plain row objects into SutramRow with cell metadata
    const sutramRows: SutramRow[] = rows.map((r, rIdx) => {
      const cells: Record<string, any> = {};
      colKeys.forEach(k => {
        cells[k] = {
          raw_value: r[k] !== undefined ? r[k] : '',
          resolved_value: r[k] !== undefined ? r[k] : '',
          display_value: r[k] !== undefined ? String(r[k]) : '',
          status: 'valid'
        };
      });
      return {
        rowNum: rIdx + 1,
        hasError: false,
        errorCount: 0,
        isNew: true,
        isModified: true,
        cells
      };
    });

    const newTab: StudioSheetTab = {
      id: newId,
      title: `📷 ${title}`,
      icon: 'pi-camera',
      type: 'rough',
      isLoaded: true,
      recordCount: sutramRows.length
    };

    this.sheetWorkbooks[newId] = {
      rows: sutramRows,
      config: mockCfg,
      totalDbRecords: sutramRows.length,
      loadedDbRecordCount: sutramRows.length,
      allConfigColumns: allConfigCols,
      selectedColumnKeys: new Set(colKeys)
    };

    this.sheetTabs.push(newTab);
    this.switchSheet(newId);
    this.showVisionModal = false;
    this.cdr.markForCheck();
  }

  public onWorkbenchAddUiSutra(sutra: any): void {
    this.uiSutrasList.push(sutra);
    this.buildTargetColDropdownOptions();
    this.cdr.markForCheck();
  }

  public onWorkbenchCreateTrigger(def: any): void {
    const tbl = this.currentActiveTableName;
    if (!tbl || !def.trigger_name) return;
    let fieldMap = {};
    try {
      fieldMap = JSON.parse(def.field_map_str || '{}');
    } catch { }

    const payload = {
      trigger_name: def.trigger_name,
      label: def.trigger_name,
      source_table: tbl,
      event: def.event,
      actions: [
        {
          sort_order: 0,
          action_type: def.action_type || 'raw_sql',
          target_table: def.target_table || null,
          field_map: fieldMap,
          raw_sql: def.raw_sql ? def.raw_sql.trim() : null
        }
      ]
    };

    this.api.createTrigger(payload).subscribe({
      next: () => {
        this.toggleInSheetTool('db_triggers');
      },
      error: (err) => console.error('[SutramStudio] Create trigger error:', err)
    });
  }

  // ── Feature 2: Dedicated Users & Table Rights Modal ──────────────────────
  public openUsersSheet(): void {
    // If a legacy sys_user sheet tab exists, clean it up
    this.sheetTabs = this.sheetTabs.filter(t => t.tableName !== 'sys_user' && t.id !== 'sys_user');
    this.openUsersPermissionsModal();
  }

  // ── Feature 4: Native Reminders & Smart Watchdog Sheet ────────
  public get currentActiveAlert(): any {
    if (!this.activeAlerts || this.activeAlerts.length === 0) return null;
    if (this.currentAlertIndex >= this.activeAlerts.length) this.currentAlertIndex = 0;
    return this.activeAlerts[this.currentAlertIndex] || this.activeAlerts[0] || null;
  }

  public checkActiveReminders(autoOpenPopup: boolean = true): void {
    if (this.enableAuth && !this.isProjectAuthenticated) {
      return;
    }
    this.api.getActiveReminders().subscribe({
      next: (alerts: any[]) => {
        this.activeAlerts = Array.isArray(alerts) ? alerts : [];
        this.unreadReminderCount = this.activeAlerts.length;
        if (this.unreadReminderCount > 0 && autoOpenPopup && !this.showReminderPopup) {
          this.showReminderPopup = true;
          this.currentAlertIndex = 0;
        }
        this.cdr.markForCheck();
      },
      error: (err) => console.warn('[SutramStudio] Error fetching active reminders:', err)
    });
  }

  public isEvaluatingReminders: boolean = false;

  public triggerReminderEvaluation(): void {
    this.isEvaluatingReminders = true;
    this.cdr.markForCheck();
    this.api.evaluateReminders(true).subscribe({
      next: (res: any) => {
        this.isEvaluatingReminders = false;
        const triggered = res?.result?.triggered || [];
        this.checkActiveReminders(true);
        const count = res?.result?.total_rules ?? 0;
        alert(`सफल: ${count} अनुस्मारक नियमों की जाँच की गई। ${triggered.length} सक्रिय अलर्ट मिले हैं।`);
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isEvaluatingReminders = false;
        console.error('[SutramStudio] Reminder evaluation error:', err);
        alert('त्रुटि: अनुस्मारक नियमों की जाँच विफल रही: ' + (err?.error?.error || err.message));
        this.cdr.markForCheck();
      }
    });
  }

  // ── Reminders & Smart Watchdog Actions ─────────────────────────
  public showBellFlyout: boolean = false;
  public reminderResultsFilter: 'all' | 'critical' | 'warning' | 'info' = 'all';
  public reminderResultsSearch: string = '';

  public get isCurrentSheetReminderResults(): boolean {
    return this.activeSheetId === 'sheet_reminder_results';
  }

  public get reminderCriticalCount(): number {
    return this.activeAlerts.filter(a => (a.severity === 'critical' || a.is_permanent === 1)).length;
  }

  public get reminderWarningCount(): number {
    return this.activeAlerts.filter(a => a.severity === 'warning').length;
  }

  public get reminderInfoCount(): number {
    return this.activeAlerts.filter(a => a.severity === 'info').length;
  }

  public get reminderResultItems(): any[] {
    const list: any[] = [];
    if (!this.activeAlerts || !Array.isArray(this.activeAlerts)) return [];

    for (const alert of this.activeAlerts) {
      const sev = (alert.severity || (alert.is_permanent ? 'critical' : 'warning')).toLowerCase();
      const records = Array.isArray(alert.sampleRecords) && alert.sampleRecords.length > 0 ? alert.sampleRecords : [null];

      for (const rec of records) {
        let itemName = 'All Records';
        let detailMsg = alert.message || '';

        if (rec) {
          itemName = rec.prod_name || rec.item_name || rec.name || rec.title || rec.vehicle_no || (`Record #${rec._id}`);
          if (alert.target_column && rec[alert.target_column] !== undefined) {
            detailMsg = `${alert.message} (${alert.target_column}: ${rec[alert.target_column]})`;
          }
        }

        const item = {
          log_id: alert.log_id,
          rule_id: alert.rule_id,
          priority: sev,
          rule_name: alert.rule_name || 'Reminder Alert',
          item_name: itemName,
          details: detailMsg,
          action_table: alert.action_table || alert.target_table || null,
          triggered_at: alert.triggered_at,
          rawRecord: rec
        };

        if (this.reminderResultsFilter !== 'all' && item.priority !== this.reminderResultsFilter) {
          continue;
        }

        if (this.reminderResultsSearch && this.reminderResultsSearch.trim()) {
          const q = this.reminderResultsSearch.toLowerCase();
          const match = item.rule_name.toLowerCase().includes(q) ||
            item.item_name.toLowerCase().includes(q) ||
            item.details.toLowerCase().includes(q) ||
            (item.action_table && item.action_table.toLowerCase().includes(q));
          if (!match) continue;
        }

        list.push(item);
      }
    }

    return list;
  }

  public openReminderManagerModal(): void {
    this.showReminderDialog = true;
    this.showBellFlyout = false;
    this.loadReminderRules();
    this.cdr.markForCheck();
  }

  public openReminderResultsSheet(): void {
    const tabId = 'sheet_reminder_results';
    let foundTab = this.sheetTabs.find(t => t.id === tabId);
    if (foundTab) {
      this.switchSheet(tabId);
    } else {
      const newTab: StudioSheetTab = {
        id: tabId,
        title: 'Reminders',
        icon: 'pi-bell',
        type: 'reminder_inbox' as any,
        isLoaded: true,
        recordCount: this.activeAlerts.length
      };
      this.sheetTabs.push(newTab);
      this.switchSheet(tabId);
    }
    this.showBellFlyout = false;
    this.checkActiveReminders(false);
    this.cdr.markForCheck();
  }

  public toggleBellFlyout(): void {
    this.showBellFlyout = !this.showBellFlyout;
    if (this.showBellFlyout) {
      this.checkActiveReminders(false);
    }
    this.cdr.markForCheck();
  }

  public goToTableFromReminder(tableName: string, rawRecord?: any): void {
    if (!tableName) return;
    this.openTableInSheet(tableName);
    this.showBellFlyout = false;
  }

  public exportReminderResultsExcel(): void {
    const items = this.reminderResultItems;
    if (!items || items.length === 0) {
      alert('डाउनलोड करने के लिए कोई सक्रिय रिमाइंडर नहीं है (No active reminders to export)');
      return;
    }

    const exportData = items.map((item, idx) => ({
      '#': idx + 1,
      'Priority': item.priority.toUpperCase(),
      'Reminder Name': item.rule_name,
      'Affected Item / Record': item.item_name,
      'Alert Details': item.details,
      'Target Table': item.action_table || '',
      'Triggered Time': item.triggered_at ? new Date(item.triggered_at).toLocaleString() : ''
    }));

    const ws = XLSX.utils.json_to_sheet(exportData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Active Reminders');
    const filename = `Active_Reminders_${new Date().toISOString().slice(0, 10)}.xlsx`;
    XLSX.writeFile(wb, filename);
  }

  public openRemindersSheet(): void {
    this.openReminderResultsSheet();
  }

  public openIncomingRemindersSheet(): void {
    this.openReminderResultsSheet();
  }

  public openReminderHistorySheet(): void {
    this.openReminderResultsSheet();
  }

  public onViewAllReminders(): void {
    this.openReminderResultsSheet();
  }

  public onSnoozeAlert(alertItem: any, minutes: number = 15): void {
    if (!alertItem || !alertItem.log_id) return;
    this.isSnoozingAlert = true;
    this.api.snoozeReminder(alertItem.log_id, minutes).subscribe({
      next: () => {
        this.isSnoozingAlert = false;
        this.activeAlerts = this.activeAlerts.filter(a => a.log_id !== alertItem.log_id);
        this.unreadReminderCount = this.activeAlerts.length;
        if (this.currentAlertIndex >= this.activeAlerts.length) {
          this.currentAlertIndex = Math.max(0, this.activeAlerts.length - 1);
        }
        if (this.activeAlerts.length === 0) {
          this.showReminderPopup = false;
        }
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isSnoozingAlert = false;
        console.error('[SutramStudio] Snooze error:', err);
        alert('स्नूज़ विफल रहा: ' + (err?.error?.error || err.message));
        this.cdr.markForCheck();
      }
    });
  }

  public onDismissAlert(alertItem: any): void {
    if (!alertItem || !alertItem.log_id) return;
    this.isDismissingAlert = true;
    const user = this.currentUser?.username || 'admin';
    this.api.dismissReminder(alertItem.log_id, user, 'Dismissed from popup').subscribe({
      next: () => {
        this.isDismissingAlert = false;
        this.activeAlerts = this.activeAlerts.filter(a => a.log_id !== alertItem.log_id);
        this.unreadReminderCount = this.activeAlerts.length;
        if (this.currentAlertIndex >= this.activeAlerts.length) {
          this.currentAlertIndex = Math.max(0, this.activeAlerts.length - 1);
        }
        if (this.activeAlerts.length === 0) {
          this.showReminderPopup = false;
        }
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.isDismissingAlert = false;
        console.error('[SutramStudio] Dismiss error:', err);
        const errMsg = err?.error?.error || err.message || 'Dismiss failed';
        alert('हटाना विफल रहा (Dismiss failed): ' + errMsg);
        this.cdr.markForCheck();
      }
    });
  }

  public closeReminderPopup(): void {
    this.showReminderPopup = false;
    this.cdr.markForCheck();
  }

  public nextAlert(): void {
    if (this.currentAlertIndex < this.activeAlerts.length - 1) {
      this.currentAlertIndex++;
      this.cdr.markForCheck();
    }
  }

  public prevAlert(): void {
    if (this.currentAlertIndex > 0) {
      this.currentAlertIndex--;
      this.cdr.markForCheck();
    }
  }

  // ── Feature 3: Author Role Rights & Permissions ───────────────
  public loadCurrentUserRights(userId?: any): void {
    if (this.enableAuth && !this.isProjectAuthenticated) return;
    if (userId && this.isAdmin) {
      this.api.getUserRights(userId).subscribe({
        next: (rights: any[]) => {
          this.currentUserRightsMap.clear();
          if (Array.isArray(rights)) {
            rights.forEach(r => {
              this.currentUserRightsMap.set(r.table_name, {
                can_view: r.can_view !== 0 && r.can_view !== false,
                can_edit: r.can_edit !== 0 && r.can_edit !== false,
                can_delete: r.can_delete !== 0 && r.can_delete !== false,
                can_unmask: r.can_unmask !== 0 && r.can_unmask !== false
              });
            });
          }
          this.applyUserRightsToCurrentView();
          this.cdr.markForCheck();
        },
        error: (err) => console.warn('[SutramStudio] Error loading user rights:', err)
      });
      return;
    }

    this.api.getMe().subscribe({
      next: (res: any) => {
        const rights = res?.result?.rights || [];
        this.currentUserRightsMap.clear();
        if (Array.isArray(rights)) {
          rights.forEach((r: any) => {
            this.currentUserRightsMap.set(r.table_name, {
              can_view: r.can_view !== 0 && r.can_view !== false,
              can_edit: r.can_edit !== 0 && r.can_edit !== false,
              can_delete: r.can_delete !== 0 && r.can_delete !== false,
              can_unmask: r.can_unmask !== 0 && r.can_unmask !== false
            });
          });
        }
        this.applyUserRightsToCurrentView();
        this.cdr.markForCheck();
      },
      error: (err) => console.warn('[SutramStudio] Error loading session user rights:', err)
    });
  }

  public applyUserRightsToCurrentView(): void {
    const tbl = this.currentActiveTableName;
    if (!tbl || this.isCurrentSheetRough || this.isCurrentSheetReport) {
      this.isSheetReadOnly = false;
      this.currentSheetCanDelete = true;
      this.currentSheetCanImport = true;
      return;
    }

    const activeCfg = this.state.config();
    const tableMeta = this.tablesList?.find((t: any) => t.table === tbl) as any;
    const policySource = (activeCfg && activeCfg.table === tbl) ? activeCfg : tableMeta;

    const cfgReadOnly = Boolean(policySource?.readOnly || policySource?.canEdit === false);
    const cfgCanDelete = policySource ? (!policySource.readOnly && policySource.canDelete !== false) : true;
    const cfgCanImport = policySource ? (!policySource.readOnly && policySource.canImport !== false) : true;

    if (this.isAdmin) {
      this.isSheetReadOnly = cfgReadOnly;
      this.currentSheetCanDelete = cfgCanDelete;
      this.currentSheetCanImport = cfgCanImport;
      return;
    }

    const rights = this.currentUserRightsMap.get(tbl);
    if (rights) {
      this.isSheetReadOnly = cfgReadOnly || !rights.can_edit;
      this.currentSheetCanDelete = cfgCanDelete && !!rights.can_delete;
      this.currentSheetCanImport = cfgCanImport && !!rights.can_edit;
      if (!rights.can_view) {
        alert(`Access Restricted: You do not have permission to view table "${tbl}".`);
        this.switchSheet('rough_1');
      }
    } else {
      this.isSheetReadOnly = cfgReadOnly;
      this.currentSheetCanDelete = false;
      this.currentSheetCanImport = cfgCanImport;
    }
  }

  // ── Feature 5 & 6: Column Selection, Context Actions & Unmask Security
  public onGridHideColumn(colKey: string): void {
    if (!colKey) return;
    this.selectedColumnKeys.delete(colKey);
    this.cdr.markForCheck();
  }

  public onGridCycleFormat(event: { col: any; type: 'text' | 'number' }): void {
    if (!event || !event.col) return;
    const col = event.col;
    if (event.type === 'number') {
      const cur = col.display_format || '0';
      const order = ['0', '2', '4', 'currency'];
      const nextIdx = (order.indexOf(cur) + 1) % order.length;
      col.display_format = order[nextIdx];
    } else {
      const cur = col.display_format || 'DD/MM/YYYY';
      const order = ['DD/MM/YYYY', 'YYYY-MM-DD', 'DD-MMM-YYYY', 'MM/DD/YYYY'];
      const nextIdx = (order.indexOf(cur) + 1) % order.length;
      col.display_format = order[nextIdx];
    }
    this.saveTableConfig();
    this.cdr.markForCheck();
  }

  public onGridRequestUnmask(event: { col: any; colKey: string; rowIdx?: number; targetType?: 'column' | 'cell' }): void {
    const colKey = event?.colKey || event?.col?.col_name || event?.col?.name;
    const tbl = this.currentActiveTableName;
    if (!colKey || !tbl) return;

    const rights = this.currentUserRightsMap.get(tbl);
    const hasRight = this.isAdmin || (rights && rights.can_unmask);
    if (!hasRight) {
      alert('Access Restricted: You do not have "can_unmask" permission for this table.');
      return;
    }

    this.unmaskDialogState = {
      visible: true,
      tableName: tbl,
      columnName: colKey,
      targetType: event.targetType || 'column',
      rowIdx: event.rowIdx,
      isSubmitting: false,
      errorMessage: ''
    };
    this.cdr.markForCheck();
  }

  public onGridRequestUnmaskCell(event: { rowIdx: number; colKey: string; col: any }): void {
    if (!event) return;
    this.onGridRequestUnmask({
      col: event.col,
      colKey: event.colKey,
      rowIdx: event.rowIdx,
      targetType: 'cell'
    });
  }

  public onGridRequestMaskCell(event: { rowIdx: number; colKey: string }): void {
    if (!event || event.rowIdx === undefined || !event.colKey) return;
    const cellKey = `${event.rowIdx}_${event.colKey}`;
    this.unmaskedCellsSet.delete(cellKey);
    if (this.gridComponent) {
      this.gridComponent.unmaskedCellsSet.delete(cellKey);
    }
    this.cdr.markForCheck();
  }

  public onGridRequestMask(colKey: string): void {
    if (!colKey) return;
    this.unmaskedColumnsSet.delete(colKey);
    this.cdr.markForCheck();
  }

  public onVerifyUnmask(payload: { table: string; column: string; secret: string }): void {
    this.unmaskDialogState.isSubmitting = true;
    this.unmaskDialogState.errorMessage = '';

    this.api.verifyUnmask({
      table: payload.table,
      column: payload.column,
      secret: payload.secret,
      userId: this.currentUser?.username || (this.currentUser as any)?._id
    }).subscribe({
      next: (res: any) => {
        this.unmaskDialogState.isSubmitting = false;
        if (res?.success) {
          if (res.unmaskToken) {
            const slug = this.getResolvedProjectSlug();
            if (slug) {
              try {
                const rawUnmask = sessionStorage.getItem('sutram_project_unmask_tokens');
                const map = rawUnmask ? JSON.parse(rawUnmask) : {};
                const arr: string[] = Array.isArray(map[slug]) ? map[slug] : [];
                if (!arr.includes(res.unmaskToken)) {
                  arr.push(res.unmaskToken);
                  map[slug] = arr;
                  sessionStorage.setItem('sutram_project_unmask_tokens', JSON.stringify(map));
                }
              } catch { }
            }
          }
          if (this.unmaskDialogState.targetType === 'cell' && this.unmaskDialogState.rowIdx !== undefined) {
            const cellKey = `${this.unmaskDialogState.rowIdx}_${payload.column}`;
            this.unmaskedCellsSet.add(cellKey);
            if (this.gridComponent) {
              this.gridComponent.unmaskedCellsSet.add(cellKey);
            }
          } else {
            this.unmaskedColumnsSet.add(payload.column);
          }
          if (this.selectedTableName) {
            this.loadTableDataFromDb();
          }
          this.unmaskDialogState.visible = false;
          this.cdr.markForCheck();
        } else {
          this.unmaskDialogState.errorMessage = res?.error || 'Invalid password or security PIN.';
          this.cdr.markForCheck();
        }
      },
      error: (err: any) => {
        this.unmaskDialogState.isSubmitting = false;
        this.unmaskDialogState.errorMessage = err?.error?.error || 'Verification failed. Please check secret/PIN.';
        this.cdr.markForCheck();
      }
    });
  }

  // ── Home Ribbon Password Security Helpers ─────────────────────
  public get activeColDef(): any {
    const sel = this.state.selectedCell();
    const activeKey = sel ? sel.colKey : (this.visibleHeaders[0]?.key || this.visibleHeaders[0]?.name);
    if (!activeKey) return null;
    return this.visibleHeaders.find(c => (c.key || c.name) === activeKey) || null;
  }

  public get isPasswordColumnActive(): boolean {
    const col = this.activeColDef;
    if (!col) return false;
    const t = (col.type || col.field_type || col.col_type || '').toLowerCase();
    const k = (col.key || col.name || col.col_name || '').toLowerCase();
    return t === 'password' ||
      k === 'password' ||
      k.endsWith('_password') ||
      k.includes('password') ||
      k === 'pwd' ||
      k.endsWith('_pwd') ||
      k === 'pin' ||
      k.endsWith('_pin') ||
      k === 'secret' ||
      k === 'secret_hash';
  }

  public get isCurrentColumnUnmasked(): boolean {
    const col = this.activeColDef;
    const key = col ? (col.key || col.name) : null;
    return key ? this.unmaskedColumnsSet.has(key) : false;
  }

  public get isCurrentCellUnmasked(): boolean {
    if (this.isCurrentColumnUnmasked) return true;
    const sel = this.state.selectedCell();
    if (!sel) return false;
    const cellKey = `${sel.rowIdx}_${sel.colKey}`;
    return this.unmaskedCellsSet.has(cellKey) || (this.gridComponent ? this.gridComponent.isCellUnmasked(sel.rowIdx, sel.colKey) : false);
  }

  public toggleActiveColumnMask(): void {
    const col = this.activeColDef;
    const key = col ? (col.key || col.name) : null;
    if (!key) return;
    if (this.unmaskedColumnsSet.has(key)) {
      this.unmaskedColumnsSet.delete(key);
      this.cdr.markForCheck();
    } else {
      this.onGridRequestUnmask({ col, colKey: key, targetType: 'column' });
    }
  }

  public toggleActiveCellMask(): void {
    const sel = this.state.selectedCell();
    const col = this.activeColDef;
    const key = col ? (col.key || col.name) : (sel ? sel.colKey : null);
    if (!sel || !key) return;
    const cellKey = `${sel.rowIdx}_${key}`;
    if (this.isCurrentCellUnmasked && !this.isCurrentColumnUnmasked) {
      this.unmaskedCellsSet.delete(cellKey);
      if (this.gridComponent) {
        this.gridComponent.unmaskedCellsSet.delete(cellKey);
      }
      this.cdr.markForCheck();
    } else if (this.isCurrentColumnUnmasked) {
      this.unmaskedColumnsSet.delete(key);
      this.cdr.markForCheck();
    } else {
      this.onGridRequestUnmask({ col, colKey: key, rowIdx: sel.rowIdx, targetType: 'cell' });
    }
  }

  public onSetColumnSecurity(payload: { table: string; column: string; secret: string }): void {
    this.api.setColumnSecurity(payload).subscribe({
      next: () => {
        alert(`Security PIN set successfully for column "${payload.column}".`);
      },
      error: (err) => console.error('[SutramStudio] Set column security PIN error:', err)
    });
  }

}
