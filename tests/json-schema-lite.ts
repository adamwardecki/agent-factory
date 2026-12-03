// A checker for exactly the JSON Schema keywords schemas/*.schema.json use, so each schema is exercised against the
// same fixtures as the runtime validator without a dependency. It refuses a keyword it does not implement: a schema that
// grows one fails here until this learns it, instead of silently validating nothing.

type Schema = { [k: string]: unknown };

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', '$defs', '$comment']);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The problems `value` has against `schema`; empty means it conforms. `root` resolves `#/$defs/...` references.
export function check(schema: Schema, value: unknown, root: Schema = schema, at = '$'): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(schema)) {
    if (ANNOTATIONS.has(key)) continue;
    const want = schema[key];
    switch (key) {
      case '$ref': {
        const target = String(want)
          .replace(/^#\//, '')
          .split('/')
          .reduce<unknown>((node, part) => (isObject(node) ? node[part] : undefined), root);
        if (!isObject(target)) throw new Error(`unresolvable $ref ${String(want)}`);
        problems.push(...check(target, value, root, at));
        break;
      }
      case 'type': {
        const is = (t: unknown): boolean => {
          if (t === 'string') return typeof value === 'string';
          if (t === 'integer') return Number.isInteger(value);
          if (t === 'array') return Array.isArray(value);
          if (t === 'object') return isObject(value);
          if (t === 'null') return value === null;
          throw new Error(`unsupported type ${String(t)}`);
        };
        const types = Array.isArray(want) ? want : [want];
        if (!types.some(is)) problems.push(`${at}: not a ${types.join(' or ')}`);
        break;
      }
      case 'enum':
        if (!(want as unknown[]).some((w) => w === value)) problems.push(`${at}: not one of ${JSON.stringify(want)}`);
        break;
      case 'minLength':
        if (typeof value === 'string' && value.length < Number(want)) problems.push(`${at}: shorter than ${String(want)}`);
        break;
      case 'maxLength':
        if (typeof value === 'string' && value.length > Number(want)) problems.push(`${at}: longer than ${String(want)}`);
        break;
      case 'maxItems':
        if (Array.isArray(value) && value.length > Number(want)) problems.push(`${at}: more than ${String(want)} items`);
        break;
      case 'const':
        if (value !== want) problems.push(`${at}: not ${JSON.stringify(want)}`);
        break;
      case 'pattern':
        if (typeof value === 'string' && !new RegExp(String(want)).test(value)) problems.push(`${at}: does not match ${String(want)}`);
        break;
      case 'minimum':
        if (typeof value === 'number' && value < Number(want)) problems.push(`${at}: below ${String(want)}`);
        break;
      case 'maximum':
        if (typeof value === 'number' && value > Number(want)) problems.push(`${at}: above ${String(want)}`);
        break;
      case 'minItems':
        if (Array.isArray(value) && value.length < Number(want)) problems.push(`${at}: fewer than ${String(want)} items`);
        break;
      case 'uniqueItems':
        if (want === true && Array.isArray(value) && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) problems.push(`${at}: repeats an item`);
        break;
      case 'oneOf': {
        // Exactly one alternative: none means the value is not any of them, and two means the schema cannot tell which it is.
        const matching = (want as Schema[]).filter((alternative) => check(alternative, value, root, at).length === 0).length;
        if (matching !== 1) problems.push(`${at}: matches ${matching} of ${(want as Schema[]).length} alternatives, not exactly one`);
        break;
      }
      case 'items':
        if (Array.isArray(value)) for (const [i, v] of value.entries()) problems.push(...check(want as Schema, v, root, `${at}[${i}]`));
        break;
      case 'required':
        if (isObject(value)) for (const k of want as string[]) if (!(k in value)) problems.push(`${at}.${k}: missing`);
        break;
      case 'properties':
        if (isObject(value)) for (const [k, sub] of Object.entries(want as Record<string, Schema>)) if (k in value) problems.push(...check(sub, value[k], root, `${at}.${k}`));
        break;
      case 'additionalProperties':
        if (want !== false) throw new Error('only additionalProperties: false is supported');
        if (isObject(value)) for (const k of Object.keys(value)) if (!Object.hasOwn((schema.properties ?? {}) as object, k)) problems.push(`${at}.${k}: not allowed`);
        break;
      default:
        throw new Error(`the schema checker does not implement the keyword "${key}"`);
    }
  }
  return problems;
}
