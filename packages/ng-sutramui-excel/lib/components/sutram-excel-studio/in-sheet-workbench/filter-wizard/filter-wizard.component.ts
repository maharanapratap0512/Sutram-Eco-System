/**
 * filter-wizard.component.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * NEXT-GEN INTELLIGENT ADVANCE FILTER ENGINE
 * ─────────────────────────────────────────────────────────────────────────────
 * Smart, context-aware rule builder for the Filter Modal Dialog:
 * 1. Always-visible Smart Omni-Query input directly in the toolbar.
 * 2. Automatic smart type detection on column selection (Reference / Date /
 *    Number / Boolean / Text) using live schema metadata (Zero hardcoding).
 * 3. Reference (Foreign Key) columns automatically display ONLY a Multi-Select
 *    dropdown with resolved human-readable labels and counts (no operator dropdown).
 * 4. Quick Discovery pills dynamically surfaced from live FK/categorical columns.
 *
 * Adheres strictly to AGENTS.md Rules 1, 11, 12, 14, 15, 20, 21.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  Component,
  Input,
  Output,
  EventEmitter,
  OnInit,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ChangeDetectionStrategy,
  ChangeDetectorRef
} from '@angular/core';
import { Subscription, firstValueFrom } from 'rxjs';
import { SutramExcelApiService } from '../../../../services/sutram-excel-api.service';
import { SutramRefCacheService } from '../../../../services/sutram-ref-cache.service';

export type FilterColumnType = 'reference' | 'text' | 'number' | 'date' | 'boolean';

export interface FilterColumnOption {
  label: string;
  value: string;
  dbCol: string;
  type: FilterColumnType;
  icon: string;
  refTable?: string;
  refSelect?: string[];
  refData?: string;
}

export interface FilterRule {
  id: string;
  column: string;
  dbCol?: string;
  label: string;
  type: FilterColumnType;
  refTable?: string;
  operator: string;
  value: any;
  selectedValues?: string[];
  valueSecondary?: any;
  datePreset?: string;
  connector: 'and' | 'or';
  options?: Array<{ label: string; value: any; display?: string; count?: number }>;
  isLoadingOptions?: boolean;
}

export interface QuickFacetPill {
  column: string;
  label: string;
  type: FilterColumnType;
  value: string;
  display: string;
  count: number;
  isActive?: boolean;
}

@Component({
  selector: 'sutram-filter-wizard',
  templateUrl: './filter-wizard.component.html',
  styleUrls: ['./filter-wizard.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.dark-mode]': 'isDarkMode'
  }
})
export class FilterWizardComponent implements OnInit, OnChanges, OnDestroy {
  @Input() isDarkMode: boolean = false;
  @Input() isModal: boolean = false;
  @Input() tableName: string = '';
  @Input() tableTitle: string = '';
  @Input() columns: any[] = [];
  @Input() activeFiltersCount: number = 0;
  @Input() rawQuery: string = '';
  @Input() columnFilters: { [colKey: string]: Set<any> } = {};

  @Output() applyFilters = new EventEmitter<{ criteria: FilterRule[]; rawQuery: string; searchQuery?: string }>();
  @Output() clearFilters = new EventEmitter<void>();
  @Output() close = new EventEmitter<void>();
  @Output() openDefaultFiltersModal = new EventEmitter<void>();

  // Active filter rules
  public rules: FilterRule[] = [];
  public columnOptions: FilterColumnOption[] = [];

  // Quick Facet Pills for 1-click discovery
  public quickFacets: QuickFacetPill[] = [];
  public isLoadingFacets: boolean = false;

  // Always-visible Smart Omni-Query input
  public smartQueryText: string = '';

  // Operator Definitions
  public readonly textOperators = [
    { label: 'Contains (शामिल है)', value: 'contains' },
    { label: 'Exact (= सटीक)', value: 'exact' },
    { label: 'Starts with (शुरुआत)', value: 'starts_with' },
    { label: 'Does not contain (!नहीं)', value: 'not_contains' }
  ];

  public readonly numberOperators = [
    { label: 'Between (Min..Max)', value: 'range' },
    { label: 'Equals (=)', value: 'eq' },
    { label: 'Greater than (>)', value: 'gt' },
    { label: 'Greater or equal (>=)', value: 'gte' },
    { label: 'Less than (<)', value: 'lt' },
    { label: 'Less or equal (<=)', value: 'lte' },
    { label: 'Is Not Zero (> 0)', value: 'not_zero' }
  ];

  public readonly datePresets = [
    { label: '📅 This Month (इस महीने)', value: 'this_month' },
    { label: '📅 Today (आज)', value: 'today' },
    { label: '📅 Yesterday (कल)', value: 'yesterday' },
    { label: '📅 This Week (इस सप्ताह)', value: 'this_week' },
    { label: '📅 Last 30 Days (पिछले 30 दिन)', value: 'last_30_days' },
    { label: '📅 Custom Range (तारीख सीमा)', value: 'custom' }
  ];

  public readonly booleanOptions = [
    { label: 'Yes / True (हाँ)', value: '1' },
    { label: 'No / False (नहीं)', value: '0' }
  ];

  private subs: Subscription[] = [];
  private optionsCache = new Map<string, Array<{ label: string; value: any; display?: string; count?: number }>>();

  constructor(
    private api: SutramExcelApiService,
    public refCache: SutramRefCacheService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.buildColumnOptions();
    this.syncFromExternalState();
    this.loadQuickFacets();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['columns'] && this.columns) {
      this.buildColumnOptions();
      this.loadQuickFacets();
    }
    if (changes['tableName'] && this.tableName) {
      this.optionsCache.clear();
      this.loadQuickFacets();
    }
    if ((changes['rawQuery'] && !changes['rawQuery'].firstChange) || (changes['columnFilters'] && !changes['columnFilters'].firstChange)) {
      this.syncFromExternalState();
    }
  }

  /**
   * Synchronizes visual rules from BOTH parent `rawQuery` expressions and
   * Grid `state.columnFilters()` so Advance Filter Modal and Grid Column Filters
   * always display identical selected items (100% two-way parity).
   */
  public async syncFromExternalState(): Promise<void> {
    this.rules = [];

    if (this.rawQuery) {
      this.syncFromRawQuery(this.rawQuery);
    }

    if (this.columnFilters && Object.keys(this.columnFilters).length > 0) {
      for (const [colKey, valSet] of Object.entries(this.columnFilters)) {
        if (!valSet || !(valSet instanceof Set) || valSet.size === 0) continue;

        const colMeta = this.columnOptions.find(
          c => c.value === colKey || c.dbCol === colKey
        );
        if (!colMeta) continue;

        const existingRule = this.rules.find(r => r.column === colMeta.value);
        const rawVals = Array.from(valSet).map(v => String(v));

        if (colMeta.type === 'reference' && colMeta.refTable) {
          if (colMeta.refSelect || colMeta.refData) {
            this.refCache.registerTableConfig(colMeta.refTable, {
              ref_select: colMeta.refSelect,
              ref_data: colMeta.refData
            });
          }
          await firstValueFrom(this.refCache.loadRefData(colMeta.refTable)).catch(() => []);

          const resolvedIds: string[] = [];
          for (const rv of rawVals) {
            if (rv === '__BLANK__') continue;
            const match = this.refCache.findRefMatch(colMeta.refTable, rv);
            const idStr = match.found && match.id !== undefined ? String(match.id) : rv;
            if (!resolvedIds.includes(idStr)) resolvedIds.push(idStr);
          }

          if (resolvedIds.length > 0) {
            if (existingRule) {
              existingRule.operator = 'in';
              existingRule.selectedValues = Array.from(new Set([...(existingRule.selectedValues || []), ...resolvedIds]));
            } else {
              const newRule: FilterRule = {
                id: 'rule_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                column: colMeta.value,
                dbCol: colMeta.dbCol,
                label: colMeta.label,
                type: 'reference',
                refTable: colMeta.refTable,
                operator: 'in',
                value: '',
                selectedValues: resolvedIds,
                connector: 'and',
                options: []
              };
              this.rules.push(newRule);
              this.loadColumnOptionsForRule(newRule, colMeta);
            }
          }
        } else {
          // Non-reference column filter checklist synced from Grid
          const cleanVals = rawVals.filter(v => v !== '__BLANK__');
          if (cleanVals.length === 1 && !existingRule) {
            const singleRule: FilterRule = {
              id: 'rule_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
              column: colMeta.value,
              dbCol: colMeta.dbCol,
              label: colMeta.label,
              type: colMeta.type,
              operator: colMeta.type === 'date' ? 'custom' : (colMeta.type === 'number' || colMeta.type === 'boolean' ? 'eq' : 'exact'),
              datePreset: colMeta.type === 'date' ? 'custom' : undefined,
              value: cleanVals[0],
              valueSecondary: colMeta.type === 'date' ? cleanVals[0] : null,
              connector: 'and',
              options: []
            };
            this.rules.push(singleRule);
            this.loadColumnOptionsForRule(singleRule, colMeta);
          } else if (cleanVals.length > 1 && !existingRule) {
            const multiRule: FilterRule = {
              id: 'rule_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
              column: colMeta.value,
              dbCol: colMeta.dbCol,
              label: colMeta.label,
              type: colMeta.type,
              operator: 'in',
              value: '',
              selectedValues: cleanVals,
              connector: 'and',
              options: cleanVals.map(v => ({ label: v, value: v, display: v }))
            };
            this.rules.push(multiRule);
            this.loadColumnOptionsForRule(multiRule, colMeta);
          }
        }
      }
    }

    const compiled = this.compileRawQuery();
    this.smartQueryText = compiled || String(this.rawQuery || '').trim();
    this.updateFacetActiveStates();
    this.cdr.markForCheck();
  }

  ngOnDestroy(): void {
    this.subs.forEach(s => s.unsubscribe());
  }

  /**
   * Builds normalized column selector options with automatic type & FK inference
   */
  public buildColumnOptions(): void {
    if (!this.columns || this.columns.length === 0) {
      this.columnOptions = [];
      return;
    }

    const opts: FilterColumnOption[] = [];
    const seenCols = new Set<string>();

    for (const col of this.columns) {
      const colName = col.field || col.column || col.name || col.col_name;
      if (!colName || colName.startsWith('_')) continue;

      // Skip joined read-only descriptor subcolumns & masked security columns
      if (col.is_fk_subcol || col.type === 'password') continue;

      const lowerCol = colName.toLowerCase();
      if (lowerCol === 'password' || lowerCol === 'pwd' || lowerCol.includes('secret_hash')) continue;
      if (seenCols.has(lowerCol)) continue;
      seenCols.add(lowerCol);

      const refTable = this.extractRefTable(col);
      const colType = this.inferColumnType(col, refTable);

      let icon = 'pi-align-left';
      if (colType === 'reference') icon = 'pi-link';
      else if (colType === 'number') icon = 'pi-hashtag';
      else if (colType === 'date') icon = 'pi-calendar';
      else if (colType === 'boolean') icon = 'pi-check-square';

      const rawLabel = col.header || col.label || col.display_name || colName;
      const cleanLabel = String(rawLabel).replace(/\s*\(display\)\s*$/i, '').trim() || colName;

      opts.push({
        label: cleanLabel,
        value: colName,
        dbCol: col.col_name || colName,
        type: colType,
        icon,
        refTable: refTable || undefined,
        refSelect: col.ref_select,
        refData: col.ref_data
      });
    }

    this.columnOptions = opts;
    this.cdr.markForCheck();
  }

  public getColumnIcon(colName: string): string {
    const col = this.columnOptions.find(c => c.value === colName);
    return col?.icon || 'pi-align-left';
  }

  /**
   * Smart automatic column chooser when user clicks "+ Add Filter":
   * Prioritizes unused Reference -> Date -> Text -> Number columns so each
   * new rule starts on an intelligent, non-duplicate field.
   */
  private pickSmartNextColumn(): FilterColumnOption | undefined {
    if (this.columnOptions.length === 0) return undefined;
    const used = new Set(this.rules.map(r => r.column));
    const unused = this.columnOptions.filter(c => !used.has(c.value));
    const pool = unused.length > 0 ? unused : this.columnOptions;

    return (
      pool.find(c => c.type === 'reference') ||
      pool.find(c => c.type === 'date') ||
      pool.find(c => c.type === 'text') ||
      pool[0]
    );
  }

  /**
   * Adds a new filter rule row with smart automatic column & control defaults
   */
  public addRule(initialCol?: string, initialVal?: any): void {
    const colMeta = initialCol
      ? this.columnOptions.find(c => c.value === initialCol || c.dbCol === initialCol)
      : this.pickSmartNextColumn();

    const colName = colMeta?.value || initialCol || '';
    const colType: FilterColumnType = colMeta?.type || 'text';

    const newRule: FilterRule = {
      id: 'rule_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      column: colName,
      dbCol: colMeta?.dbCol || colName,
      label: colMeta?.label || colName,
      type: colType,
      refTable: colMeta?.refTable,
      operator: this.getDefaultOperatorForType(colType),
      value: colType === 'reference' ? '' : (initialVal ?? ''),
      selectedValues: colType === 'reference'
        ? (Array.isArray(initialVal) ? initialVal.map(String) : (initialVal !== undefined && initialVal !== '' ? [String(initialVal)] : []))
        : [],
      valueSecondary: null,
      datePreset: colType === 'date' ? 'this_month' : undefined,
      connector: 'and',
      options: [],
      isLoadingOptions: false
    };

    if (colType === 'date') {
      this.applyDatePreset(newRule, 'this_month', false);
    }

    this.rules.push(newRule);
    this.loadColumnOptionsForRule(newRule, colMeta);
    this.updateFacetActiveStates();
    this.syncSmartQueryFromRules();
    this.cdr.markForCheck();
  }

  /**
   * Removes a rule by index
   */
  public removeRule(index: number): void {
    if (index >= 0 && index < this.rules.length) {
      this.rules.splice(index, 1);
      this.updateFacetActiveStates();
      this.syncSmartQueryFromRules();
      if (!this.isModal) {
        this.onApplyClick();
      }
      this.cdr.markForCheck();
    }
  }

  /**
   * Toggles rule connector between 'and' and 'or'
   */
  public toggleConnector(rule: FilterRule): void {
    rule.connector = rule.connector === 'and' ? 'or' : 'and';
    this.syncSmartQueryFromRules();
    if (!this.isModal) {
      this.onApplyClick();
    }
    this.cdr.markForCheck();
  }

  /**
   * Smart Decision on Column Change:
   * Automatically switches the rule UI (Multi-Select for Reference columns,
   * Date Presets for Date columns, Range/Comparisons for Numbers, Text input for Text).
   */
  public onRuleColumnChange(rule: FilterRule): void {
    const colMeta = this.columnOptions.find(c => c.value === rule.column);
    rule.dbCol = colMeta?.dbCol || rule.column;
    rule.label = colMeta?.label || rule.column;
    rule.type = colMeta?.type || 'text';
    rule.refTable = colMeta?.refTable;
    rule.value = '';
    rule.selectedValues = [];
    rule.valueSecondary = null;
    rule.options = [];
    rule.operator = this.getDefaultOperatorForType(rule.type);

    if (rule.type === 'date') {
      rule.datePreset = 'this_month';
      this.applyDatePreset(rule, 'this_month', false);
    } else {
      rule.datePreset = undefined;
    }

    this.loadColumnOptionsForRule(rule, colMeta);
    this.updateFacetActiveStates();
    this.syncSmartQueryFromRules();
    this.cdr.markForCheck();
  }

  public onMultiSelectChange(_rule: FilterRule): void {
    this.updateFacetActiveStates();
    this.syncSmartQueryFromRules();
    if (!this.isModal) {
      this.onApplyClick();
    }
    this.cdr.markForCheck();
  }

  public onRuleInputChange(): void {
    this.updateFacetActiveStates();
    this.syncSmartQueryFromRules();
    if (!this.isModal) {
      this.onApplyClick();
    }
    this.cdr.markForCheck();
  }

  private getDefaultOperatorForType(type: FilterColumnType): string {
    if (type === 'reference') return 'in';
    if (type === 'number') return 'range';
    if (type === 'date') return 'this_month';
    if (type === 'boolean') return 'eq';
    return 'contains';
  }

  /**
   * Loads live distinct options (resolving FK IDs via SutramRefCacheService into
   * human-readable labels for Reference columns and autocomplete for Text columns).
   */
  public async loadColumnOptionsForRule(rule: FilterRule, colMeta?: FilterColumnOption): Promise<void> {
    if (!this.tableName || !rule.column) return;
    if ((rule.type === 'number' || rule.type === 'date' || rule.type === 'boolean') && rule.operator !== 'in') return;

    const meta = colMeta || this.columnOptions.find(c => c.value === rule.column);
    const cacheKey = `${this.tableName}:${rule.column}:${meta?.refTable || ''}`;

    if (this.optionsCache.has(cacheKey)) {
      rule.options = this.optionsCache.get(cacheKey) || [];
      this.cdr.markForCheck();
      return;
    }

    rule.isLoadingOptions = true;
    this.cdr.markForCheck();

    try {
      const refTable = meta?.refTable || rule.refTable;

      if (refTable) {
        if (meta?.refSelect || meta?.refData) {
          this.refCache.registerTableConfig(refTable, {
            ref_select: meta.refSelect,
            ref_data: meta.refData
          });
        }
        await firstValueFrom(this.refCache.loadRefData(refTable));
      }

      const distinctRes = await firstValueFrom(
        this.api.getColumnFilterValues(this.tableName, meta?.dbCol || rule.column)
      ).catch(() => ({ values: [], blankCount: 0 }));

      const opts: Array<{ label: string; value: any; display?: string; count?: number }> = [];
      const seenValues = new Set<string>();

      if (distinctRes && Array.isArray(distinctRes.values)) {
        for (const v of distinctRes.values) {
          if (!v || v.value === null || v.value === undefined || String(v.value).trim() === '') continue;
          const rawValStr = String(v.value).trim();
          let displayStr = String(v.display ?? rawValStr).trim();

          if (refTable) {
            const match = this.refCache.findRefMatch(refTable, v.value);
            if (match.found && match.display) {
              displayStr = match.display;
            }
          }

          if (!seenValues.has(rawValStr)) {
            seenValues.add(rawValStr);
            opts.push({
              label: v.count ? `${displayStr} (${v.count})` : displayStr,
              value: refTable ? rawValStr : displayStr,
              display: displayStr,
              count: v.count
            });
          }
        }
      }

      // If reference table has cached options not yet in opts (e.g. brand new/empty values), include them too
      if (refTable && opts.length === 0) {
        const refOpts = this.refCache.getOptions(refTable);
        for (const ro of refOpts) {
          const idStr = String(ro.id);
          if (!seenValues.has(idStr) && ro.display) {
            seenValues.add(idStr);
            opts.push({
              label: ro.display,
              value: idStr,
              display: ro.display
            });
          }
        }
      }

      this.optionsCache.set(cacheKey, opts);
      rule.options = opts;
    } catch {
      rule.options = [];
    } finally {
      rule.isLoadingOptions = false;
      this.cdr.markForCheck();
    }
  }

  /**
   * Applies a semantic date preset (e.g. This Month, Today, Last 30 Days)
   */
  public applyDatePreset(rule: FilterRule, preset: string, syncApply: boolean = true): void {
    rule.datePreset = preset;
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const toYMD = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    if (preset === 'today') {
      rule.value = toYMD(now);
      rule.valueSecondary = toYMD(now);
    } else if (preset === 'yesterday') {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      rule.value = toYMD(y);
      rule.valueSecondary = toYMD(y);
    } else if (preset === 'this_week') {
      const day = now.getDay();
      const diff = now.getDate() - day + (day === 0 ? -6 : 1);
      const start = new Date(now.setDate(diff));
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      rule.value = toYMD(start);
      rule.valueSecondary = toYMD(end);
    } else if (preset === 'this_month') {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
      rule.value = toYMD(start);
      rule.valueSecondary = toYMD(end);
    } else if (preset === 'last_30_days') {
      const start = new Date(now);
      start.setDate(start.getDate() - 30);
      rule.value = toYMD(start);
      rule.valueSecondary = toYMD(now);
    }

    if (syncApply) {
      this.syncSmartQueryFromRules();
      if (!this.isModal) {
        this.onApplyClick();
      }
    }
    this.cdr.markForCheck();
  }

  /**
   * Dynamically discovers high-signal Quick Facet pills from live Reference
   * & categorical columns (100% universal, zero hardcoded table/column names).
   */
  public async loadQuickFacets(): Promise<void> {
    if (!this.tableName || this.columnOptions.length === 0) {
      this.quickFacets = [];
      return;
    }

    // Prioritize Reference (FK) columns first, then categorical text columns
    const refCols = this.columnOptions.filter(c => c.type === 'reference');
    const textCols = this.columnOptions.filter(c => c.type === 'text');
    const candidates = [...refCols, ...textCols].slice(0, 3);

    if (candidates.length === 0) {
      this.quickFacets = [];
      return;
    }

    this.isLoadingFacets = true;
    const facets: QuickFacetPill[] = [];

    try {
      // Preload referenced lookup datasets in parallel so FK IDs resolve cleanly to human names
      const refTables = candidates.map(c => c.refTable).filter(Boolean) as string[];
      if (refTables.length > 0) {
        await Promise.allSettled(
          candidates
            .filter(c => c.refTable)
            .map(c => {
              if (c.refSelect || c.refData) {
                this.refCache.registerTableConfig(c.refTable!, {
                  ref_select: c.refSelect,
                  ref_data: c.refData
                });
              }
              return firstValueFrom(this.refCache.loadRefData(c.refTable!));
            })
        );
      }

      const results = await Promise.allSettled(
        candidates.map(c => firstValueFrom(this.api.getColumnFilterValues(this.tableName, c.dbCol || c.value)))
      );

      results.forEach((res, idx) => {
        if (res.status === 'fulfilled' && res.value && Array.isArray(res.value.values)) {
          const colMeta = candidates[idx];
          const topValues = res.value.values.slice(0, 2);
          for (const item of topValues) {
            if (!item || item.value === null || item.value === undefined || !item.count || item.count <= 0) continue;
            const rawValStr = String(item.value).trim();
            let displayName = String(item.display ?? rawValStr).trim();

            if (colMeta.refTable) {
              const match = this.refCache.findRefMatch(colMeta.refTable, item.value);
              if (match.found && match.display) {
                displayName = match.display;
              }
            }

            facets.push({
              column: colMeta.value,
              label: colMeta.label,
              type: colMeta.type,
              value: colMeta.type === 'reference' ? rawValStr : displayName,
              display: displayName,
              count: item.count,
              isActive: false
            });
          }
        }
      });

      this.quickFacets = facets.slice(0, 6);
      this.updateFacetActiveStates();
    } finally {
      this.isLoadingFacets = false;
      this.cdr.markForCheck();
    }
  }

  /**
   * Toggles a Quick Facet pill cleanly into Reference Multi-Select or Text rules
   */
  public toggleQuickFacet(facet: QuickFacetPill): void {
    const existingRule = this.rules.find(r => r.column === facet.column);

    if (facet.type === 'reference') {
      if (existingRule) {
        const vals = Array.isArray(existingRule.selectedValues) ? [...existingRule.selectedValues] : [];
        const idx = vals.indexOf(facet.value);
        if (idx >= 0) {
          vals.splice(idx, 1);
          if (vals.length === 0) {
            const ruleIdx = this.rules.indexOf(existingRule);
            if (ruleIdx >= 0) this.rules.splice(ruleIdx, 1);
          } else {
            existingRule.selectedValues = vals;
          }
        } else {
          existingRule.selectedValues = [...vals, facet.value];
        }
      } else {
        this.addRule(facet.column, [facet.value]);
      }
    } else {
      const existingIdx = this.rules.findIndex(r => r.column === facet.column && String(r.value) === facet.value);
      if (existingIdx >= 0) {
        this.rules.splice(existingIdx, 1);
      } else {
        this.addRule(facet.column, facet.value);
      }
    }

    this.updateFacetActiveStates();
    this.syncSmartQueryFromRules();
    if (!this.isModal) {
      this.onApplyClick();
    }
    this.cdr.markForCheck();
  }

  private updateFacetActiveStates(): void {
    for (const f of this.quickFacets) {
      if (f.type === 'reference') {
        f.isActive = this.rules.some(
          r => r.column === f.column && Array.isArray(r.selectedValues) && r.selectedValues.includes(f.value)
        );
      } else {
        f.isActive = this.rules.some(r => r.column === f.column && String(r.value || '').trim() === f.value);
      }
    }
  }

  /**
   * Syncs rule rows from an incoming OmniQuery string
   */
  public syncFromRawQuery(query: string): void {
    const q = String(query || '').trim();
    if (!q) {
      this.rules = [];
      this.updateFacetActiveStates();
      this.cdr.markForCheck();
      return;
    }

    // Parse @col directives cleanly including multi-value commas and quoted tokens
    const directiveRegex = /@([a-zA-Z0-9_,]+)\s+([^@]+)/g;
    const newRules: FilterRule[] = [];
    let match: RegExpExecArray | null;

    while ((match = directiveRegex.exec(q)) !== null) {
      const colPart = match[1];
      const valPart = match[2].trim();

      const targetCols = colPart.split(',').map(s => s.trim().toLowerCase());
      const matchedCol = this.columnOptions.find(c => {
        const low = c.value.toLowerCase();
        const dbLow = c.dbCol.toLowerCase();
        return targetCols.includes(low) || targetCols.includes(dbLow) || targetCols.includes(c.label.toLowerCase());
      });

      if (!matchedCol) continue;

      const rule: FilterRule = {
        id: 'rule_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
        column: matchedCol.value,
        dbCol: matchedCol.dbCol,
        label: matchedCol.label,
        type: matchedCol.type,
        refTable: matchedCol.refTable,
        operator: this.getDefaultOperatorForType(matchedCol.type),
        value: '',
        selectedValues: [],
        connector: 'and',
        options: []
      };

      if (matchedCol.type === 'reference') {
        const parts = this.splitCommaTokens(valPart).map(v => v.replace(/^=/, '').replace(/^"(.*)"$/, '$1').trim()).filter(Boolean);
        rule.operator = 'in';
        rule.selectedValues = parts;
      } else if (valPart.includes('..')) {
        const [min, max] = valPart.split('..');
        rule.operator = 'range';
        rule.datePreset = matchedCol.type === 'date' ? 'custom' : undefined;
        rule.value = min !== '*' ? min.trim() : '';
        rule.valueSecondary = max !== '*' ? max.trim() : '';
      } else if (valPart.startsWith('!')) {
        rule.operator = 'not_contains';
        rule.value = valPart.substring(1).replace(/^"(.*)"$/, '$1').trim();
      } else if (valPart.startsWith('"') && valPart.endsWith('"')) {
        rule.operator = 'exact';
        rule.value = valPart.slice(1, -1);
      } else if (valPart.startsWith('>') || valPart.startsWith('<') || valPart.startsWith('=')) {
        const opM = valPart.match(/^([><]=?|=)(.*)/);
        if (opM) {
          rule.operator = opM[1] === '>' ? 'gt' : (opM[1] === '>=' ? 'gte' : (opM[1] === '<' ? 'lt' : (opM[1] === '<=' ? 'lte' : 'eq')));
          rule.value = opM[2].trim();
        }
      } else {
        rule.value = valPart;
      }

      newRules.push(rule);
      this.loadColumnOptionsForRule(rule, matchedCol);
    }

    if (newRules.length > 0) {
      this.rules = newRules;
    }
    this.updateFacetActiveStates();
    this.cdr.markForCheck();
  }

  private splitCommaTokens(raw: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        current += ch;
      } else if (ch === ',' && !inQuotes) {
        if (current.trim()) tokens.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) tokens.push(current.trim());
    return tokens;
  }

  /**
   * Returns true if a rule maps 1:1 to a Grid Column Filter checklist Set
   */
  public isChecklistSyncableRule(r: FilterRule): boolean {
    if (r.type === 'reference') {
      return Array.isArray(r.selectedValues) && r.selectedValues.length > 0;
    }
    if (r.operator === 'in') {
      return Array.isArray(r.selectedValues) && r.selectedValues.length > 0;
    }
    if (r.type === 'text' && r.operator === 'exact' && r.value !== null && String(r.value).trim() !== '') {
      return true;
    }
    return false;
  }

  /**
   * Compiles active rules into a rich OmniQuery string
   */
  public compileRawQuery(skipChecklistSyncable: boolean = false): string {
    const tokens: string[] = [];

    for (const r of this.rules) {
      if (skipChecklistSyncable && this.isChecklistSyncableRule(r)) {
        continue;
      }

      if (r.type === 'reference' || r.operator === 'in') {
        const vals = Array.isArray(r.selectedValues) ? r.selectedValues.filter(v => String(v).trim() !== '') : [];
        if (vals.length === 0) continue;
        const formatted = vals.map(v => {
          const s = String(v).trim();
          if (/^-?\d+$/.test(s)) return `=${s}`;
          return s.includes(' ') || s.includes(',') ? `"${s}"` : s;
        });
        tokens.push(`@${r.column} ${formatted.join(', ')}`);
        continue;
      }

      if (r.value === null || r.value === undefined || String(r.value).trim() === '') {
        if (r.operator !== 'not_zero' && !r.valueSecondary) continue;
      }

      if (r.type === 'number') {
        if (r.operator === 'range') {
          const min = r.value !== null && r.value !== '' ? r.value : '*';
          const max = r.valueSecondary !== null && r.valueSecondary !== '' ? r.valueSecondary : '*';
          tokens.push(`@${r.column} ${min}..${max}`);
        } else if (r.operator === 'not_zero') {
          tokens.push(`@${r.column} >0`);
        } else if (['gt', 'gte', 'lt', 'lte', 'eq'].includes(r.operator)) {
          const opSym = r.operator === 'gt' ? '>' : (r.operator === 'gte' ? '>=' : (r.operator === 'lt' ? '<' : (r.operator === 'lte' ? '<=' : '=')));
          tokens.push(`@${r.column} ${opSym}${r.value}`);
        } else {
          tokens.push(`@${r.column} ${r.value}`);
        }
      } else if (r.type === 'date') {
        if (r.value && r.valueSecondary) {
          tokens.push(`@${r.column} ${r.value}..${r.valueSecondary}`);
        } else if (r.value) {
          tokens.push(`@${r.column} ${r.value}`);
        }
      } else if (r.type === 'boolean') {
        tokens.push(`@${r.column} =${r.value}`);
      } else {
        if (r.operator === 'not_contains') {
          tokens.push(`@${r.column} !${r.value}`);
        } else if (r.operator === 'exact') {
          tokens.push(`@${r.column} "${r.value}"`);
        } else {
          tokens.push(`@${r.column} ${r.value}`);
        }
      }
    }

    return tokens.join(' ');
  }

  private extractFreeformTerms(text: string): string {
    return String(text || '')
      .replace(/@[a-zA-Z0-9_,]+(?:\s+[^@]*)?/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private syncSmartQueryFromRules(): void {
    const compiled = this.compileRawQuery();
    this.smartQueryText = compiled;
  }

  /**
   * Dispatches applied filter criteria + non-checklist search query to parent Studio
   */
  public onApplyClick(): void {
    const currentCompiled = this.compileRawQuery();
    const typedText = String(this.smartQueryText || '').trim();
    if (typedText && typedText !== currentCompiled) {
      this.syncFromRawQuery(typedText);
    }

    const freeform = this.extractFreeformTerms(typedText);
    const fullQuery = [this.compileRawQuery(false), freeform].filter(Boolean).join(' ').trim();
    const searchOnlyQuery = [this.compileRawQuery(true), freeform].filter(Boolean).join(' ').trim();

    this.smartQueryText = fullQuery;
    this.applyFilters.emit({
      criteria: this.rules,
      rawQuery: fullQuery,
      searchQuery: searchOnlyQuery
    });
  }

  public autoApply(): void {
    this.syncSmartQueryFromRules();
    if (!this.isModal) {
      this.onApplyClick();
    }
    this.cdr.markForCheck();
  }

  /**
   * Clears all filter rules and search query
   */
  public onClearAllClick(): void {
    this.rules = [];
    this.smartQueryText = '';
    this.updateFacetActiveStates();
    this.clearFilters.emit();
    this.cdr.markForCheck();
  }

  private extractRefTable(col: any): string {
    if (col?.ref_table) return String(col.ref_table).trim();
    if (typeof col?.ref === 'string' && col.ref.includes('.')) {
      return col.ref.split('.')[0].trim();
    }
    return '';
  }

  private inferColumnType(col: any, refTable: string): FilterColumnType {
    if (refTable || col.is_fk_main || col.type === 'ref' || col.ref) {
      return 'reference';
    }
    const typeStr = (col.type || col.data_type || col.col_type || '').toLowerCase();
    if (typeStr.includes('int') || typeStr.includes('dec') || typeStr.includes('num') || typeStr.includes('float') || typeStr.includes('real') || typeStr.includes('double')) {
      return 'number';
    }
    if (typeStr.includes('date') || typeStr.includes('time')) {
      return 'date';
    }
    if (typeStr.includes('bool') || typeStr.includes('bit')) {
      return 'boolean';
    }
    return 'text';
  }
}
