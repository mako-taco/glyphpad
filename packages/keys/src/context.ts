import type { ContextSource } from './match/vm.js';

export type ContextListener = (name: string, value: unknown) => void;

/** A small context store for when-clauses outside the editor (app shells, panels, games). */
export class Context implements ContextSource {
  private readonly _values = new Map<string, unknown>();
  private readonly _listeners: ContextListener[] = [];

  constructor(values?: Readonly<Record<string, unknown>>) {
    if (values) for (const k of Object.keys(values)) this._values.set(k, values[k]);
  }

  get(name: string): unknown {
    return this._values.get(name);
  }

  has(name: string): boolean {
    return this._values.has(name);
  }

  keys(): IterableIterator<string> {
    return this._values.keys();
  }

  set(name: string, value: unknown): void {
    if (this._values.get(name) === value && this._values.has(name)) return;
    this._values.set(name, value);
    for (const fn of this._listeners.slice()) fn(name, value);
  }

  subscribe(fn: ContextListener): () => void {
    this._listeners.push(fn);
    return () => void this._listeners.splice(this._listeners.indexOf(fn) >>> 0, 1);
  }
}

export function createContext(values?: Readonly<Record<string, unknown>>): Context {
  return new Context(values);
}
