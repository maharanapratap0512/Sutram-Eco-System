/**
 * sutram-grid.component.ts
 * ─────────────────────────────────────────────────────────────
 * Interactive Spreadsheet Grid Component for Sutram Excel Studio.
 * Features:
 *  - Excel-grade single-click cell selection & Formula bar sync
 *  - Double-click, Enter, F2, or direct-typing inline cell editing
 *  - Smart FK Reference autocomplete with bilingual search & keyboard selection
 *  - Pixel-perfect right-click context menu (Row & Cell actions, Duplicate, Delete)
 *  - Eye-protect warm yellow for edited cells, light green for new rows
 *  - Inline "Solve All Mistakes" batch prompt modal
 * ─────────────────────────────────────────────────────────────
 */

import {
  Component,
  Input,
  Output,
  EventEmitter,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  OnChanges,
  SimpleChanges,
  ElementRef,
  AfterViewInit,
  OnDestroy,
  HostListener,
  ViewChild,
  ViewChildren,
  QueryList
} from '@angular/core';
import { Table, FrozenColumn } from 'primeng/table';
import { OverlayPanel } from 'primeng/overlaypanel';
import { SutramExcelStateService } from '../../services/sutram-excel-state.service';
import { SutramHeaderConfig, SutramRow, SutramCell } from '../../models/sutram-excel.model';
import { SutramClipboardService } from '../../services/sutram-clipboard.service';
import { SutramAuditService } from '../../services/sutram-audit.service';
import { SutramRefCacheService, SutramRefOption } from '../../services/sutram-ref-cache.service';
import { SutramExcelApiService } from '../../services/sutram-excel-api.service';
import { cleanString } from '../../utils/normalization.utils';

interface InlinePromptState {
  visible: boolean;
  rowIdx: number;
  colKey: string;
  originalBadValue: string;
  newSelectedValue: any;
  newSelectedDisplay: string;
  matchingCount: number;
  saveToDictionary: boolean;
}

export interface ContextMenuState {
  visible: boolean;
  type: 'row' | 'cell' | 'column';
  x: number;
  y: number;
  rowIdx: number;
  colKey: string | null;
  row: SutramRow | null;
  col?: any;
}

@Component({
  selector: 'sutram-grid',
  templateUrl: './sutram-grid.component.html',
  styleUrls: ['./sutram-grid.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class SutramGridComponent implements OnChanges, AfterViewInit, OnDestroy {
  @Input() headers: SutramHeaderConfig[] = [];
  @Input() rows: SutramRow[] = [];
  @Input() filterOnlyErrors: boolean = false;
  @Input() isReadOnly: boolean = false;
  @Input() enableDelete: boolean = true;
  @Input() isBold: boolean = false;
  @Input() textAlign: 'left' | 'center' | 'right' = 'left';
  @Input() booleanStyle: 'checkbox' | 'badge' = 'checkbox';
  @Input() unmaskedColumnsSet: Set<string> = new Set<string>();
  @Input() unmaskedCellsSet: Set<string> = new Set<string>();
  @Input() frozenColKeys: string[] = [];
  @Input() isHeaderFrozen: boolean = true;

  @ViewChild('pTable') pTable!: Table;
  @ViewChildren(FrozenColumn) frozenColumnDirectives!: QueryList<FrozenColumn>;

  @Output() cellChanged = new EventEmitter<{ rowIdx: number; colKey: string; value: any }>();
  @Output() solveAllTriggered = new EventEmitter<{
    colKey: string;
    badValue: string;
    resolvedDisplay: string;
    resolvedId?: any;
    saveToDict: boolean;
  }>();
  @Output() loadMore = new EventEmitter<void>();
  @Output() filterChanged = new EventEmitter<any>();
  @Output() sortChanged = new EventEmitter<any>();
  @Output() openConfig = new EventEmitter<MouseEvent>();
  @Output() columnSelected = new EventEmitter<string | null>();
  @Output() requestUnmask = new EventEmitter<{ col: any; colKey: string; rowIdx?: number; targetType?: 'column' | 'cell' }>();
  @Output() requestMask = new EventEmitter<string>();
  @Output() requestUnmaskCell = new EventEmitter<{ rowIdx: number; colKey: string; col: any }>();
  @Output() requestMaskCell = new EventEmitter<{ rowIdx: number; colKey: string }>();
  @Output() hideColumn = new EventEmitter<string>();
  @Output() cycleFormat = new EventEmitter<{ col: any; type: 'text' | 'number' }>();
  @Input() public referencingTables: Array<{
    table: string;
    display_name: string;
    fkCol: string;
    fkName: string;
    fkLabel: string;
    refCol: string;
    hasMultipleFks?: boolean;
  }> = [];

  @Output() columnFreezeChange = new EventEmitter<{ colKey: string; action: 'freeze' | 'unfreeze' | 'unfreeze_all' | 'freeze_to_here' }>();
  @Output() headerFreezeChange = new EventEmitter<boolean>();
  @Output() columnFormatSelected = new EventEmitter<{ col: any; colKey: string; format: string }>();
  @Output() openReferenceClone = new EventEmitter<{
    table: string;
    display_name: string;
    fkCol: string;
    fkName: string;
    sourcePkVal: any;
    sourceDisplay: string;
  }>();

  // ── Supporting Date & Number Format Definitions ──────────────
  public dateFormatOptions = [
    { label: 'DD/MM/YYYY (26/11/2026)', value: 'DD/MM/YYYY', preview: '26/11/2026' },
    { label: 'YYYY-MM-DD (2026-11-26)', value: 'YYYY-MM-DD', preview: '2026-11-26' },
    { label: 'DD-MMM-YYYY (26-Nov-2026)', value: 'DD-MMM-YYYY', preview: '26-Nov-2026' },
    { label: 'MM/DD/YYYY (11/26/2026)', value: 'MM/DD/YYYY', preview: '11/26/2026' },
    { label: 'डिफ़ॉल्ट दिनांक (Default Date)', value: '', preview: 'Raw Date' }
  ];

  public numberFormatOptions = [
    { label: '0 Decimals (पूर्णांक / 1,235)', value: '0', preview: '1,235' },
    { label: '2 Decimals (दशमलव / 1,234.50)', value: '2', preview: '1,234.50' },
    { label: '4 Decimals (विस्तृत / 1,234.5000)', value: '4', preview: '1,234.5000' },
    { label: 'मुद्रा प्रारूप (₹ Indian Rupee)', value: 'currency', preview: '₹ 1,234.50' },
    { label: 'डिफ़ॉल्ट संख्या (Default Number)', value: '', preview: 'Raw Number' }
  ];

  public activeSubmenu: 'format' | 'references' | null = null;
  public submenuFlipLeft: boolean = false;

  // ── Inline Cell Editing State ────────────────────────────────
  public editingCell: { rowIdx: number; colKey: string } | null = null;
  public editingValue: string = '';
  public originalEditingValue: string = '';
  public editingColDef: SutramHeaderConfig | null = null;

  // ── Smart FK Autocomplete Dropdown State ─────────────────────
  public dropdownOpen: boolean = false;
  public dropdownOptions: SutramRefOption[] = [];
  public highlightedIdx: number = -1;
  public dropdownPos = { top: 0, left: 0, minWidth: 270 };

  // ── Selection State (Row or Column) ──────────────────────────
  public selectedRowIdx: number | null = null;
  public selectedColumnKey: string | null = null;

  // ── Sleek Custom Context Menu State ──────────────────────────
  public contextMenuState: ContextMenuState = {
    visible: false,
    type: 'row',
    x: 0,
    y: 0,
    rowIdx: -1,
    colKey: null,
    row: null
  };

  // ── Column Filter Popover State ──────────────────────────────
  public activeFilterCol: SutramHeaderConfig | null = null;
  public filterChecklistSearch: string = '';
  public currentChecklistItems: Array<{ display: string; value: any; code?: string; count?: number }> = [];
  public selectedChecklistValues: Set<any> = new Set<any>();
  public isFilterLoading: boolean = false;
  private filterValuesCache: Map<string, { values: Array<{ display: string; value: any; count?: number }>; blankCount: number }> = new Map();

  // ── Inline Batch Mistake Prompt State ────────────────────────
  public promptState: InlinePromptState = {
    visible: false,
    rowIdx: -1,
    colKey: '',
    originalBadValue: '',
    newSelectedValue: null,
    newSelectedDisplay: '',
    matchingCount: 0,
    saveToDictionary: true
  };

  private scrollCleanups: Array<() => void> = [];
  private tbodyObserver?: MutationObserver;
  public frozenColLefts: number[] = [];
  private lastLoadMoreEmitTime = 0;
  private lastKnownScrollTop = 0;
  private isRestoringScroll = false;
  private isResetting = false;

  // High-Performance Memoized Visible Rows Cache (prevents virtual scroller blanking out on scroll)
  private _cachedVisibleRows: SutramRow[] = [];
  private _lastRowsRef: SutramRow[] | null = null;
  private _lastFilterErrors: boolean | null = null;
  private _lastColFiltersKey: string = '';
  private _lastSortKey: string = '';

  public trackByRowNum = (index: number, row: SutramRow): any => {
    return row.rowNum ?? (row as any)._id ?? (row as any).id ?? index;
  };

  public trackByColKey = (index: number, col: any): string => {
    return col?.key || col?.name || col?.col_name || String(index);
  };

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

  constructor(
    public state: SutramExcelStateService,
    private clipboard: SutramClipboardService,
    private audit: SutramAuditService,
    public refCache: SutramRefCacheService,
    private api: SutramExcelApiService,
    private el: ElementRef,
    public cdr: ChangeDetectorRef
  ) {}

  public ngOnChanges(changes: SimpleChanges): void {
    if (changes['headers'] && this.headers) {
      this.filterValuesCache.clear();
      const refTables = this.headers
        .filter(h => h.ref_table || h.type === 'ref')
        .map(h => h.ref_table!)
        .filter(Boolean);
      this.refCache.preloadTables(refTables);
      this.recalculateFrozenColumns();
      this.cdr.markForCheck();
    }

    if (changes['frozenColKeys'] || changes['isHeaderFrozen']) {
      this.recalculateFrozenColumns();
      this.cdr.markForCheck();
    }

    if (changes['rows']) {
      const prev = changes['rows'].previousValue as SutramRow[] | undefined;
      const curr = changes['rows'].currentValue as SutramRow[] | undefined;
      // When new chunks are appended, preserve scroll position so speedy scrolling doesn't jump to top
      if (prev && curr && curr.length > prev.length && this.lastKnownScrollTop > 40) {
        const savedScroll = this.lastKnownScrollTop;
        requestAnimationFrame(() => {
          const scrollerEl = this.el.nativeElement.querySelector('.p-scroller') as HTMLElement;
          if (scrollerEl && scrollerEl.scrollTop < savedScroll - 30) {
            this.isRestoringScroll = true;
            scrollerEl.scrollTop = savedScroll;
            setTimeout(() => { this.isRestoringScroll = false; }, 60);
          }
        });
      }
      this.recalculateFrozenColumns();
    }

    if (changes['rows'] || changes['headers']) {
      if (this.headers && this.headers.length > 0 && (!this.rows || this.rows.length === 0) && !this.state.isLoadingDb() && !this.hasActiveFilters) {
        setTimeout(() => {
          if ((!this.rows || this.rows.length === 0) && !this.state.isLoadingDb() && !this.hasActiveFilters) {
            this.state.addNewBlankRow();
          }
        }, 50);
      }
    }
  }

  public resetScroll(): void {
    this.isResetting = true;
    this.lastKnownScrollTop = 0;
    const scrollerEl = this.el.nativeElement.querySelector('.p-scroller') as HTMLElement;
    if (scrollerEl) {
      scrollerEl.scrollTop = 0;
    }
    setTimeout(() => {
      this.isResetting = false;
    }, 250);
  }

  public ngAfterViewInit(): void {
    this.setupInfiniteScroll();
    this.setupTbodyObserver();
    this.recalculateFrozenColumns();
  }

  public ngOnDestroy(): void {
    if (this.tbodyObserver) {
      this.tbodyObserver.disconnect();
    }
    this.scrollCleanups.forEach(fn => fn());
    this.scrollCleanups = [];
  }

  /**
   * Evaluates if any scrollable container is near the bottom and emits loadMore
   */
  private checkAndEmitLoadMore(scrollEl?: HTMLElement): void {
    const el = scrollEl
      || this.el.nativeElement.querySelector('.p-scroller')
      || this.el.nativeElement.querySelector('.p-scroller-viewport')
      || this.el.nativeElement.querySelector('.p-datatable-wrapper');

    if (!el) return;

    const scrollHeight = el.scrollHeight;
    const scrollTop = el.scrollTop;
    const clientHeight = el.clientHeight;

    // 800px prefetch threshold ensures smooth loading ahead of time during fast scrolling
    const threshold = 800;
    const isNearBottom = (scrollTop + clientHeight >= scrollHeight - threshold);

    if (isNearBottom) {
      const now = Date.now();
      if (now - this.lastLoadMoreEmitTime > 300) {
        this.lastLoadMoreEmitTime = now;
        this.loadMore.emit();
      }
    }
  }

  /**
   * Sets up multi-layer scroll detection for PrimeNG virtual scrolling and outer wrappers
   */
  private setupInfiniteScroll(): void {
    const root = this.el.nativeElement as HTMLElement;
    if (!root) return;

    // 1. Capture-phase scroll listener on host element (catches scroll on .p-scroller, .p-datatable-wrapper, etc.)
    const onScrollCapture = (e: Event) => {
      const target = e.target as HTMLElement;
      if (target && target.scrollHeight > target.clientHeight) {
        if (this.isRestoringScroll) return;
        this.lastKnownScrollTop = target.scrollTop;
        this.checkAndEmitLoadMore(target);
      } else {
        this.checkAndEmitLoadMore();
      }
    };
    root.addEventListener('scroll', onScrollCapture, { passive: true, capture: true });
    this.scrollCleanups.push(() => root.removeEventListener('scroll', onScrollCapture, true));

    // 2. Direct wheel listener: if user scrolls wheel downward when already near the bottom
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY > 0) {
        this.checkAndEmitLoadMore();
      }
    };
    root.addEventListener('wheel', onWheel, { passive: true });
    this.scrollCleanups.push(() => root.removeEventListener('wheel', onWheel));

    // 3. Arrow Down / Page Down keyboard navigation
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'End') {
        setTimeout(() => this.checkAndEmitLoadMore(), 50);
      }
    };
    root.addEventListener('keydown', onKeyDown, { passive: true });
    this.scrollCleanups.push(() => root.removeEventListener('keydown', onKeyDown));

    // 4. Also watch canvas if present
    const canvas = root.closest('.spreadsheet-canvas') as HTMLElement;
    if (canvas) {
      const onCanvasScroll = () => this.checkAndEmitLoadMore(canvas);
      canvas.addEventListener('scroll', onCanvasScroll, { passive: true });
      this.scrollCleanups.push(() => canvas.removeEventListener('scroll', onCanvasScroll));
    }
  }

  public get hasActiveFilters(): boolean {
    if (this.filterOnlyErrors) return true;
    const colFilters = this.state.columnFilters();
    return Object.values(colFilters).some(s => s && (s as Set<any>).size > 0);
  }

  public get visibleRows(): SutramRow[] {
    const currentRows = this.rows || [];
    const currentFilterErrors = this.filterOnlyErrors;
    const colFilters = this.state.columnFilters();
    const sort = this.state.activeSort();

    // Fast signature calculation for cache check
    const filterKeys = Object.keys(colFilters);
    let filterKey = '';
    if (this.state.filtersEnabled() && filterKeys.length > 0) {
      filterKey = filterKeys.map(k => `${k}:${Array.from(colFilters[k] || []).join(',')}`).join('|');
    }
    const sortKey = (this.state.sortingEnabled() && sort?.colKey) ? `${sort.colKey}_${sort.order}` : '';

    if (
      this._lastRowsRef === currentRows &&
      this._lastFilterErrors === currentFilterErrors &&
      this._lastColFiltersKey === filterKey &&
      this._lastSortKey === sortKey &&
      this._cachedVisibleRows.length > 0
    ) {
      return this._cachedVisibleRows;
    }

    this._lastRowsRef = currentRows;
    this._lastFilterErrors = currentFilterErrors;
    this._lastColFiltersKey = filterKey;
    this._lastSortKey = sortKey;

    let result = currentRows;

    if (currentFilterErrors) {
      result = result.filter(r => r.hasError);
    }

    if (this.state.filtersEnabled() && filterKeys.length > 0) {
      result = result.filter(r => {
        for (const colKey of filterKeys) {
          const allowed = colFilters[colKey];
          if (!allowed || allowed.size === 0) continue;

          const cell = r.cells[colKey];
          const rawVal = cell ? String(cell.value ?? '').trim() : '';
          const refId = cell?.refId !== undefined && cell?.refId !== null ? String(cell.refId) : null;

          if (rawVal === '') {
            if (!allowed.has('__BLANK__') && !allowed.has('')) return false;
          } else {
            const matchesVal = allowed.has(rawVal);
            const matchesId = refId !== null && allowed.has(refId);
            if (!matchesVal && !matchesId) return false;
          }
        }
        return true;
      });
    }

    if (this.state.sortingEnabled() && sort && sort.colKey) {
      const { colKey, order } = sort;
      const colDef = this.headers.find(h => h.name === colKey);
      const isNum = colDef?.type === 'number';

      result = [...result].sort((a, b) => {
        const valA = a.cells[colKey]?.value;
        const valB = b.cells[colKey]?.value;

        if (valA === valB) return 0;
        if (valA === undefined || valA === null || valA === '') return 1;
        if (valB === undefined || valB === null || valB === '') return -1;

        if (isNum) {
          const numA = Number(valA);
          const numB = Number(valB);
          if (!isNaN(numA) && !isNaN(numB)) {
            return order === 'ASC' ? numA - numB : numB - numA;
          }
        }

        const cmp = String(valA).localeCompare(String(valB), undefined, { sensitivity: 'base', numeric: true });
        return order === 'ASC' ? cmp : -cmp;
      });
    }

    this._cachedVisibleRows = result;
    return this._cachedVisibleRows;
  }

  // ── Cell Selection & Inline Editing ──────────────────────────

  public isCellEditing(rowIdx: number, colKey: string): boolean {
    return this.editingCell?.rowIdx === rowIdx && this.editingCell?.colKey === colKey;
  }

  public isFkColumn(col: SutramHeaderConfig | null | undefined): boolean {
    return !!col && (col.type === 'ref' || !!col.ref_table) && !!col.ref_table;
  }

  public isStaticListColumn(col: SutramHeaderConfig | null | undefined): boolean {
    if (!col) return false;
    if (col.options && Array.isArray(col.options) && col.options.length > 0) return true;
    if (col.enum_values && Array.isArray(col.enum_values) && col.enum_values.length > 0) return true;
    if (col.type === 'enum' || col.field_type === 'enum' || col.field_type === 'dropdown' || col.field_type === 'select') return true;

    // Universal Standard Static List Pattern Recognition (Zero Domain Hardcoding, standard database convention)
    const name = (col.name || col.col_name || '').toLowerCase().trim();
    return ['role', 'user_role', 'gender', 'sex', 'status', 'priority', 'payment_mode', 'pay_mode'].includes(name);
  }

  public isDropdownColumn(col: SutramHeaderConfig | null | undefined): boolean {
    if (!col) return false;
    return this.isFkColumn(col) || this.isStaticListColumn(col);
  }

  public getStaticOptionsForCol(col: SutramHeaderConfig): SutramRefOption[] {
    if (col.options && Array.isArray(col.options) && col.options.length > 0) {
      return col.options.map((opt: any) => {
        if (typeof opt === 'string') return { id: opt, value: opt, display: opt } as any;
        return {
          id: opt.value !== undefined ? opt.value : opt.id,
          value: opt.value !== undefined ? opt.value : opt.id,
          display: opt.label || opt.display || opt.value || opt.id
        } as any;
      });
    }
    if (col.enum_values && Array.isArray(col.enum_values) && col.enum_values.length > 0) {
      return col.enum_values.map((v: string) => ({ id: v, value: v, display: v } as any));
    }

    const name = (col.name || col.col_name || '').toLowerCase().trim();
    if (name === 'role' || name === 'user_role') {
      return [
        { id: 'admin', value: 'admin', display: '👑 admin (Administrator - पूर्ण नियंत्रण)', code: 'admin' } as any,
        { id: 'author', value: 'author', display: '👤 author (Data Entry - प्रविष्टि एवं संपादन)', code: 'author' } as any
      ];
    }
    if (name === 'gender' || name === 'sex') {
      return [
        { id: 'Male', value: 'Male', display: 'Male (पुरुष)', code: 'M' } as any,
        { id: 'Female', value: 'Female', display: 'Female (महिला)', code: 'F' } as any,
        { id: 'Other', value: 'Other', display: 'Other (अन्य)', code: 'O' } as any
      ];
    }
    if (name === 'status') {
      return [
        { id: 'active', value: 'active', display: '🟢 active (सक्रिय)', code: 'ACT' } as any,
        { id: 'inactive', value: 'inactive', display: '⚪ inactive (निष्क्रिय)', code: 'INACT' } as any,
        { id: 'pending', value: 'pending', display: '🟡 pending (लंबित)', code: 'PEND' } as any,
        { id: 'completed', value: 'completed', display: '🔵 completed (पूर्ण)', code: 'DONE' } as any,
        { id: 'cancelled', value: 'cancelled', display: '🔴 cancelled (रद्द)', code: 'CANC' } as any
      ];
    }
    if (name === 'priority') {
      return [
        { id: 'low', value: 'low', display: '⚪ Low (निम्न)' } as any,
        { id: 'medium', value: 'medium', display: '🟡 Medium (मध्यम)' } as any,
        { id: 'high', value: 'high', display: '🟠 High (उच्च)' } as any,
        { id: 'urgent', value: 'urgent', display: '🔴 Urgent (अति आवश्यक)' } as any
      ];
    }
    if (name === 'payment_mode' || name === 'pay_mode') {
      return [
        { id: 'cash', value: 'cash', display: '💵 Cash (नकद)' } as any,
        { id: 'upi', value: 'upi', display: '📱 UPI (ऑनलाइन)' } as any,
        { id: 'bank', value: 'bank', display: '🏦 Bank (बैंक ट्रांसफर)' } as any,
        { id: 'cheque', value: 'cheque', display: '📝 Cheque (चेक)' } as any
      ];
    }
    return [];
  }

  public isBooleanColumn(col: any): boolean {
    if (!col) return false;
    const t = (col.type || '').toLowerCase();
    if (t === 'boolean' || t === 'bool') return true;
    const colName = (col.col_name || col.name || col.key || '').toLowerCase();
    if (
      colName === 'active' ||
      colName === 'verify' ||
      colName.startsWith('is_') ||
      colName.startsWith('has_') ||
      colName.endsWith('_status') ||
      colName.endsWith('_flag')
    ) {
      return true;
    }
    return false;
  }

  public isCellTrue(val: any): boolean {
    if (
      val === true ||
      val === 1 ||
      val === '1' ||
      val === 'true' ||
      val === 'TRUE' ||
      val === 'yes' ||
      val === 'YES' ||
      val === 'सक्रिय'
    ) {
      return true;
    }
    return false;
  }

  public toggleBooleanCell(rowIdx: number, colKey: string, row: SutramRow, event?: MouseEvent): void {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    if (this.isReadOnly) return;
    const cell = row?.cells ? row.cells[colKey] : null;
    if (!cell) return;
    const currentBool = this.isCellTrue(cell.value);
    const newBool = !currentBool;
    const newVal = newBool ? 1 : 0;
    this.state.updateCellValue(rowIdx, colKey, newVal);
    this.cellChanged.emit({ rowIdx, colKey, value: newVal });
    this.cdr.markForCheck();
  }

  public getBooleanTrueLabel(): string {
    return 'Yes';
  }

  public getBooleanFalseLabel(): string {
    return 'No';
  }

  public onCellClick(rowIdx: number, colKey: string, event: MouseEvent): void {
    if (this.contextMenuState.visible) {
      this.closeContextMenu();
    }
    this.selectedRowIdx = null; // Clear full row selection when individual cell clicked
    // If clicking on another cell while editing, commit current edit first
    if (this.editingCell && (this.editingCell.rowIdx !== rowIdx || this.editingCell.colKey !== colKey)) {
      this.commitCellEdit();
    }
    this.state.setSelectedCell({ rowIdx, colKey });
    this.cdr.markForCheck();
  }

  public onRowHeaderClick(rowIdx: number, row: SutramRow, event: MouseEvent): void {
    if (this.contextMenuState.visible) {
      this.closeContextMenu();
    }
    if (this.editingCell) {
      this.commitCellEdit();
    }
    this.selectedRowIdx = rowIdx; // Select entire row
    const firstCol = this.headers[0]?.name || '';
    this.state.setSelectedCell({ rowIdx, colKey: firstCol });
    this.cdr.markForCheck();
  }

  public startCellEdit(
    rowIdx: number,
    colKey: string,
    row: SutramRow,
    event?: MouseEvent,
    initialChar?: string
  ): void {
    this.closeContextMenu();
    if (this.isReadOnly) return;
    if (this.editingCell && (this.editingCell.rowIdx !== rowIdx || this.editingCell.colKey !== colKey)) {
      this.commitCellEdit();
    }

    const colDef = this.headers.find(h => h.name === colKey || (h as any).key === colKey) || null;
    if (colDef && ((colDef as any).is_temp || (colDef as any).is_virtual || (colDef as any).readonly)) {
      return;
    }
    this.editingColDef = colDef;
    const curVal = row.cells[colKey]?.value;
    this.originalEditingValue = curVal !== undefined && curVal !== null ? String(curVal) : '';
    if (this.isDateColumn(colDef)) {
      this.editingValue = this.normalizeToIsoDate(curVal);
    } else {
      this.editingValue = initialChar !== undefined ? initialChar : this.originalEditingValue;
    }
    this.editingCell = { rowIdx, colKey };

    // Auto-focus input
    setTimeout(() => {
      const inputEl = this.el.nativeElement.querySelector('.raw-cell-editor') as HTMLInputElement;
      if (inputEl) {
        inputEl.focus();
        if (initialChar === undefined) {
          inputEl.select();
        }
      }
    }, 10);

    // If FK or Static List column, open autocomplete dropdown
    if (this.isDropdownColumn(colDef)) {
      let targetEl: HTMLElement | null = null;
      if (event?.target) {
        targetEl = (event.target as HTMLElement).closest('.cell-box') as HTMLElement;
      }
      if (!targetEl) {
        targetEl = this.el.nativeElement.querySelector('.cell-box.cell-active') as HTMLElement;
      }
      if (targetEl) {
        this.positionFkDropdown(targetEl.getBoundingClientRect());
      }
      this.updateDropdownOptions(colDef!, this.editingValue, row);
    } else {
      this.dropdownOpen = false;
    }

    this.cdr.markForCheck();
  }

  public openDatePickerFromSelectedCell(
    rowIdx: number,
    colKey: string,
    row: SutramRow,
    event: MouseEvent
  ): void {
    event.stopPropagation();
    event.preventDefault();
    this.startCellEdit(rowIdx, colKey, row, event);
    setTimeout(() => {
      const inputEl = this.el.nativeElement.querySelector('.raw-cell-editor.date-editor') as HTMLInputElement | null;
      if (inputEl) {
        inputEl.focus();
        try {
          if (typeof (inputEl as any).showPicker === 'function') {
            (inputEl as any).showPicker();
          } else {
            inputEl.click();
          }
        } catch {
          try { inputEl.click(); } catch {}
        }
      }
    }, 25);
  }

  public onEditorInput(val: string, col: SutramHeaderConfig, row: SutramRow): void {
    this.editingValue = val;
    if (this.isDropdownColumn(col)) {
      const targetEl = this.el.nativeElement.querySelector('.cell-box.cell-editing') as HTMLElement;
      if (targetEl) {
        this.positionFkDropdown(targetEl.getBoundingClientRect());
      }
      this.updateDropdownOptions(col, val, row);
    }
  }

  public positionFkDropdown(rect: DOMRect): void {
    let top = rect.bottom + 2;
    let left = rect.left;
    const minWidth = Math.max(rect.width, 270);

    if (top + 200 > window.innerHeight) {
      top = Math.max(10, rect.top - 200);
    }
    if (left + minWidth > window.innerWidth) {
      left = Math.max(10, window.innerWidth - minWidth - 12);
    }

    this.dropdownPos = { top, left, minWidth };
    this.dropdownOpen = true;
  }

  public updateFkOptions(col: SutramHeaderConfig, query: string, row?: SutramRow): void {
    if (!col.ref_table) return;
    const refCols = col.ref_select || (col.ref_data ? [col.ref_data] : []);
    if (refCols.length > 0) {
      this.refCache.registerTableConfig(col.ref_table, {
        ref_select: refCols,
        ref_data: col.ref_data
      });
    }
    let parentId: any = undefined;
    if (col.ref_table.toLowerCase() === 'subitem' && row) {
      const itemHeader = this.headers.find(h => h.ref_table === 'item' || h.name.includes('item'));
      if (itemHeader && row.cells[itemHeader.name]) {
        parentId = row.cells[itemHeader.name].refId || row.cells[itemHeader.name].value;
      }
    }

    this.dropdownOptions = this.refCache.searchOptions(col.ref_table, query, parentId, 50);
    this.highlightedIdx = this.dropdownOptions.length > 0 ? 0 : -1;
    this.dropdownOpen = true;
    this.cdr.markForCheck();
  }

  public updateDropdownOptions(col: SutramHeaderConfig, query: string, row?: SutramRow): void {
    if (this.isFkColumn(col)) {
      this.updateFkOptions(col, query, row);
      return;
    }

    const allOptions = this.getStaticOptionsForCol(col);
    const cleanQ = cleanString(query || '').toLowerCase().trim();

    if (!cleanQ) {
      this.dropdownOptions = allOptions;
    } else {
      this.dropdownOptions = allOptions.filter(opt =>
        cleanString(opt.display || '').toLowerCase().includes(cleanQ) ||
        cleanString((opt as any).value || '').toLowerCase().includes(cleanQ) ||
        (opt.code && cleanString(opt.code).toLowerCase().includes(cleanQ))
      );
    }
    this.highlightedIdx = this.dropdownOptions.length > 0 ? 0 : -1;
    this.dropdownOpen = true;
    this.cdr.markForCheck();
  }

  public selectDropdownOption(opt: SutramRefOption, event?: MouseEvent, moveToNextRow = true): void {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (!this.editingCell) return;

    const { rowIdx, colKey } = this.editingCell;
    const row = this.visibleRows[rowIdx];
    const col = this.editingColDef;

    const chosenVal = (opt as any).value !== undefined ? (opt as any).value : (opt.id !== undefined && !this.isFkColumn(col) ? opt.id : opt.display);
    this.editingValue = String(chosenVal);
    this.dropdownOpen = false;
    this.editingCell = null;

    if (row && col) {
      const cell = row.cells[colKey];
      if (cell) {
        if (cell.originalValue === undefined) {
          cell.originalValue = this.originalEditingValue;
        }

        const origStr = String(cell.originalValue ?? '').trim();
        const currentEditStr = String(this.originalEditingValue ?? '').trim();
        const changedFromCurrent = String(chosenVal) !== currentEditStr;
        const changedFromOriginal = String(chosenVal) !== origStr;

        if (!changedFromCurrent && !cell.isModified && !row.isNew) {
          if (moveToNextRow) {
            this.navigateCell(rowIdx + 1, colKey);
          }
          this.cdr.markForCheck();
          return;
        }

        cell.value = chosenVal;
        cell.refId = opt.id;
        cell.refDisplay = opt.display;
        cell.isValid = true;
        cell.errorMessage = undefined;

        if (changedFromOriginal) {
          cell.isModified = true;
        } else if (!row.isNew) {
          cell.isModified = false;
        }
        row.isModified = row.isNew || Object.values(row.cells).some((c: any) => c && c.isModified);
      }

      // Also synchronize the raw FK column if present
      if (col.col_name && col.col_name !== colKey && row.cells[col.col_name]) {
        row.cells[col.col_name].value = opt.id;
        row.cells[col.col_name].refId = opt.id;
        row.cells[col.col_name].isValid = true;
        row.cells[col.col_name].errorMessage = undefined;
        row.cells[col.col_name].isModified = cell ? cell.isModified : true;
      }

      this.audit.validateCell(cell, col, row, this.headers);
      this.audit.validateRow(row, this.headers);
      this.cellChanged.emit({ rowIdx, colKey, value: opt.display });
      this.state.updateCellValue(rowIdx, colKey, opt.display, opt.id);
      if (col.col_name && col.col_name !== colKey) {
        this.state.updateCellValue(rowIdx, col.col_name, opt.id, opt.id);
      }

      if (rowIdx === this.visibleRows.length - 1 && this.isRowPopulated(row)) {
        this.state.addNewBlankRow();
      }
    }

    if (moveToNextRow) {
      this.navigateCell(rowIdx + 1, colKey);
    }
    this.cdr.markForCheck();
  }

  public onCellEditorKeydown(event: KeyboardEvent, rowIdx: number, colKey: string, row: SutramRow): void {
    // Dropdown arrow navigation
    if (this.dropdownOpen && this.dropdownOptions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.highlightedIdx = Math.min(this.dropdownOptions.length - 1, this.highlightedIdx + 1);
        this.scrollHighlightedDropdownItem();
        this.cdr.markForCheck();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.highlightedIdx = Math.max(0, this.highlightedIdx - 1);
        this.scrollHighlightedDropdownItem();
        this.cdr.markForCheck();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (this.highlightedIdx >= 0 && this.dropdownOptions[this.highlightedIdx]) {
          this.selectDropdownOption(this.dropdownOptions[this.highlightedIdx], undefined, true);
        } else {
          this.commitCellEdit(true, false);
        }
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        if (this.highlightedIdx >= 0 && this.dropdownOptions[this.highlightedIdx]) {
          this.selectDropdownOption(this.dropdownOptions[this.highlightedIdx], undefined, false);
        } else {
          this.commitCellEdit(false, true);
        }
        return;
      }
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      this.commitCellEdit(true, false); // advance to next row
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      if (event.shiftKey) {
        this.commitCellEdit(false, false);
        this.navigateCell(rowIdx, this.getPrevColKey(colKey));
      } else {
        this.commitCellEdit(false, true); // advance to next column
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelCellEdit();
      return;
    }
  }

  public onCellEditorBlur(rowIdx: number, colKey: string, row: SutramRow): void {
    // Delay slightly to permit any mousedown on autocomplete dropdown to execute first
    setTimeout(() => {
      if (this.isCellEditing(rowIdx, colKey)) {
        this.commitCellEdit();
      }
    }, 150);
  }

  public commitCellEdit(moveToNextRow: boolean = false, moveToNextCol: boolean = false): void {
    if (!this.editingCell) return;
    const { rowIdx, colKey } = this.editingCell;
    const row = this.visibleRows[rowIdx];
    const col = this.headers.find(h => h.name === colKey || (h as any).key === colKey || h.col_name === colKey);
    const newVal = (this.editingValue ?? '').trim();

    this.editingCell = null;
    this.dropdownOpen = false;

    if (row && col) {
      const cell = row.cells[colKey];
      if (cell) {
        if (cell.originalValue === undefined) {
          cell.originalValue = this.originalEditingValue;
        }

        const origStr = String(cell.originalValue ?? '').trim();
        const currentEditStr = String(this.originalEditingValue ?? '').trim();
        const changedFromCurrent = newVal !== currentEditStr;
        const changedFromOriginal = newVal !== origStr;

        // If data hasn't changed at all during this edit session and cell was not already modified,
        // do not mark anything modified or dirty!
        if (!changedFromCurrent && !cell.isModified && !row.isNew) {
          if (moveToNextRow) {
            this.navigateCell(rowIdx + 1, colKey);
          } else if (moveToNextCol) {
            this.navigateCell(rowIdx, this.getNextColKey(colKey));
          }
          this.cdr.markForCheck();
          return;
        }

        cell.value = newVal;

        if (changedFromOriginal) {
          cell.isModified = true;
        } else if (!row.isNew) {
          cell.isModified = false;
        }

        // Foreign Key validation & auto-matching
        if (this.isFkColumn(col)) {
          let parentId: any = undefined;
          if (col.ref_table?.toLowerCase() === 'subitem' && this.headers) {
            const itemHeader = this.headers.find(h => (h.ref_table || '').toLowerCase() === 'item' || h.name.includes('item'));
            if (itemHeader && row.cells) {
              const itemCell = row.cells[itemHeader.name] || (itemHeader.col_name ? row.cells[itemHeader.col_name] : undefined);
              if (itemCell) {
                parentId = itemCell.refId || itemCell.value;
              }
            }
          }
          const match = this.refCache.findRefMatch(col.ref_table!, newVal, parentId);
          if (match.found) {
            cell.value = match.display;
            cell.refId = match.id;
            cell.refDisplay = match.display;
            cell.isValid = true;
            cell.errorMessage = undefined;
          } else if (newVal !== '') {
            cell.isValid = false;
            cell.errorMessage = `अमान्य ${col.name}: '${col.ref_table}' में नहीं मिला`;

            if (this.originalEditingValue && changedFromCurrent) {
              const sameCount = this.state.findSameMistakeRowIndices(colKey, this.originalEditingValue).length;
              if (sameCount > 1) {
                this.promptState = {
                  visible: true,
                  rowIdx,
                  colKey,
                  originalBadValue: this.originalEditingValue,
                  newSelectedValue: null,
                  newSelectedDisplay: newVal,
                  matchingCount: sameCount,
                  saveToDictionary: true
                };
              }
            }
          }
        } else if (this.isStaticListColumn(col)) {
          const opts = this.getStaticOptionsForCol(col);
          const cleanInput = cleanString(newVal || '').toLowerCase().trim();
          const match = opts.find(o =>
            cleanString((o as any).value || '').toLowerCase() === cleanInput ||
            cleanString(o.display || '').toLowerCase() === cleanInput ||
            (o.code && cleanString(o.code).toLowerCase() === cleanInput)
          );
          if (match) {
            const chosen = (match as any).value !== undefined ? (match as any).value : match.id;
            cell.value = chosen;
            cell.refDisplay = match.display;
            cell.isValid = true;
            cell.errorMessage = undefined;
          } else if (newVal !== '' && opts.length > 0) {
            cell.isValid = false;
            cell.errorMessage = `अमान्य विकल्प: '${newVal}' मान्य विकल्पों (${opts.map(o => (o as any).value || o.id).join(', ')}) में से नहीं है`;
          }
        } else {
          cell.refId = newVal;
        }

        if (col.col_name && col.col_name !== colKey && row.cells[col.col_name]) {
          row.cells[col.col_name].value = cell.value;
          row.cells[col.col_name].refId = cell.refId;
          row.cells[col.col_name].isModified = cell.isModified;
        }

        row.isModified = row.isNew || Object.values(row.cells).some((c: any) => c && c.isModified);

        this.audit.validateCell(cell, col, row, this.headers);
        this.audit.validateRow(row, this.headers);
        this.cellChanged.emit({ rowIdx, colKey, value: cell.value });
        this.state.updateCellValue(rowIdx, colKey, cell.value, cell.refId);
        if (col.col_name && col.col_name !== colKey) {
          this.state.updateCellValue(rowIdx, col.col_name, cell.value, cell.refId);
        }

        if (rowIdx === this.visibleRows.length - 1 && this.isRowPopulated(row)) {
          this.state.addNewBlankRow();
        }
      }
    }

    if (moveToNextRow) {
      this.navigateCell(rowIdx + 1, colKey);
    } else if (moveToNextCol) {
      this.navigateCell(rowIdx, this.getNextColKey(colKey));
    }
    this.cdr.markForCheck();
  }

  public cancelCellEdit(): void {
    this.editingCell = null;
    this.dropdownOpen = false;
    this.cdr.markForCheck();
  }

  private scrollHighlightedDropdownItem(): void {
    setTimeout(() => {
      const el = this.el.nativeElement.querySelector('.ref-dropdown-item.highlighted');
      if (el) {
        el.scrollIntoView({ block: 'nearest' });
      }
    }, 10);
  }

  public navigateCell(targetRowIdx: number, targetColKey: string): void {
    if (this.visibleRows.length === 0) return;
    const rowIdx = Math.max(0, Math.min(this.visibleRows.length - 1, targetRowIdx));
    const colExists = this.headers.some(h => h.name === targetColKey);
    const colKey = colExists ? targetColKey : (this.headers[0]?.name || '');
    this.state.setSelectedCell({ rowIdx, colKey });
    this.cdr.markForCheck();

    requestAnimationFrame(() => {
      const activeCellEl = this.el.nativeElement.querySelector('.cell-box.cell-active') as HTMLElement;
      if (activeCellEl) {
        activeCellEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    });
  }

  private getNextColKey(curColKey: string): string {
    const idx = this.headers.findIndex(h => h.name === curColKey);
    if (idx >= 0 && idx + 1 < this.headers.length) {
      return this.headers[idx + 1].name;
    }
    return curColKey;
  }

  private getPrevColKey(curColKey: string): string {
    const idx = this.headers.findIndex(h => h.name === curColKey);
    if (idx > 0) {
      return this.headers[idx - 1].name;
    }
    return curColKey;
  }

  // ── Keyboard Navigation Across Canvas ────────────────────────

  @HostListener('document:keydown', ['$event'])
  public onDocumentKeydown(event: KeyboardEvent): void {
    if (this.contextMenuState.visible) {
      if (event.key === 'Escape') {
        this.closeContextMenu();
        event.preventDefault();
      }
      return;
    }

    if (this.editingCell) {
      if (event.key === 'Escape') {
        this.cancelCellEdit();
        event.preventDefault();
      }
      return;
    }

    const sel = this.state.selectedCell();
    if (!sel) return;

    // Ignore if focus is in an input outside grid (e.g. formula bar or top search bar)
    const activeEl = document.activeElement;
    if (
      activeEl &&
      (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') &&
      !activeEl.classList.contains('raw-cell-editor')
    ) {
      return;
    }

    // ── Row-Level Keyboard Operations (When entire row is selected) ─
    if (this.selectedRowIdx !== null) {
      const curRowIdx = this.selectedRowIdx;
      const targetRow = this.visibleRows[curRowIdx];

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.selectedRowIdx = Math.min(this.visibleRows.length - 1, curRowIdx + 1);
        const firstCol = this.headers[0]?.name || '';
        this.state.setSelectedCell({ rowIdx: this.selectedRowIdx, colKey: firstCol });
        this.cdr.markForCheck();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.selectedRowIdx = Math.max(0, curRowIdx - 1);
        const firstCol = this.headers[0]?.name || '';
        this.state.setSelectedCell({ rowIdx: this.selectedRowIdx, colKey: firstCol });
        this.cdr.markForCheck();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.selectedRowIdx = null;
        this.cdr.markForCheck();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
        event.preventDefault();
        if (targetRow) {
          this.clipboard.copyRowsToClipboard([targetRow], this.headers);
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
        event.preventDefault();
        this.pasteRowData(curRowIdx);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        this.clearSelectedRow(curRowIdx);
        return;
      }
    }

    const { rowIdx, colKey } = sel;
    const row = this.visibleRows[rowIdx];

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.navigateCell(rowIdx + 1, colKey);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.navigateCell(rowIdx - 1, colKey);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      this.navigateCell(rowIdx, this.getNextColKey(colKey));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      this.navigateCell(rowIdx, this.getPrevColKey(colKey));
    } else if (event.key === ' ') {
      // Spacebar toggles boolean cell!
      const colDef = this.headers.find((c: any) => (c.key || c.name) === colKey);
      if (colDef && this.isBooleanColumn(colDef) && row) {
        event.preventDefault();
        this.toggleBooleanCell(rowIdx, colKey, row);
        return;
      }
    } else if (event.key === 'Enter' || event.key === 'F2') {
      event.preventDefault();
      if (row) this.startCellEdit(rowIdx, colKey, row);
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.isReadOnly) return;
      event.preventDefault();
      this.state.updateCellValue(rowIdx, colKey, '');
      this.cellChanged.emit({ rowIdx, colKey, value: '' });
      this.cdr.markForCheck();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
      if (row) {
        const val = row.cells[colKey]?.value ?? '';
        navigator.clipboard.writeText(String(val));
      }
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
      if (this.isReadOnly) return;
      navigator.clipboard.readText().then(text => {
        if (text !== undefined && text !== null) {
          const val = text.trim();
          this.state.updateCellValue(rowIdx, colKey, val);
          this.cellChanged.emit({ rowIdx, colKey, value: val });
          this.cdr.markForCheck();
        }
      });
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // Direct typing into selected cell starts edit immediately!
      if (row) {
        this.startCellEdit(rowIdx, colKey, row, undefined, event.key);
      }
    }
  }

  public async pasteRowData(rowIdx: number): Promise<void> {
    if (this.isReadOnly) return;
    const matrix = await this.clipboard.readClipboardMatrix();
    if (!matrix || matrix.length === 0) return;
    const targetRow = this.visibleRows[rowIdx];
    if (!targetRow) return;

    const rowValues = matrix[0];
    this.headers.forEach((h, colIndex) => {
      if (colIndex < rowValues.length) {
        const val = (rowValues[colIndex] ?? '').trim();
        this.state.updateCellValue(rowIdx, h.name, val);
        this.cellChanged.emit({ rowIdx, colKey: h.name, value: val });
      }
    });
    this.cdr.markForCheck();
  }

  public clearSelectedRow(rowIdx: number): void {
    if (this.isReadOnly) return;
    const targetRow = this.visibleRows[rowIdx];
    if (!targetRow) return;

    this.headers.forEach(h => {
      this.state.updateCellValue(rowIdx, h.name, '');
      this.cellChanged.emit({ rowIdx, colKey: h.name, value: '' });
    });
    this.cdr.markForCheck();
  }

  @HostListener('document:click', ['$event'])
  public onDocumentClick(event: MouseEvent): void {
    if (this.contextMenuState.visible) {
      const target = event.target as HTMLElement;
      if (!target.closest('.custom-context-menu')) {
        this.closeContextMenu();
      }
    }

    if (this.editingCell) {
      const target = event.target as HTMLElement;
      if (!target.closest('.raw-cell-editor') && !target.closest('.ref-dropdown-menu')) {
        this.commitCellEdit();
      }
    }
  }

  @HostListener('window:scroll')
  @HostListener('window:resize')
  public onWindowChange(): void {
    if (this.contextMenuState.visible) {
      this.closeContextMenu();
    }
    if (this.dropdownOpen) {
      const targetEl = this.el.nativeElement.querySelector('.cell-box.cell-editing') as HTMLElement;
      if (targetEl) {
        this.positionFkDropdown(targetEl.getBoundingClientRect());
      } else {
        this.dropdownOpen = false;
      }
      this.cdr.markForCheck();
    }
  }

  // ── Context Menu Actions (Row & Cell) ────────────────────────

  public openRowContextMenu(event: MouseEvent, row: SutramRow, rowIdx: number): void {
    event.preventDefault();
    event.stopPropagation();
    this.selectedRowIdx = rowIdx;
    const firstCol = this.headers[0]?.name || '';
    this.state.setSelectedCell({ rowIdx, colKey: firstCol });
    this.positionContextMenu(event, 'row', rowIdx, null, row);
  }

  public openCellContextMenu(event: MouseEvent, rowIdx: number, colKey: string, row: SutramRow, col?: any): void {
    event.preventDefault();
    event.stopPropagation();
    this.selectedRowIdx = null;
    this.state.setSelectedCell({ rowIdx, colKey });
    const colDef = col || this.headers.find(h => (h as any).key === colKey || h.name === colKey);
    this.positionContextMenu(event, 'cell', rowIdx, colKey, row, colDef);
  }

  private positionContextMenu(
    event: MouseEvent,
    type: 'row' | 'cell',
    rowIdx: number,
    colKey: string | null,
    row: SutramRow,
    col?: any
  ): void {
    const menuWidth = 220;
    const menuHeight = type === 'cell' ? 240 : 160;
    let x = event.clientX;
    let y = event.clientY;

    if (x + menuWidth > window.innerWidth) {
      x = Math.max(10, window.innerWidth - menuWidth - 10);
    }
    if (y + menuHeight > window.innerHeight) {
      y = Math.max(10, window.innerHeight - menuHeight - 10);
    }

    this.contextMenuState = {
      visible: true,
      type,
      x,
      y,
      rowIdx,
      colKey,
      row,
      col
    };
    this.cdr.markForCheck();
  }

  public closeContextMenu(): void {
    if (this.contextMenuState.visible) {
      this.contextMenuState.visible = false;
      this.activeSubmenu = null;
      this.cdr.markForCheck();
    }
  }

  public copyActiveCell(): void {
    const { row, colKey } = this.contextMenuState;
    this.closeContextMenu();
    if (row && colKey) {
      const val = row.cells[colKey]?.value ?? '';
      navigator.clipboard.writeText(String(val));
    }
  }

  public cutActiveCell(): void {
    const { rowIdx, colKey, row } = this.contextMenuState;
    this.closeContextMenu();
    if (this.isReadOnly) return;
    if (row && colKey && rowIdx >= 0) {
      const val = row.cells[colKey]?.value ?? '';
      navigator.clipboard.writeText(String(val));
      this.state.updateCellValue(rowIdx, colKey, '');
      this.cellChanged.emit({ rowIdx, colKey, value: '' });
      this.cdr.markForCheck();
    }
  }

  public pasteToActiveCell(): void {
    const { rowIdx, colKey } = this.contextMenuState;
    this.closeContextMenu();
    if (this.isReadOnly) return;
    if (colKey && rowIdx >= 0) {
      navigator.clipboard.readText().then(text => {
        if (text !== undefined && text !== null) {
          const val = text.trim();
          this.state.updateCellValue(rowIdx, colKey, val);
          this.cellChanged.emit({ rowIdx, colKey, value: val });
          this.cdr.markForCheck();
        }
      });
    }
  }

  public isRowHighlighted(row: any): boolean {
    if (!row) return false;
    return !!(
      row.isHighlighted ||
      row.hl === 1 ||
      row.hl === true ||
      row.cells?.['hl']?.value === 1 ||
      row.cells?.['hl']?.value === true ||
      row.cells?.['hl']?.value === '1' ||
      row._rawOriginal?.hl === 1 ||
      row._rawOriginal?.hl === true ||
      row._rawOriginal?.hl === '1'
    );
  }

  public getReminderSeverity(row: any): 'critical' | 'warning' | 'info' | null {
    if (!row) return null;
    const sev = (
      row.cells?.['severity']?.value ??
      row._rawOriginal?.severity ??
      row.severity ??
      ''
    ).toString().toLowerCase();

    const isPerm = (
      row.cells?.['is_permanent']?.value ??
      row._rawOriginal?.is_permanent ??
      row.is_permanent
    );

    if (sev === 'critical' || isPerm === 1 || isPerm === '1' || isPerm === true) {
      return 'critical';
    }
    if (sev === 'warning' || sev === 'warn') {
      return 'warning';
    }
    if (sev === 'info' || sev === 'low' || sev === 'normal') {
      return 'info';
    }

    const status = (
      row.cells?.['status']?.value ??
      row._rawOriginal?.status ??
      row.status ??
      ''
    ).toString().toLowerCase();
    if (status === 'active' || status === 'triggered') return 'critical';
    if (status === 'snoozed') return 'warning';

    return null;
  }

  public toggleRowHighlight(): void {
    const row = this.contextMenuState.row || (this.contextMenuState.rowIdx >= 0 ? this.rows[this.contextMenuState.rowIdx] : null);
    const rowIdx = this.contextMenuState.rowIdx;
    this.closeContextMenu();
    if (this.isReadOnly || !row) return;

    const currentlyHl = this.isRowHighlighted(row);
    const newHl = currentlyHl ? 0 : 1;
    row.isHighlighted = newHl === 1;
    row.hl = newHl;

    if (!row.cells) row.cells = {};
    if (row.cells['hl']) {
      row.cells['hl'].value = newHl;
      row.cells['hl'].isModified = true;
    } else {
      row.cells['hl'] = {
        value: newHl,
        isValid: true,
        isModified: true
      };
    }
    if (row._rawOriginal) {
      row._rawOriginal.hl = newHl;
    }
    row.isModified = true;

    this.state.updateCellValue(rowIdx, 'hl', newHl);
    this.cellChanged.emit({ rowIdx, colKey: 'hl', value: newHl });
    this.cdr.markForCheck();
  }

  public copySelectedRow(): void {
    const row =
      this.contextMenuState.row ||
      (this.contextMenuState.rowIdx >= 0 ? this.rows[this.contextMenuState.rowIdx] : null);
    this.closeContextMenu();
    if (row) {
      this.clipboard.copyRowsToClipboard([row], this.headers);
    }
  }

  public insertRowAbove(): void {
    const rowIdx = this.contextMenuState.rowIdx;
    this.closeContextMenu();
    if (rowIdx < 0) return;

    const newCells: Record<string, SutramCell> = {};
    this.headers.forEach(h => {
      newCells[h.name] = {
        value: '',
        isValid: !h.not_null,
        isModified: false,
        isNew: true
      };
    });

    const newRow: SutramRow = {
      rowNum: rowIdx + 1,
      cells: newCells,
      hasError: false,
      errorCount: 0,
      isNew: true
    };

    const current = [...this.rows];
    current.splice(rowIdx, 0, newRow);
    current.forEach((r, idx) => (r.rowNum = idx + 1));
    this.state.setRows(current);
    this.state.setSelectedCell({ rowIdx, colKey: this.headers[0]?.name || '' });
    this.cdr.markForCheck();
  }

  public insertRowBelow(): void {
    const rowIdx = this.contextMenuState.rowIdx;
    this.closeContextMenu();
    if (rowIdx < 0) return;

    const newCells: Record<string, SutramCell> = {};
    this.headers.forEach(h => {
      newCells[h.name] = {
        value: '',
        isValid: !h.not_null,
        isModified: false,
        isNew: true
      };
    });

    const newRow: SutramRow = {
      rowNum: rowIdx + 2,
      cells: newCells,
      hasError: false,
      errorCount: 0,
      isNew: true
    };

    const current = [...this.rows];
    current.splice(rowIdx + 1, 0, newRow);
    current.forEach((r, idx) => (r.rowNum = idx + 1));
    this.state.setRows(current);
    this.state.setSelectedCell({ rowIdx: rowIdx + 1, colKey: this.headers[0]?.name || '' });
    this.cdr.markForCheck();
  }

  public duplicateRow(): void {
    const rowIdx = this.contextMenuState.rowIdx;
    const srcRow = this.contextMenuState.row || this.rows[rowIdx];
    this.closeContextMenu();
    if (!srcRow || rowIdx < 0) return;

    const clonedCells: Record<string, SutramCell> = {};
    for (const h of this.headers) {
      const srcCell = srcRow.cells[h.name];
      clonedCells[h.name] = {
        value: srcCell?.value ?? '',
        isValid: true,
        isModified: false,
        isNew: true,
        refId: srcCell?.refId,
        refDisplay: srcCell?.refDisplay
      };
    }

    const clonedRow: SutramRow = {
      rowNum: rowIdx + 2,
      cells: clonedCells,
      hasError: false,
      errorCount: 0,
      isNew: true
    };

    const current = [...this.rows];
    current.splice(rowIdx + 1, 0, clonedRow);
    current.forEach((r, idx) => (r.rowNum = idx + 1));
    this.state.setRows(current);
    this.state.setSelectedCell({ rowIdx: rowIdx + 1, colKey: this.headers[0]?.name || '' });
    this.cdr.markForCheck();
  }

  public deleteSelectedRow(): void {
    this.deleteRow();
  }

  public deleteRow(): void {
    const rowIdx = this.contextMenuState.rowIdx;
    const targetRow = this.contextMenuState.row || this.rows[rowIdx];
    this.closeContextMenu();
    if (!targetRow || rowIdx < 0 || this.rows.length <= 1) return;

    this.state.trackDeletedRow(targetRow, rowIdx);
    const updated = this.rows.filter((_, idx) => idx !== rowIdx);
    updated.forEach((r, idx) => (r.rowNum = idx + 1));
    this.state.setRows(updated);
    const nextRowIdx = Math.min(rowIdx, updated.length - 1);
    this.state.setSelectedCell({ rowIdx: nextRowIdx, colKey: this.headers[0]?.name || '' });
    this.cdr.markForCheck();
  }

  // ── Column Filter Popover Methods ────────────────────────────

  public isColumnFiltered(colName: string): boolean {
    const filters = this.state.columnFilters();
    return !!filters[colName] && filters[colName].size > 0;
  }

  public openColumnFilter(event: MouseEvent, col: SutramHeaderConfig, op: any): void {
    event.stopPropagation();
    if (this.isPasswordColumn(col)) return; // Sorting and filtering not allowed on password columns
    this.activeFilterCol = col;
    this.filterChecklistSearch = '';
    this.selectedChecklistValues.clear();

    const isFk = col.type === 'ref' || !!col.ref_table;
    const activeTable = this.state.activeTable();
    const isDbTable = activeTable && activeTable !== 'rough' && !activeTable.startsWith('rough_') && activeTable !== 'blank';
    const cacheKey = isDbTable ? `${activeTable}_${col.name}` : null;

    const buildAndSetItems = (
      values: Array<{ display: string; value: any; code?: string; count?: number }>,
      blankCount: number
    ) => {
      const itemsList = [...values];
      if (col.type === 'number') {
        itemsList.sort((a, b) => (Number(a.value) || 0) - (Number(b.value) || 0));
      } else {
        itemsList.sort((a, b) => a.display.localeCompare(b.display, undefined, { numeric: true }));
      }

      if (blankCount > 0) {
        itemsList.push({
          display: '(रिक्त / Blanks)',
          value: '__BLANK__',
          count: blankCount
        });
      }

      this.currentChecklistItems = itemsList;

      const existing = this.state.columnFilters()[col.name];
      if (existing && existing.size > 0) {
        this.selectedChecklistValues = new Set(existing);
      } else {
        this.selectedChecklistValues = new Set(itemsList.map(i => i.value));
      }
      this.cdr.markForCheck();
    };

    // 1. Initial quick build from in-memory rows or FK refCache
    const itemsMap = new Map<any, { display: string; value: any; code?: string; count?: number }>();
    if (isFk && col.ref_table) {
      const refOptions = this.refCache.getOptions(col.ref_table);
      for (const opt of refOptions) {
        itemsMap.set(opt.display, {
          display: opt.display,
          value: opt.display,
          code: opt.code,
          count: 0
        });
      }
    }

    let localBlankCount = 0;
    for (const r of this.rows) {
      const cell = r.cells[col.name];
      const val = cell?.value !== undefined && cell?.value !== null ? String(cell.value).trim() : '';

      if (val === '') {
        localBlankCount++;
      } else {
        if (itemsMap.has(val)) {
          const item = itemsMap.get(val)!;
          item.count = (item.count || 0) + 1;
        } else {
          itemsMap.set(val, {
            display: val,
            value: val,
            count: 1
          });
        }
      }
    }

    // Set initial list so the popover opens instantaneously without lag
    buildAndSetItems(Array.from(itemsMap.values()), localBlankCount);
    op.toggle(event);

    // 2. If it is a database table, check cache or fetch complete distinct values directly from database!
    if (isDbTable && activeTable) {
      if (cacheKey && this.filterValuesCache.has(cacheKey)) {
        const cached = this.filterValuesCache.get(cacheKey)!;
        buildAndSetItems(cached.values, cached.blankCount);
      } else {
        this.isFilterLoading = true;
        this.api.getColumnFilterValues(activeTable, col.col_name || col.name).subscribe({
          next: (res) => {
            this.isFilterLoading = false;
            if (res && Array.isArray(res.values)) {
              let mappedValues = res.values;
              if (isFk && col.ref_table) {
                const refOptions = this.refCache.getOptions(col.ref_table);
                const countMap = new Map<string, number>();
                for (const rv of res.values) {
                  countMap.set(String(rv.value), rv.count || 0);
                }
                mappedValues = refOptions.map(opt => ({
                  display: opt.display,
                  value: opt.display,
                  code: opt.code,
                  count: countMap.get(String(opt.id)) || 0
                }));
              }
              const resultToCache = { values: mappedValues, blankCount: res.blankCount || 0 };
              if (cacheKey) {
                this.filterValuesCache.set(cacheKey, resultToCache);
              }
              // Only apply if this column is still open in filter
              if (this.activeFilterCol?.name === col.name) {
                buildAndSetItems(mappedValues, res.blankCount || 0);
              }
            }
          },
          error: (err) => {
            this.isFilterLoading = false;
            console.warn('[sutram-grid] Could not fetch distinct filter values from DB:', err);
          }
        });
      }
    }
  }

  public get filteredChecklistItems(): Array<{ display: string; value: any; code?: string; count?: number }> {
    if (!this.filterChecklistSearch) return this.currentChecklistItems;
    const q = cleanString(this.filterChecklistSearch);
    return this.currentChecklistItems.filter(i => {
      const d = cleanString(i.display);
      const c = i.code ? cleanString(i.code) : '';
      return d.includes(q) || c.includes(q);
    });
  }

  public isAllChecklistSelected(): boolean {
    if (this.currentChecklistItems.length === 0) return false;
    return this.selectedChecklistValues.size === this.currentChecklistItems.length;
  }

  public toggleSelectAllChecklist(event: any): void {
    const checked = event.target.checked;
    if (checked) {
      this.selectedChecklistValues = new Set(this.currentChecklistItems.map(i => i.value));
    } else {
      this.selectedChecklistValues.clear();
    }
  }

  public selectAllFilteredItems(): void {
    for (const item of this.filteredChecklistItems) {
      this.selectedChecklistValues.add(item.value);
    }
    this.cdr.markForCheck();
  }

  public clearAllFilteredItems(): void {
    for (const item of this.filteredChecklistItems) {
      this.selectedChecklistValues.delete(item.value);
    }
    this.cdr.markForCheck();
  }

  public toggleChecklistItem(value: any): void {
    if (this.selectedChecklistValues.has(value)) {
      this.selectedChecklistValues.delete(value);
    } else {
      this.selectedChecklistValues.add(value);
    }
  }

  public applyCurrentColFilter(op: any): void {
    if (!this.activeFilterCol) return;
    const colName = this.activeFilterCol.name;

    if (
      this.selectedChecklistValues.size === 0 ||
      this.selectedChecklistValues.size === this.currentChecklistItems.length
    ) {
      this.state.clearColumnFilter(colName);
    } else {
      this.state.setColumnFilter(colName, new Set(this.selectedChecklistValues));
    }

    this.filterChanged.emit(this.state.columnFilters());
    op.hide();
  }

  public clearCurrentColFilter(op: any): void {
    if (!this.activeFilterCol) return;
    this.state.clearColumnFilter(this.activeFilterCol.name);
    this.selectedChecklistValues = new Set(this.currentChecklistItems.map(i => i.value));
    this.filterChanged.emit(this.state.columnFilters());
    op.hide();
  }

  public onColumnHeaderClick(col: SutramHeaderConfig, event: MouseEvent): void {
    event.stopPropagation();
    const colKey = (col as any).key || col.name;
    if (this.selectedColumnKey === colKey) {
      this.selectedColumnKey = null;
    } else {
      this.selectedColumnKey = colKey;
      this.selectedRowIdx = null;
    }
    this.columnSelected.emit(this.selectedColumnKey);
    this.cdr.markForCheck();
  }

  public onSortIconClick(col: SutramHeaderConfig, event: MouseEvent): void {
    event.stopPropagation();
    if (!this.state.sortingEnabled() || !col?.name || this.isPasswordColumn(col)) return;

    const currentSort = this.state.activeSort();
    if (currentSort?.colKey === col.name) {
      if (currentSort.order === 'ASC') {
        this.state.setSort(col.name, 'DESC');
      } else {
        this.state.clearSort();
      }
    } else {
      this.state.setSort(col.name, 'ASC');
    }
    this.sortChanged.emit(this.state.activeSort());
  }

  public openColumnContextMenu(event: MouseEvent, col: any): void {
    event.preventDefault();
    event.stopPropagation();
    const colKey = col.key || col.name;
    this.selectedColumnKey = colKey;
    this.selectedRowIdx = null;
    this.columnSelected.emit(colKey);

    const menuWidth = 230;
    const menuHeight = 220;
    let x = event.clientX;
    let y = event.clientY;

    if (x + menuWidth > window.innerWidth) {
      x = Math.max(10, window.innerWidth - menuWidth - 10);
    }
    if (y + menuHeight > window.innerHeight) {
      y = Math.max(10, window.innerHeight - menuHeight - 10);
    }

    this.contextMenuState = {
      visible: true,
      type: 'column',
      x,
      y,
      rowIdx: -1,
      colKey,
      row: null,
      col
    };
    this.cdr.markForCheck();
  }

  public copySelectedColumn(): void {
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    this.closeContextMenu();
    if (!colKey) return;
    const colValues = this.rows.map(r => r.cells[colKey]?.value ?? '').join('\n');
    navigator.clipboard.writeText(colValues);
  }

  public cutSelectedColumn(): void {
    this.copySelectedColumn();
    if (this.isReadOnly) return;
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    if (!colKey) return;
    const colDef = this.headers.find(h => h.name === colKey || (h as any).key === colKey);
    if (colDef && ((colDef as any).readonly || (colDef as any).is_fk_subcol)) return;
    this.rows.forEach((r, idx) => {
      this.state.updateCellValue(idx, colKey, '', null);
    });
  }

  public async pasteToSelectedColumn(): Promise<void> {
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    this.closeContextMenu();
    if (this.isReadOnly || !colKey) return;
    const colDef = this.headers.find(h => h.name === colKey || (h as any).key === colKey);
    if (colDef && ((colDef as any).readonly || (colDef as any).is_fk_subcol)) return;

    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      const lines = text.split(/\r?\n/);
      lines.forEach((val, i) => {
        if (i < this.rows.length) {
          this.state.updateCellValue(i, colKey, val, val);
        }
      });
    } catch {}
  }

  public hideSelectedColumn(): void {
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    this.closeContextMenu();
    if (colKey) {
      this.hideColumn.emit(colKey);
    }
  }

  public toggleMaskSelectedColumn(): void {
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    const col = this.contextMenuState.col || (colKey ? this.headers.find(h => (h as any).key === colKey || h.name === colKey) : null);
    this.closeContextMenu();
    if (!colKey) return;

    if (this.unmaskedColumnsSet.has(colKey)) {
      this.unmaskedColumnsSet.delete(colKey);
      this.requestMask.emit(colKey);
    } else {
      this.requestUnmask.emit({ col, colKey, targetType: 'column' });
    }
    this.cdr.markForCheck();
  }

  public toggleMaskActiveCell(): void {
    const { rowIdx, colKey, col } = this.contextMenuState;
    this.closeContextMenu();
    if (rowIdx === undefined || rowIdx < 0 || !colKey) return;
    const cellKey = `${rowIdx}_${colKey}`;
    const colDef = col || this.headers.find(h => (h as any).key === colKey || h.name === colKey);

    if (this.unmaskedCellsSet.has(cellKey)) {
      this.unmaskedCellsSet.delete(cellKey);
      this.requestMaskCell.emit({ rowIdx, colKey });
    } else {
      this.requestUnmaskCell.emit({ rowIdx, colKey, col: colDef });
    }
    this.cdr.markForCheck();
  }

  public cycleColumnFormat(type: 'text' | 'number'): void {
    const col = this.contextMenuState.col;
    this.closeContextMenu();
    if (col) {
      this.cycleFormat.emit({ col, type });
    }
  }

  public isPasswordColumn(col: any): boolean {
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

  public isColumnUnmasked(colKey: string | null | undefined): boolean {
    if (!colKey) return false;
    return this.unmaskedColumnsSet.has(colKey);
  }

  public isCellUnmasked(rowIdx: number, colKey: string | null | undefined): boolean {
    if (!colKey) return false;
    if (this.isColumnUnmasked(colKey)) return true;
    return this.unmaskedCellsSet.has(`${rowIdx}_${colKey}`);
  }

  public isNumberColumn(col: any): boolean {
    if (!col) return false;
    const t = (col.type || col.field_type || col.col_type || '').toLowerCase();
    const k = (col.key || col.name || col.col_name || '').toLowerCase();
    return t === 'number' || t === 'integer' || t === 'float' || t === 'decimal' ||
           k === 'price' || k === 'amount' || k === 'total' || k === 'rate' || k === 'qty' || k === 'quantity';
  }

  // ── Column & Header Freeze Methods ────────────────────────────
  public isColumnFrozen(col: any, colIdx?: number): boolean {
    if (!col || !this.frozenColKeys || this.frozenColKeys.length === 0) return false;
    const k = col.key || col.name || col.col_name;
    return this.frozenColKeys.includes(k);
  }

  public isLastFrozenColumn(col: any, colIdx?: number): boolean {
    if (!this.isColumnFrozen(col, colIdx)) return false;
    let lastFrozenIdx = -1;
    for (let i = 0; i < this.headers.length; i++) {
      if (this.isColumnFrozen(this.headers[i], i)) {
        lastFrozenIdx = i;
      }
    }
    return colIdx === lastFrozenIdx;
  }

  public getFrozenLeftOffset(col: any, colIdx: number): number {
    if (this.frozenColLefts[colIdx] !== undefined) {
      return this.frozenColLefts[colIdx];
    }
    let left = 34; // Width of corner / row-number column
    for (let i = 0; i < colIdx; i++) {
      const prevCol = this.headers[i];
      if (this.isColumnFrozen(prevCol, i)) {
        left += prevCol.width || this.getColumnWidth(prevCol);
      }
    }
    return left;
  }

  public onColumnResize(event: any): void {
    if (event && event.element) {
      const thIndex = Array.from(event.element.parentElement?.children || []).indexOf(event.element);
      if (thIndex > 0 && this.headers[thIndex - 1]) {
        this.headers[thIndex - 1].width = event.element.offsetWidth;
      }
    }
    this.recalculateFrozenColumns();
  }

  private setupTbodyObserver(): void {
    if (this.tbodyObserver) {
      this.tbodyObserver.disconnect();
    }
    const tbody = this.el.nativeElement.querySelector('.p-datatable-tbody');
    if (tbody && typeof MutationObserver !== 'undefined') {
      this.tbodyObserver = new MutationObserver(() => {
        this.recalculateFrozenColumns();
      });
      this.tbodyObserver.observe(tbody, { childList: true });
    }
  }

  public recalculateFrozenColumns(): void {
    requestAnimationFrame(() => {
      if (!this.pTable) return;
      const tableEl = this.pTable.el?.nativeElement || this.el.nativeElement;
      if (!tableEl) return;

      const thead = tableEl.querySelector('.p-datatable-thead');
      const headerThs = thead ? (Array.from(thead.querySelectorAll('tr > th')) as HTMLElement[]) : [];
      const colStickyLeftMap = new Map<number, { left: number; isFrozen: boolean }>();

      this.frozenColLefts = [];
      let currentLeft = 0;
      headerThs.forEach((th, idx) => {
        // idx 0 is corner-th, idx 1+ are schema columns
        const isFrozen = idx === 0 || (idx > 0 && this.isColumnFrozen(this.headers[idx - 1], idx - 1));
        if (isFrozen) {
          th.style.position = 'sticky';
          th.style.left = `${currentLeft}px`;
          th.style.zIndex = idx === 0 ? '40' : '28';
          colStickyLeftMap.set(idx, { left: currentLeft, isFrozen: true });
          if (idx > 0) {
            this.frozenColLefts[idx - 1] = currentLeft;
          }
          currentLeft += th.offsetWidth;
        } else {
          th.style.position = '';
          th.style.left = '';
          th.style.zIndex = '';
          colStickyLeftMap.set(idx, { left: 0, isFrozen: false });
        }
      });

      const tbody = tableEl.querySelector('.p-datatable-tbody');
      if (tbody) {
        const bodyRows = tbody.querySelectorAll('tr');
        bodyRows.forEach((tr: Element) => {
          const tds = Array.from(tr.children) as HTMLElement[];
          tds.forEach((td, idx) => {
            const pos = colStickyLeftMap.get(idx);
            if (pos && pos.isFrozen) {
              td.style.position = 'sticky';
              td.style.left = `${pos.left}px`;
              td.style.zIndex = idx === 0 ? '30' : '15';
            } else {
              td.style.position = '';
              td.style.left = '';
              td.style.zIndex = '';
            }
          });
        });
      }

      if (this.frozenColumnDirectives && this.frozenColumnDirectives.length > 0) {
        this.frozenColumnDirectives.forEach(fc => {
          if (fc.frozen) {
            fc.updateStickyPosition();
          } else {
            const el = (fc as any).el?.nativeElement as HTMLElement | undefined;
            if (el) {
              el.style.left = '';
              el.style.position = '';
            }
          }
        });
      }

      this.cdr.markForCheck();
    });
  }

  public onFreezeColumnClick(): void {
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    this.closeContextMenu();
    if (!colKey) return;
    this.columnFreezeChange.emit({ colKey, action: 'freeze' });
  }

  public onUnfreezeColumnClick(): void {
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    this.closeContextMenu();
    if (!colKey) return;
    this.columnFreezeChange.emit({ colKey, action: 'unfreeze' });
  }

  public onUnfreezeAllColumnsClick(): void {
    this.closeContextMenu();
    this.columnFreezeChange.emit({ colKey: '', action: 'unfreeze_all' });
  }

  public onFreezeToHereClick(): void {
    const colKey = this.contextMenuState.colKey || this.selectedColumnKey;
    this.closeContextMenu();
    if (!colKey) return;
    this.columnFreezeChange.emit({ colKey, action: 'freeze_to_here' });
  }

  public toggleHeaderFreeze(): void {
    this.isHeaderFrozen = !this.isHeaderFrozen;
    this.headerFreezeChange.emit(this.isHeaderFrozen);
    this.closeContextMenu();
    this.cdr.markForCheck();
  }

  // ── Submenu, References & Format Selection Methods ────────────
  public openSubmenu(name: 'format' | 'references', event?: MouseEvent): void {
    this.activeSubmenu = name;
    if (event) {
      this.submenuFlipLeft = (event.clientX + 480 > window.innerWidth);
    }
    this.cdr.markForCheck();
  }

  public closeSubmenu(): void {
    this.activeSubmenu = null;
    this.cdr.markForCheck();
  }

  public getRowPkValue(row: SutramRow | null | undefined, refCol: string = '_id'): any {
    if (!row) return null;
    const raw = (row as any)._rawOriginal;
    if (raw) {
      if (raw[refCol] !== undefined && raw[refCol] !== null && raw[refCol] !== '') return raw[refCol];
      if (raw._id !== undefined && raw._id !== null && raw._id !== '') return raw._id;
      if (raw.id !== undefined && raw.id !== null && raw.id !== '') return raw.id;
    }
    const cellVal = row.cells?.[refCol]?.value ?? row.cells?.['_id']?.value ?? row.cells?.['id']?.value;
    return cellVal !== undefined && cellVal !== null && String(cellVal).trim() !== '' ? cellVal : null;
  }

  public hasSavedRowPk(row: SutramRow | null | undefined): boolean {
    if (!row || row.isNew) return false;
    return this.getRowPkValue(row) !== null;
  }

  public getRowDisplayLabel(row: SutramRow | null | undefined): string {
    if (!row) return '';
    const activeTbl = this.state.activeTable();
    const raw = (row as any)._rawOriginal;
    if (activeTbl && raw) {
      const formatted = this.refCache.formatOption(activeTbl, raw);
      if (formatted && formatted.display) return formatted.display;
    }
    for (const h of (this.headers || [])) {
      const key = (h as any).key || h.name;
      if (!key || key === '_id' || key === 'id' || h.type === 'password') continue;
      const val = String(row.cells?.[key]?.value ?? '').trim();
      if (val) return val;
    }
    return '';
  }

  public onSelectReferenceTarget(
    ref: { table: string; display_name: string; fkCol: string; fkName: string; refCol: string },
    event: MouseEvent
  ): void {
    event.stopPropagation();
    const row = this.contextMenuState.row || (this.contextMenuState.rowIdx >= 0 ? this.rows[this.contextMenuState.rowIdx] : null);
    this.closeContextMenu();
    if (!row) return;

    const pkVal = this.getRowPkValue(row, ref.refCol || '_id');
    if (pkVal === null || pkVal === undefined || String(pkVal).trim() === '') return;

    const displayLabel = this.getRowDisplayLabel(row) || String(pkVal);
    this.openReferenceClone.emit({
      table: ref.table,
      display_name: ref.display_name,
      fkCol: ref.fkCol,
      fkName: ref.fkName,
      sourcePkVal: pkVal,
      sourceDisplay: displayLabel
    });
  }

  public selectColumnFormat(col: any, formatValue: string, event: MouseEvent): void {
    event.stopPropagation();
    this.closeContextMenu();
    const colKey = col?.key || col?.name || col?.col_name || this.contextMenuState.colKey;
    if (!colKey) return;
    if (col) {
      col.display_format = formatValue;
    }
    this.columnFormatSelected.emit({ col, colKey, format: formatValue });
    this.cdr.markForCheck();
  }

  public setTextAlignForColumn(align: 'left' | 'center' | 'right', event: MouseEvent): void {
    event.stopPropagation();
    this.closeContextMenu();
    this.textAlign = align;
    this.cdr.markForCheck();
  }

  public onHeaderClick(col: SutramHeaderConfig): void {
    // Kept for backward compatibility if called
    this.onSortIconClick(col, new MouseEvent('click'));
  }

  // ── Batch Fix Prompt Methods ─────────────────────────────────

  public confirmSolveAll(): void {
    this.solveAllTriggered.emit({
      colKey: this.promptState.colKey,
      badValue: this.promptState.originalBadValue || '',
      resolvedDisplay: this.promptState.newSelectedDisplay || '',
      resolvedId: this.promptState.newSelectedValue,
      saveToDict: this.promptState.saveToDictionary
    });
    this.promptState.visible = false;
  }

  public applySingleCellOnly(): void {
    this.state.updateCellValue(
      this.promptState.rowIdx,
      this.promptState.colKey,
      this.promptState.newSelectedDisplay,
      this.promptState.newSelectedValue
    );
    this.promptState.visible = false;
  }

  public dismissPrompt(): void {
    this.promptState.visible = false;
  }

  // ── Column Geometry & Headers ────────────────────────────────

  public getColLetter(idx: number): string {
    let letter = '';
    let temp = idx;
    while (temp >= 0) {
      letter = String.fromCharCode((temp % 26) + 65) + letter;
      temp = Math.floor(temp / 26) - 1;
    }
    return letter;
  }

  public getColumnWidth(col: SutramHeaderConfig | any): number {
    if (col.width) return col.width;
    const name = (col.short_name || col.name || col.col_name || '').toLowerCase();
    const key = (col.key || '').toLowerCase();
    if (name === '_id' || name === 'id' || col.is_fk_raw || key.endsWith('_id')) return 75;
    if (name === 'active') return 80;
    if (name === 'sort_order' || name === 'order' || name === 'roll_no') return 90;
    if (name === 'gender' || name.includes('code')) return 95;
    if (name.includes('date') || name.includes('time')) return 120;
    if (col.is_fk_main || col.ref_table || col.type === 'ref') {
      return Math.max(160, Math.min(260, (col.short_name || col.name || '').length * 11 + 55));
    }
    return Math.max(130, Math.min(220, (col.short_name || col.name || '').length * 10 + 35));
  }

  // ── Date & Cell Formatting Helpers ───────────────────────────

  public isDateColumn(col: any): boolean {
    if (!col) return false;
    const t = (col.type || col.col_type || col.sql_type || '').toLowerCase();
    const key = (col.key || col.name || col.col_name || '').toLowerCase();
    return t === 'date' || t === 'datetime' || key.endsWith('_date') || key === 'date';
  }

  public normalizeToIsoDate(val: any): string {
    if (!val) return '';
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
    const dmy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (dmy) {
      const [, d, m, y] = dmy;
      return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
    return str;
  }

  public formatCellValue(col: any, value: any): string {
    if (value === null || value === undefined || value === '') return '';
    if (this.isDateColumn(col)) {
      const fmt = col?.display_format || col?.format || 'DD/MM/YYYY';
      return this.formatDateValue(value, fmt);
    }
    if (col?.display_format && !isNaN(Number(value))) {
      const fmt = col.display_format;
      const num = Number(value);
      if (fmt === '0') return num.toLocaleString('en-IN', { maximumFractionDigits: 0, minimumFractionDigits: 0 });
      if (fmt === '2') return num.toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
      if (fmt === '4') return num.toLocaleString('en-IN', { maximumFractionDigits: 4, minimumFractionDigits: 4 });
      if (fmt === 'currency') return '₹ ' + num.toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
    }
    return String(value);
  }

  public formatDateValue(val: any, fmt: string): string {
    if (!val) return '';
    const str = String(val).trim();
    const parts = str.split('T')[0].split('-');
    if (parts.length === 3 && parts[0].length === 4) {
      const [y, m, d] = parts;
      if (fmt === 'DD/MM/YYYY') return `${d.padStart(2, '0')}/${m.padStart(2, '0')}/${y}`;
      if (fmt === 'DD-MMM-YYYY') {
        const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const mIdx = parseInt(m, 10) - 1;
        return `${d.padStart(2, '0')}-${months[mIdx] || m}-${y}`;
      }
      if (fmt === 'MM/DD/YYYY') return `${m.padStart(2, '0')}/${d.padStart(2, '0')}/${y}`;
      return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
    return str;
  }
}
