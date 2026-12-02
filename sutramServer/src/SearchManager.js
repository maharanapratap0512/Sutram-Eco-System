/**
 * SearchManager.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Sutram Dynamic ERP — Thin Multi-Project Search & Filter Router Adapter.
 *
 * Architectural Contract (Rule 1, Rule 11):
 * - Zero SQL queries, zero dialect checks, zero duplicated filtering logic.
 * - Resolves the active project's SutramEngine via ProjectManager and delegates
 *   100% of Omni-Search, Column Discovery, and Default Filter governance directly
 *   to `engine.filters` (the Single Filter/Search Brain inside sutramEngine).
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

class SearchManager {
  constructor(projectManager) {
    if (!projectManager) throw new Error('[SearchManager] requires ProjectManager instance');
    this.projectManager = projectManager;
  }

  async _resolveEngine(projectSlug) {
    if (!projectSlug) throw new Error('[SearchManager] projectSlug is required');
    const projectEntry = await this.projectManager.getProject(projectSlug);
    if (!projectEntry || !projectEntry.engine) {
      throw new Error(`[SearchManager] Project "${projectSlug}" not loaded or does not exist`);
    }
    return projectEntry;
  }

  /**
   * Executes a universal omni-search across all tables of a project database
   * via `engine.filters.searchOmni()`.
   */
  async searchOmni({ projectSlug, query, userContext = null, limitPerTable = 15, offsetPerTable = 0, full = false } = {}) {
    const { engine } = await this._resolveEngine(projectSlug);
    return await engine.filters.searchOmni({
      query,
      userContext,
      limitPerTable,
      offsetPerTable,
      full
    });
  }

  /**
   * Retrieves searchable columns across active user tables for `@column` autocomplete.
   */
  async getSearchableColumns(projectSlug) {
    if (!projectSlug) return [];
    try {
      const { engine, excel } = await this._resolveEngine(projectSlug);
      return await engine.filters.getSearchableColumns(excel?._configs || null);
    } catch (err) {
      console.warn(`[SearchManager] getSearchableColumns error for "${projectSlug}":`, err.message);
      return [];
    }
  }

  /**
   * Retrieves configured Superior Default Filters for a table via Core ORM.
   */
  async getTableFilters(projectSlug, tableName) {
    try {
      const { engine } = await this._resolveEngine(projectSlug);
      return await engine.filters.getTableFilters(tableName);
    } catch {
      return [];
    }
  }

  /**
   * Saves or updates a table's Superior Default Filter with admin lock validation.
   */
  async saveTableFilter(projectSlug, tableName, filterData, user) {
    const { engine } = await this._resolveEngine(projectSlug);
    return await engine.filters.saveTableFilter(tableName, filterData, user);
  }

  /**
   * Deletes a table filter with admin lock validation.
   */
  async deleteTableFilter(projectSlug, filterId, user) {
    const { engine } = await this._resolveEngine(projectSlug);
    return await engine.filters.deleteTableFilter(filterId, user);
  }
}

module.exports = SearchManager;
