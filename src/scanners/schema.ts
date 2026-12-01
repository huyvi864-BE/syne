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
  stripSqlComments,
} from './files.js';

export interface SchemaScanOptions {
  /** Absolute or workspace-relative path to the repository root. */
  rootDir: string;
  /** Candidate schema/migration/ORM file paths (POSIX relative to rootDir). */
  files: readonly string[];
}

export interface SchemaScanResult {
  models: DataModel[];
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

/** Extracts data models, fields, and relations from Prisma and SQL schema files. */
export async function scanSchema(options: SchemaScanOptions): Promise<SchemaScanResult> {
  const candidates = options.files
    .map(normalizePosixPath)
    .filter((file) => {
      const ext = path.posix.extname(file).toLowerCase();
      return ext === '.prisma' || ext === '.sql';
    })
    .sort(compareAscii);

  const fileContents = await mapBounded(candidates, 24, async (file) => ({
    file,
    content: await readTextFileSafe(options.rootDir, file),
  }));

  const models: DataModel[] = [];
  for (const { file, content } of fileContents) {
    if (content === null) continue;
    const ext = path.posix.extname(file).toLowerCase();
    if (ext === '.prisma') {
      models.push(...parsePrismaFile(file, content));
    } else if (ext === '.sql') {
      models.push(...parseSqlFile(file, content));
    }
  }

  models.sort((a, b) => {
    const nameCmp = compareAscii(a.name, b.name);
    return nameCmp !== 0 ? nameCmp : compareAscii(a.source, b.source);
  });

  return { models };
}
