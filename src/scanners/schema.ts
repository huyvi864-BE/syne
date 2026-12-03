import path from 'node:path';
import {
  compareAscii,
  normalizePosixPath,
  type DataModel,
  type FieldKeyKind,
  type ModelField,
  type ModelRelation,
} from '../schema/snapshot.js';
import {
  mapBounded,
  readTextFileSafe,
  stripJsComments,
  stripPythonComments,
  stripSqlComments,
  type ScanFileCache,
} from './files.js';

export interface SchemaScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate schema/migration/ORM file paths (POSIX relative to rootDir). */
  files: readonly string[];
  /** Optional shared per-scan file cache. */
  cache?: ScanFileCache;
}

export interface SchemaScanResult {
  models: DataModel[];
  detectedFrameworks?: string[];
}

export interface SchemaScanner {
  scan(options: SchemaScanOptions): Promise<SchemaScanResult>;
}

const PRISMA_SCALARS = new Set([
  'String',
  'Boolean',
  'Int',
  'BigInt',
  'Float',
  'Decimal',
  'DateTime',
  'Json',
  'Bytes',
  'Unsupported',
]);

interface PrismaBlock {
  kind: 'model' | 'enum';
  name: string;
  body: string;
}

function extractPrismaBlocks(content: string): PrismaBlock[] {
  const blocks: PrismaBlock[] = [];
  const headerRe = /^\s*(model|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm;

  for (const m of content.matchAll(headerRe)) {
    const kind = (m[1] ?? 'model') as 'model' | 'enum';
    const name = m[2] ?? '';
    const openBraceIdx = (m.index ?? 0) + m[0].length - 1;
    let depth = 0;
    let closeBraceIdx = -1;

    for (let i = openBraceIdx; i < content.length; i++) {
      const ch = content[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          closeBraceIdx = i;
          break;
        }
      }
    }

    if (closeBraceIdx > openBraceIdx) {
      blocks.push({
        kind,
        name,
        body: content.slice(openBraceIdx + 1, closeBraceIdx),
      });
    }
  }

  return blocks;
}

function parsePrismaFile(source: string, content: string): DataModel[] {
  const blocks = extractPrismaBlocks(content);
  const modelNames = new Set(blocks.filter((b) => b.kind === 'model').map((b) => b.name));
  const enumNames = new Set(blocks.filter((b) => b.kind === 'enum').map((b) => b.name));
  const models: DataModel[] = [];

  for (const block of blocks) {
    if (block.kind === 'enum') {
      const fields: ModelField[] = [];
      for (const rawLine of block.body.split(/\r?\n/)) {
        const line = rawLine.replace(/\/\/.*$/, '').trim();
        if (!line || line.startsWith('@@')) continue;
        const val = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(line)?.[1];
        if (val) fields.push({ name: val, type: 'enum' });
      }
      models.push({
        name: block.name,
        kind: 'enum',
        fields: fields.sort((a, b) => compareAscii(a.name, b.name)),
        relations: [],
        source,
      });
      continue;
    }

    const fields: ModelField[] = [];
    const relations = new Map<string, ModelRelation>();
    const fkFieldNames = new Set<string>();

    for (const rawLine of block.body.split(/\r?\n/)) {
      const line = rawLine.replace(/\/\/.*$/, '').trim();
      if (!line || line.startsWith('@@')) continue;

      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*(?:\[\]|\?)?)(.*)$/.exec(
        line,
      );
      if (!fieldMatch?.[1] || !fieldMatch[2]) continue;

      const fieldName = fieldMatch[1];
      const rawType = fieldMatch[2];
      const attrs = fieldMatch[3] ?? '';
      const isList = rawType.endsWith('[]');
      const isNullable = rawType.endsWith('?');
      const baseType = rawType.replace(/(?:\[\]|\?)$/, '');

      const hasRelationAttr = /@relation\b/.test(attrs);
      const isModelRef =
        !PRISMA_SCALARS.has(baseType) && !enumNames.has(baseType) && (hasRelationAttr || modelNames.has(baseType));

      if (isModelRef) {
        const fkMatch = /@relation\s*\([^)]*\bfields\s*:\s*\[\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(
          attrs,
        );
        const fkCol = fkMatch?.[1];
        if (fkCol) fkFieldNames.add(fkCol);

        const relKind: ModelRelation['kind'] = isList
          ? '1:N'
          : fkCol
            ? 'N:1'
            : '1:1';
        const rel: ModelRelation = {
          target: baseType,
          kind: relKind,
          ...(fkCol !== undefined ? { field: fkCol } : {}),
        };
        relations.set(`${rel.target}\0${rel.kind}\0${rel.field ?? ''}`, rel);
        continue;
      }

      let key: FieldKeyKind | undefined;
      if (/@id\b/.test(attrs)) key = 'pk';
      else if (/@unique\b/.test(attrs)) key = 'unique';

      fields.push({
        name: fieldName,
        type: baseType,
        ...(key !== undefined ? { key } : {}),
        ...(isNullable ? { nullable: true } : {}),
      });
    }

    // Capture @unique/@id columns before marking FK columns so 1:1 relations stay accurate.
    const uniqueFkCols = new Set(
      fields.filter((f) => f.key === 'unique' || f.key === 'pk').map((f) => f.name),
    );

    for (const field of fields) {
      if (fkFieldNames.has(field.name) && field.key !== 'pk') {
        field.key = 'fk';
      }
    }

    const normalizedRelations = [...relations.values()].map((rel) => {
      if (rel.kind === 'N:1' && rel.field && uniqueFkCols.has(rel.field)) {
        return { ...rel, kind: '1:1' as const };
      }
      return rel;
    });

    models.push({
      name: block.name,
      kind: 'model',
      fields: fields.sort((a, b) => compareAscii(a.name, b.name)),
      relations: normalizedRelations.sort((a, b) => {
        const tCmp = compareAscii(a.target, b.target);
        if (tCmp !== 0) return tCmp;
        const kCmp = compareAscii(a.kind, b.kind);
        return kCmp !== 0 ? kCmp : compareAscii(a.field ?? '', b.field ?? '');
      }),
      source,
    });
  }

  return models;
}

function cleanSqlIdentifier(raw: string): string {
  const withoutSchema = raw.trim().split('.').pop() ?? raw.trim();
  return withoutSchema.replace(/^[`"\[]+|[`"\]]+$/g, '').trim();
}

function splitTopLevelSqlClauses(body: string): string[] {
  const clauses: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? '';
    if (quote !== null) {
      if (ch === quote && body[i + 1] === quote) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      if (depth > 0) depth--;
    } else if (ch === ',' && depth === 0) {
      const part = body.slice(start, i).trim();
      if (part) clauses.push(part);
      start = i + 1;
    }
  }

  const tail = body.slice(start).trim();
  if (tail) clauses.push(tail);
  return clauses;
}

function extractSqlColumnType(rest: string): { type: string; constraints: string } {
  const trimmed = rest.trim();
  let i = 0;
  let depth = 0;

  // Read first type token plus optional parenthesized size e.g. VARCHAR(255) or DECIMAL(10, 2)
  while (i < trimmed.length) {
    const ch = trimmed[i] ?? '';
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth--;
      i++;
      if (depth === 0) break;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      const nextChunk = trimmed.slice(i).trim();
      if (nextChunk.startsWith('(')) {
        while (i < trimmed.length && /\s/.test(trimmed[i] ?? '')) i++;
        continue;
      }
      break;
    }
    i++;
  }

  // Handle multi-word SQL types such as DOUBLE PRECISION or TIMESTAMP WITH TIME ZONE
  let type = trimmed.slice(0, i).trim();
  let constraints = trimmed.slice(i).trim();
  const multiWordMatch = /^(PRECISION|VARYING|WITHOUT\s+TIME\s+ZONE|WITH\s+TIME\s+ZONE)\b/i.exec(
    constraints,
  );
  if (multiWordMatch?.[0]) {
    type = `${type} ${multiWordMatch[0].replace(/\s+/g, ' ')}`;
    constraints = constraints.slice(multiWordMatch[0].length).trim();
  }

  return { type: type || 'UNKNOWN', constraints };
}

function parseSqlFile(source: string, content: string): DataModel[] {
  const stripped = stripSqlComments(content);
  const createRe =
    /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[\]\w.]+)\s*\(/gi;
  const models: DataModel[] = [];

  for (const m of stripped.matchAll(createRe)) {
    const tableName = cleanSqlIdentifier(m[1] ?? '');
    if (!tableName) continue;

    const openParenIdx = (m.index ?? 0) + m[0].length - 1;
    let depth = 0;
    let quote: string | null = null;
    let closeParenIdx = -1;

    for (let i = openParenIdx; i < stripped.length; i++) {
      const ch = stripped[i] ?? '';
      if (quote !== null) {
        if (ch === quote && stripped[i + 1] === quote) {
          i++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) {
          closeParenIdx = i;
          break;
        }
      }
    }

    if (closeParenIdx <= openParenIdx) continue;
    const body = stripped.slice(openParenIdx + 1, closeParenIdx);
    const clauses = splitTopLevelSqlClauses(body);

    const fields: ModelField[] = [];
    const fieldMap = new Map<string, ModelField>();
    const relations = new Map<string, ModelRelation>();

    for (const clause of clauses) {
      const normalizedClause = clause.replace(/\s+/g, ' ').trim();

      const pkConstraint =
        /^(?:CONSTRAINT\s+\S+\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i.exec(normalizedClause);
      if (pkConstraint?.[1]) {
        for (const col of pkConstraint[1].split(',')) {
          const name = cleanSqlIdentifier(col);
          const f = fieldMap.get(name);
          if (f) {
            f.key = 'pk';
            delete f.nullable;
          }
        }
        continue;
      }

      const uniqueConstraint =
        /^(?:CONSTRAINT\s+\S+\s+)?UNIQUE\s*(?:KEY\s+\S+\s*)?\(([^)]+)\)/i.exec(normalizedClause);
      if (uniqueConstraint?.[1]) {
        for (const col of uniqueConstraint[1].split(',')) {
          const name = cleanSqlIdentifier(col);
          const f = fieldMap.get(name);
          if (f && f.key !== 'pk') f.key = 'unique';
        }
        continue;
      }

      const fkConstraint =
        /^(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([`"\[\]\w.]+)/i.exec(
          normalizedClause,
        );
      if (fkConstraint?.[1] && fkConstraint[2]) {
        const fkCols = fkConstraint[1].split(',').map(cleanSqlIdentifier).filter(Boolean);
        const target = cleanSqlIdentifier(fkConstraint[2]);
        const firstCol = fkCols[0];
        if (firstCol && target) {
          const f = fieldMap.get(firstCol);
          if (f && f.key !== 'pk') f.key = 'fk';
          const rel: ModelRelation = { target, kind: 'N:1', field: firstCol };
          relations.set(`${rel.target}\0${rel.kind}\0${rel.field ?? ''}`, rel);
        }
        continue;
      }

      if (/^(?:CONSTRAINT|CHECK|INDEX|KEY|FULLTEXT|SPATIAL)\b/i.test(normalizedClause)) {
        continue;
      }

      const colMatch = /^([`"\[\]\w]+)\s+(.+)$/.exec(normalizedClause);
      if (!colMatch?.[1] || !colMatch[2]) continue;

      const colName = cleanSqlIdentifier(colMatch[1]);
      if (!colName) continue;

      const { type, constraints } = extractSqlColumnType(colMatch[2]);
      const isPk = /\bPRIMARY\s+KEY\b/i.test(constraints);
      const isUnique = /\bUNIQUE\b/i.test(constraints);
      const isNotNull = /\bNOT\s+NULL\b/i.test(constraints);
      const refMatch = /\bREFERENCES\s+([`"\[\]\w.]+)/i.exec(constraints);

      let key: FieldKeyKind | undefined;
      if (isPk) key = 'pk';
      else if (refMatch?.[1]) key = 'fk';
      else if (isUnique) key = 'unique';

      const field: ModelField = {
        name: colName,
        type,
        ...(key !== undefined ? { key } : {}),
        ...(!isNotNull && !isPk ? { nullable: true } : {}),
      };
      fields.push(field);
      fieldMap.set(colName, field);

      if (refMatch?.[1]) {
        const target = cleanSqlIdentifier(refMatch[1]);
        if (target) {
          const rel: ModelRelation = { target, kind: 'N:1', field: colName };
          relations.set(`${rel.target}\0${rel.kind}\0${rel.field ?? ''}`, rel);
        }
      }
    }

    models.push({
      name: tableName,
      kind: 'table',
      fields: fields.sort((a, b) => compareAscii(a.name, b.name)),
      relations: [...relations.values()].sort((a, b) => {
        const tCmp = compareAscii(a.target, b.target);
        if (tCmp !== 0) return tCmp;
        const kCmp = compareAscii(a.kind, b.kind);
        return kCmp !== 0 ? kCmp : compareAscii(a.field ?? '', b.field ?? '');
      }),
      source,
    });
  }

  return models;
}

const JS_TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function sortModelFields(fields: readonly ModelField[]): ModelField[] {
  return [...fields].sort((a, b) => compareAscii(a.name, b.name));
}

function sortModelRelations(relations: readonly ModelRelation[]): ModelRelation[] {
  return [...relations].sort((a, b) => {
    const tCmp = compareAscii(a.target, b.target);
    if (tCmp !== 0) return tCmp;
    const kCmp = compareAscii(a.kind, b.kind);
    return kCmp !== 0 ? kCmp : compareAscii(a.field ?? '', b.field ?? '');
  });
}

function findMatchingDelimiterSchema(
  source: string,
  openIndex: number,
  openChar: '(' | '{' | '[',
  closeChar: ')' | '}' | ']',
  quoteStyle: 'js' | 'py' = 'js',
): number {
  if (source[openIndex] !== openChar) return -1;
  let depth = 0;
  let i = openIndex;

  while (i < source.length) {
    const ch = source[i] ?? '';
    if (ch === "'" || ch === '"' || (quoteStyle === 'js' && ch === '`')) {
      const quote = ch;
      i++;
      while (i < source.length) {
        const inner = source[i] ?? '';
        if (inner === '\\' && i + 1 < source.length) {
          i += 2;
          continue;
        }
        i++;
        if (inner === quote) break;
      }
      continue;
    }

    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }

  return -1;
}

function splitTopLevelSchemaArgs(
  text: string,
  quoteStyle: 'js' | 'py' = 'js',
): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let i = 0;

  while (i < text.length) {
    const ch = text[i] ?? '';
    if (ch === "'" || ch === '"' || (quoteStyle === 'js' && ch === '`')) {
      const quote = ch;
      i++;
      while (i < text.length) {
        const inner = text[i] ?? '';
        if (inner === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        i++;
        if (inner === quote) break;
      }
      continue;
    }

    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      const slice = text.slice(start, i).trim();
      if (slice) parts.push(slice);
      start = i + 1;
    }
    i++;
  }

  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unquoteSimpleString(expr: string): string | null {
  const trimmed = expr.trim();
  if (trimmed.length < 2) return null;
  const q = trimmed[0];
  if ((q !== "'" && q !== '"' && q !== '`') || trimmed[trimmed.length - 1] !== q) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  if (q === '`' && inner.includes('${')) return null;
  return inner;
}

interface DrizzleTableCandidate {
  file: string;
  varName?: string;
  tableName: string;
  columnsBody: string;
  extraArg?: string;
  importAliases: Map<string, string>;
}

function extractDrizzleColumnsObjectBody(columnsExpr: string): string | null {
  const trimmed = columnsExpr.trim();
  if (trimmed.startsWith('{')) {
    const close = findMatchingDelimiterSchema(trimmed, 0, '{', '}', 'js');
    return close > 0 ? trimmed.slice(1, close) : null;
  }

  const braceIdx = trimmed.indexOf('{');
  if (braceIdx < 0) return null;
  const closeOuter = findMatchingDelimiterSchema(trimmed, braceIdx, '{', '}', 'js');
  if (closeOuter < 0) return null;
  const body = trimmed.slice(braceIdx + 1, closeOuter).trim();

  if (/\breturn\s*\{/.test(body)) {
    const returnMatch = /\breturn\s*\{/.exec(body);
    if (returnMatch) {
      const innerBrace = returnMatch.index + returnMatch[0].length - 1;
      const innerClose = findMatchingDelimiterSchema(body, innerBrace, '{', '}', 'js');
      if (innerClose > innerBrace) {
        return body.slice(innerBrace + 1, innerClose);
      }
    }
  }
  return body;
}

function collectDrizzleImportAliases(stripped: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const namedRe = /\bimport\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g;
  for (const m of stripped.matchAll(namedRe)) {
    for (const part of (m[1] ?? '').split(',')) {
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part.trim());
      if (asMatch?.[1] && asMatch[2]) {
        aliases.set(asMatch[2], asMatch[1]);
      }
    }
  }
  return aliases;
}

function collectDrizzleCandidates(file: string, stripped: string): DrizzleTableCandidate[] {
  const importAliases = collectDrizzleImportAliases(stripped);
  const candidates: DrizzleTableCandidate[] = [];
  const callRe =
    /(?:(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+?)?\s*=\s*)?\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/g;

  for (const m of stripped.matchAll(callRe)) {
    const varName = m[1];
    const openParen = (m.index ?? 0) + m[0].length - 1;
    const closeParen = findMatchingDelimiterSchema(stripped, openParen, '(', ')', 'js');
    if (closeParen < 0) continue;

    const callArgs = splitTopLevelSchemaArgs(stripped.slice(openParen + 1, closeParen), 'js');
    const tableName = callArgs[0] ? unquoteSimpleString(callArgs[0]) : null;
    const columnsBody = callArgs[1] ? extractDrizzleColumnsObjectBody(callArgs[1]) : null;
    if (!tableName || columnsBody === null) continue;

    candidates.push({
      file,
      ...(varName ? { varName } : {}),
      tableName,
      columnsBody,
      ...(callArgs[2] ? { extraArg: callArgs[2] } : {}),
      importAliases,
    });
  }

  return candidates;
}

function parseDrizzleColumnEntry(
  rawEntry: string,
  tableVarToName: ReadonlyMap<string, string>,
  importAliases: ReadonlyMap<string, string>,
): { field: ModelField; relations: ModelRelation[] } | null {
  const colonIdx = rawEntry.indexOf(':');
  if (colonIdx <= 0) return null;

  const rawProp = rawEntry.slice(0, colonIdx).trim();
  const propKey = unquoteSimpleString(rawProp) ?? rawProp;
  if (!/^[A-Za-z_$][\w$-]*$/.test(propKey)) return null;

  const expr = rawEntry.slice(colonIdx + 1).trim();
  const builderMatch = /^(?:[A-Za-z_$][\w$]*\s*\.\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>\s*)?\(/.exec(
    expr,
  );
  if (!builderMatch?.[1]) return null;

  const colType = builderMatch[1];
  const openParen = builderMatch[0].length - 1;
  const closeParen = findMatchingDelimiterSchema(expr, openParen, '(', ')', 'js');
  if (closeParen < 0) return null;

  const builderArgs = splitTopLevelSchemaArgs(expr.slice(openParen + 1, closeParen), 'js');
  const explicitSqlName = builderArgs[0] ? unquoteSimpleString(builderArgs[0]) : null;
  const colName = explicitSqlName || propKey;

  const isPk = /\.primaryKey\s*\(/.test(expr);
  const isUnique = /\.unique\s*\(/.test(expr);
  const isNotNull = /\.notNull\s*\(/.test(expr);

  const relations: ModelRelation[] = [];
  const seenRel = new Set<string>();
  const refRe = /\.references\s*\(/g;
  for (const rm of expr.matchAll(refRe)) {
    const refOpen = (rm.index ?? 0) + rm[0].length - 1;
    const refClose = findMatchingDelimiterSchema(expr, refOpen, '(', ')', 'js');
    if (refClose < 0) continue;
    const refBody = expr.slice(refOpen + 1, refClose);
    const arrowTargetMatch =
      /(?:=>|\breturn)\s*(?:\(\s*)?([A-Za-z_$][\w$]*)\s*\.\s*[A-Za-z_$][\w$]*/.exec(refBody);
    if (!arrowTargetMatch?.[1]) continue;

    const refVar = arrowTargetMatch[1];
    const resolvedVar = importAliases.get(refVar) ?? refVar;
    const targetTable =
      tableVarToName.get(refVar) ?? tableVarToName.get(resolvedVar) ?? resolvedVar;
    const relKind: ModelRelation['kind'] = isUnique ? '1:1' : 'N:1';
    const relKey = `${targetTable}\0${relKind}\0${colName}`;
    if (!seenRel.has(relKey)) {
      seenRel.add(relKey);
      relations.push({ target: targetTable, kind: relKind, field: colName });
    }
  }

  let key: FieldKeyKind | undefined;
  if (isPk) key = 'pk';
  else if (relations.length > 0) key = 'fk';
  else if (isUnique) key = 'unique';

  return {
    field: {
      name: colName,
      type: colType,
      ...(key !== undefined ? { key } : {}),
      ...(!isNotNull && !isPk ? { nullable: true } : {}),
    },
    relations,
  };
}

function finalizeDrizzleModels(
  candidates: readonly DrizzleTableCandidate[],
  tableVarToName: ReadonlyMap<string, string>,
): DataModel[] {
  const models: DataModel[] = [];

  for (const cand of candidates) {
    const entries = splitTopLevelSchemaArgs(cand.columnsBody, 'js');
    const fields: ModelField[] = [];
    const fieldByName = new Map<string, ModelField>();
    const propToColName = new Map<string, string>();
    const relations = new Map<string, ModelRelation>();

    for (const entry of entries) {
      const colonIdx = entry.indexOf(':');
      const rawProp = colonIdx > 0 ? entry.slice(0, colonIdx).trim() : '';
      const propKey = unquoteSimpleString(rawProp) ?? rawProp;
      const parsed = parseDrizzleColumnEntry(entry, tableVarToName, cand.importAliases);
      if (!parsed) continue;
      if (propKey) propToColName.set(propKey, parsed.field.name);
      fields.push(parsed.field);
      fieldByName.set(parsed.field.name, parsed.field);
      for (const rel of parsed.relations) {
        relations.set(`${rel.target}\0${rel.kind}\0${rel.field ?? ''}`, rel);
      }
    }

    if (cand.extraArg) {
      const fkCallRe = /\bforeignKey\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
      for (const fm of cand.extraArg.matchAll(fkCallRe)) {
        const fkObj = fm[1] ?? '';
        const localColMatch = /\bcolumns\s*:\s*\[([^\]]+)\]/.exec(fkObj);
        const foreignColMatch = /\bforeignColumns\s*:\s*\[([^\]]+)\]/.exec(fkObj);
        const localProp = /\.[A-Za-z_$][\w$]*/.exec(localColMatch?.[1] ?? '')?.[0]?.slice(1);
        const foreignIdent = /([A-Za-z_$][\w$]*)\s*\.\s*[A-Za-z_$][\w$]*/.exec(
          foreignColMatch?.[1] ?? '',
        )?.[1];
        if (!foreignIdent) continue;

        const mappedLocal = (localProp && propToColName.get(localProp)) || localProp;
        const resolvedVar = cand.importAliases.get(foreignIdent) ?? foreignIdent;
        const targetTable =
          tableVarToName.get(foreignIdent) ??
          tableVarToName.get(resolvedVar) ??
          resolvedVar;
        if (mappedLocal) {
          const f = fieldByName.get(mappedLocal);
          if (f && f.key !== 'pk') f.key = 'fk';
        }
        const rel: ModelRelation = {
          target: targetTable,
          kind: 'N:1',
          ...(mappedLocal ? { field: mappedLocal } : {}),
        };
        relations.set(`${rel.target}\0${rel.kind}\0${rel.field ?? ''}`, rel);
      }
    }

    models.push({
      name: cand.tableName,
      kind: 'table',
      fields: sortModelFields(fields),
      relations: sortModelRelations([...relations.values()]),
      source: cand.file,
    });
  }

  return models;
}

function normalizeMongooseTypeExpr(rawExpr: string): string {
  const trimmed = rawExpr.trim();
  if (/ObjectId\b/.test(trimmed)) return 'ObjectId';
  if (/Schema\.Types\.Mixed\b/.test(trimmed)) return 'Mixed';
  const cleaned = trimmed
    .replace(/^(?:mongoose\.)?Schema\.Types\./, '')
    .replace(/^Types\./, '')
    .trim();
  if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) return cleaned;
  return 'Mixed';
}

function parseMongooseDescriptor(
  fieldName: string,
  descriptor: string,
): { field: ModelField; relations: ModelRelation[] } {
  const trimmed = descriptor.trim();
  const relations: ModelRelation[] = [];

  if (trimmed.startsWith('[')) {
    const closeBracket = findMatchingDelimiterSchema(trimmed, 0, '[', ']', 'js');
    const inner = (closeBracket > 0 ? trimmed.slice(1, closeBracket) : trimmed.slice(1)).trim();
    if (inner.startsWith('{')) {
      const innerParsed = parseMongooseDescriptor(fieldName, inner);
      const arrayRelations = innerParsed.relations.map((rel) => ({
        ...rel,
        kind: '1:N' as const,
      }));
      return {
        field: {
          name: fieldName,
          type: `${innerParsed.field.type}[]`,
          ...(innerParsed.field.key ? { key: innerParsed.field.key } : {}),
          nullable: true,
        },
        relations: arrayRelations,
      };
    }

    const elemType = inner ? normalizeMongooseTypeExpr(inner) : 'Mixed';
    return {
      field: { name: fieldName, type: `${elemType}[]`, nullable: true },
      relations: [],
    };
  }

  if (trimmed.startsWith('{')) {
    const closeBrace = findMatchingDelimiterSchema(trimmed, 0, '{', '}', 'js');
    const inner = closeBrace > 0 ? trimmed.slice(1, closeBrace) : trimmed.slice(1);
    const props = splitTopLevelSchemaArgs(inner, 'js');

    let typeExpr = '';
    let isRequired = false;
    let isUnique = false;
    let refTarget: string | undefined;

    for (const prop of props) {
      const colonIdx = prop.indexOf(':');
      if (colonIdx <= 0) continue;
      const pName = (unquoteSimpleString(prop.slice(0, colonIdx)) ?? prop.slice(0, colonIdx)).trim();
      const pVal = prop.slice(colonIdx + 1).trim();
      if (pName === 'type') {
        typeExpr = pVal;
      } else if (pName === 'required') {
        isRequired = /^true\b|^\[/.test(pVal);
      } else if (pName === 'unique') {
        isUnique = /^true\b/.test(pVal);
      } else if (pName === 'ref') {
        refTarget = unquoteSimpleString(pVal) ?? undefined;
      }
    }

    let normalizedType = 'Object';
    if (typeExpr) {
      if (typeExpr.startsWith('[')) {
        const innerBracket = findMatchingDelimiterSchema(typeExpr, 0, '[', ']', 'js');
        const elem = (innerBracket > 0 ? typeExpr.slice(1, innerBracket) : typeExpr.slice(1)).trim();
        normalizedType = `${elem ? normalizeMongooseTypeExpr(elem) : 'Mixed'}[]`;
      } else if (typeExpr.startsWith('{')) {
        normalizedType = 'Object';
      } else {
        normalizedType = normalizeMongooseTypeExpr(typeExpr);
      }
    }

    let key: FieldKeyKind | undefined;
    if (refTarget) {
      key = 'fk';
      relations.push({
        target: refTarget,
        kind: typeExpr.startsWith('[') ? '1:N' : isUnique ? '1:1' : 'N:1',
        field: fieldName,
      });
    } else if (isUnique) {
      key = 'unique';
    }

    return {
      field: {
        name: fieldName,
        type: normalizedType,
        ...(key ? { key } : {}),
        ...(!isRequired ? { nullable: true } : {}),
      },
      relations,
    };
  }

  return {
    field: {
      name: fieldName,
      type: normalizeMongooseTypeExpr(trimmed),
      nullable: true,
    },
    relations: [],
  };
}

function buildMongooseModel(
  modelName: string,
  kind: DataModel['kind'],
  schemaBody: string,
  source: string,
): DataModel {
  const entries = splitTopLevelSchemaArgs(schemaBody, 'js');
  const fields: ModelField[] = [];
  const relations = new Map<string, ModelRelation>();

  for (const entry of entries) {
    const colonIdx = entry.indexOf(':');
    if (colonIdx <= 0) continue;
    const rawKey = entry.slice(0, colonIdx).trim();
    const fieldName = unquoteSimpleString(rawKey) ?? rawKey;
    if (!/^[A-Za-z_$][\w$]*$/.test(fieldName)) continue;

    const descriptor = entry.slice(colonIdx + 1).trim();
    const parsed = parseMongooseDescriptor(fieldName, descriptor);
    fields.push(parsed.field);
    for (const rel of parsed.relations) {
      relations.set(`${rel.target}\0${rel.kind}\0${rel.field ?? ''}`, rel);
    }
  }

  return {
    name: modelName,
    kind,
    fields: sortModelFields(fields),
    relations: sortModelRelations([...relations.values()]),
    source,
  };
}

function extractInlineNewSchemaBody(expr: string): string | null {
  const match = /\bnew\s+(?:mongoose\.)?Schema\s*(?:<[^>]*>\s*)?\(/.exec(expr);
  if (!match) return null;
  const openParen = match.index + match[0].length - 1;
  const closeParen = findMatchingDelimiterSchema(expr, openParen, '(', ')', 'js');
  if (closeParen < 0) return null;
  const args = splitTopLevelSchemaArgs(expr.slice(openParen + 1, closeParen), 'js');
  const firstArg = (args[0] ?? '').trim();
  if (!firstArg.startsWith('{')) return null;
  const closeBrace = findMatchingDelimiterSchema(firstArg, 0, '{', '}', 'js');
  return closeBrace > 0 ? firstArg.slice(1, closeBrace) : null;
}

function parseMongooseFile(
  source: string,
  content: string,
  strippedOverride?: string,
): DataModel[] {
  const stripped = strippedOverride ?? stripJsComments(content);
  const hasMongooseRef = /\bmongoose\b|\bSchema\.Types\.ObjectId\b|\bTypes\.ObjectId\b/.test(stripped);
  const hasSchemaOrModel = /\bSchema\s*(?:<[^>]*>)?\s*\(|\bmodel\s*(?:<[^>]*>)?\s*\(/.test(stripped);
  if (!hasMongooseRef || !hasSchemaOrModel) {
    return [];
  }

  const namedSchemas = new Map<string, { body: string; exported: boolean }>();
  const schemaDeclRe =
    /(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+?)?\s*=\s*new\s+(?:mongoose\.)?Schema\b/g;

  for (const m of stripped.matchAll(schemaDeclRe)) {
    const isExported = Boolean(m[1]);
    const varName = m[2] ?? '';
    const slice = stripped.slice(m.index ?? 0);
    const body = extractInlineNewSchemaBody(slice);
    if (varName && body !== null) {
      namedSchemas.set(varName, { body, exported: isExported });
    }
  }

  const models: DataModel[] = [];
  const seenNames = new Set<string>();
  const modelRe = /\b(?:mongoose\.)?model(?:\s*<[^>]*>)?\s*\(/g;

  for (const m of stripped.matchAll(modelRe)) {
    const openParen = (m.index ?? 0) + m[0].length - 1;
    const closeParen = findMatchingDelimiterSchema(stripped, openParen, '(', ')', 'js');
    if (closeParen < 0) continue;

    const args = splitTopLevelSchemaArgs(stripped.slice(openParen + 1, closeParen), 'js');
    const modelName = args[0] ? unquoteSimpleString(args[0]) : null;
    if (!modelName || !args[1] || seenNames.has(modelName)) continue;

    let schemaBody: string | null = null;
    const schemaIdent = /^[A-Za-z_$][\w$]*$/.exec(args[1].trim())?.[0];
    if (schemaIdent) {
      schemaBody = namedSchemas.get(schemaIdent)?.body ?? null;
    } else {
      schemaBody = extractInlineNewSchemaBody(args[1]);
    }
    if (schemaBody === null) continue;

    seenNames.add(modelName);
    models.push(buildMongooseModel(modelName, 'collection', schemaBody, source));
  }

  if (models.length === 0) {
    for (const [varName, info] of namedSchemas.entries()) {
      if (!info.exported) continue;
      models.push(buildMongooseModel(varName, 'schema', info.body, source));
    }
  }

  return models;
}

function countLeadingIndent(line: string): number {
  let count = 0;
  for (const ch of line) {
    if (ch === ' ') count++;
    else if (ch === '\t') count += 4;
    else break;
  }
  return count;
}

function updatePythonNestingDepth(
  line: string,
  state: { paren: number; bracket: number; brace: number },
): void {
  let i = 0;
  while (i < line.length) {
    const ch = line[i] ?? '';
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < line.length) {
        const inner = line[i] ?? '';
        if (inner === '\\' && i + 1 < line.length) {
          i += 2;
          continue;
        }
        i++;
        if (inner === q) break;
      }
      continue;
    }
    if (ch === '(') state.paren++;
    else if (ch === ')' && state.paren > 0) state.paren--;
    else if (ch === '[') state.bracket++;
    else if (ch === ']' && state.bracket > 0) state.bracket--;
    else if (ch === '{') state.brace++;
    else if (ch === '}' && state.brace > 0) state.brace--;
    i++;
  }
}

function extractSqlAlchemyAnnotationType(rawAnnotation: string): {
  type: string;
  nullable: boolean;
} {
  let inner = rawAnnotation.trim();
  if (inner.startsWith('Mapped[') && inner.endsWith(']')) {
    inner = inner.slice('Mapped['.length, -1).trim();
  }

  let nullable = false;
  if (inner.startsWith('Optional[') && inner.endsWith(']')) {
    nullable = true;
    inner = inner.slice('Optional['.length, -1).trim();
  } else if (/\|\s*None\b|\bNone\s*\|/.test(inner)) {
    nullable = true;
    inner = inner
      .replace(/\|\s*None\b/g, '')
      .replace(/\bNone\s*\|/g, '')
      .trim();
  }

  return { type: inner || 'ANY', nullable };
}

function parseSqlAlchemyColumnCall(
  colName: string,
  rawTypeAnnotation: string | undefined,
  callKind: 'Column' | 'mapped_column',
  argsText: string,
): { field: ModelField; relations: ModelRelation[] } {
  const args = splitTopLevelSchemaArgs(argsText, 'py');
  let colType: string | undefined;
  let isPk = false;
  let isUnique = false;
  let explicitNullable: boolean | undefined;
  const fkTargets: string[] = [];

  for (const arg of args) {
    const trimmed = arg.trim();
    if (!trimmed) continue;

    const eqIdx = (() => {
      let depth = 0;
      for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i] ?? '';
        if (ch === "'" || ch === '"') {
          const q = ch;
          i++;
          while (i < trimmed.length) {
            if (trimmed[i] === '\\' && i + 1 < trimmed.length) {
              i += 2;
              continue;
            }
            if (trimmed[i] === q) break;
            i++;
          }
          continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
        else if (ch === '=' && depth === 0 && trimmed[i + 1] !== '=') return i;
      }
      return -1;
    })();

    if (eqIdx > 0) {
      const kwName = trimmed.slice(0, eqIdx).trim();
      const kwVal = trimmed.slice(eqIdx + 1).trim();
      if (kwName === 'primary_key' && /^True\b/.test(kwVal)) isPk = true;
      else if (kwName === 'unique' && /^True\b/.test(kwVal)) isUnique = true;
      else if (kwName === 'nullable') {
        if (/^False\b/.test(kwVal)) explicitNullable = false;
        else if (/^True\b/.test(kwVal)) explicitNullable = true;
      }
      continue;
    }

    const fkMatch = /\bForeignKey\s*\(\s*(['"])([^'"]+)\1/.exec(trimmed);
    if (fkMatch?.[2]) {
      const parts = fkMatch[2].split('.').filter(Boolean);
      const targetTable =
        parts.length >= 2 ? parts[parts.length - 2] : parts[0];
      if (targetTable) fkTargets.push(targetTable);
      continue;
    }

    if (unquoteSimpleString(trimmed) !== null) {
      continue;
    }

    if (
      !colType &&
      !/^(?:CheckConstraint|PrimaryKeyConstraint|UniqueConstraint|Index)\b/.test(trimmed)
    ) {
      colType = trimmed.replace(/^(?:sa|sqlalchemy)\./, '').replace(/\s+/g, ' ').trim();
    }
  }

  const annotated = rawTypeAnnotation
    ? extractSqlAlchemyAnnotationType(rawTypeAnnotation)
    : undefined;
  const finalType = colType || annotated?.type || 'ANY';

  let isNullable = false;
  if (!isPk && explicitNullable !== false) {
    if (explicitNullable === true || annotated?.nullable) {
      isNullable = true;
    } else if (callKind === 'Column' || !rawTypeAnnotation) {
      isNullable = true;
    }
  }

  let key: FieldKeyKind | undefined;
  if (isPk) key = 'pk';
  else if (fkTargets.length > 0) key = 'fk';
  else if (isUnique) key = 'unique';

  const relations: ModelRelation[] = fkTargets.map((target) => ({
    target,
    kind: isUnique ? '1:1' : 'N:1',
    field: colName,
  }));

  return {
    field: {
      name: colName,
      type: finalType,
      ...(key !== undefined ? { key } : {}),
      ...(isNullable ? { nullable: true } : {}),
    },
    relations,
  };
}

function parseSqlAlchemyFile(
  source: string,
  content: string,
  strippedOverride?: string,
): DataModel[] {
  const stripped = strippedOverride ?? stripPythonComments(content);
  if (!/\b__tablename__\s*=/.test(stripped)) {
    return [];
  }

  const lines = stripped.split(/\r?\n/);
  const models: DataModel[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const classMatch = /^([ \t]*)class\s+([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*:/.exec(line);
    if (!classMatch) continue;

    const classIndent = countLeadingIndent(classMatch[1] ?? '');
    const classBodyLines: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const bodyLine = lines[j] ?? '';
      if (bodyLine.trim().length > 0) {
        const indent = countLeadingIndent(bodyLine);
        if (indent <= classIndent) break;
      }
      classBodyLines.push(bodyLine);
      j++;
    }
    i = j - 1;

    const classBodyText = classBodyLines.join('\n');
    const tableNameMatch = /^\s*__tablename__\s*=\s*(['"])([^'"]+)\1/m.exec(classBodyText);
    if (!tableNameMatch?.[2]) continue;

    const tableName = tableNameMatch[2];
    let memberIndent: number | null = null;
    for (const bLine of classBodyLines) {
      if (bLine.trim().length > 0) {
        memberIndent = countLeadingIndent(bLine);
        break;
      }
    }
    if (memberIndent === null) continue;

    const statements: string[] = [];
    let buffer = '';
    const depth = { paren: 0, bracket: 0, brace: 0 };

    for (const bLine of classBodyLines) {
      const trimmed = bLine.trim();
      const inMultiline = depth.paren > 0 || depth.bracket > 0 || depth.brace > 0;
      if (!trimmed && !inMultiline) continue;

      if (!inMultiline) {
        const indent = countLeadingIndent(bLine);
        if (indent > memberIndent || /^(?:def|async\s+def|class)\b/.test(trimmed)) {
          continue;
        }
        if (buffer) {
          statements.push(buffer);
          buffer = '';
        }
        buffer = trimmed;
      } else {
        buffer = `${buffer} ${trimmed}`;
      }

      updatePythonNestingDepth(trimmed, depth);
      if (depth.paren === 0 && depth.bracket === 0 && depth.brace === 0 && buffer) {
        statements.push(buffer);
        buffer = '';
      }
    }
    if (buffer) statements.push(buffer);

    const fields: ModelField[] = [];
    const relations = new Map<string, ModelRelation>();

    for (const stmt of statements) {
      const colAssignMatch =
        /^([A-Za-z_]\w*)(?:\s*:\s*([^=]+?))?\s*=\s*(?:(?:sa|sqlalchemy|sqlalchemy\.orm)\.)?(Column|mapped_column)\s*\(/.exec(
          stmt,
        );
      if (!colAssignMatch?.[1] || !colAssignMatch[3]) continue;

      const colName = colAssignMatch[1];
      const typeAnnotation = colAssignMatch[2];
      const callKind = colAssignMatch[3] as 'Column' | 'mapped_column';
      const openParen = colAssignMatch[0].length - 1;
      const closeParen = findMatchingDelimiterSchema(stmt, openParen, '(', ')', 'py');
      if (closeParen < openParen) continue;

      const argsText = stmt.slice(openParen + 1, closeParen);
      const parsed = parseSqlAlchemyColumnCall(colName, typeAnnotation, callKind, argsText);
      fields.push(parsed.field);
      for (const rel of parsed.relations) {
        relations.set(`${rel.target}\0${rel.kind}\0${rel.field ?? ''}`, rel);
      }
    }

    models.push({
      name: tableName,
      kind: 'table',
      fields: sortModelFields(fields),
      relations: sortModelRelations([...relations.values()]),
      source,
    });
  }

  return models;
}

/** Extracts data models, fields, and relations from Prisma, SQL, Drizzle ORM, Mongoose, and SQLAlchemy. */
export async function scanSchema(options: SchemaScanOptions): Promise<SchemaScanResult> {
  const candidates = options.files
    .map(normalizePosixPath)
    .filter((file) => {
      const ext = path.posix.extname(file).toLowerCase();
      return ext === '.prisma' || ext === '.sql' || ext === '.py' || JS_TS_EXTS.has(ext);
    })
    .sort(compareAscii);

  const fileContents = await mapBounded(candidates, 24, async (file) => ({
    file,
    content: options.cache
      ? await options.cache.readText(file)
      : await readTextFileSafe(options.rootDir, file),
  }));

  const models: DataModel[] = [];
  const frameworks = new Set<string>();
  const drizzleCandidates: DrizzleTableCandidate[] = [];
  const drizzleTableVarToName = new Map<string, string>();

  for (const { file, content } of fileContents) {
    if (content === null) continue;
    const ext = path.posix.extname(file).toLowerCase();

    if (ext === '.prisma') {
      const parsed = parsePrismaFile(file, content);
      if (parsed.length > 0) {
        frameworks.add('prisma');
        models.push(...parsed);
      }
      continue;
    }

    if (ext === '.sql') {
      models.push(...parseSqlFile(file, content));
      continue;
    }

    if (ext === '.py') {
      if (/\b__tablename__\s*=/.test(content)) {
        const pyStripped = options.cache
          ? (await options.cache.readPyStripped(file)) ?? stripPythonComments(content)
          : stripPythonComments(content);
        const parsed = parseSqlAlchemyFile(file, content, pyStripped);
        if (parsed.length > 0) {
          frameworks.add('sqlalchemy');
          models.push(...parsed);
        }
      }
      continue;
    }

    const hasDrizzleToken = /\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/.test(content);
    const hasMongooseToken = /\bmongoose\b|\bSchema\.Types\.ObjectId\b|\bTypes\.ObjectId\b/.test(
      content,
    );
    if (!hasDrizzleToken && !hasMongooseToken) continue;

    const stripped = options.cache
      ? (await options.cache.readJsStripped(file)) ?? stripJsComments(content)
      : stripJsComments(content);
    if (hasDrizzleToken && /\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/.test(stripped)) {
      const extractedDrizzle = collectDrizzleCandidates(file, stripped);
      for (const cand of extractedDrizzle) {
        drizzleCandidates.push(cand);
        if (cand.varName) {
          drizzleTableVarToName.set(cand.varName, cand.tableName);
        }
      }
    }

    if (hasMongooseToken) {
      const mongooseModels = parseMongooseFile(file, content, stripped);
      if (mongooseModels.length > 0) {
        frameworks.add('mongoose');
        models.push(...mongooseModels);
      }
    }
  }

  if (drizzleCandidates.length > 0) {
    const drizzleModels = finalizeDrizzleModels(drizzleCandidates, drizzleTableVarToName);
    if (drizzleModels.length > 0) {
      frameworks.add('drizzle');
      models.push(...drizzleModels);
    }
  }

  models.sort((a, b) => {
    const nameCmp = compareAscii(a.name, b.name);
    return nameCmp !== 0 ? nameCmp : compareAscii(a.source, b.source);
  });

  return {
    models,
    detectedFrameworks: [...frameworks].sort(compareAscii),
  };
}
