/** PostgreSQL 18 can retain an enforced column constraint's old name after a table rename.
 * Older servers keep attnotnull but cannot store that label. Scope the reviewed exception to plain table columns. */
export const postgresNotNullLabelsSql = `SELECT format('%I.%I|%I|%I', n.nspname, c.relname, a.attname, x.conname) AS label
  FROM pg_catalog.pg_constraint x JOIN pg_catalog.pg_class c ON c.oid=x.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=x.conkey[1]
  WHERE x.contype='n' AND x.convalidated AND x.conenforced AND a.attnotnull AND x.conislocal AND NOT x.connoinherit
    AND cardinality(x.conkey)=1 AND c.relkind='r' AND NOT c.relispartition AND n.nspname NOT LIKE 'pg_%' AND n.nspname<>'information_schema'
    AND x.conname <> c.relname||'_'||a.attname||'_not_null'
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits i WHERE c.oid IN (i.inhparent,i.inhrelid))
  ORDER BY 1`;

export function checkedNotNullLabels(labels: string[]): string[] {
  const identifier = '(?:"[A-Za-z_][A-Za-z0-9_]{0,62}"|[a-z_][a-z0-9_]{0,62})';
  const rule = new RegExp('^' + identifier + '\\.' + identifier + '\\|' + identifier + '\\|' + identifier + '$');
  if (labels.length > 512 || labels.some(name => !rule.test(name)) || new Set(labels).size !== labels.length) {
    throw Error('The source has PostgreSQL constraint names that cannot be reviewed for this downgrade.');
  }
  return [...labels].sort();
}

/** Keep every byte except the reviewed identifier on its own NOT NULL column in its own CREATE TABLE block.
 * A second appearance, a missing label, extra clauses or a different SQL line will fail the comparison. */
export const normalizeNotNullLabels = `BEGIN { FS="|"; }
FNR==NR { rules[$1 SUBSEP $2]=$3; expected++; next; }
/^CREATE (UNLOGGED )?TABLE / { table=$0; sub(/^CREATE (UNLOGGED )?TABLE /,"",table); if (!sub(/ [(]$/,"",table)) table="" }
/^[)];$/ { table="" }
{
  if (table!="" && substr($0,1,4)=="    ") {
    column=substr($0,5); sub(/ .*/,"",column); key=table SUBSEP column;
    if (key in rules) {
      suffix=" CONSTRAINT " rules[key] " NOT NULL"; comma=(substr($0,length($0))=="," ? "," : "");
      pos=length($0)-length(suffix)-length(comma)+1;
      if (pos>4 && substr($0,pos)==suffix comma) {
        if (seen[key]++) exit 2;
        $0=substr($0,1,pos-1) " NOT NULL" comma; found++;
      }
    }
  }
  print;
}
END { if (found!=expected) exit 2; }`;
