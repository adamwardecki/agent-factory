// What an installed caller workflow pins. Read as text (there is no YAML parser), so this matches the lines the templates write
// and refuses, never skips, every other way a `uses:` could be written. The CLI's doctor and upgrade and the runtime's pin guard
// (control.ts checkPins) share this one reader: a reference the CLI refuses must not be one the guard quietly does not count.

export type CallerPin = { workflow: string; repository: string; sha: string };

export class CallerSyntaxError extends Error {
  // The ref when the line is a readable reference to something that is not a full commit SHA (a tag, a branch, a short SHA);
  // null when the line is not a reference this reader understands at all.
  readonly ref: string | null;
  constructor(message: string, ref: string | null = null) {
    super(message);
    this.name = 'CallerSyntaxError';
    this.ref = ref;
  }
}

// One reference as the templates write it: unquoted, a full commit SHA, at most a trailing comment.
const STRICT_USES = /^[ \t]*(?:-[ \t]+)?uses:[ \t]+([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/\.github\/workflows\/([A-Za-z0-9._-]+\.yml)@([0-9a-f]{40})[ \t]*(?:#.*)?$/;
// The same line with any other ref: named so a tag or branch gets its own message.
const ANY_REF = /^[ \t]*(?:-[ \t]+)?uses:[ \t]+[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/\.github\/workflows\/[A-Za-z0-9._-]+\.yml@(\S+?)[ \t]*(?:#.*)?$/;
// Anything that looks like a `uses` key (block, flow or quoted) or names a workflow path, outside a comment.
const LOOSE_USES = /(?:^|[\s{,[])["']?uses["']?[ \t]*:|\.github\/workflows\//;

// Every reusable-workflow reference of a caller, in file order. Each non-comment line that mentions `uses:` or a workflow path has
// to be one the strict form explains: a quoted value, an expression, a flow mapping, a value on the next line, an anchor, a tag or a
// branch is an error, because a line this cannot read is a line it cannot vouch for. A file with no reference returns [].
export function readCallerPins(text: string): CallerPin[] {
  const out: CallerPin[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    if (/^[ \t]*#/.test(raw)) continue;
    const strict = STRICT_USES.exec(raw);
    if (strict?.[1] && strict[2] && strict[3]) {
      out.push({ repository: strict[1], workflow: strict[2], sha: strict[3] });
      continue;
    }
    const code = raw.replace(/[ \t]+#.*$/, '');
    if (!LOOSE_USES.test(code)) continue;
    const loose = ANY_REF.exec(raw);
    if (loose?.[1]) throw new CallerSyntaxError(`line ${i + 1} references ${loose[1]}, which is not a full commit SHA: ${JSON.stringify(raw.trim().slice(0, 120))}`, loose[1]);
    throw new CallerSyntaxError(`line ${i + 1} is not a reference this CLI reads (quoted, an expression, a flow mapping, an anchor or a value on another line): ${JSON.stringify(raw.trim().slice(0, 120))}`);
  }
  return out;
}
