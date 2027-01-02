// Desktop's built-in Workbench plugin: settings pages for what the server keeps for the person and
// their projects, over the server's `opencode.workbench` RPC (`packages/schema/src/workbench.ts`).
// `pages.js` lists them. Nothing is asked of the server until a page is first drawn.

const plugin = require("@opencode/plugin");
const pages = require("./pages.js");

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const App = ctx.GetService("App");
    const Dialog = ctx.GetService("Dialog");
    const Process = ctx.GetService("Process");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Sessions = ctx.GetService("Sessions");
    const Store = ctx.GetService("Store");
    const System = ctx.GetService("System");
    const Toast = ctx.GetService("Toast");
    const Workspace = ctx.GetService("Workspace");

    const rev = ctx.CreateSignal();
    const draftStore = Store.Value("drafts", {});
    const editors = Object.fromEntries(pages.EDITORS.map((name) => [name, ctx.CreateEditor("")]));
    /** @type {any[]} */
    const listed = pages.list((key) => I18n.T(key));

    /** What the pages share, and each page by its id: made when one is first drawn. */
    let state = null;
    let server = Servers.Current();

    function getState() {
        if (state !== null) {
            return state;
        }
        const calls = require("./rpc.js").create(Server);
        const base = { I18n, App, Dialog, Process, Server, Servers, Sessions, System, Toast, Workspace, rev, editors, calls };
        const projects = require("./projects.js").create(base);
        const made = new Map();
        const env = {
            ...base,
            projects,
            parts: require("./parts.js").create({ ...base, projects }),
            drafts: require("./drafts.js").create(draftStore),
            /** Drops what was read, and what was written for a project that was removed. */
            forget(where) {
                for (const page of made.values()) {
                    page.clear();
                    if (page.forget) {
                        page.forget(where);
                    }
                }
            },
        };
        for (const page of listed) {
            made.set(page.id, page.load().create(env));
        }
        state = { projects, drafts: env.drafts, pages: made };
        return state;
    }

    function version(names) {
        return [rev.Version(), ...names.map((name) => editors[name].Version())].join("|");
    }

    for (const page of listed) {
        ctx.AddSettingsPage({
            id: page.id,
            icon: page.icon,
            title: page.title,
            description: page.description,
            entries: page.entries,
            render: (v, props) =>
                v.Memo("page", `${version(page.editors)}|${props.target || ""}`, () => getState().pages.get(page.id).render()),
        });
        if (page.dialog) {
            const dialog = page.dialog;
            ctx.AddDialog({
                id: dialog.id,
                title: dialog.title,
                size: dialog.size,
                render: (v) =>
                    v.Memo("dialog", version(dialog.editors), () => (state === null ? null : state.pages.get(page.id).renderDialog())),
                onDismiss: () => {
                    if (state !== null) {
                        state.pages.get(page.id).dismissed();
                    }
                },
            });
        }
    }

    /** The page of ours a route shows, or null. */
    function pageOf(route) {
        const shown = route && route.kind === "settings" && typeof route.settingsPage === "string" ? route.settingsPage : "";
        const page = listed.find((item) => shown === item.id || shown === `workbench.${item.id}`);
        return page ? page.id : null;
    }

    let shownPage = null;

    /** Asks again for what the shown page draws, as another window or a file may have changed it. */
    function refresh() {
        const id = pageOf(App.Route());
        if (state !== null && id !== null) {
            state.projects.refresh();
            state.pages.get(id).refresh();
        }
    }

    App.RouteChanged.Connect((route) => {
        const id = pageOf(route);
        if (id !== shownPage) {
            shownPage = id;
            refresh();
        }
    });

    Sessions.RoutedChanged.Connect(() => {
        if (state !== null) {
            rev.Fire();
        }
    });

    Servers.Changed.Connect(() => {
        const now = Servers.Current();
        if (now !== server) {
            server = now;
            rev.Fire();
        }
    });

    Server.Connected.Connect((connected) => {
        if (connected) {
            refresh();
        }
    });

    Server.OnEvent("project.").Connect(() => {
        if (state !== null) {
            state.projects.refresh();
        }
    });

    I18n.Changed.Connect(() => {
        rev.Fire();
    });

    ctx.Disposing.Connect(() => {
        if (state !== null) {
            state.drafts.flush();
        }
    });
});
