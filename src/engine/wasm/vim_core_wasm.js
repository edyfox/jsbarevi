/* @ts-self-types="./vim_core_wasm.d.ts" */

export class VimEngine {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        VimEngineFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_vimengine_free(ptr, 0);
    }
    /**
     * @param {string} host_text
     * @param {number} host_cursor
     */
    applyHostEdit(host_text, host_cursor) {
        const ptr0 = passStringToWasm0(host_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.vimengine_applyHostEdit(this.__wbg_ptr, ptr0, len0, host_cursor);
    }
    /**
     * @param {string} name
     * @returns {any}
     */
    badRegister(name) {
        const ptr0 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.vimengine_badRegister(this.__wbg_ptr, ptr0, len0);
        return ret;
    }
    beginHostInsert() {
        wasm.vimengine_beginHostInsert(this.__wbg_ptr);
    }
    cancelPrompt() {
        wasm.vimengine_cancelPrompt(this.__wbg_ptr);
    }
    clearInsertEntry() {
        wasm.vimengine_clearInsertEntry(this.__wbg_ptr);
    }
    clearStatus() {
        wasm.vimengine_clearStatus(this.__wbg_ptr);
    }
    /**
     * @returns {number}
     */
    cursorHostOffset() {
        const ret = wasm.vimengine_cursorHostOffset(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get cursor() {
        const ret = wasm.vimengine_cursor(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {number} from
     * @param {number} to
     * @param {boolean} record
     * @param {boolean} linewise
     * @param {any} reg
     */
    deleteRange(from, to, record, linewise, reg) {
        wasm.vimengine_deleteRange(this.__wbg_ptr, from, to, record, linewise, reg);
    }
    /**
     * @returns {any}
     */
    get desiredX() {
        const ret = wasm.vimengine_desiredX(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} anchor
     * @param {number} head
     * @param {boolean} linewise
     */
    enterVisualFromHost(anchor, head, linewise) {
        wasm.vimengine_enterVisualFromHost(this.__wbg_ptr, anchor, head, linewise);
    }
    /**
     * @param {number} click
     * @param {number} anchor
     * @param {number} head
     */
    extendVisualToClick(click, anchor, head) {
        wasm.vimengine_extendVisualToClick(this.__wbg_ptr, click, anchor, head);
    }
    /**
     * @param {string} seq
     * @returns {any}
     */
    feedKeys(seq) {
        const ptr0 = passStringToWasm0(seq, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.vimengine_feedKeys(this.__wbg_ptr, ptr0, len0);
        return ret;
    }
    /**
     * @param {string} key
     * @returns {any}
     */
    feed(key) {
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.vimengine_feed(this.__wbg_ptr, ptr0, len0);
        return ret;
    }
    /**
     * @param {string} text
     * @param {number} cursor
     */
    hostCaretMoved(text, cursor) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.vimengine_hostCaretMoved(this.__wbg_ptr, ptr0, len0, cursor);
    }
    /**
     * @returns {string}
     */
    get hostText() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.vimengine_hostText(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @returns {any}
     */
    insertEntry() {
        const ret = wasm.vimengine_insertEntry(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get insertRegPending() {
        const ret = wasm.vimengine_insertRegPending(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {string}
     */
    get mode() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.vimengine_mode(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @param {any} opts
     */
    constructor(opts) {
        const ret = wasm.vimengine_new(opts);
        this.__wbg_ptr = ret;
        VimEngineFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {number} _a
     * @param {number} _b
     * @param {string} _before
     */
    noteLineChange(_a, _b, _before) {
        const ptr0 = passStringToWasm0(_before, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.vimengine_noteLineChange(this.__wbg_ptr, _a, _b, ptr0, len0);
    }
    /**
     * @returns {any}
     */
    options() {
        const ret = wasm.vimengine_options(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {string}
     */
    pendingCount() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.vimengine_pendingCount(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @returns {any}
     */
    promptSigil() {
        const ret = wasm.vimengine_promptSigil(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {any}
     */
    get prompt() {
        const ret = wasm.vimengine_prompt(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {string} previous_text
     * @param {number} previous_cursor
     * @returns {boolean}
     */
    recordHostEdit(previous_text, previous_cursor) {
        const ptr0 = passStringToWasm0(previous_text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.vimengine_recordHostEdit(this.__wbg_ptr, ptr0, len0, previous_cursor);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    get redoLen() {
        const ret = wasm.vimengine_redoLen(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {any} name
     * @returns {any}
     */
    registerRead(name) {
        const ret = wasm.vimengine_registerRead(this.__wbg_ptr, name);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get replaceActive() {
        const ret = wasm.vimengine_replaceActive(this.__wbg_ptr);
        return ret !== 0;
    }
    reset() {
        wasm.vimengine_reset(this.__wbg_ptr);
    }
    /**
     * @param {number} cursor
     */
    restoreReplaceFromVisual(cursor) {
        wasm.vimengine_restoreReplaceFromVisual(this.__wbg_ptr, cursor);
    }
    /**
     * @param {number} host_offset
     */
    setCursorFromHost(host_offset) {
        wasm.vimengine_setCursorFromHost(this.__wbg_ptr, host_offset);
    }
    /**
     * @param {number} cursor
     */
    setCursorRaw(cursor) {
        wasm.vimengine_setCursorRaw(this.__wbg_ptr, cursor);
    }
    /**
     * @param {string} mode
     */
    setMode(mode) {
        const ptr0 = passStringToWasm0(mode, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.vimengine_setMode(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {any} prompt
     */
    setPrompt(prompt) {
        wasm.vimengine_setPrompt(this.__wbg_ptr, prompt);
    }
    /**
     * @param {string} text
     * @param {number} cursor
     */
    setText(text, cursor) {
        const ptr0 = passStringToWasm0(text, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.vimengine_setText(this.__wbg_ptr, ptr0, len0, cursor);
    }
    /**
     * @param {any} anchor
     */
    setVisualAnchor(anchor) {
        wasm.vimengine_setVisualAnchor(this.__wbg_ptr, anchor);
    }
    /**
     * @param {string} value
     * @returns {any}
     */
    submitPrompt(value) {
        const ptr0 = passStringToWasm0(value, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.vimengine_submitPrompt(this.__wbg_ptr, ptr0, len0);
        return ret;
    }
    /**
     * @returns {any}
     */
    takeStatus() {
        const ret = wasm.vimengine_takeStatus(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {string}
     */
    get text() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.vimengine_text(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @returns {number}
     */
    get undoLen() {
        const ret = wasm.vimengine_undoLen(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {any}
     */
    visualAnchor() {
        const ret = wasm.vimengine_visualAnchor(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get visualReplaceOrigin() {
        const ret = wasm.vimengine_visualReplaceOrigin(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {any}
     */
    visualSelection() {
        const ret = wasm.vimengine_visualSelection(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {string}
     */
    visualText() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.vimengine_visualText(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @param {number} from
     * @param {number} to
     * @param {boolean} linewise
     * @param {any} reg
     */
    yankRange(from, to, linewise, reg) {
        wasm.vimengine_yankRange(this.__wbg_ptr, from, to, linewise, reg);
    }
}
if (Symbol.dispose) VimEngine.prototype[Symbol.dispose] = VimEngine.prototype.free;
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_boolean_get_5b446f51afd21013: function(arg0) {
            const v = arg0;
            const ret = typeof(v) === 'boolean' ? v : undefined;
            return isLikeNone(ret) ? 0xFFFFFF : ret ? 1 : 0;
        },
        __wbg___wbindgen_is_function_1f9d30630b8b1d3d: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_null_e343b7d08827ba72: function(arg0) {
            const ret = arg0 === null;
            return ret;
        },
        __wbg___wbindgen_is_object_3c45d4f2dde4e749: function(arg0) {
            const val = arg0;
            const ret = typeof(val) === 'object' && val !== null;
            return ret;
        },
        __wbg___wbindgen_is_undefined_8865fb403f8fe9d8: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_number_get_2e0e7dee9f701a71: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_string_get_0380ccaa2f57f0d9: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_41e9ee4f547fc59a: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_call_1875a20c43a36133: function() { return handleError(function (arg0, arg1, arg2, arg3) {
            const ret = arg0.call(arg1, arg2, arg3);
            return ret;
        }, arguments); },
        __wbg_call_187d372bd5fdd4aa: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_call_6137034ef55c9d0f: function() { return handleError(function (arg0, arg1) {
            const ret = arg0.call(arg1);
            return ret;
        }, arguments); },
        __wbg_call_939a2607c4484b0b: function() { return handleError(function (arg0, arg1, arg2, arg3, arg4) {
            const ret = arg0.call(arg1, arg2, arg3, arg4);
            return ret;
        }, arguments); },
        __wbg_get_31af05bd4842a84f: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_new_617a8cdb8bb1130e: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_ee2291f50781bf1d: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_push_2baf45db356cf468: function(arg0, arg1) {
            const ret = arg0.push(arg1);
            return ret;
        },
        __wbg_set_145a351398b48c65: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = Reflect.set(arg0, arg1, arg2);
            return ret;
        }, arguments); },
        __wbindgen_generic_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_generic_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./vim_core_wasm_bg.js": import0,
    };
}

const VimEngineFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_vimengine_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        throw new Error('vim_core_wasm: call init(bytes) with the embedded module');
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
