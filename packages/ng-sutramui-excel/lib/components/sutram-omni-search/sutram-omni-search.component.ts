/**
 * sutram-omni-search.component.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * UNIVERSAL SPOTLIGHT OMNI-SEARCH COMPONENT (Ctrl+K / Cmd+K)
 * ─────────────────────────────────────────────────────────────────────────────
 * Provides a universal, high-performance spotlight search modal across the
 * active Sutram database project.
 *
 * Supported OmniQuery Syntax Features:
 * 1. Column Scoping:      `@col_name search_term` or `@c1,c2 val1, val2`
 * 2. Exact Phrase Match:  `"New Delhi"` or `"Pending Approval"`
 * 3. Range Filtering:     `1000..5000` or `@salary 20000..80000`
 * 4. Comparison Bounds:   `>100`, `<=500`, `<10`
 * 5. Value Negation:      `!cancelled`, `!cash`
 * 6. Multi-Value Terms:   `mumbai, delhi, bangalore`
 * 7. Global Fallback:     Any bare words search across all string/numeric cols.
 *
 * Real-Time Autocomplete:
 * - Typing `@` automatically surfaces an interactive column suggestions panel
 *   across all project tables with table badges, column labels, and data types.
 *
 * Architectural Parity (Rule 1 & 12):
 * - 100% database agnostic: zero hardcoded table/column names.
 * - Discovers tables and descriptor columns dynamically from live introspection.
 * - Emits `(selectResult)` when user picks a row to navigate to that table & cell.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  Component,
  Input,
  Output,
  EventEmitter,
  OnInit,
  OnDestroy,
  ElementRef,
  ViewChild,
  ChangeDetectionStrategy,
  ChangeDetectorRef
} from '@angular/core';
import { of, Subject, Subscription } from 'rxjs';
import { debounceTime, distinctUntilChanged, switchMap, catchError } from 'rxjs/operators';
import { SutramExcelApiService } from '../../services/sutram-excel-api.service';

export interface OmniSearchResultItem {
  table: string;
  display_name: string;
  row: any;
  matched_columns: string[];
  pk_col?: string;
  pk_val?: any;
}

export interface OmniSearchTableGroup {
  table: string;
  display_name: string;
  count: number;
  items: OmniSearchResultItem[];
}

export interface ColumnSuggestion {
  column: string;
  label: string;
  table: string;
  table_label: string;
  type: string;
}

@Component({
  selector: 'sutram-omni-search',
  templateUrl: './sutram-omni-search.component.html',
  styleUrls: ['./sutram-omni-search.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.dark-mode]': 'isDarkMode'
  }
})
export class SutramOmniSearchComponent implements OnInit, OnDestroy {
  @Input() visible: boolean = false;
  @Input() isDarkMode: boolean = false;
  @Input() availableTables: Array<{ table: string; display_name: string }> = [];

  @Output() visibleChange = new EventEmitter<boolean>();
  @Output() selectResult = new EventEmitter<{ table: string; row: any; pk_val?: any; query?: string }>();

  @ViewChild('searchInput') searchInputElement?: ElementRef<HTMLInputElement>;

  // User input & query state
  public searchRawQuery: string = '';
  public isSearching: boolean = false;
  public totalMatches: number = 0;
  public groupedResults: OmniSearchTableGroup[] = [];
  public flattenedResults: OmniSearchResultItem[] = [];
  public selectedIndex: number = -1;
  public searchExecutionMs: number = 0;
  public filterScopeTable: string = ''; // Optional single-table scope filter
  public selectedTableFilter: string = 'ALL'; // Active table badge filter

  // Live @ Column Suggestions State
  public searchableColumns: ColumnSuggestion[] = [];
  public isLoadingColumns: boolean = false;
  public showSuggestions: boolean = false;
  public filteredSuggestions: ColumnSuggestion[] = [];
  public selectedSuggestionIndex: number = 0;
  private currentAtPrefix: string = '';

  // Debounced search subject
  private searchSubject = new Subject<string>();
  private searchSubscription?: Subscription;

  // Helpful syntax chips for user convenience
  public readonly syntaxHelpers = [
    { label: '@col value', hint: 'Scope by column: type @ to see all columns', insert: '@' },
    { label: '"phrase"', hint: 'Exact match: "cash in hand"', insert: '""' },
    { label: 'min..max', hint: 'Numeric range: 500..2000', insert: '..' },
    { label: '>value', hint: 'Greater than: >1000', insert: '>' },
    { label: '!value', hint: 'Exclude negation: !void', insert: '!' }
  ];

  constructor(
    private apiService: SutramExcelApiService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    // Pipeline: Debounce keystrokes by 250ms and dispatch to backend SearchManager
    this.searchSubscription = this.searchSubject.pipe(
      debounceTime(250),
      distinctUntilChanged(),
      switchMap(query => {
        const trimmed = (query || '').trim();
        if (!trimmed) {
          this.isSearching = false;
          this.groupedResults = [];
          this.flattenedResults = [];
          this.totalMatches = 0;
          this.selectedIndex = -1;
          this.cdr.markForCheck();
          return of(null);
        }

        this.isSearching = true;
        this.cdr.markForCheck();

        const tables = this.filterScopeTable ? [this.filterScopeTable] : [];
        return this.apiService.omniSearch(trimmed, { limit: 40, tables }).pipe(
          catchError((err: any) => {
            console.error('[OmniSearch] Backend search error:', err);
            return of({ success: false, error: err?.message || 'Search request failed', result: [] });
          })
        );
      })
    ).subscribe({
      next: (res: any) => {
        this.isSearching = false;
        // Resilient handling of { success: true, result: ... } or direct object
        const data = res?.result !== undefined ? res.result : (res?.results !== undefined ? res : null);
        if (data) {
          this.processSearchResults(data);
        } else {
          this.groupedResults = [];
          this.flattenedResults = [];
          this.totalMatches = 0;
          this.selectedIndex = -1;
        }
        this.cdr.markForCheck();
      },
      error: (err: any) => {
        console.error('[OmniSearch] Stream subscription error:', err);
        this.isSearching = false;
        this.groupedResults = [];
        this.flattenedResults = [];
        this.totalMatches = 0;
        this.cdr.markForCheck();
      }
    });
  }

  ngOnDestroy(): void {
    if (this.searchSubscription) {
      this.searchSubscription.unsubscribe();
    }
  }

  /**
   * Called when modal visibility changes (e.g. opened via Ctrl+K)
   */
  public onDialogShow(): void {
    this.loadSearchableColumns();
    setTimeout(() => {
      if (this.searchInputElement?.nativeElement) {
        this.searchInputElement.nativeElement.focus();
        this.searchInputElement.nativeElement.select();
      }
    }, 80);
  }

  public onDialogHide(): void {
    this.visible = false;
    this.showSuggestions = false;
    this.visibleChange.emit(false);
  }

  /**
   * Fetches columns across all tables in the active project for @ suggestions
   */
  public loadSearchableColumns(): void {
    this.isLoadingColumns = true;
    this.apiService.getSearchableColumns().subscribe({
      next: (res: any) => {
        this.isLoadingColumns = false;
        if (res && res.success && Array.isArray(res.result)) {
          this.searchableColumns = res.result;
        } else if (Array.isArray(res)) {
          this.searchableColumns = res;
        }
        this.cdr.markForCheck();
      },
      error: () => {
        this.isLoadingColumns = false;
        this.cdr.markForCheck();
      }
    });
  }

  /**
   * Input handler dispatched on every keystroke
   */
  public onQueryInput(value: string): void {
    this.searchRawQuery = value;
    this.checkAtSuggestions(value);
    this.searchSubject.next(value);
  }

  /**
   * Checks if user is typing an @ column directive and opens suggestion dropdown
   */
  public checkAtSuggestions(value: string): void {
    const inputEl = this.searchInputElement?.nativeElement;
    const cursorPos = inputEl ? inputEl.selectionStart || value.length : value.length;
    const textBeforeCursor = value.slice(0, cursorPos);

    // Matches @ followed by optional column prefix without trailing space
    const match = textBeforeCursor.match(/@([a-zA-Z0-9_]*)$/);
    if (match) {
      this.currentAtPrefix = match[1].toLowerCase();
      this.filteredSuggestions = this.filterColumns(this.currentAtPrefix);
      this.showSuggestions = this.filteredSuggestions.length > 0;
      this.selectedSuggestionIndex = 0;
    } else {
      this.showSuggestions = false;
    }
  }

  private getTablePriorityRank(tableName: string): number {
    if (!Array.isArray(this.availableTables) || this.availableTables.length === 0) return Number.MAX_SAFE_INTEGER;
    const idx = this.availableTables.findIndex(t => t.table === tableName);
    return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
  }

  private filterColumns(prefix: string): ColumnSuggestion[] {
    if (!this.searchableColumns || this.searchableColumns.length === 0) return [];
    const candidates = !prefix
      ? [...this.searchableColumns]
      : this.searchableColumns.filter(c =>
          c.column.toLowerCase().includes(prefix) ||
          c.label.toLowerCase().includes(prefix) ||
          c.table.toLowerCase().includes(prefix)
        );
    if (Array.isArray(this.availableTables) && this.availableTables.length > 0) {
      candidates.sort((a, b) => this.getTablePriorityRank(a.table) - this.getTablePriorityRank(b.table));
    }
    return candidates.slice(0, 16);
  }

  /**
   * Replaces current @prefix token with selected column
   */
  public applyColumnSuggestion(sugg: ColumnSuggestion): void {
    if (!sugg) return;
    const inputEl = this.searchInputElement?.nativeElement;
    const cursorPos = inputEl ? inputEl.selectionStart || this.searchRawQuery.length : this.searchRawQuery.length;
    const textBeforeCursor = this.searchRawQuery.slice(0, cursorPos);
    const textAfterCursor = this.searchRawQuery.slice(cursorPos);

    // Replace the trailing @prefix with @column_name 
    const replacedBefore = textBeforeCursor.replace(/@([a-zA-Z0-9_]*)$/, `@${sugg.column} `);
    this.searchRawQuery = replacedBefore + textAfterCursor;
    this.showSuggestions = false;

    setTimeout(() => {
      if (inputEl) {
        inputEl.focus();
        const newPos = replacedBefore.length;
        inputEl.setSelectionRange(newPos, newPos);
      }
    }, 20);

    this.searchSubject.next(this.searchRawQuery);
    this.cdr.markForCheck();
  }

  /**
   * Clears query and search results
   */
  public clearQuery(): void {
    this.searchRawQuery = '';
    this.groupedResults = [];
    this.flattenedResults = [];
    this.totalMatches = 0;
    this.selectedIndex = -1;
    this.showSuggestions = false;
    this.searchSubject.next('');
    if (this.searchInputElement?.nativeElement) {
      this.searchInputElement.nativeElement.focus();
    }
    this.cdr.markForCheck();
  }

  /**
   * Insert helper token into search input
   */
  public insertHelper(token: string): void {
    const current = this.searchRawQuery || '';
    if (token === '@') {
      this.searchRawQuery = current ? `${current.trim()} @` : '@';
      this.onQueryInput(this.searchRawQuery);
    } else if (token === '""') {
      this.searchRawQuery = current ? `${current.trim()} ""` : '""';
      this.onQueryInput(this.searchRawQuery);
    } else {
      this.searchRawQuery = current ? `${current.trim()} ${token}` : token;
      this.onQueryInput(this.searchRawQuery);
    }
    if (this.searchInputElement?.nativeElement) {
      this.searchInputElement.nativeElement.focus();
    }
  }

  /**
   * Keyboard shortcuts handling inside the spotlight modal:
   * - Down/Up: Navigate suggestions (if open) OR results
   * - Enter/Tab: Apply suggestion (if open) OR jump to selected row
   * - Escape: Close suggestions OR close dialog
   */
  public onKeyDown(event: KeyboardEvent): void {
    // 1. If @ suggestions dropdown is open, handle suggestion navigation
    if (this.showSuggestions && this.filteredSuggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.selectedSuggestionIndex = (this.selectedSuggestionIndex + 1) % this.filteredSuggestions.length;
        this.cdr.markForCheck();
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.selectedSuggestionIndex = this.selectedSuggestionIndex <= 0
          ? this.filteredSuggestions.length - 1
          : this.selectedSuggestionIndex - 1;
        this.cdr.markForCheck();
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        this.applyColumnSuggestion(this.filteredSuggestions[this.selectedSuggestionIndex]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.showSuggestions = false;
        this.cdr.markForCheck();
        return;
      }
    }

    // 2. Otherwise navigate results
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (this.flattenedResults.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.flattenedResults.length;
        this.scrollToSelected();
        this.cdr.markForCheck();
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (this.flattenedResults.length > 0) {
        this.selectedIndex = this.selectedIndex <= 0
          ? this.flattenedResults.length - 1
          : this.selectedIndex - 1;
        this.scrollToSelected();
        this.cdr.markForCheck();
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.selectedIndex >= 0 && this.selectedIndex < this.flattenedResults.length) {
        this.selectItem(this.flattenedResults[this.selectedIndex]);
      } else if (this.flattenedResults.length > 0) {
        this.selectItem(this.flattenedResults[0]);
      }
    } else if (event.key === 'Escape') {
      this.onDialogHide();
    }
  }

  /**
   * Filtered list of table groups based on active summary badge.
   */
  public get displayedGroups(): OmniSearchTableGroup[] {
    if (!this.selectedTableFilter || this.selectedTableFilter === 'ALL') {
      return this.groupedResults;
    }
    return this.groupedResults.filter(g => g.table === this.selectedTableFilter);
  }

  /**
   * Filter the spotlight view by a specific table badge
   */
  public filterByTable(table: string): void {
    this.selectedTableFilter = table;
    this.rebuildFlattened();
    this.cdr.markForCheck();
  }

  /**
   * Rebuilds flattened results for keyboard navigation when table filter changes
   */
  private rebuildFlattened(): void {
    this.flattenedResults = [];
    for (const group of this.displayedGroups) {
      for (const item of group.items) {
        this.flattenedResults.push(item);
      }
    }
    this.selectedIndex = this.flattenedResults.length > 0 ? 0 : -1;
  }

  /**
   * Open the table sheet and auto-apply the search filter
   */
  public openGroupSheet(group: OmniSearchTableGroup): void {
    if (!group) return;
    this.selectResult.emit({
      table: group.table,
      row: group.items?.[0]?.row,
      pk_val: group.items?.[0]?.pk_val,
      query: this.searchRawQuery
    });
    this.onDialogHide();
  }

  /**
   * User clicked or hit Enter on a search item:
   * Emits `selectResult` with the query to filter the sheet automatically and closes search dialog.
   */
  public selectItem(item: OmniSearchResultItem): void {
    if (!item) return;
    this.selectResult.emit({
      table: item.table,
      row: item.row,
      pk_val: item.pk_val,
      query: this.searchRawQuery
    });
    this.onDialogHide();
  }

  /**
   * Reorganize raw API matches into table-grouped structures for clear viewing.
   * Resiliently handles both array format ({ results: [...] }) and object format ({ grouped_matches: {...} }).
   */
  private processSearchResults(apiResult: any): void {
    if (!apiResult) {
      this.groupedResults = [];
      this.flattenedResults = [];
      this.totalMatches = 0;
      return;
    }

    this.totalMatches = apiResult.totalRecordsMatched ?? apiResult.total_matches ?? 0;
    this.searchExecutionMs = apiResult.execution_ms ?? 0;

    const groups: OmniSearchTableGroup[] = [];
    const flattened: OmniSearchResultItem[] = [];

    // Format A: results is an array of tables (from SearchManager.js)
    if (Array.isArray(apiResult.results)) {
      for (const g of apiResult.results) {
        const table = g.tableName || g.table;
        const items: OmniSearchResultItem[] = (g.rows || []).map((r: any) => ({
          table,
          display_name: g.displayName || g.display_name || table,
          row: r,
          matched_columns: g.matchedColumns || g.matched_columns || [],
          pk_col: g.pkName || g.pk_col || '_id',
          pk_val: (g.pkName && r[g.pkName] !== undefined) ? r[g.pkName] : (r._id !== undefined ? r._id : r.id)
        }));

        groups.push({
          table,
          display_name: g.displayName || g.display_name || table,
          count: g.totalMatches || items.length,
          items
        });

        flattened.push(...items);
      }
    }
    // Format B: grouped_matches is an object
    else if (apiResult.grouped_matches && typeof apiResult.grouped_matches === 'object') {
      const tableKeys = Object.keys(apiResult.grouped_matches);
      for (const table of tableKeys) {
        const g = apiResult.grouped_matches[table];
        const items: OmniSearchResultItem[] = (g.rows || []).map((r: any) => ({
          table,
          display_name: g.display_name || table,
          row: r,
          matched_columns: g.matched_columns || [],
          pk_col: g.pk_col,
          pk_val: (g.pk_col && r[g.pk_col] !== undefined) ? r[g.pk_col] : (r._id !== undefined ? r._id : r.id)
        }));

        groups.push({
          table,
          display_name: g.display_name || table,
          count: items.length,
          items
        });

        flattened.push(...items);
      }
    }

    // Fallback calculation if totalMatches wasn't provided
    if (!this.totalMatches) {
      this.totalMatches = flattened.length;
    }

    if (Array.isArray(this.availableTables) && this.availableTables.length > 0 && groups.length > 1) {
      groups.sort((a, b) => this.getTablePriorityRank(a.table) - this.getTablePriorityRank(b.table));
    }

    this.selectedTableFilter = 'ALL';
    this.groupedResults = groups;
    this.rebuildFlattened();
  }

  /**
   * Format sample preview cells for a row result
   */
  public getRowPreviewEntries(row: any): Array<{ key: string; val: any }> {
    if (!row || typeof row !== 'object') return [];
    const entries: Array<{ key: string; val: any }> = [];
    for (const [k, v] of Object.entries(row)) {
      if (k.startsWith('_') || k === 'id') continue;
      if (v !== null && v !== undefined && String(v).trim() !== '') {
        entries.push({ key: k, val: v });
      }
      if (entries.length >= 4) break;
    }
    return entries;
  }

  private scrollToSelected(): void {
    setTimeout(() => {
      const el = document.querySelector('.omni-result-item.selected');
      if (el) {
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }, 20);
  }
}
