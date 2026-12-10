import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import {
  CONTEXT_LEXICAL_ALGORITHM_VERSION,
  boundedContextLexicalTerms,
  contextLexicalAuthorizationHash,
  contextLexicalQueryTerms,
  contextLexicalTerms,
  type ContextLexicalDocument,
  type ContextLexicalIndex,
  type ContextLexicalIndexStatus,
  type ContextLexicalKey,
  type MatchAuthorizedContextLexicalInput,
  type MatchAuthorizedContextLexicalResult,
  type RankedHeadQuery,
  type RankedLexicalMatchResult,
  type ReplaceContextLexicalIndex,
  type UpsertContextLexicalIndex,
  authorizedHeadFilterKey,
  authorizedHeadScopeKey,
  authorizedHeadWhere,
  hasRankedHeadQueryFilters,
  rankedHeadCorpusFilters,
  rankedHeadQueryWhere,
  rankedMatchOrderSql,
  type ContextSearchAfter,
  type ContextSearchSort,
  authorityEventsAfterSql,
  authorityHeadPageSql,
  authorityHeadQualifyFrom,
} from "@regenic/domain";

const HASH_PATTERN = /^[a-f0-9]{64}$/;
/** Documents indexed before this version omit filenames and attachment text. */
const LEXICAL_TEXT_VERSION = "body-filename-attachment-v1";
const MAX_DOCUMENT_CHARACTERS = 200_000;
const MAX_DOCUMENT_TERMS = 50_000;
const MAX_TERM_CHARACTERS = 128;
const MAX_DOCUMENT_TERM_OPERATIONS = 100_000;

interface LexicalMetaRow {
  generation: string;
  watermark: string;
}

interface LexicalKeyRow {
  event_id: string;
  content_hash: string;
}

interface AuthorizationStateRow {
  org_id: string;
  generation: string;
  watermark: string;
  authorization_hash: string;
  authorized_count: number;
  covered_count: number;
}

export interface SqliteContextLexicalIndexOptions {
  force_unavailable?: boolean;
}

/** The connection and its temp tables stay inside one worker. */
export class SqliteContextLexicalEngine implements ContextLexicalIndex {
  private readonly database: Database.Database;
  private readonly available: boolean;
  /** One ranked-head sync at a time. Search waits instead of scanning twice. */
  private rankedWarm: Promise<void> | null = null;

  constructor(path: string, options: SqliteContextLexicalIndexOptions = {}) {
    mkdirSync(dirname(path), { recursive: true });
    this.database = new Database(path);
    this.database.pragma("journal_mode = WAL");
    this.database.pragma("foreign_keys = ON");
    this.database.pragma("busy_timeout = 5000");
    this.database.pragma("secure_delete = ON");
    this.available = !options.force_unavailable && this.initialize();
  }

  close(): void {
    if (this.database.open) {
      this.database.close();
    }
  }

  async getStatus(orgId: string): Promise<ContextLexicalIndexStatus> {
    assertNonEmpty(orgId, "organization");
    const meta = this.meta(orgId);
    return {
      available: this.available,
      algorithm_version: CONTEXT_LEXICAL_ALGORITHM_VERSION,
      ...(meta ? { generation: meta.generation, watermark: meta.watermark } : {}),
    };
  }

  async replaceOrganization(input: ReplaceContextLexicalIndex): Promise<void> {
    assertWrite(input);
    if (!this.available) {
      return;
    }
    this.database.transaction(() => {
      this.invalidateAuthorizationCache();
      this.deleteOrganization(input.org_id);
      for (const document of sortedDocuments(input.documents)) {
        this.insertDocument(input.org_id, input.generation, document);
      }
      this.database.prepare(
        `
          INSERT INTO context_lexical_meta (
            org_id, generation, watermark, algorithm_version, text_version
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(org_id) DO UPDATE SET
            generation = excluded.generation,
            watermark = excluded.watermark,
            algorithm_version = excluded.algorithm_version,
            text_version = excluded.text_version,
            rebuild_after_id = NULL
        `,
      ).run(
        input.org_id,
        input.generation,
        input.watermark,
        CONTEXT_LEXICAL_ALGORITHM_VERSION,
        LEXICAL_TEXT_VERSION,
      );
    }).immediate();
  }

  async upsertDocuments(input: UpsertContextLexicalIndex): Promise<void> {
    assertWrite(input);
    if (!this.available) {
      return;
    }
    const meta = this.meta(input.org_id);
    if (!meta || meta.generation !== input.generation) {
      throw new Error("Context lexical index generation is not active");
    }
    this.database.transaction(() => {
      this.invalidateAuthorizationCache();
      for (const document of sortedDocuments(input.documents)) {
        const terms = indexTerms(document.text);
        const current = this.database.prepare(
          `
            SELECT rowid FROM context_lexical_documents
            WHERE org_id = ? AND generation = ? AND event_id = ?
          `,
        ).get(input.org_id, input.generation, document.event_id) as { rowid: number } | undefined;
        if (current) {
          this.database.prepare(
            `DELETE FROM context_lexical_documents_fts WHERE rowid = ?`,
          ).run(current.rowid);
          this.database.prepare(
            `DELETE FROM context_lexical_documents WHERE rowid = ?`,
          ).run(current.rowid);
        }
        if (terms) {
          this.insertDocument(input.org_id, input.generation, document, terms);
        }
      }
      this.database.prepare(
        `UPDATE context_lexical_meta SET watermark = ? WHERE org_id = ?`,
      ).run(input.watermark, input.org_id);
    }).immediate();
  }

  async matchAuthorized(
    input: MatchAuthorizedContextLexicalInput,
  ): Promise<MatchAuthorizedContextLexicalResult> {
    assertMatchShape(input);
    const status = await this.getStatus(input.org_id);
    if (!status.available || !status.generation || input.authorized.length === 0) {
      return { ...status, matched: [], covered: [] };
    }
    const expression = matchExpression(input.query);
    return this.database.transaction(() => {
      const cached = input.authorization_hash
        ? this.authorizationState(input, status)
        : null;
      let uncovered: LexicalKeyRow[];
      let coveredCount: number;
      if (cached) {
        uncovered = this.database.prepare(`
          SELECT event_id, content_hash
          FROM context_lexical_uncovered
          ORDER BY event_id, content_hash
        `).all() as LexicalKeyRow[];
        coveredCount = cached.covered_count;
      } else {
        assertAuthorization(input);
        this.database.prepare("DELETE FROM context_lexical_authorized").run();
        this.database.prepare("DELETE FROM context_lexical_uncovered").run();
        this.database.prepare("DELETE FROM context_lexical_authorization_state").run();
        const authorize = this.database.prepare(
          "INSERT INTO context_lexical_authorized (event_id, content_hash) VALUES (?, ?)",
        );
        for (const key of input.authorized) {
          authorize.run(key.event_id, key.content_hash);
        }
        uncovered = this.database.prepare(`
          SELECT a.event_id, a.content_hash
          FROM context_lexical_authorized a
          LEFT JOIN context_lexical_documents d
            ON d.org_id = ? AND d.generation = ?
            AND d.event_id = a.event_id AND d.content_hash = a.content_hash
          WHERE d.rowid IS NULL
          ORDER BY a.event_id, a.content_hash
        `).all(input.org_id, status.generation) as LexicalKeyRow[];
        coveredCount = input.authorized.length - uncovered.length;
        const saveUncovered = this.database.prepare(
          "INSERT INTO context_lexical_uncovered (event_id, content_hash) VALUES (?, ?)",
        );
        for (const key of uncovered) saveUncovered.run(key.event_id, key.content_hash);
        if (input.authorization_hash) {
          this.database.prepare(`
            INSERT INTO context_lexical_authorization_state (
              singleton, org_id, generation, watermark, authorization_hash,
              authorized_count, covered_count
            ) VALUES (1, ?, ?, ?, ?, ?, ?)
          `).run(
            input.org_id,
            status.generation,
            status.watermark ?? "",
            input.authorization_hash,
            input.authorized.length,
            coveredCount,
          );
        }
      }
      const matched = expression
        ? this.database.prepare(
          `
            SELECT d.event_id, d.content_hash
            FROM context_lexical_documents_fts f
            JOIN context_lexical_documents d ON d.rowid = f.rowid
            JOIN context_lexical_authorized a
              ON a.event_id = d.event_id AND a.content_hash = d.content_hash
            WHERE context_lexical_documents_fts MATCH ?
              AND d.org_id = ? AND d.generation = ?
            ORDER BY d.event_id, d.content_hash
          `,
        ).all(expression, input.org_id, status.generation) as LexicalKeyRow[]
        : [];
      return {
        ...status,
        covered: input.authorization_hash ? [] : sortedKeys(
          this.database.prepare(`
            SELECT d.event_id, d.content_hash
            FROM context_lexical_authorized a
            JOIN context_lexical_documents d
              ON a.event_id = d.event_id AND a.content_hash = d.content_hash
            WHERE d.org_id = ? AND d.generation = ?
            ORDER BY d.event_id, d.content_hash
          `).all(input.org_id, status.generation) as LexicalKeyRow[],
        ),
        ...(input.authorization_hash ? {
          coverage: {
            authorization_hash: input.authorization_hash,
            authorized_count: input.authorized.length,
            covered_count: coveredCount,
            complete: uncovered.length === 0,
            uncovered: sortedKeys(uncovered),
          },
        } : {}),
        matched: sortedKeys(matched),
      };
    })();
  }

  async matchRanked(
    input: RankedHeadQuery & {
      query: string;
      limit: number;
      offset?: number;
      sort?: ContextSearchSort;
      search_after?: ContextSearchAfter;
    },
  ): Promise<RankedLexicalMatchResult> {
    const status = await this.getStatus(input.org_id);
    if (!status.available || !status.generation) {
      return { available: status.available, matched: [], authorized_count: 0, covered_count: 0 };
    }
    await this.prepareRanked(input);
    const expression = matchExpression(input.query ?? "");
    const limit = Number.isSafeInteger(input.limit) && input.limit > 0 ? input.limit : 0;
    const sort = input.sort === "newest" || input.sort === "oldest" ? input.sort : "relevance";
    const offset = Number.isSafeInteger(input.offset) && (input.offset ?? 0) > 0 ? input.offset! : 0;
    const searchAfter = input.search_after;
    if (searchAfter && (
      sort === "relevance"
      || !searchAfter.event_id.trim()
      || !Number.isFinite(Date.parse(searchAfter.occurred_at))
    )) {
      throw new Error("Invalid chronological search boundary");
    }
    if (hasRankedHeadQueryFilters(input.filters) || sort !== "relevance" || offset > 0) {
      return this.matchRankedScoped(input, status.generation, expression, limit, sort, offset, searchAfter);
    }
    const counts = this.database.prepare(`
      SELECT
        (SELECT COUNT(*) FROM context_lexical_ranked_authorized) AS authorized_count,
        (SELECT COUNT(*)
          FROM context_lexical_ranked_authorized a
          JOIN context_lexical_documents d
            ON d.event_id = a.event_id AND d.content_hash = a.content_hash
          WHERE d.org_id = ? AND d.generation = ?) AS covered_count
    `).get(input.org_id, status.generation) as { authorized_count: number; covered_count: number };
    const matched = expression && limit > 0
      ? this.database.prepare(`
          SELECT d.event_id, d.content_hash
          FROM context_lexical_documents_fts f
          JOIN context_lexical_documents d ON d.rowid = f.rowid
          JOIN context_lexical_ranked_authorized a
            ON a.event_id = d.event_id AND a.content_hash = d.content_hash
          WHERE context_lexical_documents_fts MATCH ?
            AND d.org_id = ? AND d.generation = ?
          ORDER BY bm25(context_lexical_documents_fts), d.event_id
          LIMIT ?
        `).all(expression, input.org_id, status.generation, limit) as LexicalKeyRow[]
      : [];
    return {
      available: true,
      generation: status.generation,
      matched,
      authorized_count: counts.authorized_count,
      covered_count: counts.covered_count,
    };
  }

  private matchRankedScoped(
    input: RankedHeadQuery,
    generation: string,
    expression: string | null,
    limit: number,
    sort: ContextSearchSort = "relevance",
    offset = 0,
    searchAfter?: ContextSearchAfter,
  ): RankedLexicalMatchResult {
    const where = rankedHeadQueryWhere(input.org_id, input.filters);
    const order = rankedMatchOrderSql(sort);
    return withAttachedAuthority(this.database, input.authority_path, () => {
      // A request filter narrows the corpus, so its count still reads the authority
      // rows that pass it. With no such filter the ranked table is already that
      // corpus, and counting it locally matches the authority join.
      const counts = hasRankedHeadQueryFilters(input.filters)
        ? this.database.prepare(`
            SELECT COUNT(*) AS authorized_count,
              COUNT(d.event_id) AS covered_count
            FROM regenic_auth.events e
            CROSS JOIN context_lexical_ranked_authorized a
              ON a.event_id = e.id AND a.content_hash = e.content_hash
            LEFT JOIN context_lexical_documents d
              ON d.org_id = ? AND d.generation = ?
              AND d.event_id = a.event_id AND d.content_hash = a.content_hash
            WHERE ${where.sql}
          `).get(input.org_id, generation, ...where.params) as {
            authorized_count: number;
            covered_count: number;
          }
        : this.database.prepare(`
            SELECT
              (SELECT COUNT(*) FROM context_lexical_ranked_authorized) AS authorized_count,
              (SELECT COUNT(*)
                FROM context_lexical_ranked_authorized a
                JOIN context_lexical_documents d
                  ON d.event_id = a.event_id AND d.content_hash = a.content_hash
                WHERE d.org_id = ? AND d.generation = ?) AS covered_count
          `).get(input.org_id, generation) as {
            authorized_count: number;
            covered_count: number;
          };
      let matched: LexicalKeyRow[] = [];
      if (expression && limit > 0 && (sort === "newest" || sort === "oldest")) {
        // Materialize the small FTS hit set before joining event metadata. Without
        // this boundary SQLite can choose the occurred_at index first and test
        // every event against FTS, turning a selective lookup into an org scan.
        const direction = sort === "newest" ? "DESC" : "ASC";
        const after = searchAfter
          ? {
              sql: sort === "newest"
                ? `AND (
                    julianday(e.occurred_at) < julianday(?)
                    OR (julianday(e.occurred_at) = julianday(?) AND hits.event_id > ?)
                  )`
                : `AND (
                    julianday(e.occurred_at) > julianday(?)
                    OR (julianday(e.occurred_at) = julianday(?) AND hits.event_id > ?)
                  )`,
              params: [searchAfter.occurred_at, searchAfter.occurred_at, searchAfter.event_id],
            }
          : { sql: "", params: [] };
        matched = this.database.prepare(`
            WITH lexical_hits AS MATERIALIZED (
              SELECT d.event_id, d.content_hash
              FROM context_lexical_documents_fts f
              JOIN context_lexical_documents d ON d.rowid = f.rowid
              JOIN context_lexical_ranked_authorized a
                ON a.event_id = d.event_id AND a.content_hash = d.content_hash
              WHERE context_lexical_documents_fts MATCH ?
                AND d.org_id = ? AND d.generation = ?
            )
            SELECT hits.event_id, hits.content_hash
            FROM lexical_hits hits
            JOIN regenic_auth.events e
              ON e.id = hits.event_id AND e.content_hash = hits.content_hash
            WHERE ${where.sql}
            ${after.sql}
            ORDER BY julianday(e.occurred_at) ${direction}, hits.event_id
            LIMIT ?
            OFFSET ?
          `).all(
            expression,
            input.org_id,
            generation,
            ...where.params,
            ...after.params,
            limit,
            offset,
          ) as LexicalKeyRow[];
      } else if (expression && limit > 0) {
        matched = this.database.prepare(`
            SELECT d.event_id, d.content_hash
            FROM regenic_auth.events e
            CROSS JOIN context_lexical_ranked_authorized a
              ON a.event_id = e.id AND a.content_hash = e.content_hash
            JOIN context_lexical_documents d
              ON d.org_id = ? AND d.generation = ?
              AND d.event_id = a.event_id AND d.content_hash = a.content_hash
            JOIN context_lexical_documents_fts f ON f.rowid = d.rowid
            WHERE ${where.sql}
              AND context_lexical_documents_fts MATCH ?
            ORDER BY ${order}
            LIMIT ?
            OFFSET ?
          `).all(input.org_id, generation, ...where.params, expression, limit, offset) as LexicalKeyRow[];
      }
      return {
        available: true,
        generation,
        matched,
        authorized_count: counts.authorized_count,
        covered_count: counts.covered_count,
      };
    });
  }

  async ensureGeneration(input: {
    org_id: string;
    generation: string;
    watermark: string;
  }): Promise<void> {
    assertNonEmpty(input?.org_id, "organization");
    assertNonEmpty(input?.generation, "generation");
    assertNonEmpty(input?.watermark, "watermark");
    if (!this.available) {
      return;
    }
    const row = this.database.prepare(
      `
        SELECT generation, algorithm_version
        FROM context_lexical_meta
        WHERE org_id = ?
      `,
    ).get(input.org_id) as { generation: string; algorithm_version: string } | undefined;
    if (
      row?.generation === input.generation &&
      row.algorithm_version === CONTEXT_LEXICAL_ALGORITHM_VERSION
    ) {
      return;
    }
    this.database.transaction(() => {
      this.invalidateAuthorizationCache();
      this.database.prepare(
        `
          INSERT INTO context_lexical_meta (
            org_id, generation, watermark, algorithm_version, text_version, rebuild_after_id
          ) VALUES (?, ?, ?, ?, NULL, NULL)
          ON CONFLICT(org_id) DO UPDATE SET
            generation = excluded.generation,
            watermark = excluded.watermark,
            algorithm_version = excluded.algorithm_version,
            text_version = NULL,
            rebuild_after_id = NULL
        `,
      ).run(
        input.org_id,
        input.generation,
        input.watermark,
        CONTEXT_LEXICAL_ALGORITHM_VERSION,
      );
    }).immediate();
  }

  async rebuildCursor(orgId: string): Promise<string | null> {
    assertNonEmpty(orgId, "organization");
    if (!this.available) {
      return null;
    }
    const row = this.database.prepare(
      `
        SELECT rebuild_after_id
        FROM context_lexical_meta
        WHERE org_id = ? AND algorithm_version = ?
      `,
    ).get(orgId, CONTEXT_LEXICAL_ALGORITHM_VERSION) as { rebuild_after_id: string | null } | undefined;
    return row?.rebuild_after_id ?? null;
  }

  async noteRebuildCursor(
    orgId: string,
    afterEventId: string | null,
    complete: boolean,
  ): Promise<void> {
    assertNonEmpty(orgId, "organization");
    if (!complete && !afterEventId?.trim()) {
      throw new Error("Context lexical rebuild cursor is required");
    }
    if (!this.available) {
      return;
    }
    this.database.transaction(() => {
      this.invalidateAuthorizationCache();
      if (complete) {
        const generation = this.meta(orgId)?.generation;
        if (generation) {
          this.deleteOtherGenerations(orgId, generation);
        }
        this.database.prepare(
          `
            UPDATE context_lexical_meta
            SET text_version = ?, rebuild_after_id = NULL
            WHERE org_id = ? AND algorithm_version = ?
          `,
        ).run(LEXICAL_TEXT_VERSION, orgId, CONTEXT_LEXICAL_ALGORITHM_VERSION);
        return;
      }
      this.database.prepare(
        `
          UPDATE context_lexical_meta
          SET rebuild_after_id = ?
          WHERE org_id = ? AND algorithm_version = ?
        `,
      ).run(afterEventId, orgId, CONTEXT_LEXICAL_ALGORITHM_VERSION);
    }).immediate();
  }

  async needsTextRebuild(orgId: string): Promise<boolean> {
    assertNonEmpty(orgId, "organization");
    if (!this.available) return false;
    const row = this.database.prepare(
      `
        SELECT text_version
        FROM context_lexical_meta
        WHERE org_id = ? AND algorithm_version = ?
      `,
    ).get(orgId, CONTEXT_LEXICAL_ALGORITHM_VERSION) as { text_version: string | null } | undefined;
    return row !== undefined && row.text_version !== LEXICAL_TEXT_VERSION;
  }

  async clearOrganization(orgId: string): Promise<void> {
    assertNonEmpty(orgId, "organization");
    if (!this.available) {
      return;
    }
    this.database.transaction(() => this.deleteOrganization(orgId)).immediate();
    this.database.pragma("wal_checkpoint(TRUNCATE)");
    this.database.exec("VACUUM");
  }

  private initialize(): boolean {
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS context_lexical_meta (
          org_id TEXT PRIMARY KEY,
          generation TEXT NOT NULL,
          watermark TEXT NOT NULL,
          algorithm_version TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS context_lexical_documents (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          org_id TEXT NOT NULL,
          generation TEXT NOT NULL,
          event_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          UNIQUE (org_id, generation, event_id)
        );

        CREATE INDEX IF NOT EXISTS context_lexical_documents_lookup_idx
          ON context_lexical_documents (org_id, generation, event_id, content_hash);

        CREATE VIRTUAL TABLE IF NOT EXISTS context_lexical_documents_fts
          USING fts5(terms, tokenize = 'unicode61 remove_diacritics 2');

        CREATE TABLE IF NOT EXISTS context_lexical_ranked_scope (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          org_id TEXT NOT NULL,
          generation TEXT NOT NULL,
          filter_key TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          head_sequence INTEGER,
          head_count INTEGER
        );

        CREATE TABLE IF NOT EXISTS context_lexical_ranked_authorized (
          event_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (event_id, content_hash)
        ) WITHOUT ROWID;

        CREATE TEMP TABLE IF NOT EXISTS context_lexical_head_tail (
          event_id TEXT PRIMARY KEY
        ) WITHOUT ROWID;

        CREATE TEMP TABLE IF NOT EXISTS context_lexical_authorized (
          event_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (event_id, content_hash)
        ) WITHOUT ROWID;

        CREATE TEMP TABLE IF NOT EXISTS context_lexical_uncovered (
          event_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (event_id, content_hash)
        ) WITHOUT ROWID;

        CREATE TEMP TABLE IF NOT EXISTS context_lexical_authorization_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          org_id TEXT NOT NULL,
          generation TEXT NOT NULL,
          watermark TEXT NOT NULL,
          authorization_hash TEXT NOT NULL,
          authorized_count INTEGER NOT NULL CHECK (authorized_count >= 0),
          covered_count INTEGER NOT NULL CHECK (
            covered_count >= 0 AND covered_count <= authorized_count
          )
        );
      `);
      const columns = this.database.prepare("PRAGMA table_info(context_lexical_meta)").all() as Array<{
        name: string;
      }>;
      if (!columns.some((column) => column.name === "text_version")) {
        this.database.exec("ALTER TABLE context_lexical_meta ADD COLUMN text_version TEXT");
      }
      if (!columns.some((column) => column.name === "rebuild_after_id")) {
        this.database.exec("ALTER TABLE context_lexical_meta ADD COLUMN rebuild_after_id TEXT");
      }
      return true;
    } catch (error) {
      if (error instanceof Error && /fts5|no such module/i.test(error.message)) {
        return false;
      }
      throw error;
    }
  }

  private meta(orgId: string): LexicalMetaRow | null {
    if (!this.available) {
      return null;
    }
    return (this.database.prepare(
      `
        SELECT generation, watermark FROM context_lexical_meta
        WHERE org_id = ? AND algorithm_version = ?
      `,
    ).get(orgId, CONTEXT_LEXICAL_ALGORITHM_VERSION) as LexicalMetaRow | undefined) ?? null;
  }

  private insertDocument(
    orgId: string,
    generation: string,
    document: ContextLexicalDocument,
    preparedTerms = indexTerms(document.text),
  ): void {
    if (!preparedTerms) {
      return;
    }
    const result = this.database.prepare(
      `
        INSERT INTO context_lexical_documents (
          org_id, generation, event_id, content_hash
        ) VALUES (?, ?, ?, ?)
      `,
    ).run(orgId, generation, document.event_id, document.content_hash);
    this.database.prepare(
      `INSERT INTO context_lexical_documents_fts (rowid, terms) VALUES (?, ?)`,
    ).run(Number(result.lastInsertRowid), preparedTerms.join(" "));
  }

  private deleteOtherGenerations(orgId: string, generation: string): void {
    const rows = this.database.prepare(
      `
        SELECT rowid FROM context_lexical_documents
        WHERE org_id = ? AND generation != ?
      `,
    ).all(orgId, generation) as Array<{ rowid: number }>;
    for (const row of rows) {
      this.database.prepare(
        `DELETE FROM context_lexical_documents_fts WHERE rowid = ?`,
      ).run(row.rowid);
    }
    this.database.prepare(
      `DELETE FROM context_lexical_documents WHERE org_id = ? AND generation != ?`,
    ).run(orgId, generation);
  }

  private deleteOrganization(orgId: string): void {
    this.invalidateAuthorizationCache();
    const rows = this.database.prepare(
      `SELECT rowid FROM context_lexical_documents WHERE org_id = ?`,
    ).all(orgId) as Array<{ rowid: number }>;
    for (const row of rows) {
      this.database.prepare(
        `DELETE FROM context_lexical_documents_fts WHERE rowid = ?`,
      ).run(row.rowid);
    }
    this.database.prepare(`DELETE FROM context_lexical_documents WHERE org_id = ?`).run(orgId);
    this.database.prepare(`DELETE FROM context_lexical_meta WHERE org_id = ?`).run(orgId);
    this.database.prepare("DELETE FROM context_lexical_ranked_authorized").run();
    this.database.prepare("DELETE FROM context_lexical_ranked_scope").run();
  }

  private authorizationState(
    input: MatchAuthorizedContextLexicalInput,
    status: ContextLexicalIndexStatus,
  ): AuthorizationStateRow | null {
    const state = this.database.prepare(`
      SELECT org_id, generation, watermark, authorization_hash,
        authorized_count, covered_count
      FROM context_lexical_authorization_state
      WHERE singleton = 1
    `).get() as AuthorizationStateRow | undefined;
    return state
      && state.org_id === input.org_id
      && state.generation === status.generation
      && state.watermark === (status.watermark ?? "")
      && state.authorization_hash === input.authorization_hash
      && state.authorized_count === input.authorized.length
      ? state
      : null;
  }

  private invalidateAuthorizationCache(): void {
    this.database.prepare("DELETE FROM context_lexical_authorization_state").run();
    this.database.prepare("DELETE FROM context_lexical_uncovered").run();
    this.database.prepare("DELETE FROM context_lexical_authorized").run();
  }

  /**
   * Build the persistent ranked head set. Startup and search share one run.
   * An unrelated authority write does not reread every blob.
   */
  async prepareRanked(input: RankedHeadQuery): Promise<void> {
    if (this.rankedWarm) {
      await this.rankedWarm;
      return this.prepareRanked(input);
    }
    let resolveWaiters: () => void = () => {};
    let rejectWaiters: (error: unknown) => void = () => {};
    const gate = new Promise<void>((resolve, reject) => {
      resolveWaiters = resolve;
      rejectWaiters = reject;
    });
    this.rankedWarm = gate;
    void gate.catch(() => {});
    try {
      await this.maintainRanked(input);
      resolveWaiters();
    } catch (error) {
      rejectWaiters(error);
      throw error;
    } finally {
      if (this.rankedWarm === gate) this.rankedWarm = null;
    }
  }

  private async maintainRanked(input: RankedHeadQuery): Promise<void> {
    const status = await this.getStatus(input.org_id);
    if (!status.available || !status.generation) return;
    const corpusFilters = rankedHeadCorpusFilters(input.filters);
    const filterKey = authorizedHeadFilterKey(input.org_id, corpusFilters, status.generation);
    const scopeKey = authorizedHeadScopeKey(input.stamp, input.org_id, corpusFilters, status.generation);
    const where = authorizedHeadWhere(input.org_id, corpusFilters);
    const persisted = this.rankedScope();
    const reusable = Boolean(
      persisted
      && persisted.org_id === input.org_id
      && persisted.generation === status.generation
      && persisted.filter_key === filterKey,
    );
    if (!reusable) {
      const marker = this.readHeadMarker(input.authority_path, input.org_id);
      await this.replaceRankedAuthorized(where, input.authority_path, input.org_id);
      this.saveRankedScope(input.org_id, status.generation, filterKey, scopeKey, marker);
    } else if (persisted!.scope_key !== scopeKey) {
      const marker = this.readHeadMarker(input.authority_path, input.org_id);
      if (!this.headMarkerMatches(persisted!, marker)) {
        this.syncRankedAuthorized(
          where,
          input.authority_path,
          input.org_id,
          persisted!.head_sequence,
          persisted!.head_count,
        );
      }
      this.saveRankedScope(input.org_id, status.generation, filterKey, scopeKey, marker);
    }
  }

  private headMarkerMatches(
    saved: { head_sequence: number | null; head_count: number | null },
    marker: { sequence: number | null; count: number },
  ): boolean {
    return saved.head_count != null
      && saved.head_count === marker.count
      && saved.head_sequence === marker.sequence;
  }

  private readHeadMarker(authorityPath: string, orgId: string): { sequence: number | null; count: number } {
    return withAttachedAuthority(this.database, authorityPath, () => {
      const hasSequence = this.database.prepare(
        "SELECT 1 FROM pragma_table_info('events', 'regenic_auth') WHERE name = 'sequence'",
      ).get();
      const sequence = hasSequence
        ? this.database.prepare("SELECT MAX(sequence) FROM regenic_auth.events").pluck().get() as number | null
        : null;
      const count = this.database.prepare(
        "SELECT COUNT(*) FROM regenic_auth.source_heads WHERE org_id = ?",
      ).pluck().get(orgId) as number;
      return { sequence: sequence ?? null, count };
    });
  }

  private async replaceRankedAuthorized(
    where: { sql: string; params: unknown[] },
    authorityPath: string,
    orgId: string,
  ): Promise<void> {
    this.database.prepare("DELETE FROM context_lexical_ranked_authorized").run();
    let source = "";
    let externalId = "";
    const pageSize = 512;
    for (;;) {
      const done = withAttachedAuthority(this.database, authorityPath, () => {
        this.database.prepare("DELETE FROM context_lexical_head_tail").run();
        const rows = this.database.prepare(authorityHeadPageSql()).all(
          orgId, source, externalId, pageSize,
        ) as Array<{ source: string; external_id: string; event_id: string }>;
        if (rows.length === 0) return true;
        const insertId = this.database.prepare(
          "INSERT OR IGNORE INTO context_lexical_head_tail(event_id) VALUES (?)",
        );
        for (const row of rows) insertId.run(row.event_id);
        this.database.prepare(`
          INSERT OR IGNORE INTO context_lexical_ranked_authorized (event_id, content_hash)
          SELECT DISTINCT e.id, e.content_hash
          ${authorityHeadQualifyFrom(where.sql, "context_lexical_head_tail")}
        `).run(...where.params);
        const last = rows[rows.length - 1]!;
        if (last.source === source && last.external_id === externalId) {
          throw new Error("lexical head cursor did not advance");
        }
        source = last.source;
        externalId = last.external_id;
        return rows.length < pageSize;
      });
      if (done) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private syncRankedAuthorized(
    where: { sql: string; params: unknown[] },
    authorityPath: string,
    orgId: string,
    previousSequence: number | null,
    previousHeadCount: number | null,
  ): void {
    withAttachedAuthority(this.database, authorityPath, () => {
      const liveHeadCount = this.database.prepare(
        "SELECT COUNT(*) FROM regenic_auth.source_heads WHERE org_id = ?",
      ).pluck().get(orgId) as number;
      // A fallen head count means a head disappeared without a newer event.
      // The log tail cannot name it, so this case still checks every ranked row.
      // Appending and replacing heads only touches identities in the tail.
      const fullSweep = previousSequence == null
        || (previousHeadCount != null && liveHeadCount < previousHeadCount);
      if (fullSweep) {
        this.database.prepare(`
          DELETE FROM context_lexical_ranked_authorized
          WHERE event_id IN (
            SELECT a.event_id FROM context_lexical_ranked_authorized a
            WHERE NOT EXISTS (
              SELECT 1 FROM regenic_auth.source_heads h
              WHERE h.org_id = ? AND h.current_event_id = a.event_id
            )
          )
        `).run(orgId);
      } else {
        this.database.exec(`
          CREATE TEMP TABLE IF NOT EXISTS context_lexical_touched_identity (
            source TEXT NOT NULL,
            external_id TEXT NOT NULL,
            PRIMARY KEY (source, external_id)
          ) WITHOUT ROWID
        `);
        this.database.prepare("DELETE FROM context_lexical_touched_identity").run();
        this.database.prepare(`
          INSERT INTO context_lexical_touched_identity (source, external_id)
          SELECT DISTINCT source, external_id
          FROM regenic_auth.events
          WHERE org_id = ? AND sequence > ?
        `).run(orgId, previousSequence);
        this.database.prepare(`
          DELETE FROM context_lexical_ranked_authorized
          WHERE event_id IN (
            SELECT old.id
            FROM context_lexical_touched_identity AS touched
            CROSS JOIN regenic_auth.events AS old
              ON old.org_id = ?
              AND old.source = touched.source
              AND old.external_id = touched.external_id
            WHERE EXISTS (
                SELECT 1 FROM context_lexical_ranked_authorized a
                WHERE a.event_id = old.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM regenic_auth.source_heads h
                WHERE h.org_id = old.org_id AND h.current_event_id = old.id
              )
          )
        `).run(orgId);
      }
      this.database.prepare("DELETE FROM context_lexical_head_tail").run();
      if (previousSequence == null) {
        this.database.prepare(`
          INSERT INTO context_lexical_head_tail(event_id)
          SELECT DISTINCT h.current_event_id
          FROM regenic_auth.source_heads h
          WHERE h.org_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM context_lexical_ranked_authorized a WHERE a.event_id = h.current_event_id
            )
        `).run(orgId);
      } else {
        this.database.prepare(`
          INSERT INTO context_lexical_head_tail(event_id)
          ${authorityEventsAfterSql()}
        `).run(orgId, previousSequence);
      }
      this.database.prepare(`
        INSERT OR IGNORE INTO context_lexical_ranked_authorized (event_id, content_hash)
        SELECT DISTINCT e.id, e.content_hash
        ${authorityHeadQualifyFrom(where.sql, "context_lexical_head_tail")}
      `).run(...where.params);
    });
  }

  private rankedScope(): {
    org_id: string;
    generation: string;
    filter_key: string;
    scope_key: string;
    head_sequence: number | null;
    head_count: number | null;
  } | undefined {
    return this.database.prepare(`
      SELECT org_id, generation, filter_key, scope_key, head_sequence, head_count
      FROM context_lexical_ranked_scope WHERE singleton = 1
    `).get() as {
      org_id: string;
      generation: string;
      filter_key: string;
      scope_key: string;
      head_sequence: number | null;
      head_count: number | null;
    } | undefined;
  }

  private saveRankedScope(
    orgId: string,
    generation: string,
    filterKey: string,
    scopeKey: string,
    marker: { sequence: number | null; count: number },
  ): void {
    this.database.prepare(`
      INSERT INTO context_lexical_ranked_scope (
        singleton, org_id, generation, filter_key, scope_key, head_sequence, head_count
      ) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET
        org_id = excluded.org_id,
        generation = excluded.generation,
        filter_key = excluded.filter_key,
        scope_key = excluded.scope_key,
        head_sequence = excluded.head_sequence,
        head_count = excluded.head_count
    `).run(orgId, generation, filterKey, scopeKey, marker.sequence, marker.count);
  }
}

function withAttachedAuthority<T>(db: Database.Database, path: string, run: () => T): T {
  if (!path || path === ":memory:" || path.includes("\0")) {
    throw new Error("Authority database path cannot be attached");
  }
  const attached = db.prepare("SELECT 1 FROM pragma_database_list WHERE name = 'regenic_auth'").get();
  if (attached) db.exec("DETACH DATABASE regenic_auth");
  db.prepare("ATTACH DATABASE ? AS regenic_auth").run(path);
  try {
    return run();
  } finally {
    db.exec("DETACH DATABASE regenic_auth");
  }
}

function matchExpression(query: string): string | null {
  const terms = contextLexicalQueryTerms(query);
  return terms.length === 0
    ? null
    : terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
}

function indexTerms(text: string): string[] | null {
  if (text.length > MAX_DOCUMENT_CHARACTERS) {
    return null;
  }
  const terms = boundedContextLexicalTerms(
    text,
    MAX_DOCUMENT_TERMS,
    MAX_DOCUMENT_TERM_OPERATIONS,
  );
  if (!terms || terms.some((term) => term.length > MAX_TERM_CHARACTERS)) {
    return null;
  }
  return terms;
}

function assertWrite(input: ReplaceContextLexicalIndex | UpsertContextLexicalIndex): void {
  assertNonEmpty(input?.org_id, "organization");
  assertNonEmpty(input?.generation, "generation");
  assertNonEmpty(input?.watermark, "watermark");
  if (!Array.isArray(input.documents)) {
    throw new Error("Invalid Context lexical documents");
  }
  assertUniqueKeys(input.documents);
  if (new Set(input.documents.map((document) => document.event_id)).size !== input.documents.length) {
    throw new Error("Duplicate Context lexical document Event ID");
  }
  for (const document of input.documents) {
    if (typeof document.text !== "string") {
      throw new Error("Invalid Context lexical document text");
    }
    assertKey(document);
  }
}

function assertMatchShape(input: MatchAuthorizedContextLexicalInput): void {
  assertNonEmpty(input?.org_id, "organization");
  if (typeof input.query !== "string" || input.query.length > 8_000) {
    throw new Error("Invalid Context lexical query");
  }
  if (!Array.isArray(input.authorized)) {
    throw new Error("Invalid authorized Context lexical keys");
  }
  if (
    input.authorization_hash !== undefined
    && !HASH_PATTERN.test(input.authorization_hash)
  ) {
    throw new Error("Invalid Context lexical authorization hash");
  }
}

function assertAuthorization(input: MatchAuthorizedContextLexicalInput): void {
  assertUniqueKeys(input.authorized);
  for (const key of input.authorized) {
    assertKey(key);
  }
  if (
    input.authorization_hash !== undefined
    && (
      input.authorization_hash !== contextLexicalAuthorizationHash(input.authorized)
    )
  ) {
    throw new Error("Invalid Context lexical authorization hash");
  }
}

function assertUniqueKeys(keys: ContextLexicalKey[]): void {
  if (new Set(keys.map(keyOf)).size !== keys.length) {
    throw new Error("Duplicate Context lexical key");
  }
}

function assertKey(key: ContextLexicalKey): void {
  assertNonEmpty(key?.event_id, "Event ID");
  if (!HASH_PATTERN.test(key?.content_hash ?? "")) {
    throw new Error("Invalid Context lexical content hash");
  }
}

function assertNonEmpty(value: string | undefined, label: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid Context lexical ${label}`);
  }
}

function sortedDocuments(documents: ContextLexicalDocument[]): ContextLexicalDocument[] {
  return [...documents].sort((left, right) => compareKeys(left, right));
}

function sortedKeys(keys: ContextLexicalKey[]): ContextLexicalKey[] {
  return [...keys].sort(compareKeys);
}

function compareKeys(left: ContextLexicalKey, right: ContextLexicalKey): number {
  return left.event_id.localeCompare(right.event_id)
    || left.content_hash.localeCompare(right.content_hash);
}

function keyOf(key: ContextLexicalKey): string {
  return `${key.event_id}\u0000${key.content_hash}`;
}
