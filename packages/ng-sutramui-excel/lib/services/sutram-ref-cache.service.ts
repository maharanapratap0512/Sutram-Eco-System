/**
 * sutram-ref-cache.service.ts
 * ─────────────────────────────────────────────────────────────
 * Dedicated in-memory caching, formatting, and matching service
 * for Foreign Key reference tables across the Sutram Excel Studio.
 * Adheres to AGENTS.md Rule 8 (Bilingual {{ hin }} : {{ eng }} formatting).
 * ─────────────────────────────────────────────────────────────
 */

import { Injectable } from '@angular/core';
import { Observable, of, tap, catchError, finalize, shareReplay, Subject } from 'rxjs';
import { SutramExcelApiService } from './sutram-excel-api.service';
import { cleanString, stringSimilarity } from '../utils/normalization.utils';

export interface SutramRefOption {
  id: any;
  display: string;
  hin?: string;
  eng?: string;
  code?: string;
  raw: any;
  parentId?: any;
}

@Injectable({
  providedIn: 'root'
})
export class SutramRefCacheService {
  private cache = new Map<string, any[]>();
  private formattedCache = new Map<string, SutramRefOption[]>();
  private inFlight = new Map<string, Observable<any[]>>();
  private failedUntil = new Map<string, number>();
  private tableConfigs = new Map<string, { ref_select?: string[]; ref_data?: string }>();

  /** Emits the table name whenever a reference dataset finishes loading and caching */
  public tableLoaded$ = new Subject<string>();

  constructor(private api: SutramExcelApiService) {}

  /**
   * Registers custom display configuration (e.g. ref_select multi-columns, ref_data)
   * for a reference table and immediately re-evaluates cached formatted options.
   */
  public registerTableConfig(table: string, config: { ref_select?: string[]; ref_data?: string }): void {
    if (!table) return;
    const cleanTable = table.toLowerCase().trim();
    const existing = this.tableConfigs.get(cleanTable);
    const newSelect = config.ref_select || (config.ref_data ? [config.ref_data] : []);
    const oldSelect = existing?.ref_select || (existing?.ref_data ? [existing.ref_data] : []);
    const changed = JSON.stringify(newSelect) !== JSON.stringify(oldSelect);

    this.tableConfigs.set(cleanTable, {
      ref_select: newSelect,
      ref_data: config.ref_data
    });

    if (this.cache.has(cleanTable) && (changed || !this.formattedCache.has(cleanTable))) {
      this.buildFormattedCache(cleanTable, this.cache.get(cleanTable)!);
    }
  }

  /**
   * Checks whether reference data for a given table is currently cached in memory.
   */
  public isTableLoaded(table: string): boolean {
    if (!table) return false;
    const cleanTable = table.toLowerCase().trim();
    return this.cache.has(cleanTable);
  }

  public isLoading(table: string): boolean {
    if (!table) return false;
    const cleanTable = table.toLowerCase().trim();
    return this.inFlight.has(cleanTable);
  }

  /**
   * Loads reference data for a given table, deduplicating concurrent requests via shareReplay(1).
   */
  public loadRefData(table: string): Observable<any[]> {
    if (!table) return of([]);

    const cleanTable = table.toLowerCase().trim();
    if (this.cache.has(cleanTable)) {
      return of(this.cache.get(cleanTable)!);
    }

    if (this.inFlight.has(cleanTable)) {
      return this.inFlight.get(cleanTable)!;
    }

    const retryAt = this.failedUntil.get(cleanTable);
    if (retryAt && Date.now() < retryAt) {
      return of([]);
    }

    const obs = this.api.getRefData(cleanTable).pipe(
      tap((records: any[]) => {
        this.failedUntil.delete(cleanTable);
        this.cache.set(cleanTable, records || []);
        this.buildFormattedCache(cleanTable, records || []);
        this.tableLoaded$.next(cleanTable);
      }),
      catchError((err: any) => {
        console.error(`[SutramRefCache] Failed to load ref data for ${cleanTable}:`, err);
        this.failedUntil.set(cleanTable, Date.now() + 15000);
        return of([]);
      }),
      finalize(() => {
        this.inFlight.delete(cleanTable);
      }),
      shareReplay({ bufferSize: 1, refCount: false })
    );

    this.inFlight.set(cleanTable, obs);
    return obs;
  }

  /**
   * Preloads reference data for an array of tables in parallel
   */
  public preloadTables(tables: string[]): void {
    if (!tables || tables.length === 0) return;
    const unique = Array.from(new Set(tables.map(t => (t || '').toLowerCase().trim()).filter(Boolean)));
    for (const tbl of unique) {
      if (!this.cache.has(tbl) && !this.inFlight.has(tbl)) {
        this.loadRefData(tbl).subscribe();
      }
    }
  }

  /**
   * Formats a record following AGENTS.md Rule 8 & universal display configuration:
   * 1. Uses explicit ref_select display columns if configured.
   * 2. Uses bilingual {{ item.hin }} : {{ item.eng }} with code badge.
   * 3. Fallbacks to dynamic heuristic inspection without domain hardcoding.
   */
  public formatOption(table: string, item: any, overrideSelect?: string[]): SutramRefOption {
    if (!item) {
      return { id: null, display: '', raw: null };
    }

    const tbl = (table || '').toLowerCase().trim();
    let hin = '';
    let eng = '';
    let code = '';
    let id = item[`${tbl}_id`] ?? item.id ?? item._id ?? item.item_id ?? item.code;

    // Check registered or provided display columns configuration
    const tableCfg = this.tableConfigs.get(tbl);
    const selectCols = (overrideSelect && overrideSelect.length > 0)
      ? overrideSelect
      : (tableCfg?.ref_select && tableCfg.ref_select.length > 0)
        ? tableCfg.ref_select
        : (tableCfg?.ref_data ? [tableCfg.ref_data] : null);

    // If explicit display columns are configured, use them directly!
    if (selectCols && selectCols.length > 0) {
      const extractedVals = selectCols
        .map(c => item[c])
        .filter(v => v !== undefined && v !== null && String(v).trim() !== '');

      if (extractedVals.length > 0) {
        // Detect if any column in item looks like a code / sku for the badge
        const candidateCodeKey = Object.keys(item).find(k =>
          /code|sku|roll/i.test(k) && !/_id$/i.test(k) && k !== 'id'
        );
        if (candidateCodeKey && item[candidateCodeKey]) {
          code = String(item[candidateCodeKey]).trim();
        }

        const displayStr = extractedVals.map(v => String(v).trim()).join(' : ');

        // Universal extraction of hin & eng descriptors even with custom ref_select
        const candidateHin = item[`${tbl}_hin`] || item.name_hin || item.title_hin || item.label_hin || (selectCols.length > 1 ? item[selectCols[1]] : '') || '';
        const candidateEng = item[`${tbl}_eng`] || item.name_eng || item.title_eng || item.name || item.title || item[selectCols[0]] || '';

        return {
          id: id,
          display: displayStr,
          hin: candidateHin ? String(candidateHin).trim() : undefined,
          eng: candidateEng ? String(candidateEng).trim() : undefined,
          code: code || undefined,
          raw: item,
          parentId: item.parent_id ?? item.item_id ?? item.parent_item_id
        };
      }
    }

    // Detect field names based on schema conventions
    switch (tbl) {
      case 'mm':
        hin = item.mm_hin || '';
        eng = item.mm_eng || '';
        code = item.mm_code || '';
        id = item._id ?? item.mm_id ?? item.id;
        break;
      case 'category':
        hin = item.category_hin || '';
        eng = item.category_eng || '';
        id = item._id ?? item.category_id ?? item.id;
        break;
      case 'item':
        hin = item.item_hin || '';
        eng = item.item_eng || '';
        code = item.item_code || '';
        id = item._id ?? item.item_id ?? item.id;
        break;
      case 'subitem':
        hin = item.subitem_hin || '';
        eng = item.subitem_eng || '';
        code = item.subitem_code || '';
        id = item._id ?? item.subitem_id ?? item.id;
        break;
      case 'unit':
        hin = item.unit_full || item.unit_short || '';
        eng = item.unit_short || '';
        id = item._id ?? item.unit_id ?? item.id;
        break;
      case 'support_list':
        hin = item.list_name_hin || '';
        eng = item.list_name_eng || '';
        id = item._id ?? item.support_list_id ?? item.id;
        break;
      case 'pbk':
        hin = item.pbk_hin || '';
        eng = item.pbk_eng || '';
        code = item.roll_no ? String(item.roll_no) : '';
        id = item._id ?? item.pbk_id ?? item.id;
        break;
      case 'nimitt':
        hin = item.nimitt_hin || '';
        eng = item.nimitt_eng || '';
        code = item.roll_no ? String(item.roll_no) : '';
        id = item._id ?? item.nimitt_id ?? item.id;
        break;
      case 'state':
        hin = item.state_hin || '';
        eng = item.state_eng || '';
        code = item.state_code || '';
        id = item._id ?? item.state_id ?? item.id;
        break;
      case 'district':
        hin = item.district_hin || '';
        eng = item.district_eng || '';
        id = item._id ?? item.district_id ?? item.id;
        break;
      case 'city':
        hin = item.city_hin || '';
        eng = item.city_eng || '';
        id = item._id ?? item.city_id ?? item.id;
        break;
      case 'zone':
        hin = item.zone_hin || '';
        eng = item.zone_eng || '';
        id = item._id ?? item.zone_id ?? item.id;
        break;
      case 'country':
        hin = item.country_hin || '';
        eng = item.country_eng || '';
        id = item._id ?? item.country_id ?? item.id;
        break;
      case 'department':
        hin = item.dept_hin || item.department_hin || '';
        eng = item.dept_eng || item.department_eng || '';
        code = item.dept_code || '';
        id = item._id ?? item.dept_id ?? item.department_id ?? item.id;
        break;
      case 'product':
        hin = item.product_hin || item.product_detail || '';
        eng = item.product_eng || item.company_name || '';
        code = item.product_code || item.sr_num || '';
        id = item._id ?? item.product_id ?? item.id;
        break;
      case 'vehicle':
        hin = item.gadi_name || item.vehicle_type || '';
        eng = item.gadi_num || '';
        id = item._id ?? item.vehicle_id ?? item.id;
        break;
      default:
        hin = item[`${tbl}_hin`] || item.name_hin || item.title_hin || item.label_hin || '';
        eng = item[`${tbl}_eng`] || item.name_eng || item.title_eng || item.name || item.title || '';
        code = item[`${tbl}_code`] || item.code || item.sku || '';
        id = item._id ?? item[`${tbl}_id`] ?? item.id;

        // Dynamic inspection if standard names not found (Zero Domain Hardcoding)
        if (!hin && !eng) {
          const keys = Object.keys(item);
          const nameKey = keys.find(k =>
            /name|title|label|desc|item|party/i.test(k) && !/_id$/i.test(k) && k !== 'id'
          );
          if (nameKey && item[nameKey]) {
            eng = String(item[nameKey]);
          }
          const codeKey = keys.find(k =>
            /code|sku|roll|num/i.test(k) && !/_id$/i.test(k) && k !== 'id'
          );
          if (codeKey && item[codeKey]) {
            code = String(item[codeKey]);
          }
        }
        break;
    }

    // Build Rule 8 display string
    let display = '';
    if (hin && eng) {
      display = `${hin} : ${eng}`;
    } else {
      display = hin || eng || code || String(id || '');
    }

    if (code && !display.includes(code)) {
      display = `${display} : ${code}`;
    }

    return {
      id: id,
      display: display.trim(),
      hin: hin.trim(),
      eng: eng.trim(),
      code: code ? code.trim() : undefined,
      raw: item,
      parentId: item.parent_id ?? item.item_id ?? item.parent_item_id
    };
  }

  private buildFormattedCache(table: string, records: any[]): void {
    const formatted = (records || []).map(r => this.formatOption(table, r));
    this.formattedCache.set(table, formatted);
  }

  /**
   * Returns all formatted options for a given table, optionally filtered by parentId.
   */
  public getOptions(table: string, parentId?: any): SutramRefOption[] {
    const cleanTable = (table || '').toLowerCase().trim();
    const options = this.formattedCache.get(cleanTable) || [];

    if (parentId !== undefined && parentId !== null && parentId !== '') {
      return options.filter(opt => {
        const p = opt.parentId;
        return p !== undefined && p !== null && String(p) === String(parentId);
      });
    }

    return options;
  }

  /**
   * Bilingual autocomplete search matching English, Hindi, Roman, or Code.
   */
  public searchOptions(table: string, query: string, parentId?: any, limit: number = 25): SutramRefOption[] {
    const options = this.getOptions(table, parentId);
    const cleanQ = cleanString(query || '');

    if (!cleanQ) {
      return options.slice(0, limit);
    }

    const results: SutramRefOption[] = [];
    for (const opt of options) {
      const matchDisplay = cleanString(opt.display).includes(cleanQ);
      const matchHin = opt.hin ? cleanString(opt.hin).includes(cleanQ) : false;
      const matchEng = opt.eng ? cleanString(opt.eng).includes(cleanQ) : false;
      const matchCode = opt.code ? cleanString(opt.code).includes(cleanQ) : false;
      const matchId = opt.id !== undefined && opt.id !== null ? String(opt.id) === String(query).trim() : false;

      if (matchDisplay || matchHin || matchEng || matchCode || matchId) {
        results.push(opt);
        if (results.length >= limit) break;
      }
    }

    return results;
  }

  /**
   * Finds a reference match for a given raw input string or numeric ID.
   * Multi-tier matching strategy supporting hintId, code, bilingual split, prefix, and fuzzy similarity.
   */
  public findRefMatch(
    table: string,
    query: any,
    parentId?: any,
    hintId?: any
  ): { found: boolean; item?: any; id?: any; display?: string } {
    const cleanTable = (table || '').toLowerCase().trim();
    const options = this.getOptions(cleanTable, parentId);
    if (options.length === 0) {
      return { found: false };
    }

    // Tier 0: Direct Foreign Key Hint ID match (from verified DB record)
    if (hintId !== undefined && hintId !== null && hintId !== '') {
      const byHint = options.find(o => String(o.id) === String(hintId));
      if (byHint) {
        return { found: true, item: byHint.raw, id: byHint.id, display: byHint.display };
      }
    }

    if (query === null || query === undefined || query === '') {
      return { found: false };
    }

    const queryStr = String(query).trim();
    const cleanQ = cleanString(queryStr);

    // Tier 1: Exact numeric ID match
    const byId = options.find(o => String(o.id) === queryStr);
    if (byId) {
      return { found: true, item: byId.raw, id: byId.id, display: byId.display };
    }

    // Tier 2: Exact code match
    const byCode = options.find(o => o.code && cleanString(o.code) === cleanQ);
    if (byCode) {
      return { found: true, item: byCode.raw, id: byCode.id, display: byCode.display };
    }

    // Tier 3: Exact Hindi, English, or Formatted Display match
    const byExactName = options.find(o => {
      const h = o.hin ? cleanString(o.hin) : '';
      const e = o.eng ? cleanString(o.eng) : '';
      const d = cleanString(o.display);
      return (h && h === cleanQ) || (e && e === cleanQ) || (d && d === cleanQ);
    });
    if (byExactName) {
      return { found: true, item: byExactName.raw, id: byExactName.id, display: byExactName.display };
    }

    // Tier 3.5: Token match in multi-column display parts
    const byDisplayPart = options.find(o => {
      if (!o.display) return false;
      const parts = o.display.split(':').map(p => cleanString(p));
      return parts.includes(cleanQ);
    });
    if (byDisplayPart) {
      return { found: true, item: byDisplayPart.raw, id: byDisplayPart.id, display: byDisplayPart.display };
    }

    // Tier 4: Bilingual token splitting (e.g. "खीरा : Cucumber" vs "खीरा : Cucumber : 01")
    if (queryStr.includes(':')) {
      const parts = queryStr.split(':').map(p => cleanString(p)).filter(Boolean);
      if (parts.length >= 2) {
        const byBilingual = options.find(o => {
          const h = o.hin ? cleanString(o.hin) : '';
          const e = o.eng ? cleanString(o.eng) : '';
          if (h && e && (
            (parts[0] === h && parts[1] === e) ||
            (parts[0] === e && parts[1] === h)
          )) {
            return true;
          }
          if (o.code && parts.includes(cleanString(o.code))) {
            if (h && parts.includes(h)) return true;
            if (e && parts.includes(e)) return true;
          }
          return false;
        });
        if (byBilingual) {
          return { found: true, item: byBilingual.raw, id: byBilingual.id, display: byBilingual.display };
        }
      }
    }

    // Tier 5: Prefix / Substring match on display string
    const byPrefix = options.find(o => {
      const d = cleanString(o.display);
      return d && cleanQ && (d.startsWith(cleanQ) || cleanQ.startsWith(d));
    });
    if (byPrefix) {
      return { found: true, item: byPrefix.raw, id: byPrefix.id, display: byPrefix.display };
    }

    // Tier 6: Fuzzy similarity match (>= 0.80 confidence threshold)
    let bestMatch: SutramRefOption | null = null;
    let bestScore = 0;

    for (const opt of options) {
      const candidates = [opt.hin, opt.eng, opt.display, opt.code].filter(Boolean) as string[];
      for (const cand of candidates) {
        const score = stringSimilarity(cleanQ, cleanString(cand));
        if (score > bestScore && score >= 0.80) {
          bestScore = score;
          bestMatch = opt;
        }
      }
    }

    if (bestMatch) {
      return { found: true, item: bestMatch.raw, id: bestMatch.id, display: bestMatch.display };
    }

    return { found: false };
  }

  /**
   * Clears in-memory caches
   */
  public clearCache(): void {
    this.cache.clear();
    this.formattedCache.clear();
    this.inFlight.clear();
    this.failedUntil.clear();
  }
}
