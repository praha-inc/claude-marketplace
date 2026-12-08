/**
 * Fills in a template: a text with places for values, and blocks that are repeated or left
 * out. It is what keeps a page the same from one run to the next: the template says what
 * the page holds, and whoever gives the values cannot change that.
 *
 * - `{{name}}` is replaced by a value. A text is escaped for HTML. Only what the caller
 *   marks as HTML it wrote itself, with `html`, is put in as it is. Anything else is refused:
 *   a value that was read from a file can have any shape, and never that of such a mark.
 * - `<!-- each name -->` to `<!-- end each name -->` is written once for each entry of a list.
 *   Inside it, the values of the entry are found first, then the ones around it.
 * - `<!-- if name -->` to `<!-- end if name -->` is written only when the value is there:
 *   a text or HTML that is not empty, a list with an entry.
 * - `<!--#` to `#-->` is a note for whoever edits the template, and is left out.
 *
 * A value is never read again once it is written, so a text that looks like a place or a
 * block is shown as it is.
 */
import { escapeHtml, isRecord } from './shared.ts';

/**
 * HTML the caller wrote itself, which is put into the page as it is. It is a class and not
 * an object with a key: nothing that is read from JSON is one of these.
 */
export class Html {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

/** Marks a text as HTML the caller wrote itself. */
export const html = (text: string): Html => new Html(text);

export type Value = string | Html | Values[];

export type Values = { [name: string]: Value };

type Block = { kind: 'each' | 'if'; name: string; children: Node[] };

type Node = { kind: 'text'; text: string } | { kind: 'value'; name: string } | Block;

const TOKEN = /(<!--#[\s\S]*?#-->|\{\{[\w-]+\}\}|<!-- (?:each|if|end each|end if) [\w-]+ -->)/;

const parse = (template: string): Node[] => {
  const root: Node[] = [];
  const open: Block[] = [];
  for (const part of template.split(TOKEN)) {
    const into = open.at(-1)?.children ?? root;
    const block = /^<!-- (each|if|end each|end if) ([\w-]+) -->$/.exec(part);
    if (part.startsWith('<!--#')) {
      continue;
    }
    if (block === null) {
      const value = /^\{\{([\w-]+)\}\}$/.exec(part)?.[1];
      into.push(value === undefined ? { kind: 'text', text: part } : { kind: 'value', name: value });
      continue;
    }
    const [, word = '', name = ''] = block;
    if (word === 'each' || word === 'if') {
      const node: Block = { kind: word, name, children: [] };
      into.push(node);
      open.push(node);
      continue;
    }
    const last = open.pop();
    if (last === undefined || `end ${last.kind}` !== word || last.name !== name) {
      throw new Error(`The template closes "${word.replace('end ', '')} ${name}" where ${last === undefined ? 'nothing' : `"${last.kind} ${last.name}"`} is open.`);
    }
  }
  const [left] = open;
  if (left !== undefined) {
    throw new Error(`The template does not close "${left.kind} ${left.name}".`);
  }
  return root;
};

const find = (name: string, scopes: Values[]): Value => {
  for (const scope of scopes.toReversed()) {
    if (Object.hasOwn(scope, name)) {
      return scope[name] as Value;
    }
  }
  throw new Error(`The template asks for "${name}", which it is not given.`);
};

/** The text a value is written as: escaped, unless the caller marked it as its own HTML. */
const textOf = (name: string, value: Value): string => {
  if (typeof value === 'string') {
    return escapeHtml(value);
  }
  if (value instanceof Html) {
    return value.text;
  }
  throw new TypeError(`The template is given "${name}" as something that is neither a text nor a list.`);
};

const isThere = (name: string, value: Value): boolean => {
  return Array.isArray(value) ? 0 < value.length : textOf(name, value) !== '';
};

const write = (nodes: Node[], scopes: Values[]): string => {
  return nodes.map((node) => {
    if (node.kind === 'text') {
      return node.text;
    }
    const value = find(node.name, scopes);
    if (node.kind === 'value') {
      if (Array.isArray(value)) {
        throw new TypeError(`The template writes "${node.name}" as a value, and it is a list.`);
      }
      return textOf(node.name, value);
    }
    if (node.kind === 'if') {
      return isThere(node.name, value) ? write(node.children, scopes) : '';
    }
    if (!Array.isArray(value)) {
      throw new TypeError(`The template repeats "${node.name}", and it is not a list.`);
    }
    return value.map((entry) => {
      if (!isRecord(entry)) {
        throw new TypeError(`The template repeats "${node.name}", and an entry of it holds no values.`);
      }
      return write(node.children, [...scopes, entry]);
    }).join('');
  }).join('');
};

/** The template with its values filled in. */
export const fill = (template: string, values: Values): string => {
  return write(parse(template), [values]);
};
