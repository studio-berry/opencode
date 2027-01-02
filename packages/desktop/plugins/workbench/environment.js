// The Environment page: variables for every project and for one. A saved secret never comes back
// from the server, and what is typed for one lives in the dialog's fields alone: it is not kept as
// a draft, stored or logged, and the fields are emptied as the dialog goes away.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const kit = require("./parts.js");

const DIALOG = "variable";
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function create(env) {
    const { I18n, Dialog, calls, projects, parts, rev, editors } = env;
    const T = (key, args) => I18n.T(key, args);
    const { variableName, variableValue } = editors;
    const variables = rpc.resource((where) => calls.read("variables", {}, where), () => rev.Fire());
    // Rows being marked or removed, as `scope|name`.
    const busy = new Set();

    /**
     * closed, or open to add, edit (a plain value) or replace (a secret). `op`: idle, saving, refused.
     * @type {any}
     */
    let form = { tag: "closed" };

    async function change(scope, name, where, work) {
        const key = `${scope}|${name}`;
        if (busy.has(key)) {
            return;
        }
        busy.add(key);
        rev.Fire();
        const answer = await work();
        if (!answer.ok) {
            parts.complain(answer.failure);
        }
        await variables.reload(where);
        busy.delete(key);
        rev.Fire();
    }

    function mark(scope, variable, where) {
        return change(scope, variable.name, where, () =>
            calls.write("saveVariable", { scope, name: variable.name, secret: true }, where));
    }

    async function remove(scope, variable, where) {
        const sure = await Dialog.ConfirmAsync({
            title: T("variables.removeTitle", { name: variable.name }),
            body: T(variable.secret ? "variables.removeSecret" : "variables.removeBody"),
            confirmLabel: T("dialog.server.menu.remove"),
            cancelLabel: T("common.cancel"),
            destructive: true,
        });
        if (sure) {
            await change(scope, variable.name, where, () => calls.write("removeVariable", { scope, name: variable.name }, where));
        }
    }

    function open(mode, scope, where, variable, names) {
        const value = mode === "edit" && variable.value !== undefined ? variable.value : "";
        form = {
            tag: "open",
            mode,
            scope,
            where,
            names,
            original: value,
            secret: variable !== null && variable.secret,
            op: { tag: "idle" },
        };
        variableName.SetText(variable === null ? "" : variable.name);
        variableValue.SetText(value);
        Dialog.Open(DIALOG);
        rev.Fire();
    }

    function dismissed() {
        form = { tag: "closed" };
        variableName.SetText("");
        variableValue.SetText("");
    }

    function close() {
        dismissed();
        Dialog.Close();
    }

    function typed() {
        if (form.tag === "open" && form.op.tag === "refused") {
            form = { ...form, op: { tag: "idle" } };
        }
        rev.Fire();
    }
    variableName.Changed.Connect(typed);
    variableValue.Changed.Connect(typed);

    /** What the form would save, or null while it can't be. */
    function ready() {
        const name = variableName.Text().trim();
        const value = variableValue.Text();
        if (!NAME.test(name)) {
            return null;
        }
        if (form.mode === "edit") {
            const changed = value !== form.original;
            if (!changed && !form.secret) {
                return null;
            }
            return { scope: form.scope, name, secret: form.secret, ...(changed ? { value } : {}) };
        }
        return value === "" && form.secret ? null : { scope: form.scope, name, secret: form.secret, value };
    }

    async function save() {
        const input = ready();
        if (input === null || form.op.tag === "saving") {
            return;
        }
        const current = form;
        form = { ...current, op: { tag: "saving" } };
        const saving = form;
        rev.Fire();
        const answer = await calls.write("saveVariable", input, current.where);
        if (answer.ok) {
            variables.reload(current.where);
        }
        if (form !== saving) {
            if (!answer.ok) {
                parts.complain(answer.failure);
            }
            return;
        }
        if (answer.ok) {
            close();
            return;
        }
        form = { ...current, op: { tag: "refused", failure: answer.failure } };
        rev.Fire();
    }

    function variableRow(scope, variable, id, where) {
        const key = `workbench-variable-${scope}-${variable.name}`;
        const waiting = busy.has(`${scope}|${variable.name}`);
        const lines = [
            variable.secret
                ? kit.text(T("variables.hidden"), kit.MUTED)
                : kit.text(variable.value || T("variables.blank"), kit.MUTED, { mono: Boolean(variable.value), dir: "ltr", maxLines: 2 }),
        ];
        if (variable.overridden) {
            lines.push(kit.text(T("variables.overridden"), kit.NOTE));
        }
        if (variable.exposed) {
            lines.push(ui.row({ key: `${key}-exposed`, role: "status", gap: 8, align: "center", wrap: true }, [
                ui.icon("warning", { size: 16, color: "status-warning" }),
                kit.text(T("variables.exposed"), kit.MUTED, { color: "text-base" }),
                kit.button(`${key}-mark`, T("variables.mark"), () => mark(scope, variable, where), { disabled: waiting }),
            ]));
        }
        return kit.row({
            id,
            key,
            title: variable.name,
            mono: true,
            badges: variable.secret ? [ui.badge({ key: `${key}-secret`, text: T("variables.secret"), icon: "lock" })] : [],
            lines,
            controls: [
                variable.secret
                    ? kit.button(`${key}-replace`, T("rune.settings.shortcuts.replace"), () => open("replace", scope, where, variable, []), { disabled: waiting })
                    : kit.button(`${key}-edit`, T("common.edit"), () => open("edit", scope, where, variable, []), { disabled: waiting }),
                ui.iconButton({
                    key: `${key}-remove`,
                    icon: "outline-trash",
                    variant: "ghost-muted",
                    size: "small",
                    label: T("variables.remove", { name: variable.name }),
                    help: T("variables.remove", { name: variable.name }),
                    disabled: waiting,
                    onPress: () => remove(scope, variable, where),
                }),
            ],
        });
    }

    function section(scope, list, where) {
        const id = `workbench-variables-${scope}`;
        const names = list.map((variable) => variable.name);
        return ui.settingsList({ key: `${id}-list` }, [
            ui.settingsRow(
                { id: `${id}-add`, title: T(`variables.${scope}`), description: T(`variables.${scope}About`) },
                kit.button(`${id}-add-button`, T("variables.add"), () => open("add", scope, where, null, names), {
                    icon: "plus-small",
                    label: T(`variables.${scope}Add`),
                })
            ),
            ...(list.length === 0
                ? [kit.quiet(id, T("variables.empty"))]
                : list.map((variable, index) => variableRow(scope, variable, index === 0 ? id : undefined, where))),
        ]);
    }

    return {
        dismissed,
        render() {
            const now = projects.current();
            if (now.tag === "loading") {
                return kit.page("workbench-environment-page", [parts.waiting("workbench-environment", now, () => projects.reload())]);
            }
            const where = projects.where();
            const state = variables.read(where);
            const value = state.value;
            const alone = parts.needsProject("workbench-environment", T("variables.needsProject"));
            return kit.page("workbench-environment-page", [
                parts.waiting("workbench-environment", state, () => variables.reload(where)),
                value === undefined ? null : section("global", value.global, where),
                value === undefined ? null : alone || kit.group("workbench-environment-project", [
                    ui.row({ key: "setting-workbench-environment-project", w: "full", gap: 8, align: "center" }, [parts.projectName("workbench-environment")]),
                    section("project", value.project, where),
                ]),
            ]);
        },
        renderDialog() {
            if (form.tag === "closed") {
                return null;
            }
            const name = variableName.Text().trim();
            const adding = form.mode === "add";
            const saving = form.op.tag === "saving";
            const wrong = adding && name !== "" && !NAME.test(name);
            const exists = adding && form.names.includes(name);
            return ui.col({ key: "workbench-variable-form", w: "full" }, [
                ui.dialogHeader({
                    key: "workbench-variable-header",
                    title: T(adding ? `variables.${form.scope}Add` : form.mode === "edit" ? "variables.editTitle" : "variables.replaceTitle"),
                    closeLabel: T("common.close"),
                }),
                ui.col({ w: "full", px: 16, pb: 8, gap: 16 }, [
                    parts.field(
                        T("skills.name"),
                        ui.field({
                            key: "workbench-variable-name",
                            editor: variableName,
                            label: T("skills.name"),
                            placeholder: "API_URL",
                            mono: true,
                            dir: "ltr",
                            w: "full",
                            invalid: wrong,
                            readOnly: !adding || saving,
                            onSubmit: save,
                        }),
                        wrong
                            ? kit.text(T("variables.nameRule"), kit.NOTE, { color: "status-danger" })
                            : exists ? kit.text(T("variables.exists"), kit.NOTE, { color: "status-warning" }) : null
                    ),
                    parts.field(
                        T("variables.value"),
                        ui.field({
                            key: "workbench-variable-value",
                            editor: variableValue,
                            label: T("variables.value"),
                            mono: true,
                            dir: "ltr",
                            w: "full",
                            secure: form.secret,
                            readOnly: saving,
                            onSubmit: save,
                        }),
                        form.mode === "replace" ? T("variables.replaceNote") : null
                    ),
                    ui.row({ key: "workbench-variable-secret-row", w: "full", gap: 16, align: "center" }, [
                        ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                            kit.text(T("variables.secret"), kit.TITLE),
                            kit.text(T("variables.secretNote"), kit.NOTE),
                        ]),
                        ui.switch({
                            key: "workbench-variable-secret",
                            label: T("variables.secret"),
                            checked: form.secret,
                            // A saved secret stays one.
                            disabled: saving || form.mode === "replace",
                            onChange: (event) => {
                                if (form.tag === "open") {
                                    form = { ...form, secret: event.checked === true };
                                    rev.Fire();
                                }
                            },
                        }),
                    ]),
                    form.op.tag === "refused" ? kit.notice({
                        key: "workbench-variable-refused",
                        tone: "danger",
                        text: parts.refusal(form.op.failure),
                    }) : null,
                ].filter((node) => node != null)),
                parts.footer("workbench-variable-footer", [], [
                    ui.button({ key: "workbench-variable-cancel", text: T("common.cancel"), variant: "neutral", onPress: close }),
                    ui.button({
                        key: "workbench-variable-save",
                        text: T("common.save"),
                        variant: "contrast",
                        loading: saving,
                        disabled: saving || ready() === null,
                        onPress: save,
                    }),
                ]),
            ]);
        },
        refresh() {
            variables.refresh(projects.where());
        },
        clear() {
            variables.clear();
        },
    };
}

module.exports = { create };
