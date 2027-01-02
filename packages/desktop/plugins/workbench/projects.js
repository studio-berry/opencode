// Which project the pages edit: the one picked here, else the one the window shows, else the one
// used last on this server.

const rpc = require("./rpc.js");

// Chats outside any folder share this project; it has no settings of its own to edit.
const SHARED = "global";

function folderName(path) {
    const parts = path.split(/[\\/]+/).filter((part) => part !== "");
    return parts.length > 0 ? parts[parts.length - 1] : path;
}

function create(env) {
    const { Servers, Sessions, App, calls, rev } = env;
    // The project picked on these pages, per server.
    const picked = new Map();
    // Removed projects, by where they were: whether the list has dropped them yet.
    const removed = new Map();
    const list = rpc.resource((where) => calls.list("/api/project", { server: where.server }), () => rev.Fire(), settled);

    function at(project) {
        return { server: server(), directory: project.directory };
    }

    /** A removed project the list had dropped is there again: its folder was opened, so it is a project like any other. */
    function settled(key) {
        const state = list.peek(key);
        if (state === null || state.tag !== "ready") {
            return;
        }
        const from = key.slice(0, key.lastIndexOf("|"));
        for (const [where, dropped] of removed) {
            if (where.server !== from) {
                continue;
            }
            if (!listed(state).some((project) => project.directory === where.directory)) {
                removed.set(where, true);
            } else if (dropped) {
                removed.delete(where);
                calls.reopen(where);
            }
        }
    }

    function server() {
        return Servers.Current() || "local";
    }

    function listed(state) {
        return (state.value || [])
            .filter((project) => project.id !== SHARED && !(project.time && project.time.archived) && typeof project.canonical === "string" && project.canonical !== "/")
            .map((project) => ({
                id: project.id,
                directory: project.canonical,
                folders: [project.canonical, ...(Array.isArray(project.sandboxes) ? project.sandboxes : [])],
                name: project.name || folderName(project.canonical),
                active: (project.time && project.time.active) || 0,
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    function known(state) {
        return listed(state).filter((project) => !calls.isClosed(at(project)));
    }

    /** The project the window shows, from its session or its draft. */
    function shown(all) {
        const session = Sessions.Routed();
        const route = session ? null : App.Route();
        const directory = session ? session.directory : route && route.directory;
        const id = session ? session.projectId : null;
        return all.find((project) => project.id === id)
            || (directory ? all.find((project) => project.folders.includes(directory)) : null)
            || null;
    }

    // The first read of each server's list, which calls made at the same time share.
    const first = new Map();
    calls.answerFrom(async (from) => {
        const key = rpc.keyOf({ server: from });
        if (list.peek(key)?.value === undefined) {
            if (!first.has(from)) {
                first.set(from, list.reload({ server: from }).finally(() => first.delete(from)));
            }
            await first.get(from);
        }
        const state = list.peek(key);
        const all = state === null ? [] : listed(state).filter((project) => !calls.isClosed({ server: from, directory: project.directory }));
        return all.length === 0 ? undefined : all.reduce((a, b) => (b.active > a.active ? b : a)).directory;
    });

    return {
        /** `{ tag: "loading" | "failed" | "none" | "ready", all, project }`. Safe in a render. */
        current() {
            const from = server();
            const state = list.read({ server: from });
            const all = known(state);
            if (all.length === 0) {
                return state.tag === "ready"
                    ? { tag: "none", all }
                    : { tag: state.tag, all, failure: state.failure };
            }
            const recent = all.reduce((a, b) => (b.active > a.active ? b : a));
            const project = all.find((item) => item.id === picked.get(from)) || shown(all) || recent;
            return { tag: "ready", all, project };
        },
        /** Where a call for every project goes: the current one's folder, so its own things show too. */
        where() {
            const now = this.current();
            return { server: server(), directory: now.project ? now.project.directory : undefined };
        },
        everywhere() {
            return { server: server() };
        },
        pick(id) {
            picked.set(server(), id);
            rev.Fire();
        },
        /** Leaves a project that is being removed: no page shows it or calls for it from here on. */
        leave(where) {
            picked.delete(where.server);
            removed.set(where, false);
            calls.close(where);
            rev.Fire();
        },
        /** Takes it back when it could not be removed. */
        rejoin(where) {
            removed.delete(where);
            calls.reopen(where);
            rev.Fire();
        },
        reload() {
            return list.reload({ server: server() });
        },
        refresh() {
            list.refresh({ server: server() });
        },
        clear() {
            list.clear();
        },
    };
}

module.exports = { create };
