// Calls to the server's workbench RPC, and the cached reads the pages draw from.

const RPC = "opencode.workbench";
// Adding up large folders takes a while, in seconds.
const SLOW = Object.freeze({ storage: 60 });

// When a read is asked again while the server is still loading its plugins for a folder, in seconds:
// about five in all, before the server counts as one without these settings.
const STARTING = Object.freeze([0.4, 0.6, 1, 1.5, 1.5]);

/**
 * Why a call failed, in the terms the pages act on. A server's own error text is kept only for
 * `invalid`, whose message the contract writes for the person.
 * @typedef {{ kind: "offline" | "outdated" | "folder" | "invalid" | "conflict" | "missing" | "failed", message?: string }} Failure
 */

/** @typedef {{ server: string, directory?: string }} Where */

/**
 * @template T
 * @typedef {{ ok: boolean, value?: T, failure?: Failure }} Answer
 */

/** @returns {Failure} */
function failureOf(res) {
    if (res == null || res.status === 0) {
        return { kind: "offline" };
    }
    const body = res.json !== null && typeof res.json === "object" ? res.json : {};
    if (body._tag === "LocationNotFoundError") {
        return { kind: "folder" };
    }
    switch (body.type) {
        case "rpc.unavailable":
        case "rpc.method_not_found":
            return { kind: "outdated" };
        case "invalid":
            return { kind: "invalid", message: typeof body.message === "string" ? body.message : "" };
        case "conflict":
            return { kind: "conflict" };
        case "not_found":
            return { kind: "missing" };
    }
    // A server from before RPCs has no such route.
    return { kind: res.status === 404 || res.status === 405 ? "outdated" : "failed" };
}

function starting(res) {
    return res != null && res.json != null && res.json.type === "rpc.unavailable";
}

function create(Server) {
    // Folders of removed projects, by `keyOf`. A call for one would bring its project back.
    const closed = new Set();
    /** @type {(server: string) => Promise<string | undefined>} */
    let home = async () => undefined;

    /** @returns {Answer<any>} */
    function answer(res) {
        return res != null && res.ok && res.json != null && typeof res.json === "object"
            ? { ok: true, value: res.json.output }
            : { ok: false, failure: failureOf(res) };
    }

    /**
     * One RPC of the server.
     * @param {string} id
     * @param {Readonly<Record<string, number>>} [timeouts] seconds, for the methods that take long
     */
    function service(id, timeouts = {}) {
        /**
         * @param {string} method
         * @param {Where} where
         */
        async function send(method, input, where) {
            if (closed.has(keyOf(where))) {
                return null;
            }
            try {
                const directory = where.directory || (await home(where.server));
                return await Server.RpcAsync(id, method, input, {
                    server: where.server,
                    directory,
                    timeout: timeouts[method],
                });
            } catch {
                return null;
            }
        }

        return {
            /** Reads: asked again for a moment while the server is still registering its RPCs. */
            async read(method, input, where) {
                let res = await send(method, input, where);
                for (const seconds of STARTING) {
                    if (!starting(res)) {
                        break;
                    }
                    await task.wait(seconds);
                    res = await send(method, input, where);
                }
                return answer(res);
            },
            /** Changes: sent once, as a second try could repeat what the first one did. */
            async write(method, input, where) {
                return answer(await send(method, input, where));
            },
        };
    }

    return {
        ...service(RPC, SLOW),
        service,
        /**
         * Names an open project's folder to answer calls that hold for every project. Without one the
         * server answers from the folder it was started in, and lists that folder as a project.
         */
        answerFrom(find) {
            home = find;
        },
        /** Stops calls for a folder whose project is being removed, or was. */
        close(where) {
            closed.add(keyOf(where));
        },
        reopen(where) {
            closed.delete(keyOf(where));
        },
        isClosed(where) {
            return closed.has(keyOf(where));
        },
        /**
         * A plain GET whose answer lists things: `[...]` or `{ data: [...] }`.
         * @returns {Promise<Answer<any>>}
         */
        async list(path, where) {
            if (closed.has(keyOf(where))) {
                return { ok: false, failure: { kind: "folder" } };
            }
            let res;
            try {
                res = await Server.RequestAsync("GET", path, null, { server: where.server, directory: where.directory });
            } catch {
                res = null;
            }
            const found = res != null && res.ok ? (Array.isArray(res.json) ? res.json : res.json && res.json.data) : null;
            return Array.isArray(found) ? { ok: true, value: found } : { ok: false, failure: failureOf(res) };
        },
    };
}

/** What a read is kept under: the server and folder it was made for. */
function keyOf(where) {
    return `${where.server}|${where.directory || ""}`;
}

/**
 * A read cached per server and folder, as an explicit state:
 *   loading (with the last value, if any) -> ready | failed (with the last value, if any)
 * A reload, or a newer value from a save, makes any answer still on its way stale.
 * @param {(where: Where) => Promise<Answer<any>>} load
 * @param {() => void} changed
 * @param {(key: string) => void} [settled]
 */
function resource(load, changed, settled) {
    const entries = new Map();

    function set(key, attempt, state) {
        entries.set(key, { attempt, state });
        if (state.tag !== "loading" && settled) {
            settled(key);
        }
        changed();
    }

    async function run(key, where, attempt) {
        const answer = await load(where);
        const entry = entries.get(key);
        if (!entry || entry.attempt !== attempt) {
            return entry ? entry.state : null;
        }
        const state = answer.ok === true
            ? { tag: "ready", value: answer.value }
            : { tag: "failed", failure: answer.failure, value: entry.state.value };
        set(key, attempt, state);
        return state;
    }

    function begin(key) {
        const entry = entries.get(key);
        const attempt = (entry ? entry.attempt : 0) + 1;
        entries.set(key, { attempt, state: { tag: "loading", value: entry ? entry.state.value : undefined } });
        return attempt;
    }

    return {
        /** The state for `where`, asking the server the first time. Safe in a render. */
        read(where) {
            const key = keyOf(where);
            const entry = entries.get(key);
            if (entry) {
                return entry.state;
            }
            const attempt = begin(key);
            task.delay(0, () => run(key, where, attempt));
            return entries.get(key).state;
        },
        peek(key) {
            const entry = entries.get(key);
            return entry ? entry.state : null;
        },
        /** Asks again, keeping the last value on screen. Resolves with the state it leaves. */
        reload(where) {
            const key = keyOf(where);
            const attempt = begin(key);
            changed();
            return run(key, where, attempt);
        },
        /** Asks again for what was read before; the rest is read when it is first drawn. */
        refresh(where) {
            if (entries.has(keyOf(where))) {
                this.reload(where);
            }
        },
        /** Takes a value a save returned. */
        put(where, value) {
            const key = keyOf(where);
            const entry = entries.get(key);
            set(key, (entry ? entry.attempt : 0) + 1, { tag: "ready", value });
        },
        clear() {
            entries.clear();
        },
    };
}

module.exports = { create, resource, keyOf };
