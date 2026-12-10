
import {
  StrategySearchOptions,
  StrategySearchResult,
  SEARCH_CONSTANTS,
  isCategoryRequested,
  ObservationSearchResult,
  SessionSummarySearchResult,
  UserPromptSearchResult
} from '../types.js';
import { SessionSearch } from '../../../sqlite/SessionSearch.js';
import type { BoundedPromptSearch } from '../BoundedPromptSearch.js';
import { logger } from '../../../../utils/logger.js';

export class SQLiteSearchStrategy {
  constructor(
    private sessionSearch: SessionSearch,
    private promptSearch: BoundedPromptSearch | null = null
  ) {}

  private emptyResult(strategy: 'sqlite'): StrategySearchResult {
    return {
      results: { observations: [], sessions: [], prompts: [] },
      usedChroma: false,
      strategy
    };
  }

  async search(options: StrategySearchOptions): Promise<StrategySearchResult> {
    const {
      query,
      searchType = 'all',
      obsType,
      concepts,
      files,
      limit = SEARCH_CONSTANTS.DEFAULT_LIMIT,
      offset = 0,
      project,
      projects,
      platformSource,
      dateRange,
      orderBy = 'date_desc'
    } = options;

    const searchObservations = isCategoryRequested(searchType, 'observations');
    const searchSessions = isCategoryRequested(searchType, 'sessions');
    const searchPrompts = isCategoryRequested(searchType, 'prompts');

    let observations: ObservationSearchResult[] = [];
    let sessions: SessionSummarySearchResult[] = [];
    let prompts: UserPromptSearchResult[] = [];

    const baseOptions = { limit, offset, orderBy, project, projects, platformSource, dateRange };

    logger.debug('SEARCH', 'SQLiteSearchStrategy: SQLite query', {
      searchType,
      hasQuery: !!query,
      hasDateRange: !!dateRange,
      hasProject: !!project
    });

    const obsOptions = searchObservations ? { ...baseOptions, type: obsType, concepts, files } : null;

    try {
      return await this.executeSqliteSearch(query, obsOptions, searchSessions, searchPrompts, baseOptions);
    } catch (error) {
      const errorObj = error instanceof Error ? error : new Error(String(error));
      logger.error('WORKER', 'SQLiteSearchStrategy: Search failed', {}, errorObj);
      return this.emptyResult('sqlite');
    }
  }

  private async executeSqliteSearch(
    query: string | undefined,
    obsOptions: Record<string, any> | null,
    searchSessions: boolean,
    searchPrompts: boolean,
    baseOptions: Record<string, any>
  ): Promise<StrategySearchResult> {
    let observations: ObservationSearchResult[] = [];
    let sessions: SessionSummarySearchResult[] = [];
    let prompts: UserPromptSearchResult[] = [];

    if (obsOptions) {
      observations = this.sessionSearch.searchObservations(query, obsOptions);
    }
    if (searchSessions) {
      sessions = this.sessionSearch.searchSessions(query, baseOptions);
    }
    let promptsIncomplete = false;
    if (searchPrompts) {
      // Only a query makes the prompt search a table scan; the filter-only walk is an index read.
      if (query && this.promptSearch) {
        const bounded = await this.promptSearch.search(query, baseOptions);
        prompts = bounded.prompts;
        promptsIncomplete = bounded.incomplete;
      } else {
        prompts = this.sessionSearch.searchUserPrompts(query, baseOptions);
      }
    }

    return {
      results: { observations, sessions, prompts },
      usedChroma: false,
      strategy: 'sqlite',
      ...(promptsIncomplete ? { promptsIncomplete: true } : {})
    };
  }

  findByFile(filePath: string, options: StrategySearchOptions): {
    observations: ObservationSearchResult[];
    sessions: SessionSummarySearchResult[];
  } {
    const { limit = SEARCH_CONSTANTS.DEFAULT_LIMIT, offset, project, projects, platformSource, dateRange, orderBy = 'date_desc', isFolder } = options;
    return this.sessionSearch.findByFile(filePath, { limit, offset, project, projects, platformSource, dateRange, orderBy, isFolder });
  }
}
