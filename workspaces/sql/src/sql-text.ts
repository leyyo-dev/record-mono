/** Pieces of SQL text the dialects of the drivers share. */
export interface SqlText {
  /**
   * A JSON path of checked segments (`storeCheck.path`): `$."a"."b"`, as SQL Server, MySQL and
   * Oracle write them.
   */
  jsonPath(segments: readonly string[]): string;
  /**
   * A value of a `LIKE` pattern: `%`, `_`, the escape character itself and the characters of
   * `more` escaped with `escape` (`\` by default; MySQL takes `!`, SQL Server also escapes `[`).
   */
  likeEscaped(value: string, escape?: string, more?: string): string;
}

class SqlTextImpl implements SqlText {
  jsonPath(segments: readonly string[]): string {
    return `$${segments.map((s) => `."${s}"`).join('')}`;
  }

  likeEscaped(value: string, escape = '\\', more = ''): string {
    // The characters as a class of a regular expression, those special inside a class escaped.
    const special = `${escape}%_${more}`.replace(/[\\\]^-]/g, '\\$&');
    return value.replace(new RegExp(`[${special}]`, 'g'), (c) => `${escape}${c}`);
  }
}

/** The shared pieces of SQL text. */
export const sqlText: SqlText = new SqlTextImpl();
