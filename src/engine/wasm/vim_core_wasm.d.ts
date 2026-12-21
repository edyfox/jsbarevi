/* tslint:disable */
/* eslint-disable */

export class VimEngine {
    free(): void;
    [Symbol.dispose](): void;
    applyHostEdit(host_text: string, host_cursor: number): void;
    badRegister(name: string): any;
    beginHostInsert(): void;
    cancelPrompt(): void;
    clearInsertEntry(): void;
    clearStatus(): void;
    cursorHostOffset(): number;
    deleteRange(from: number, to: number, record: boolean, linewise: boolean, reg: any): void;
    enterVisualFromHost(anchor: number, head: number, linewise: boolean): void;
    extendVisualToClick(click: number, anchor: number, head: number): void;
    feedKeys(seq: string): any;
    feed(key: string): any;
    hostCaretMoved(text: string, cursor: number): void;
    insertEntry(): any;
    constructor(opts: any);
    noteLineChange(_a: number, _b: number, _before: string): void;
    options(): any;
    pendingCount(): string;
    promptSigil(): any;
    recordHostEdit(previous_text: string, previous_cursor: number): boolean;
    registerRead(name: any): any;
    reset(): void;
    restoreReplaceFromVisual(cursor: number): void;
    setCursorFromHost(host_offset: number): void;
    setCursorRaw(cursor: number): void;
    setMode(mode: string): void;
    setPrompt(prompt: any): void;
    setText(text: string, cursor: number): void;
    setVisualAnchor(anchor: any): void;
    submitPrompt(value: string): any;
    takeStatus(): any;
    visualAnchor(): any;
    visualSelection(): any;
    visualText(): string;
    yankRange(from: number, to: number, linewise: boolean, reg: any): void;
    readonly cursor: number;
    readonly desiredX: any;
    readonly hostText: string;
    readonly insertRegPending: boolean;
    readonly mode: string;
    readonly prompt: any;
    readonly redoLen: number;
    readonly replaceActive: boolean;
    readonly text: string;
    readonly undoLen: number;
    readonly visualReplaceOrigin: boolean;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_vimengine_free: (a: number, b: number) => void;
    readonly vimengine_applyHostEdit: (a: number, b: number, c: number, d: number) => void;
    readonly vimengine_badRegister: (a: number, b: number, c: number) => any;
    readonly vimengine_beginHostInsert: (a: number) => void;
    readonly vimengine_cancelPrompt: (a: number) => void;
    readonly vimengine_clearInsertEntry: (a: number) => void;
    readonly vimengine_clearStatus: (a: number) => void;
    readonly vimengine_cursor: (a: number) => number;
    readonly vimengine_cursorHostOffset: (a: number) => number;
    readonly vimengine_deleteRange: (a: number, b: number, c: number, d: number, e: number, f: any) => void;
    readonly vimengine_desiredX: (a: number) => any;
    readonly vimengine_enterVisualFromHost: (a: number, b: number, c: number, d: number) => void;
    readonly vimengine_extendVisualToClick: (a: number, b: number, c: number, d: number) => void;
    readonly vimengine_feed: (a: number, b: number, c: number) => any;
    readonly vimengine_feedKeys: (a: number, b: number, c: number) => any;
    readonly vimengine_hostCaretMoved: (a: number, b: number, c: number, d: number) => void;
    readonly vimengine_hostText: (a: number) => [number, number];
    readonly vimengine_insertEntry: (a: number) => any;
    readonly vimengine_insertRegPending: (a: number) => number;
    readonly vimengine_mode: (a: number) => [number, number];
    readonly vimengine_new: (a: any) => number;
    readonly vimengine_noteLineChange: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly vimengine_options: (a: number) => any;
    readonly vimengine_pendingCount: (a: number) => [number, number];
    readonly vimengine_prompt: (a: number) => any;
    readonly vimengine_promptSigil: (a: number) => any;
    readonly vimengine_recordHostEdit: (a: number, b: number, c: number, d: number) => number;
    readonly vimengine_redoLen: (a: number) => number;
    readonly vimengine_registerRead: (a: number, b: any) => any;
    readonly vimengine_replaceActive: (a: number) => number;
    readonly vimengine_reset: (a: number) => void;
    readonly vimengine_restoreReplaceFromVisual: (a: number, b: number) => void;
    readonly vimengine_setCursorFromHost: (a: number, b: number) => void;
    readonly vimengine_setCursorRaw: (a: number, b: number) => void;
    readonly vimengine_setMode: (a: number, b: number, c: number) => void;
    readonly vimengine_setPrompt: (a: number, b: any) => void;
    readonly vimengine_setText: (a: number, b: number, c: number, d: number) => void;
    readonly vimengine_setVisualAnchor: (a: number, b: any) => void;
    readonly vimengine_submitPrompt: (a: number, b: number, c: number) => any;
    readonly vimengine_takeStatus: (a: number) => any;
    readonly vimengine_text: (a: number) => [number, number];
    readonly vimengine_undoLen: (a: number) => number;
    readonly vimengine_visualAnchor: (a: number) => any;
    readonly vimengine_visualReplaceOrigin: (a: number) => number;
    readonly vimengine_visualSelection: (a: number) => any;
    readonly vimengine_visualText: (a: number) => [number, number];
    readonly vimengine_yankRange: (a: number, b: number, c: number, d: number, e: any) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
