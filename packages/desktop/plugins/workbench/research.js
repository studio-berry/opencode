// The Research page: the literature databases searches may use, for every project or for one, and
// the paper templates agents write from.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const format = require("./format.js");
const kit = require("./parts.js");

const DATABASES = Object.freeze([
    { id: "openalex", name: "OpenAlex" },
    { id: "crossref", name: "Crossref" },
    { id: "semanticscholar", name: "Semantic Scholar" },
    { id: "europepmc", name: "Europe PMC" },
    { id: "clinicaltrials", name: "ClinicalTrials.gov" },
]);

function create(env) {
    const { I18n, Dialog, Workspace, calls, projects, parts, rev } = env;
    const T = (key, args) => I18n.T(key, args);
    const databases = rpc.resource((where) => calls.read("databases", {}, where), () => rev.Fire());
    const templates = rpc.resource((where) => calls.read("templates", {}, where), () => rev.Fire());

    /** @type {"global" | "project"} */
    let scope = "global";
    // The choice being saved, shown at once: `{ key, scope, enabled }` (`enabled` null for a reset), or null.
    let choosing = null;
    // The template work under way: `"add"`, a template's id, or null.
    let working = null;

    async function choose(enabled, where) {
        if (choosing !== null) {
            return;
        }
        const at = scope;
        choosing = { key: rpc.keyOf(where), scope: at, enabled };
        rev.Fire();
        const answer = await calls.write("saveDatabases", { scope: at, ...(enabled === null ? {} : { enabled }) }, where);
        choosing = null;
        if (!answer.ok) {
            parts.complain(answer.failure);
            await databases.reload(where);
            return;
        }
        if (at === "global") {
            // Projects that follow the global choice changed with it.
            databases.clear();
        }
        databases.put(where, answer.value);
    }

    function databaseSection(where) {
        const state = databases.read(where);
        const waiting = parts.waiting("workbench-databases", state, () => {
            templates.refresh(projects.everywhere());
            return databases.reload(where);
        });
        const value = state.value;
        if (value === undefined) {
            return [waiting];
        }
        const pending = choosing !== null && choosing.key === rpc.keyOf(where) && choosing.scope === scope ? choosing : null;
        const own = pending !== null && scope === "project"
            ? pending.enabled
            : value.project === undefined ? null : value.project;
        const following = scope === "project" && own === null;
        const chosen = value.pinned !== undefined
            ? [value.pinned]
            : scope === "project" ? own || value.global : (pending && pending.enabled) || value.global;
        const locked = value.pinned !== undefined || choosing !== null;
        const pinned = DATABASES.find((database) => database.id === value.pinned);

        return [
            waiting,
            value.pinned === undefined ? null : kit.notice({
                key: "workbench-databases-pinned",
                tone: "info",
                text: T("databases.pinned", { name: pinned ? pinned.name : value.pinned }),
            }),
            ui.settingsList({ key: "workbench-databases-list" }, DATABASES.map((database) => {
                const on = chosen.includes(database.id);
                const last = on && chosen.length === 1;
                return ui.settingsRow(
                    { id: `workbench-database-${database.id}`, title: database.name, description: T(`databases.${database.id}`) },
                    ui.switch({
                        key: `workbench-database-${database.id}-switch`,
                        label: database.name,
                        checked: on,
                        disabled: locked || last,
                        help: last && !locked ? T("databases.last") : undefined,
                        onChange: (event) => {
                            const enabled = DATABASES.map((item) => item.id).filter((id) =>
                                id === database.id ? event.checked === true : chosen.includes(id));
                            if (enabled.length > 0) {
                                choose(enabled, where);
                            }
                        },
                    })
                );
            })),
            value.pinned !== undefined ? null : ui.row({ key: "setting-workbench-databases-reset", w: "full", gap: 12, align: "center" }, [
                kit.text(T(following ? "databases.following" : "databases.last"), kit.NOTE, { grow: 1, shrink: true, minW: 0 }),
                scope === "project" && !following
                    ? kit.button("workbench-databases-global", T("databases.useGlobal"), () => choose(null, where), { disabled: choosing !== null })
                    : null,
            ].filter((node) => node != null)),
        ];
    }

    async function work(id, where, run) {
        if (working !== null) {
            return;
        }
        working = id;
        rev.Fire();
        const answer = await run();
        working = null;
        if (!answer.ok) {
            parts.complain(answer.failure);
        }
        await templates.reload(where);
    }

    async function add(where) {
        const paths = await Workspace.PickFileAsync({ title: T("templates.pick"), extensions: ["tex", "zip"] });
        const path = paths && paths[0];
        if (path) {
            await work("add", where, () => calls.write("addTemplate", { path }, where));
        }
    }

    async function rename(template, where) {
        const name = await Dialog.PromptAsync({
            title: T("templates.rename"),
            initial: template.name,
            confirmLabel: T("common.save"),
            cancelLabel: T("common.cancel"),
        });
        const wanted = typeof name === "string" ? name.trim() : "";
        if (wanted !== "" && wanted !== template.name) {
            await work(template.id, where, () => calls.write("updateTemplate", { id: template.id, name: wanted }, where));
        }
    }

    async function remove(template, where) {
        const sure = await Dialog.ConfirmAsync({
            title: T("templates.removeTitle", { name: template.name }),
            body: T("templates.removeBody"),
            confirmLabel: T("dialog.server.menu.remove"),
            cancelLabel: T("common.cancel"),
            destructive: true,
        });
        if (sure) {
            await work(template.id, where, () => calls.write("removeTemplate", { id: template.id }, where));
        }
    }

    function templateRow(template, id, where) {
        const key = `workbench-template-${template.id}`;
        const facts = [
            T("ui.common.fileCount", { count: template.files }),
            format.bytes(I18n, template.bytes),
            T("templates.added", { date: I18n.Date(template.added, "monthDayYear") }),
        ].join(" · ");
        const several = template.mains.length > 1;
        return kit.row({
            id,
            key,
            title: template.name,
            lines: [
                kit.text(facts, kit.MUTED),
                several ? ui.row({ key: `${key}-main`, gap: 8, align: "center", wrap: true }, [
                    kit.text(T("templates.main"), kit.MUTED),
                    ui.select({
                        key: `${key}-main-select`,
                        label: T("templates.main"),
                        value: template.main,
                        placeholder: template.main,
                        options: template.mains.map((main) => ({ value: main, label: main })),
                        disabled: working !== null,
                        onChange: (event) => {
                            const main = event.value;
                            if (main !== template.main) {
                                work(template.id, where, () => calls.write("updateTemplate", { id: template.id, main }, where));
                            }
                        },
                    }),
                ]) : null,
            ].filter((node) => node != null),
            controls: [
                parts.reveal(`${key}-reveal`, template.path),
                kit.button(`${key}-rename`, T("common.rename"), () => rename(template, where), { disabled: working !== null }),
                ui.iconButton({
                    key: `${key}-remove`,
                    icon: "outline-trash",
                    variant: "ghost-muted",
                    size: "small",
                    label: T("templates.remove", { name: template.name }),
                    help: T("templates.remove", { name: template.name }),
                    disabled: working !== null,
                    onPress: () => remove(template, where),
                }),
            ].filter((node) => node != null),
        });
    }

    /** @param {any} above The state of the databases above, whose failure can speak for this part. */
    function templateSection(above) {
        const where = projects.everywhere();
        const state = templates.read(where);
        const value = state.value;
        if (value === undefined && above !== null && kit.same(above, state)) {
            return null;
        }
        // The server copies the file from its own disk.
        const here = parts.reachable();
        return kit.group("workbench-templates-section", [
            parts.waiting("workbench-templates", state, () => templates.reload(where)),
            value === undefined ? null : ui.settingsList({ key: "workbench-templates-list", title: T("templates.title") }, [
                ui.settingsRow(
                    {
                        id: "workbench-template-add",
                        title: T("templates.addTitle"),
                        description: T(here ? "templates.about" : "templates.elsewhere"),
                    },
                    kit.button("workbench-template-add-button", T("templates.add"), () => add(where), {
                        icon: "plus-small",
                        loading: working === "add",
                        disabled: !here || working !== null,
                    })
                ),
                ...(value.templates.length === 0
                    ? [kit.quiet("workbench-templates", T("templates.empty"))]
                    : value.templates.map((template, index) => templateRow(template, index === 0 ? "workbench-templates" : undefined, where))),
            ]),
        ]);
    }

    return {
        render() {
            const missing = scope === "project" ? parts.needsProject("workbench-databases", T("databases.needsProject")) : null;
            return kit.page("workbench-research-page", [
                kit.group("workbench-databases-section", [
                    parts.scope("workbench-databases", scope, (next) => {
                        scope = next;
                        rev.Fire();
                    }),
                    kit.text(T("databases.about"), kit.MUTED),
                    ...(missing === null ? databaseSection(projects.where()) : [missing]),
                ]),
                templateSection(missing === null ? databases.read(projects.where()) : null),
            ]);
        },
        refresh() {
            databases.refresh(projects.where());
            templates.refresh(projects.everywhere());
        },
        clear() {
            databases.clear();
            templates.clear();
        },
    };
}

module.exports = { create };
