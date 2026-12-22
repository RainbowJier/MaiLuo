/**
 * MaiLuo shared contract schemas and single-source-of-truth stage registry.
 *
 * Zero external dependencies; pure ESM usable in both Node.js (Electron main / tests)
 * and browser/renderer bundles.
 */

/* ---------------- Utilities ---------------- */

function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function joinPath(base, segment) {
  if (typeof segment === 'number') {
    return base ? `${base}[${segment}]` : `[${segment}]`;
  }
  if (!segment) return base;
  return base ? `${base}.${segment}` : segment;
}

function resolveSubPath(base, sub) {
  if (sub == null || sub === '') return base;
  if (Array.isArray(sub)) return sub.reduce(joinPath, base);
  return joinPath(base, sub);
}

function typeNameOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export function formatValidationErrors(errors) {
  if (!Array.isArray(errors) || !errors.length) return 'Validation failed';
  return errors
    .map(e => `${e.path ? `${e.path}: ` : ''}${e.message}${e.expected ? ` (expected ${e.expected})` : ''}`)
    .join('; ');
}

/* ---------------- Zod-like Composable Schema Engine ---------------- */

class BaseSchema {
  constructor(def = {}) {
    this._def = {
      optional: false,
      nullable: false,
      hasDefault: false,
      defaultValue: undefined,
      description: '',
      checks: [],
      ...def,
    };
  }

  _clone(patch) {
    return new this.constructor({ ...this._def, ...patch });
  }

  optional() {
    return this._clone({ optional: true });
  }

  nullable() {
    return this._clone({ nullable: true });
  }

  default(value) {
    return this._clone({ hasDefault: true, defaultValue: value });
  }

  describe(description) {
    return this._clone({ description: String(description ?? '') });
  }

  refine(fn, msg = 'Validation failed') {
    if (typeof fn !== 'function') throw new TypeError('refine expects a predicate function');
    const entry = typeof msg === 'string'
      ? { kind: 'refine', fn, message: msg, expected: undefined, path: undefined }
      : {
          kind: 'refine',
          fn,
          message: msg?.message || 'Validation failed',
          expected: msg?.expected,
          path: msg?.path,
        };
    return this._clone({ checks: [...this._def.checks, entry] });
  }

  superRefine(fn) {
    if (typeof fn !== 'function') throw new TypeError('superRefine expects a function');
    return this._clone({ checks: [...this._def.checks, { kind: 'superRefine', fn }] });
  }

  _expectedLabel() {
    return 'valid value';
  }

  _parse(value, path, errors) {
    if (value === undefined) {
      if (this._def.hasDefault) {
        return typeof this._def.defaultValue === 'function'
          ? this._def.defaultValue()
          : cloneValue(this._def.defaultValue);
      }
      if (this._def.optional) return undefined;
      errors.push({
        path,
        message: 'Required field is missing',
        expected: this._expectedLabel(),
      });
      return undefined;
    }

    if (value === null) {
      if (this._def.nullable) return null;
      errors.push({
        path,
        message: `Expected ${this._expectedLabel()}, received null`,
        expected: this._expectedLabel(),
      });
      return undefined;
    }

    const before = errors.length;
    const parsed = this._parseCore(value, path, errors);
    if (errors.length === before && this._def.checks.length > 0) {
      this._runChecks(parsed, value, path, errors);
    }
    return parsed;
  }

  _runChecks(parsed, raw, path, errors) {
    const ctx = {
      path,
      raw,
      addIssue: ({ path: subPath, message, expected } = {}) => {
        errors.push({
          path: resolveSubPath(path, subPath),
          message: message || 'Validation failed',
          expected: expected ?? this._expectedLabel(),
        });
      },
    };
    for (const check of this._def.checks) {
      if (check.kind === 'refine') {
        if (!check.fn(parsed, raw)) {
          errors.push({
            path: resolveSubPath(path, check.path),
            message: check.message,
            expected: check.expected ?? this._expectedLabel(),
          });
        }
      } else if (check.kind === 'superRefine') {
        check.fn(parsed, ctx);
      }
    }
  }

  safeParse(value) {
    const errors = [];
    const data = this._parse(value, '', errors);
    if (errors.length > 0) return { success: false, errors };
    return { success: true, data };
  }

  parse(value) {
    const result = this.safeParse(value);
    if (!result.success) {
      const err = new Error(formatValidationErrors(result.errors));
      err.errors = result.errors;
      throw err;
    }
    return result.data;
  }

  toJsonSchema() {
    let schema = this._toJsonSchemaCore();
    if (this._def.nullable) {
      if (Array.isArray(schema.anyOf)) {
        const hasNull = schema.anyOf.some(item => item && item.type === 'null');
        schema = hasNull ? schema : { ...schema, anyOf: [...schema.anyOf, { type: 'null' }] };
      } else if (typeof schema.type === 'string' && !('enum' in schema) && !('const' in schema)) {
        schema = { ...schema, type: [schema.type, 'null'] };
      } else {
        schema = { anyOf: [schema, { type: 'null' }] };
      }
    }
    if (this._def.hasDefault) {
      const defVal = typeof this._def.defaultValue === 'function'
        ? this._def.defaultValue()
        : cloneValue(this._def.defaultValue);
      schema = { ...schema, default: defVal };
    }
    if (this._def.description) {
      schema = { ...schema, description: this._def.description };
    }
    return schema;
  }
}

class StringSchema extends BaseSchema {
  constructor(def = {}) {
    super({ minLength: null, maxLength: null, patterns: [], ...def });
  }

  min(n, message) {
    return this._clone({ minLength: { value: n, message } });
  }

  max(n, message) {
    return this._clone({ maxLength: { value: n, message } });
  }

  regex(re, message) {
    if (!(re instanceof RegExp)) throw new TypeError('regex expects a RegExp');
    const safeRe = new RegExp(re.source, re.flags.replace(/[gy]/g, ''));
    return this._clone({ patterns: [...this._def.patterns, { regex: safeRe, source: re.source, message }] });
  }

  _expectedLabel() {
    return 'string';
  }

  _parseCore(value, path, errors) {
    if (typeof value !== 'string') {
      errors.push({
        path,
        message: `Expected string, received ${typeNameOf(value)}`,
        expected: 'string',
      });
      return undefined;
    }
    const { minLength, maxLength, patterns } = this._def;
    if (minLength !== null && value.length < minLength.value) {
      errors.push({
        path,
        message: minLength.message || `String length must be at least ${minLength.value}`,
        expected: `string(minLength=${minLength.value})`,
      });
    }
    if (maxLength !== null && value.length > maxLength.value) {
      errors.push({
        path,
        message: maxLength.message || `String length must be at most ${maxLength.value}`,
        expected: `string(maxLength=${maxLength.value})`,
      });
    }
    for (const p of patterns) {
      if (!p.regex.test(value)) {
        errors.push({
          path,
          message: p.message || `String does not match pattern /${p.source}/`,
          expected: `pattern /${p.source}/`,
        });
      }
    }
    return value;
  }

  _toJsonSchemaCore() {
    const out = { type: 'string' };
    if (this._def.minLength !== null) out.minLength = this._def.minLength.value;
    if (this._def.maxLength !== null) out.maxLength = this._def.maxLength.value;
    if (this._def.patterns.length === 1) {
      out.pattern = this._def.patterns[0].source;
    } else if (this._def.patterns.length > 1) {
      out.allOf = this._def.patterns.map(p => ({ pattern: p.source }));
    }
    return out;
  }
}

class NumberSchema extends BaseSchema {
  constructor(def = {}) {
    super({ minVal: null, maxVal: null, isInt: false, intMessage: undefined, ...def });
  }

  min(n, message) {
    return this._clone({ minVal: { value: n, message } });
  }

  max(n, message) {
    return this._clone({ maxVal: { value: n, message } });
  }

  int(message) {
    return this._clone({ isInt: true, intMessage: message });
  }

  _expectedLabel() {
    return this._def.isInt ? 'integer' : 'number';
  }

  _parseCore(value, path, errors) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push({
        path,
        message: `Expected ${this._expectedLabel()}, received ${typeNameOf(value)}`,
        expected: this._expectedLabel(),
      });
      return undefined;
    }
    if (this._def.isInt && !Number.isInteger(value)) {
      errors.push({
        path,
        message: this._def.intMessage || 'Expected an integer',
        expected: 'integer',
      });
    }
    if (this._def.minVal !== null && value < this._def.minVal.value) {
      errors.push({
        path,
        message: this._def.minVal.message || `Number must be >= ${this._def.minVal.value}`,
        expected: `number(>=${this._def.minVal.value})`,
      });
    }
    if (this._def.maxVal !== null && value > this._def.maxVal.value) {
      errors.push({
        path,
        message: this._def.maxVal.message || `Number must be <= ${this._def.maxVal.value}`,
        expected: `number(<=${this._def.maxVal.value})`,
      });
    }
    return value;
  }

  _toJsonSchemaCore() {
    const out = { type: this._def.isInt ? 'integer' : 'number' };
    if (this._def.minVal !== null) out.minimum = this._def.minVal.value;
    if (this._def.maxVal !== null) out.maximum = this._def.maxVal.value;
    return out;
  }
}

class BooleanSchema extends BaseSchema {
  _expectedLabel() {
    return 'boolean';
  }

  _parseCore(value, path, errors) {
    if (typeof value !== 'boolean') {
      errors.push({
        path,
        message: `Expected boolean, received ${typeNameOf(value)}`,
        expected: 'boolean',
      });
      return undefined;
    }
    return value;
  }

  _toJsonSchemaCore() {
    return { type: 'boolean' };
  }
}

class EnumSchema extends BaseSchema {
  constructor(def = {}) {
    if (!Array.isArray(def.values) || def.values.length === 0) {
      throw new TypeError('enum expects a non-empty array of values');
    }
    super({ values: [...def.values], ...def });
  }

  _expectedLabel() {
    return this._def.values.map(v => JSON.stringify(v)).join(' | ');
  }

  _parseCore(value, path, errors) {
    if (!this._def.values.includes(value)) {
      errors.push({
        path,
        message: `Invalid enum value ${JSON.stringify(value)}; expected one of ${this._expectedLabel()}`,
        expected: this._expectedLabel(),
      });
      return undefined;
    }
    return value;
  }

  _toJsonSchemaCore() {
    const vals = [...this._def.values];
    if (vals.every(v => typeof v === 'string')) return { type: 'string', enum: vals };
    if (vals.every(v => typeof v === 'number')) return { type: 'number', enum: vals };
    return { enum: vals };
  }
}

class LiteralSchema extends BaseSchema {
  constructor(def = {}) {
    super(def);
  }

  _expectedLabel() {
    return JSON.stringify(this._def.value);
  }

  _parseCore(value, path, errors) {
    if (value !== this._def.value) {
      errors.push({
        path,
        message: `Expected literal ${JSON.stringify(this._def.value)}, received ${JSON.stringify(value)}`,
        expected: this._expectedLabel(),
      });
      return undefined;
    }
    return value;
  }

  _toJsonSchemaCore() {
    return { const: this._def.value };
  }
}

class ArraySchema extends BaseSchema {
  constructor(def = {}) {
    if (!(def.item instanceof BaseSchema)) {
      throw new TypeError('array expects an item schema');
    }
    super({ minItems: null, maxItems: null, ...def });
  }

  min(n, message) {
    return this._clone({ minItems: { value: n, message } });
  }

  max(n, message) {
    return this._clone({ maxItems: { value: n, message } });
  }

  _expectedLabel() {
    return `array<${this._def.item._expectedLabel()}>`;
  }

  _parseCore(value, path, errors) {
    if (!Array.isArray(value)) {
      errors.push({
        path,
        message: `Expected array, received ${typeNameOf(value)}`,
        expected: 'array',
      });
      return undefined;
    }
    const { minItems, maxItems, item } = this._def;
    if (minItems !== null && value.length < minItems.value) {
      errors.push({
        path,
        message: minItems.message || `Array must contain at least ${minItems.value} item(s)`,
        expected: `array(minItems=${minItems.value})`,
      });
    }
    if (maxItems !== null && value.length > maxItems.value) {
      errors.push({
        path,
        message: maxItems.message || `Array must contain at most ${maxItems.value} item(s)`,
        expected: `array(maxItems=${maxItems.value})`,
      });
    }
    const out = [];
    for (let i = 0; i < value.length; i++) {
      out.push(item._parse(value[i], joinPath(path, i), errors));
    }
    return out;
  }

  _toJsonSchemaCore() {
    const out = { type: 'array', items: this._def.item.toJsonSchema() };
    if (this._def.minItems !== null) out.minItems = this._def.minItems.value;
    if (this._def.maxItems !== null) out.maxItems = this._def.maxItems.value;
    return out;
  }
}

class ObjectSchema extends BaseSchema {
  constructor(def = {}) {
    if (!def.shape || typeof def.shape !== 'object' || Array.isArray(def.shape)) {
      throw new TypeError('object expects a shape map');
    }
    super({
      unknownKeys: 'strip', // 'strip' | 'strict' | 'passthrough'
      forbiddenKeys: [],
      forbiddenMessage: null,
      ...def,
    });
  }

  strict() {
    return this._clone({ unknownKeys: 'strict' });
  }

  passthrough() {
    return this._clone({ unknownKeys: 'passthrough' });
  }

  forbidKeys(keys, message = null) {
    return this._clone({
      forbiddenKeys: [...new Set([...this._def.forbiddenKeys, ...keys])],
      forbiddenMessage: message ?? this._def.forbiddenMessage,
    });
  }

  _expectedLabel() {
    return 'object';
  }

  _parseCore(value, path, errors) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push({
        path,
        message: `Expected object, received ${typeNameOf(value)}`,
        expected: 'object',
      });
      return undefined;
    }

    const { shape, unknownKeys, forbiddenKeys, forbiddenMessage } = this._def;
    const forbiddenSet = new Set(forbiddenKeys);

    for (const fk of forbiddenKeys) {
      if (Object.hasOwn(value, fk)) {
        errors.push({
          path: joinPath(path, fk),
          message: typeof forbiddenMessage === 'function'
            ? forbiddenMessage(fk)
            : (forbiddenMessage || `Property "${fk}" is forbidden`),
          expected: 'property omitted',
        });
      }
    }

    if (unknownKeys === 'strict') {
      for (const k of Object.keys(value)) {
        if (!Object.hasOwn(shape, k) && !forbiddenSet.has(k)) {
          errors.push({
            path: joinPath(path, k),
            message: `Unrecognized property "${k}"`,
            expected: 'no unknown properties',
          });
        }
      }
    }

    const out = {};
    for (const [key, fieldSchema] of Object.entries(shape)) {
      const hasProp = Object.hasOwn(value, key);
      const parsed = fieldSchema._parse(hasProp ? value[key] : undefined, joinPath(path, key), errors);
      if (parsed !== undefined) out[key] = parsed;
    }

    if (unknownKeys === 'passthrough') {
      for (const k of Object.keys(value)) {
        if (!Object.hasOwn(shape, k) && !forbiddenSet.has(k)) {
          out[k] = value[k];
        }
      }
    }

    return out;
  }

  _toJsonSchemaCore() {
    const properties = {};
    const required = [];
    for (const [key, fieldSchema] of Object.entries(this._def.shape)) {
      properties[key] = fieldSchema.toJsonSchema();
      if (!fieldSchema._def.optional && !fieldSchema._def.hasDefault) {
        required.push(key);
      }
    }
    const out = {
      type: 'object',
      properties,
      additionalProperties: this._def.unknownKeys === 'passthrough',
    };
    if (required.length > 0) out.required = required;
    return out;
  }
}

class RecordSchema extends BaseSchema {
  constructor(def = {}) {
    if (!(def.valueSchema instanceof BaseSchema)) {
      throw new TypeError('record expects a value schema');
    }
    super({ keySchema: null, ...def });
  }

  _expectedLabel() {
    return `record<${this._def.valueSchema._expectedLabel()}>`;
  }

  _parseCore(value, path, errors) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push({
        path,
        message: `Expected object record, received ${typeNameOf(value)}`,
        expected: 'object',
      });
      return undefined;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const entryPath = joinPath(path, k);
      if (this._def.keySchema) {
        this._def.keySchema._parse(k, entryPath, errors);
      }
      out[k] = this._def.valueSchema._parse(v, entryPath, errors);
    }
    return out;
  }

  _toJsonSchemaCore() {
    return {
      type: 'object',
      additionalProperties: this._def.valueSchema.toJsonSchema(),
    };
  }
}

class UnionSchema extends BaseSchema {
  constructor(def = {}) {
    if (!Array.isArray(def.schemas) || def.schemas.length === 0) {
      throw new TypeError('union expects a non-empty array of schemas');
    }
    super({ schemas: [...def.schemas], ...def });
  }

  _expectedLabel() {
    return this._def.schemas.map(sc => sc._expectedLabel()).join(' | ');
  }

  _parseCore(value, path, errors) {
    for (const member of this._def.schemas) {
      const branchErrors = [];
      const parsed = member._parse(value, path, branchErrors);
      if (branchErrors.length === 0) return parsed;
    }
    errors.push({
      path,
      message: `Value did not match any union variant (${this._expectedLabel()})`,
      expected: this._expectedLabel(),
    });
    return undefined;
  }

  _toJsonSchemaCore() {
    return {
      anyOf: this._def.schemas.map(sc => sc.toJsonSchema()),
    };
  }
}

export const s = Object.freeze({
  string: () => new StringSchema(),
  number: () => new NumberSchema(),
  boolean: () => new BooleanSchema(),
  enum: values => new EnumSchema({ values }),
  literal: value => new LiteralSchema({ value }),
  array: item => new ArraySchema({ item }),
  object: shape => new ObjectSchema({ shape }),
  record: (first, second) => second
    ? new RecordSchema({ keySchema: first, valueSchema: second })
    : new RecordSchema({ valueSchema: first }),
  union: schemas => new UnionSchema({ schemas }),
});

/* ---------------- Stage Contract Schemas ---------------- */

export const SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const FORBIDDEN_FK_KEYS = [
  'foreignKey',
  'foreignKeys',
  'foreign_key',
  'foreign_keys',
  'constraint',
  'constraints',
];

const fkForbiddenMsg = key =>
  `Physical foreign key property "${key}" is forbidden by project convention; express relationships via logical relations instead`;

/* 1. DraftReplySchema (discuss stage structured draft reply) */

const DraftSlotOptionObjSchema = s.object({
  label: s.string().min(1),
  desc: s.string().optional(),
  description: s.string().optional(),
  why: s.string().optional(),
  suggested: s.boolean().optional(),
  recommended: s.boolean().optional(),
});

const DraftSlotOptionSchema = s.union([
  s.string().min(1),
  DraftSlotOptionObjSchema,
]);

const DraftSlotSchema = s.object({
  question: s.string().min(1),
  why: s.string().optional(),
  reason: s.string().optional(),
  value: s.string().optional(),
  options: s.array(DraftSlotOptionSchema).default([]),
  answer: s.string().nullable().default(null),
});

const DraftPartSchema = s.union([
  s.string().min(1),
  s.object({ text: s.string().min(1) }),
  s.object({ slot: DraftSlotSchema }),
  DraftSlotSchema,
]);

const DraftEntrySchema = s.union([
  s.string().min(1),
  s.object({ text: s.string().min(1) }),
  s.object({
    id: s.string().min(1).optional(),
    origin: s.enum(['me', 'ai']).optional(),
    confirmed: s.boolean().optional(),
    parts: s.array(DraftPartSchema).min(1),
  }),
]);

export const DraftReplySchema = s.object({
  entries: s.array(DraftEntrySchema),
  summary: s.string().default(''),
});

/* 2. DigestSchema */

export const DigestSchema = s.object({
  goal: s.string().default(''),
  background: s.string().default(''),
  scope: s.string().default(''),
  constraints: s.string().default(''),
  acceptance: s.array(s.string()).default([]),
  openQuestions: s.array(s.string()).default([]),
}).refine(
  d => !!(
    d.goal.trim() ||
    d.background.trim() ||
    d.scope.trim() ||
    d.constraints.trim() ||
    d.acceptance.some(x => x.trim()) ||
    d.openQuestions.some(x => x.trim())
  ),
  { message: 'Digest must contain at least one non-empty field or list item', expected: 'non-empty digest' }
);

/* 3. DbDesignSchema */

export const DbFieldSchema = s.object({
  name: s.string().min(1).regex(SQL_IDENTIFIER_RE, 'Field name must be a valid SQL identifier'),
  type: s.string().min(1),
  nullable: s.boolean().default(false),
  default: s.union([s.string(), s.number(), s.boolean()]).nullable().default(null),
  pk: s.boolean().default(false),
  autoIncrement: s.boolean().default(false),
  unique: s.boolean().default(false),
  comment: s.string().default(''),
  change: s.enum(['added', 'modified']).optional(),
}).forbidKeys([...FORBIDDEN_FK_KEYS, 'references'], fkForbiddenMsg);

export const DbIndexSchema = s.object({
  name: s.string().min(1).regex(SQL_IDENTIFIER_RE, 'Index name must be a valid SQL identifier'),
  columns: s.array(s.string().min(1)).min(1),
  unique: s.boolean().default(false),
}).forbidKeys([...FORBIDDEN_FK_KEYS, 'references'], fkForbiddenMsg);

export const DbTableSchema = s.object({
  id: s.string().min(1).regex(SQL_IDENTIFIER_RE, 'Table id must be a valid SQL identifier'),
  name: s.string().min(1).regex(SQL_IDENTIFIER_RE, 'Table name must be a valid SQL identifier'),
  comment: s.string().default(''),
  purpose: s.string().default(''),
  status: s.enum(['new', 'existing', 'modified']).default('new'),
  fields: s.array(DbFieldSchema).min(1),
  indexes: s.array(DbIndexSchema).default([]),
}).forbidKeys(FORBIDDEN_FK_KEYS, fkForbiddenMsg);

const DbRelationEndSchema = s.object({
  table: s.string().min(1),
  columns: s.array(s.string().min(1)).default([]),
});

export const DbRelationSchema = s.object({
  id: s.string().min(1),
  from: DbRelationEndSchema,
  to: DbRelationEndSchema,
  cardinality: s.enum(['1:1', 'N:1', 'N:M']),
  kind: s.enum(['direct', 'indirect']).default('direct'),
  onDelete: s.enum(['restrict', 'cascade', 'set_null', 'none']).default('restrict'),
  desc: s.string().default(''),
}).forbidKeys(FORBIDDEN_FK_KEYS, fkForbiddenMsg);

export const DbOpenQuestionOptionSchema = s.object({
  label: s.string().min(1),
  desc: s.string().default(''),
  suggested: s.boolean().default(false),
});

export const DbOpenQuestionItemSchema = s.object({
  question: s.string().min(1),
  why: s.string().default(''),
  options: s.array(DbOpenQuestionOptionSchema).default([]),
});

export const DbDesignSchema = s.object({
  dialect: s.enum(['mysql', 'postgresql']),
  summary: s.string().default(''),
  tables: s.array(DbTableSchema).min(1),
  relations: s.array(DbRelationSchema).default([]),
  openQuestions: s.array(s.string()).default([]),
  openQuestionOptions: s.array(DbOpenQuestionItemSchema).optional(),
})
  .forbidKeys(FORBIDDEN_FK_KEYS, fkForbiddenMsg)
  .superRefine((doc, ctx) => {
    const tableById = new Map();
    const tableByName = new Map();
    const fieldsByTable = new Map();

    // 1. Validate unique table ids, unique fields, and valid index column refs.
    doc.tables.forEach((table, ti) => {
      if (tableById.has(table.id)) {
        ctx.addIssue({
          path: ['tables', ti, 'id'],
          message: `Duplicate table id "${table.id}"`,
          expected: 'unique table id',
        });
      } else {
        tableById.set(table.id, table);
      }
      const nameKey = table.name.toLowerCase();
      if (tableByName.has(nameKey)) {
        ctx.addIssue({
          path: ['tables', ti, 'name'],
          message: `Duplicate table name "${table.name}"`,
          expected: 'unique table name',
        });
      } else {
        tableByName.set(nameKey, table);
      }

      const fieldNames = new Set();
      table.fields.forEach((field, fi) => {
        if (fieldNames.has(field.name)) {
          ctx.addIssue({
            path: ['tables', ti, 'fields', fi, 'name'],
            message: `Duplicate field "${field.name}" in table "${table.id}"`,
            expected: 'unique field name',
          });
        }
        fieldNames.add(field.name);
      });
      if (!fieldsByTable.has(table.id)) {
        fieldsByTable.set(table.id, fieldNames);
      }

      const indexNames = new Set();
      table.indexes.forEach((ix, ii) => {
        if (indexNames.has(ix.name)) {
          ctx.addIssue({
            path: ['tables', ti, 'indexes', ii, 'name'],
            message: `Duplicate index "${ix.name}" in table "${table.id}"`,
            expected: 'unique index name',
          });
        }
        indexNames.add(ix.name);

        ix.columns.forEach((col, ci) => {
          if (!fieldNames.has(col)) {
            ctx.addIssue({
              path: ['tables', ti, 'indexes', ii, 'columns', ci],
              message: `Index "${ix.name}" references unknown column "${col}" in table "${table.id}"`,
              expected: `one of [${[...fieldNames].join(', ')}]`,
            });
          }
        });
      });
    });

    // 2. Validate logical relations (unique id, valid table refs, valid column refs).
    const resolveTable = ref => tableById.get(ref) || tableByName.get(String(ref).toLowerCase()) || null;
    const relIds = new Set();

    doc.relations.forEach((rel, ri) => {
      if (relIds.has(rel.id)) {
        ctx.addIssue({
          path: ['relations', ri, 'id'],
          message: `Duplicate relation id "${rel.id}"`,
          expected: 'unique relation id',
        });
      }
      relIds.add(rel.id);

      const fromTable = resolveTable(rel.from.table);
      const toTable = resolveTable(rel.to.table);

      if (!fromTable) {
        ctx.addIssue({
          path: ['relations', ri, 'from', 'table'],
          message: `Relation "${rel.id}" references unknown source table "${rel.from.table}"`,
          expected: `one of [${[...tableById.keys()].join(', ')}]`,
        });
      }
      if (!toTable) {
        ctx.addIssue({
          path: ['relations', ri, 'to', 'table'],
          message: `Relation "${rel.id}" references unknown target table "${rel.to.table}"`,
          expected: `one of [${[...tableById.keys()].join(', ')}]`,
        });
      }

      if (rel.kind === 'direct') {
        if (rel.from.columns.length === 0) {
          ctx.addIssue({
            path: ['relations', ri, 'from', 'columns'],
            message: `Direct relation "${rel.id}" requires at least one source column`,
            expected: 'non-empty columns array',
          });
        }
        if (rel.to.columns.length === 0) {
          ctx.addIssue({
            path: ['relations', ri, 'to', 'columns'],
            message: `Direct relation "${rel.id}" requires at least one target column`,
            expected: 'non-empty columns array',
          });
        }
      }

      if (fromTable) {
        const fromFields = fieldsByTable.get(fromTable.id);
        rel.from.columns.forEach((col, ci) => {
          if (!fromFields.has(col)) {
            ctx.addIssue({
              path: ['relations', ri, 'from', 'columns', ci],
              message: `Relation "${rel.id}" references unknown column "${col}" in table "${fromTable.id}"`,
              expected: `one of [${[...fromFields].join(', ')}]`,
            });
          }
        });
      }

      if (toTable) {
        const toFields = fieldsByTable.get(toTable.id);
        rel.to.columns.forEach((col, ci) => {
          if (!toFields.has(col)) {
            ctx.addIssue({
              path: ['relations', ri, 'to', 'columns', ci],
              message: `Relation "${rel.id}" references unknown column "${col}" in table "${toTable.id}"`,
              expected: `one of [${[...toFields].join(', ')}]`,
            });
          }
        });
      }
    });
  });

/* 4. BizFlowSchema */

const BizFlowNodeSchema = s.object({
  id: s.string().min(1),
  label: s.string().min(1),
  type: s.enum(['start', 'step', 'decision', 'end']),
  actor: s.string().default(''),
  desc: s.string().default(''),
});

const BizFlowEdgeSchema = s.object({
  from: s.string().min(1),
  to: s.string().min(1),
  label: s.string().default(''),
  kind: s.enum(['normal', 'branch', 'loop']).default('normal'),
});

export const BizFlowSchema = s.object({
  title: s.string().min(1),
  summary: s.string().default(''),
  actors: s.array(s.string()).default([]),
  nodes: s.array(BizFlowNodeSchema).min(1),
  edges: s.array(BizFlowEdgeSchema).default([]),
}).superRefine((doc, ctx) => {
  const nodeIds = new Set();
  doc.nodes.forEach((n, ni) => {
    if (nodeIds.has(n.id)) {
      ctx.addIssue({
        path: ['nodes', ni, 'id'],
        message: `Duplicate node id "${n.id}"`,
        expected: 'unique node id',
      });
    }
    nodeIds.add(n.id);
  });
  doc.edges.forEach((e, ei) => {
    if (!nodeIds.has(e.from)) {
      ctx.addIssue({
        path: ['edges', ei, 'from'],
        message: `Edge references unknown source node "${e.from}"`,
        expected: `one of [${[...nodeIds].join(', ')}]`,
      });
    }
    if (!nodeIds.has(e.to)) {
      ctx.addIssue({
        path: ['edges', ei, 'to'],
        message: `Edge references unknown target node "${e.to}"`,
        expected: `one of [${[...nodeIds].join(', ')}]`,
      });
    }
  });
});

/* 5. ApiFlowSchema */

const ApiParamSchema = s.object({
  name: s.string().min(1),
  type: s.string().default('string'),
  req: s.boolean().default(false),
  desc: s.string().default(''),
});

const ApiFrontStepSchema = s.object({
  t: s.enum(['vue', 'api', 'http']),
  n: s.string().default(''),
  s: s.string().default(''),
});

const ApiLogicStepSchema = s.object({
  t: s.enum(['check', 'logic', 'data']),
  n: s.string().default(''),
  where: s.string().default(''),
  branch: s.boolean().default(false),
  tx: s.enum(['begin', 'in']).nullable().default(null),
});

const ApiFunctionSchema = s.object({
  id: s.string().min(1),
  name: s.string().min(1),
  method: s.enum(['get', 'post', 'put', 'delete']),
  url: s.string().min(1),
  desc: s.string().default(''),
  tag: s.array(s.string()).min(2).max(2)
    .refine(
      t => t[0] === 'success' || t[0] === 'warning',
      { message: 'tag[0] must be "success" or "warning"', expected: '"success" | "warning"', path: 0 }
    )
    .default(() => ['success', '链路完整']),
  front: s.array(ApiFrontStepSchema).max(3).default([]),
  params: s.object({
    path: s.array(ApiParamSchema).default([]),
    query: s.array(ApiParamSchema).default([]),
    body: s.array(ApiParamSchema).default([]),
  }).default(() => ({ path: [], query: [], body: [] })),
  logic: s.array(ApiLogicStepSchema).default([]),
  branchText: s.array(s.string()).default([]),
  clsCount: s.number().min(0).default(0),
});

export const ApiFlowSchema = s.object({
  file: s.string().default(''),
  functions: s.array(ApiFunctionSchema).min(1),
}).superRefine((doc, ctx) => {
  const fnIds = new Set();
  doc.functions.forEach((fn, fi) => {
    if (fnIds.has(fn.id)) {
      ctx.addIssue({
        path: ['functions', fi, 'id'],
        message: `Duplicate function id "${fn.id}"`,
        expected: 'unique function id',
      });
    }
    fnIds.add(fn.id);
  });
});

/* 6. TasksSchema */

const TaskItemSchema = s.object({
  id: s.string().min(1),
  title: s.string().min(1),
  desc: s.string().default(''),
  files: s.array(s.string().min(1)).default([]),
  deps: s.array(s.string().min(1)).default([]),
  apiIds: s.array(s.string().min(1)).default([]),
  accept: s.array(s.string().min(1)).default([]),
});

export const TasksSchema = s.object({
  summary: s.string().default(''),
  tasks: s.array(TaskItemSchema).min(1),
}).superRefine((doc, ctx) => {
  const taskIds = new Set();
  doc.tasks.forEach((t, ti) => {
    if (taskIds.has(t.id)) {
      ctx.addIssue({
        path: ['tasks', ti, 'id'],
        message: `Duplicate task id "${t.id}"`,
        expected: 'unique task id',
      });
    }
    taskIds.add(t.id);
  });
  const adj = new Map();
  doc.tasks.forEach((t, ti) => {
    adj.set(t.id, []);
    t.deps.forEach((dep, di) => {
      if (dep === t.id) {
        ctx.addIssue({
          path: ['tasks', ti, 'deps', di],
          message: `Task "${t.id}" cannot depend on itself`,
          expected: 'other task id',
        });
      } else if (!taskIds.has(dep)) {
        ctx.addIssue({
          path: ['tasks', ti, 'deps', di],
          message: `Task "${t.id}" references unknown dependency "${dep}"`,
          expected: `one of [${[...taskIds].join(', ')}]`,
        });
      } else {
        adj.get(t.id).push(dep);
      }
    });
  });

  // Detect dependency cycles via 3-color DFS with explicit stack unwinding so only actual cycle members are flagged.
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const inCycle = new Set();
  const pathStack = [];
  const visit = id => {
    state.set(id, 1);
    pathStack.push(id);
    try {
      for (const dep of adj.get(id) || []) {
        const st = state.get(dep) || 0;
        if (st === 1) {
          const startIdx = pathStack.indexOf(dep);
          if (startIdx >= 0) {
            for (let k = startIdx; k < pathStack.length; k++) inCycle.add(pathStack[k]);
          }
        } else if (st === 0) {
          visit(dep);
        }
      }
    } finally {
      pathStack.pop();
      state.set(id, 2);
    }
  };
  doc.tasks.forEach(t => {
    if ((state.get(t.id) || 0) === 0) visit(t.id);
  });
  doc.tasks.forEach((t, ti) => {
    if (inCycle.has(t.id)) {
      ctx.addIssue({
        path: ['tasks', ti, 'deps'],
        message: `Task "${t.id}" participates in a circular dependency`,
        expected: 'acyclic task dependency graph',
      });
    }
  });
});

/* 7. ImplementSchema */

const ImplementResultSchema = s.object({
  taskId: s.string().min(1),
  status: s.enum(['done', 'partial', 'failed']),
  filesChanged: s.array(s.string().min(1)).default([]),
  notes: s.string().default(''),
});

export const ImplementSchema = s.object({
  summary: s.string().default(''),
  results: s.array(ImplementResultSchema).min(1),
  nextSteps: s.array(s.string()).default([]),
});

export const CodeDesignSchema = s.object({
  document: s.string().min(1).refine(value => value.trim().length > 0, 'Document must not be blank'),
});

/* ---------------- Single-Source-of-Truth Stage Registry ---------------- */

const READ_ONLY_TOOLS = Object.freeze(['Read', 'Glob', 'Grep']);

function makeStageEntry(spec) {
  return Object.freeze({
    key: spec.key,
    label: spec.label,
    order: spec.order,
    readOnly: spec.readOnly,
    hasContract: spec.hasContract,
    dependsOn: Object.freeze([...spec.dependsOn]),
    timeoutMs: spec.timeoutMs,
    maxTurns: spec.maxTurns,
    toolPolicy: Object.freeze(
      spec.toolPolicy.allowedTools
        ? { mode: spec.toolPolicy.mode, allowedTools: Object.freeze([...spec.toolPolicy.allowedTools]) }
        : { mode: spec.toolPolicy.mode }
    ),
    hintKey: spec.hintKey,
    schema: spec.schema,
    jsonSchema: spec.schema ? spec.schema.toJsonSchema() : null,
  });
}

export const STAGE_REGISTRY = Object.freeze({
  discuss: makeStageEntry({
    key: 'discuss',
    label: '需求讨论',
    order: 0,
    readOnly: true,
    hasContract: false,
    dependsOn: [],
    timeoutMs: 0,
    maxTurns: 1,
    toolPolicy: { mode: 'none' },
    hintKey: '"entries"',
    schema: DraftReplySchema,
  }),
  digest: makeStageEntry({
    key: 'digest',
    label: '提炼画像',
    order: 1,
    readOnly: true,
    hasContract: true,
    dependsOn: ['discuss'],
    timeoutMs: 5 * 60_000,
    maxTurns: 3,
    toolPolicy: { mode: 'none' },
    hintKey: '',
    schema: DigestSchema,
  }),
  dbDesign: makeStageEntry({
    key: 'dbDesign',
    label: '数据库表设计',
    order: 2,
    readOnly: true,
    hasContract: true,
    dependsOn: ['discuss'],
    timeoutMs: 15 * 60_000,
    maxTurns: 20,
    toolPolicy: { mode: 'read-only', allowedTools: READ_ONLY_TOOLS },
    hintKey: '"tables"',
    schema: DbDesignSchema,
  }),
  codeDesign: makeStageEntry({
    key: 'codeDesign',
    label: '功能代码设计',
    order: 3,
    readOnly: true,
    hasContract: true,
    dependsOn: ['discuss', 'dbDesign'],
    timeoutMs: 15 * 60_000,
    maxTurns: 20,
    toolPolicy: { mode: 'read-only', allowedTools: READ_ONLY_TOOLS },
    hintKey: '"document"',
    schema: CodeDesignSchema,
  }),
  bizFlow: makeStageEntry({
    key: 'bizFlow',
    label: '业务流程',
    order: 4,
    readOnly: true,
    hasContract: true,
    dependsOn: ['discuss', 'dbDesign'],
    timeoutMs: 15 * 60_000,
    maxTurns: 20,
    toolPolicy: { mode: 'read-only', allowedTools: READ_ONLY_TOOLS },
    hintKey: '"nodes"',
    schema: BizFlowSchema,
  }),
  apiFlow: makeStageEntry({
    key: 'apiFlow',
    label: '接口流程图',
    order: 5,
    readOnly: true,
    hasContract: true,
    dependsOn: ['discuss', 'dbDesign', 'bizFlow'],
    timeoutMs: 15 * 60_000,
    maxTurns: 25,
    toolPolicy: { mode: 'read-only', allowedTools: READ_ONLY_TOOLS },
    hintKey: '"functions"',
    schema: ApiFlowSchema,
  }),
  tasks: makeStageEntry({
    key: 'tasks',
    label: '拆分任务',
    order: 6,
    readOnly: true,
    hasContract: true,
    dependsOn: ['discuss', 'dbDesign', 'codeDesign'],
    timeoutMs: 15 * 60_000,
    maxTurns: 15,
    toolPolicy: { mode: 'read-only', allowedTools: READ_ONLY_TOOLS },
    hintKey: '"tasks"',
    schema: TasksSchema,
  }),
  implement: makeStageEntry({
    key: 'implement',
    label: '功能实现',
    order: 7,
    readOnly: false,
    hasContract: true,
    dependsOn: ['discuss', 'dbDesign', 'codeDesign', 'tasks'],
    timeoutMs: 60 * 60_000,
    maxTurns: 80,
    toolPolicy: { mode: 'scoped-write' },
    hintKey: '"results"',
    schema: ImplementSchema,
  }),
});

export const STAGE_ORDER = Object.freeze(
  Object.values(STAGE_REGISTRY)
    .sort((a, b) => a.order - b.order)
    .map(entry => entry.key)
);

/**
 * Validate a contract payload against the registered schema for `stage`.
 * Never throws; returns `{ success: true, data }` or `{ success: false, errors }`.
 */
export function validateStageContract(stage, data) {
  const entry = Object.hasOwn(STAGE_REGISTRY, stage) ? STAGE_REGISTRY[stage] : null;
  if (!entry || !entry.schema) {
    return {
      success: false,
      errors: [{
        path: '',
        message: `Unknown stage: ${String(stage)}`,
        expected: STAGE_ORDER.join(' | '),
      }],
    };
  }
  return entry.schema.safeParse(data);
}

/**
 * Return a fresh JSON Schema (draft-07 / 2020-12 compatible) for `stage`, or null if unknown.
 */
export function getStageJsonSchema(stage) {
  const entry = Object.hasOwn(STAGE_REGISTRY, stage) ? STAGE_REGISTRY[stage] : null;
  if (!entry || !entry.jsonSchema) return null;
  return cloneValue(entry.jsonSchema);
}
