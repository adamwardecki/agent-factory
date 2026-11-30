import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

export type Display = { columns: number; color: boolean; unicode: boolean; trueColor?: boolean };
type Tone = 'orange' | 'amber' | 'cyan' | 'green' | 'muted';
const palette: Record<Tone, [string, string]> = { orange: ['255;145;77', '93'], amber: ['243;201;105', '33'], cyan: ['114;214;229', '36'], green: ['166;216;138', '32'], muted: ['155;161;169', '2'] };
export const clean = (text: string) => [...stripVTControlCharacters(text)].filter((c) => { const n = c.codePointAt(0)!; return n >= 32 && !(n >= 127 && n <= 159); }).join('');
function paint(text: string, tone: Tone, options: Display): string {
  if (!options.color) return text;
  return `\x1b[${options.trueColor ? `38;2;${palette[tone][0]}` : palette[tone][1]}m${text}\x1b[0m`;
}

export function factoryBanner(options: Display): string {
  const color = (s: string, tone: Tone) => paint(s, tone, options);
  if (options.columns < 64 || !options.unicode) return [color('  AGENT FACTORY', 'orange'), color('  [issue] ==> [PR]', 'cyan'), '', "  Let's put your backlog to work.", ''].join('\n');
  return [
    color('          .  o                         .', 'amber'),
    color('            o                       o', 'amber'),
    color('          ║ ║                     ║ ║', 'orange'),
    color('          ║ ║      /\\      /\\     ║ ║', 'orange'),
    color('      ┌───╨─╨─────/  \\____/  \\────╨─╨───┐', 'orange'),
    color('      │       A G E N T  F A C T O R Y  │', 'orange'),
    color('      │ ', 'orange') + color('[] [] []', 'amber') + color('     ┌─────┐   ', 'orange') + color('[] [] []', 'amber') + color(' │', 'orange'),
    color('      └───────────────┤     ├───────────┘', 'orange'),
    color('       ═══', 'muted') + color('[ issue ]', 'cyan') + color('═══╧═════╧═══', 'muted') + color('[ PR ]', 'green') + color('═══▶', 'muted'),
    '', "  Let's put your backlog to work.", '',
  ].join('\n');
}

export interface WizardUI {
  line(text: string): void;
  stage(number: number, title: string): void;
  ask(label: string, value?: string): Promise<string>;
  confirm(label: string): Promise<boolean>;
  work<T>(label: string, action: () => Promise<T>): Promise<T>;
}

export class Cancelled extends Error {
  constructor() { super('Clocking out. Setup cancelled.'); }
}

export function terminalUI(): WizardUI {
  const out = process.stdout;
  const options: Display = {
    columns: out.columns || 80,
    color: !!out.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb',
    unicode: process.env.TERM !== 'dumb' && /utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || ''),
    trueColor: /truecolor|24bit/i.test(process.env.COLORTERM || ''),
  };
  const color = (s: string, tone: Tone) => paint(s, tone, options);
  const line = (text: string) => out.write(`  ${clean(text)}\n`);
  const ask = (label: string, value = '') => new Promise<string>((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: out, terminal: !!out.isTTY });
    let answered = false;
    rl.once('SIGINT', () => { rl.close(); });
    rl.once('close', () => { if (!answered) reject(new Cancelled()); });
    rl.question(`  ${clean(label)}${value ? ` [${color(clean(value), 'cyan')}]` : ''} > `, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim() === '-' ? '' : answer.trim() || value);
    });
  });
  out.write(`\n${factoryBanner(options)}\n`);
  return {
    line,
    stage(number, title) {
      const steps = ['REPO', 'CHECKS', 'INSTALL', 'CLAUDE', 'READY'];
      out.write('\n');
      if (options.columns >= 64) out.write(`  ${steps.map((s, i) => color(`${i < number - 1 ? '+' : `0${i + 1}`} ${s}`, i < number - 1 ? 'green' : i === number - 1 ? 'orange' : 'muted')).join(' -- ')}\n\n`);
      out.write(`  ${color(`0${number} / ${title}`, 'orange')}\n\n`);
    },
    ask,
    async confirm(label) {
      for (;;) {
        const value = (await ask(`${label} (y/N)`, 'n')).toLowerCase();
        if (['y', 'yes'].includes(value)) return true;
        if (['n', 'no'].includes(value)) return false;
        line('Enter y or n.');
      }
    },
    async work<T>(label: string, action: () => Promise<T>): Promise<T> {
      let timer: ReturnType<typeof setInterval> | undefined;
      if (options.color) {
        let frame = 0;
        timer = setInterval(() => out.write(`\r\x1b[2K  ${color(['[>   ]', '[ >  ]', '[  > ]', '[   >]'][frame++ % 4]!, 'orange')} ${clean(label)}`), 120);
      } else line(label);
      try { return await action(); }
      finally { if (timer) { clearInterval(timer); out.write('\r\x1b[2K'); } }
    },
  };
}
