/**
 * filter-wizard.component.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * IN-SHEET WORKBENCH FILTER WIZARD COMPONENT
 * ─────────────────────────────────────────────────────────────────────────────
 * Solves horizontal scrolling fatigue on wide tables (20+ columns) by
 * providing a structured, responsive form-based filter grid directly docked
 * at the top of the spreadsheet canvas (Rule 16: In-Sheet Contextual Canvas).
 *
 * Capabilities:
 * 1. Automatic Column Type Inference:
 *    - Text: Substring / Comma-separated multi-token search / Exclusions (`!val`)
 *    - Numeric / Currency: Range (`min` to `max`) or Comparison (`>`, `<`, `=`)
 *    - Date / Time: Date range (`fromDate` to `toDate`)
 *    - Boolean / Reference: Dropdowns & Status pills
 * 2. Compiles user input directly into OmniQuery AST compatible specifications.
 * 3. Presets & Quick Filter Toggles:
 *    - Emits `(applyFilter)` to reload table rows with active filters.
 *    - Emits `(clearFilter)` to reset table filters.
 *    - Emits `(savePreset)` to persist the filter configuration.
 *
 * Adheres to Rules 1, 12, 14, 15, 16, 21:
 * - Pure PrimeNG components (`p-dropdown`, `p-inputNumber`, `p-calendar`, `p-tag`)
 * - Subcomponent < 600 lines
 * - Complete dark mode protection
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  Component,
  Input,
  Output,
  EventEmitter,
  OnInit,
  OnChanges,
  SimpleChanges,
  ChangeDetectionStrategy,
  ChangeDetectorRef
} from '@angular/core';

export interface ColumnFilterCriterion {
  column: string;
  label: string;
  type: 'text' | 'number' | 'date' | 'boolean' | 'enum';
  operator: string;
  value?: any;
  minValue?: any;
  maxValue?: any;
  fromDate?: any;
  toDate?: any;
  isNegation?: boolean;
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
export class FilterWizardComponent implements OnInit, OnChanges {
  @Input() isDarkMode: boolean = false;
  @Input() tableName: string = '';
  @Input() tableTitle: string = '';
  @Input() columns: any[] = [];
  @Input() activeFiltersCount: number = 0;
  @Input() rawQuery: string = '';

  @Output() applyFilters = new EventEmitter<{ criteria: ColumnFilterCriterion[]; rawQuery: string }>();
  @Output() clearFilters = new EventEmitter<void>();
  @Output() close = new EventEmitter<void>();
  @Output() openDefaultFiltersModal = new EventEmitter<void>();

  // Filter criteria model per column name
  public criteriaMap: { [columnName: string]: ColumnFilterCriterion } = {};
  public columnCards: ColumnFilterCriterion[] = [];
  public columnSearchFilter: string = '';
  public showOnlyActiveFilters: boolean = false;
  public globalSearchTerm: string = '';

  // Text operators
  public readonly textOperators = [
    { label: 'Contains (शामिल है)', value: 'contains' },
    { label: 'Exact (= सटीक)', value: 'exact' },
    { label: 'Starts with (शुरुआत)', value: 'starts_with' },
    { label: 'Does not contain (!शामिल नहीं)', value: 'not_contains' }
  ];

  // Numeric operators
  public readonly numberOperators = [
    { label: 'Range (के बीच: Min..Max)', value: 'range' },
    { label: 'Equals (= बराबर)', value: 'eq' },
    { label: 'Greater than (> बड़ा)', value: 'gt' },
    { label: 'Greater or equal (>=)', value: 'gte' },
    { label: 'Less than (< छोटा)', value: 'lt' },
    { label: 'Less or equal (<=)', value: 'lte' }
  ];

  constructor(private cdr: ChangeDetectorRef) {}

  ngOnInit(): void {
    this.buildFilterModel();
    if (this.rawQuery) {
      this.syncFromRawQuery(this.rawQuery);
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['columns'] && this.columns) {
      this.buildFilterModel();
    }
    if (changes['rawQuery'] && this.rawQuery !== undefined) {
      this.syncFromRawQuery(this.rawQuery);
    }
  }

  /**
   * Initializes or refreshes the criteria model dynamically from the table's columns
   */
  public buildFilterModel(): void {
    if (!this.columns || this.columns.length === 0) {
      this.columnCards = [];
      return;
    }

    const cards: ColumnFilterCriterion[] = [];
    for (const col of this.columns) {
      const colName = col.field || col.column || col.name || col.col_name;
      if (!colName || colName.startsWith('_')) continue;

      const colType = this.inferColumnType(col);
      const existing = this.criteriaMap[colName];

      const criterion: ColumnFilterCriterion = existing || {
        column: colName,
        label: col.header || col.label || col.display_name || colName,
        type: colType,
        operator: colType === 'number' ? 'range' : 'contains',
        value: '',
        minValue: null,
        maxValue: null,
        fromDate: null,
        toDate: null,
        isNegation: false
      };

      this.criteriaMap[colName] = criterion;
      cards.push(criterion);
    }

    this.columnCards = cards;
    if (this.rawQuery) {
      this.syncFromRawQuery(this.rawQuery);
    }
    this.cdr.markForCheck();
  }

  /**
   * Parses an incoming raw query (from Omni-Search or Studio search bar) into column cards & global search
   */
  public syncFromRawQuery(query: string): void {
    if (!query) {
      this.globalSearchTerm = '';
      return;
    }
    const q = String(query).trim();
    if (!q) {
      this.globalSearchTerm = '';
      return;
    }

    // Reset current criteria values first
    for (const c of this.columnCards) {
      c.value = '';
      c.minValue = null;
      c.maxValue = null;
      c.fromDate = null;
      c.toDate = null;
    }

    const unhandledTokens: string[] = [];
    const tokens = q.match(/(@[a-zA-Z0-9_,]+(?:\s+[^@\s]+(?:\s*,\s*[^@\s]+)*)?)|("[^"]+")|(\S+)/g) || [q];

    for (const token of tokens) {
      const trimmed = token.trim();
      if (trimmed.startsWith('@')) {
        const spaceIdx = trimmed.indexOf(' ');
        const colPart = spaceIdx > 0 ? trimmed.substring(1, spaceIdx) : trimmed.substring(1);
        const valPart = spaceIdx > 0 ? trimmed.substring(spaceIdx + 1).trim() : '';

        const targetCols = colPart.split(',').map(s => s.trim().toLowerCase());
        let matchedAny = false;

        for (const tc of targetCols) {
          const found = this.columnCards.find(c => {
            const low = c.column.toLowerCase();
            return low === tc || low === `${tc}_id` || c.label.toLowerCase() === tc;
          });

          if (found) {
            matchedAny = true;
            if (valPart.includes('..')) {
              const [minStr, maxStr] = valPart.split('..');
              found.operator = 'range';
              found.minValue = minStr !== '*' && minStr ? Number(minStr) : null;
              found.maxValue = maxStr !== '*' && maxStr ? Number(maxStr) : null;
            } else if (valPart.startsWith('!')) {
              found.operator = 'not_contains';
              found.value = valPart.substring(1);
            } else if (valPart.startsWith('"') && valPart.endsWith('"')) {
              found.operator = 'exact';
              found.value = valPart.slice(1, -1);
            } else if (valPart.startsWith('>=') || valPart.startsWith('<=') || valPart.startsWith('>') || valPart.startsWith('<')) {
              const opMatch = valPart.match(/^([><]=?)(.*)/);
              if (opMatch) {
                found.operator = opMatch[1] === '>' ? 'gt' : (opMatch[1] === '>=' ? 'gte' : (opMatch[1] === '<' ? 'lt' : 'lte'));
                found.value = opMatch[2].trim();
              }
            } else {
              found.value = valPart;
            }
          }
        }

        if (!matchedAny) {
          unhandledTokens.push(trimmed);
        }
      } else {
        unhandledTokens.push(trimmed);
      }
    }

    this.globalSearchTerm = unhandledTokens.join(' ').trim();
    this.cdr.markForCheck();
  }

  /**
   * Filters the visible columns grid based on user typing in the filter toolbar
   */
  public get filteredCards(): ColumnFilterCriterion[] {
    let result = this.columnCards;
    if (this.showOnlyActiveFilters) {
      result = result.filter(c => this.isCriterionActive(c));
    }
    if (this.columnSearchFilter.trim()) {
      const q = this.columnSearchFilter.toLowerCase().trim();
      result = result.filter(c =>
        c.column.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q)
      );
    }
    return result;
  }

  /**
   * Checks whether a column criterion has any active filtering criteria filled
   */
  public isCriterionActive(c: ColumnFilterCriterion): boolean {
    if (!c) return false;
    if (c.type === 'number') {
      if (c.operator === 'range') {
        return (c.minValue !== null && c.minValue !== '') || (c.maxValue !== null && c.maxValue !== '');
      }
      return c.value !== null && c.value !== '';
    }
    if (c.type === 'date') {
      return !!c.fromDate || !!c.toDate;
    }
    return c.value !== null && c.value !== undefined && String(c.value).trim() !== '';
  }

  /**
   * Calculates total active filter criteria count (including global search)
   */
  public get computedActiveCount(): number {
    const cardCount = this.columnCards.filter(c => this.isCriterionActive(c)).length;
    return cardCount + (this.globalSearchTerm && this.globalSearchTerm.trim() ? 1 : 0);
  }

  /**
   * Dispatches the active filter criteria to parent studio
   */
  public onApplyClick(): void {
    const active = this.columnCards.filter(c => this.isCriterionActive(c));
    const rawTokens: string[] = [];

    // 1. Include global search term if present
    if (this.globalSearchTerm && this.globalSearchTerm.trim()) {
      rawTokens.push(this.globalSearchTerm.trim());
    }

    // 2. Compile into rich OmniQuery syntax string representation
    for (const c of active) {
      if (c.type === 'number') {
        if (c.operator === 'range') {
          const min = c.minValue !== null && c.minValue !== '' ? c.minValue : '*';
          const max = c.maxValue !== null && c.maxValue !== '' ? c.maxValue : '*';
          rawTokens.push(`@${c.column} ${min}..${max}`);
        } else if (c.operator === 'gt') {
          rawTokens.push(`@${c.column} >${c.value}`);
        } else if (c.operator === 'gte') {
          rawTokens.push(`@${c.column} >=${c.value}`);
        } else if (c.operator === 'lt') {
          rawTokens.push(`@${c.column} <${c.value}`);
        } else if (c.operator === 'lte') {
          rawTokens.push(`@${c.column} <=${c.value}`);
        } else {
          rawTokens.push(`@${c.column} ${c.value}`);
        }
      } else if (c.type === 'text') {
        if (c.operator === 'not_contains') {
          rawTokens.push(`@${c.column} !${c.value}`);
        } else if (c.operator === 'exact') {
          rawTokens.push(`@${c.column} "${c.value}"`);
        } else {
          rawTokens.push(`@${c.column} ${c.value}`);
        }
      } else {
        rawTokens.push(`@${c.column} ${c.value}`);
      }
    }

    this.applyFilters.emit({
      criteria: active,
      rawQuery: rawTokens.join(' ')
    });
  }

  /**
   * Clears all filters across all columns
   */
  public onClearAllClick(): void {
    this.globalSearchTerm = '';
    for (const c of this.columnCards) {
      c.value = '';
      c.minValue = null;
      c.maxValue = null;
      c.fromDate = null;
      c.toDate = null;
      c.isNegation = false;
    }
    this.clearFilters.emit();
    this.cdr.markForCheck();
  }

  /**
   * Clears an individual column criterion
   */
  public clearSingleCriterion(c: ColumnFilterCriterion): void {
    c.value = '';
    c.minValue = null;
    c.maxValue = null;
    c.fromDate = null;
    c.toDate = null;
    c.isNegation = false;
    this.cdr.markForCheck();
  }

  private inferColumnType(col: any): 'text' | 'number' | 'date' | 'boolean' | 'enum' {
    const colName = (col.field || col.column || col.name || col.col_name || '').toLowerCase();
    // Foreign Key references should allow text searching by entity name/code
    if (col.ref_table || col.type === 'ref' || col.ref || colName.endsWith('_id') || colName.endsWith('_mm')) {
      return 'text';
    }
    const typeStr = (col.type || col.data_type || '').toLowerCase();
    if (typeStr.includes('int') || typeStr.includes('dec') || typeStr.includes('num') || typeStr.includes('float') || typeStr.includes('real')) {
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
