/**
 * default-filter-dialog.component.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * SUPERIOR DEFAULT FILTER & PARTITIONING MANAGEMENT DIALOG
 * ─────────────────────────────────────────────────────────────────────────────
 * Provides Admin and authorized managers with a unified control panel to
 * configure Superior Default Filters stored in `sys_table_filters`.
 *
 * Security & Department Partitioning (Pillar 2):
 * - If `locked_by_admin = 1`:
 *   - The filter is enforced at the Engine level (SuperiorFilterEnforcer).
 *   - Non-admin users cannot bypass, disable, or modify the filter.
 *   - All client queries (including Omni-Search) are mathematically constrained:
 *     `WHERE (SuperiorDefaultFilter) AND (UserDynamicQuery)`
 *
 * Adheres to Rules 1, 12, 14, 15, 21:
 * - 100% domain agnostic
 * - Pure PrimeNG components (`p-dialog`, `p-table`, `p-checkbox`, `p-button`, `p-tag`)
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
import { SutramExcelApiService } from '../../../services/sutram-excel-api.service';

export interface SavedTableFilter {
  id?: number | string;
  table_name: string;
  filter_name: string;
  filter_expr: string;
  is_default: number | boolean;
  locked_by_admin: number | boolean;
  created_by?: string;
  created_at?: string;
}

@Component({
  selector: 'sutram-default-filter-dialog',
  templateUrl: './default-filter-dialog.component.html',
  styleUrls: ['./default-filter-dialog.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.dark-mode]': 'isDarkMode'
  }
})
export class DefaultFilterDialogComponent implements OnInit, OnChanges {
  @Input() visible: boolean = false;
  @Input() isDarkMode: boolean = false;
  @Input() tableName: string = '';
  @Input() tableTitle: string = '';
  @Input() isAdmin: boolean = true;
  @Input() currentUser: string = 'admin';

  @Output() visibleChange = new EventEmitter<boolean>();
  @Output() filtersChanged = new EventEmitter<void>();

  public isLoading: boolean = false;
  public isSaving: boolean = false;
  public filtersList: SavedTableFilter[] = [];

  // Form for creating a new filter
  public newFilter: SavedTableFilter = {
    table_name: '',
    filter_name: '',
    filter_expr: '',
    is_default: 1,
    locked_by_admin: 1
  };

  constructor(
    private apiService: SutramExcelApiService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    if (this.tableName) {
      this.loadFilters();
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['visible'] && this.visible && this.tableName) {
      this.loadFilters();
    }
    if (changes['tableName'] && this.tableName) {
      this.newFilter.table_name = this.tableName;
      this.loadFilters();
    }
  }

  /**
   * Loads registered filters from backend REST API
   */
  public loadFilters(): void {
    if (!this.tableName) return;
    this.isLoading = true;
    this.cdr.markForCheck();

    this.apiService.getTableFilters(this.tableName).subscribe({
      next: (res: any) => {
        this.isLoading = false;
        if (res && res.success && Array.isArray(res.result)) {
          this.filtersList = res.result;
        } else {
          this.filtersList = [];
        }
        this.cdr.markForCheck();
      },
      error: () => {
        this.isLoading = false;
        this.filtersList = [];
        this.cdr.markForCheck();
      }
    });
  }

  /**
   * Saves a new or updated default filter
   */
  public onSaveFilter(): void {
    if (!this.newFilter.filter_name.trim() || !this.newFilter.filter_expr.trim()) {
      return;
    }

    this.isSaving = true;
    this.cdr.markForCheck();

    const payload = {
      table_name: this.tableName,
      filter_name: this.newFilter.filter_name.trim(),
      filter_expr: this.newFilter.filter_expr.trim(),
      is_default: this.newFilter.is_default ? 1 : 0,
      locked_by_admin: (this.isAdmin && this.newFilter.locked_by_admin) ? 1 : 0,
      created_by: this.currentUser
    };

    this.apiService.saveTableFilter(this.tableName, payload).subscribe({
      next: (res: any) => {
        this.isSaving = false;
        if (res && res.success) {
          this.resetForm();
          this.loadFilters();
          this.filtersChanged.emit();
        }
        this.cdr.markForCheck();
      },
      error: () => {
        this.isSaving = false;
        this.cdr.markForCheck();
      }
    });
  }

  /**
   * Deletes a filter rule
   */
  public onDeleteFilter(filter: SavedTableFilter): void {
    if (!filter || !filter.id) return;
    if (filter.locked_by_admin && !this.isAdmin) {
      alert('This filter is locked by Admin and cannot be deleted.');
      return;
    }

    if (!confirm(`Are you sure you want to delete filter "${filter.filter_name}"?`)) {
      return;
    }

    this.apiService.deleteTableFilter(this.tableName, filter.id).subscribe({
      next: (res: any) => {
        if (res && res.success) {
          this.loadFilters();
          this.filtersChanged.emit();
        }
      }
    });
  }

  /**
   * Toggles default state of an existing filter
   */
  public onToggleDefault(filter: SavedTableFilter): void {
    if (filter.locked_by_admin && !this.isAdmin) {
      alert('Only administrators can modify locked superior default filters.');
      return;
    }

    const updated = {
      ...filter,
      is_default: filter.is_default ? 0 : 1
    };

    this.apiService.saveTableFilter(this.tableName, updated).subscribe({
      next: (res: any) => {
        if (res && res.success) {
          this.loadFilters();
          this.filtersChanged.emit();
        }
      }
    });
  }

  public resetForm(): void {
    this.newFilter = {
      table_name: this.tableName,
      filter_name: '',
      filter_expr: '',
      is_default: 1,
      locked_by_admin: this.isAdmin ? 1 : 0
    };
  }

  public onClose(): void {
    this.visible = false;
    this.visibleChange.emit(false);
  }
}
