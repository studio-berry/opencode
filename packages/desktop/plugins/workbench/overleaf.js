// The Overleaf page: the access token, and the paper folders of a project that sync with Overleaf,
// over the server's `opencode.overleaf` RPC (`packages/schema/src/overleaf.ts`). A saved token never
// comes back from the server, and one being typed lives in the dialog's field alone.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const kit = require("./parts.js");

const RPC = "opencode.overleaf";
const DIALOG = "overleaf";
const TOKEN_HELP = "https://www.overleaf.com/learn/how-to/Git_integration";
// A first sync of a large paper is slow. It goes on when this runs out, and the page asks how it is.
const PATIENCE = 300;
const POLL = 2;
const SHOWN = 50;

// Problems whose words are the page's own. The server's message says more for the others.
const PROBLEMS = Object.freeze(["token", "access", "offline", "git", "empty", "busy"]);
const REASONS = Object.freeze(["build", "hidden", "link", "large", "name", "clash", "unreadable"]);

function create(env) {
    const { I18n, Dialog, Server, System, Workspace, calls, projects, parts, rev, editors } = env;
    const T = (key, args) => I18n.T(key, args);
    const { overleafToken, overleafFolder, overleafUrl } = editors;
    const overleaf = calls.service(RPC, { link: PATIENCE, sync: PATIENCE, resolve: PATIENCE });
    const papers = rpc.resource(
        (where) => overleaf.read("state", {}, where),
        () => rev.Fire()
    );
    // Papers with a change on its way, and whose list of skipped files is open, as `server|folder|id`.
    const busy = new Set();
    const open = new Set();
    let polling = false;

    /**
     * closed, or open for the token or for a new paper. `op`: idle, saving, refused.
     * @type {any}
     */
    let form = { tag: "closed" };

    const keyFor = (where, id) => `${rpc.keyOf(where)}|${id}`;

    /** Follows syncs this window did not start, or stopped waiting for. */
    function follow(where, value) {
        if (polling || !value.papers.some((paper) => paper.syncing)) {
            return;
        }
        polling = true;
        task.delay(POLL, async () => {
            await papers.reload(where);
            polling = false;
            rev.Fire();
        });
    }

    async function change(where, id, method, input) {
        const key = keyFor(where, id);
        if (busy.has(key)) {
            return;
        }
        busy.add(key);
        rev.Fire();
        const answer = await overleaf.write(method, input, where);
        const state = await papers.reload(where);
        busy.delete(key);
        rev.Fire();
        if (answer.ok) {
            return;
        }
        const paper = state && state.value ? state.value.papers.find((item) => item.id === id) : undefined;
        if (answer.failure.kind === "offline" && paper && paper.syncing) {
            return;
        }
        if (answer.failure.kind === "conflict") {
            env.Toast.Error(T("failure.title"), T("overleaf.conflict.changed"));
            return;
        }
        parts.complain(answer.failure);
    }

    async function unlink(paper, where) {
        const sure = await Dialog.ConfirmAsync({
            title: T("overleaf.unlink.title", { name: nameOf(paper) }),
            body: T("overleaf.unlink.body"),
            confirmLabel: T("overleaf.unlink"),
            cancelLabel: T("common.cancel"),
        });
        if (sure) {
            await change(where, paper.id, "unlink", { id: paper.id });
        }
    }

    async function removeToken(where) {
        const sure = await Dialog.ConfirmAsync({
            title: T("overleaf.token.removeTitle"),
            body: T("overleaf.token.removeBody"),
            confirmLabel: T("dialog.server.menu.remove"),
            cancelLabel: T("common.cancel"),
            destructive: true,
        });
        if (sure) {
            await change(where, "token", "removeToken", {});
        }
    }

    function show(mode, where) {
        dismissed();
        form = { tag: "open", mode, where, op: { tag: "idle" } };
        Dialog.Open(DIALOG);
        rev.Fire();
    }

    function dismissed() {
        form = { tag: "closed" };
        for (const editor of [overleafToken, overleafFolder, overleafUrl]) {
            editor.SetText("");
        }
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
    for (const editor of [overleafToken, overleafFolder, overleafUrl]) {
        editor.Changed.Connect(typed);
    }

    /** What the form would send, or null while it can't be. */
    function ready() {
        if (form.mode === "token") {
            const token = overleafToken.Text().trim();
            return token === "" ? null : { method: "saveToken", input: { token } };
        }
        const folder = overleafFolder.Text().trim();
        const url = overleafUrl.Text().trim();
        return folder === "" || url === "" ? null : { method: "link", input: { folder, url } };
    }

    async function save() {
        const wanted = form.tag === "open" ? ready() : null;
        if (wanted === null || form.op.tag === "saving") {
            return;
        }
        const current = form;
        form = { ...current, op: { tag: "saving" } };
        const saving = form;
        rev.Fire();
        const answer = await overleaf.write(wanted.method, wanted.input, current.where);
        // A token is the server's, whichever project it was typed in.
        papers.clear();
        rev.Fire();
        if (form !== saving) {
            if (!answer.ok && answer.failure.kind !== "offline") {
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

    async function pick(where) {
        const path = await Workspace.PickDirectoryAsync({ title: T("overleaf.folder.pick") });
        if (path && form.tag === "open" && form.mode === "link") {
            // The server says why a folder outside the project can't be linked.
            overleafFolder.SetText(System.Relative(path, where.directory) || path);
        }
    }

    const nameOf = (paper) => (paper.folder === "." ? T("overleaf.wholeProject") : paper.folder);

    function tokenSection(value, where) {
        const waiting = busy.has(keyFor(where, "token"));
        return ui.settingsList({ key: "workbench-overleaf-token-list" }, [
            ui.settingsRow(
                {
                    id: "workbench-overleaf-token",
                    title: T("overleaf.token"),
                    description: T(value.token ? "overleaf.token.saved" : "overleaf.token.about"),
                },
                ui.row({ gap: 8, align: "center" }, [
                    value.token ? kit.button("workbench-overleaf-token-remove", T("dialog.server.menu.remove"), () => removeToken(where), {
                        variant: "ghost-muted",
                        label: T("overleaf.token.removeTitle"),
                        disabled: waiting,
                    }) : null,
                    kit.button(
                        "workbench-overleaf-token-set",
                        T(value.token ? "rune.settings.shortcuts.replace" : "overleaf.token.add"),
                        () => show("token", where),
                        { disabled: waiting }
                    ),
                ].filter((node) => node != null))
            ),
        ]);
    }

    function conflictRow(paper, conflict, where, waiting) {
        const key = `workbench-overleaf-${paper.id}-conflict-${conflict.path}`;
        const settle = (choice) =>
            change(where, paper.id, "resolve", { id: paper.id, path: conflict.path, version: conflict.version, choice });
        const choice = (name, label) => kit.button(`${key}-${name}`, T(label), () => settle(name), {
            label: `${T(label)}: ${conflict.path}`,
            disabled: waiting,
        });
        const both = conflict.mine === "changed" && conflict.theirs === "changed";
        const what = both ? "overleaf.conflict.both" : conflict.mine === "deleted" ? "overleaf.conflict.deletedHere" : "overleaf.conflict.deletedThere";
        return ui.row({ key, w: "full", gap: 12, py: 8, align: "center", wrap: true }, [
            ui.col({ grow: 1, shrink: true, minW: 160, gap: 2 }, [
                kit.text(conflict.path, kit.TITLE, { mono: true, dir: "ltr" }),
                kit.text(T(what), kit.NOTE),
            ]),
            ui.row({ gap: 8, align: "center", wrap: true }, [
                choice("mine", "conflict.keep"),
                choice("theirs", "overleaf.conflict.theirs"),
                both ? choice("both", "overleaf.conflict.keepBoth") : null,
            ].filter((node) => node != null)),
        ]);
    }

    function conflictList(paper, where, waiting) {
        if (paper.conflicts.length === 0) {
            return null;
        }
        const more = paper.conflicts.length - SHOWN;
        return ui.col({ key: `workbench-overleaf-${paper.id}-conflicts`, w: "full", gap: 4 }, [
            kit.notice({ key: `workbench-overleaf-${paper.id}-conflicts-note`, text: T("overleaf.conflict.about") }),
            ...paper.conflicts.slice(0, SHOWN).map((conflict) => conflictRow(paper, conflict, where, waiting)),
            more > 0 ? kit.text(T("overleaf.more", { number: I18n.Number(more) }), kit.NOTE) : null,
        ].filter((node) => node != null));
    }

    function skippedList(paper, where) {
        if (paper.skippedTotal === 0) {
            return null;
        }
        const key = keyFor(where, paper.id);
        const shown = open.has(key);
        const id = `workbench-overleaf-${paper.id}-skipped`;
        const groups = REASONS
            .map((reason) => ({ reason, paths: paper.skipped.filter((entry) => entry.reason === reason).map((entry) => entry.path) }))
            .filter((group) => group.paths.length > 0);
        const more = paper.skippedTotal - paper.skipped.length;
        return ui.col({ key: id, w: "full", gap: 8 }, [
            ui.row({ gap: 8, align: "center" }, [
                kit.text(T("overleaf.skipped", { number: I18n.Number(paper.skippedTotal) }), kit.NOTE),
                kit.button(`${id}-toggle`, T(shown ? "overleaf.skipped.hide" : "overleaf.skipped.show"), () => {
                    if (!open.delete(key)) {
                        open.add(key);
                    }
                    rev.Fire();
                }, { variant: "ghost-muted" }),
            ]),
            ...(shown ? groups.map((group) => ui.col({ key: `${id}-${group.reason}`, w: "full", gap: 2 }, [
                kit.text(T(`overleaf.skipped.${group.reason}`), kit.NOTE, { color: "text-muted" }),
                kit.text(group.paths.join("\n"), kit.NOTE, { mono: true, dir: "ltr" }),
            ])) : []),
            shown && more > 0 ? kit.text(T("overleaf.more", { number: I18n.Number(more) }), kit.NOTE) : null,
        ].filter((node) => node != null));
    }

    function paperCard(paper, index, where) {
        const key = `workbench-overleaf-${paper.id}`;
        const working = busy.has(keyFor(where, paper.id)) || paper.syncing;
        const problem = paper.problem;
        const facts = paper.syncing
            ? T("overleaf.syncing")
            : paper.synced === undefined
                ? T("overleaf.never")
                : [
                    T("overleaf.synced", { when: I18n.Date(paper.synced, "monthDayTime") }),
                    T("overleaf.pulled", { number: I18n.Number(paper.pulled) }),
                    T("overleaf.pushed", { number: I18n.Number(paper.pushed) }),
                ].join(" · ");
        return ui.settingsList({ key: `${key}-list` }, [
            kit.row({
                id: index === 0 ? "workbench-overleaf-papers" : undefined,
                key,
                title: nameOf(paper),
                lines: [kit.text(facts, kit.MUTED)],
                controls: [
                    ui.iconButton({
                        key: `${key}-open`,
                        icon: "square-arrow-top-right",
                        variant: "ghost-muted",
                        size: "small",
                        label: T("overleaf.open", { name: nameOf(paper) }),
                        help: T("overleaf.open", { name: nameOf(paper) }),
                        onPress: () => System.OpenExternal(paper.url),
                    }),
                    kit.button(`${key}-unlink`, T("overleaf.unlink"), () => unlink(paper, where), { variant: "ghost-muted", disabled: working }),
                    kit.button(`${key}-sync`, T("overleaf.sync"), () => change(where, paper.id, "sync", { id: paper.id }), {
                        loading: working,
                        disabled: working,
                    }),
                ],
            }),
            ui.settingsRow(
                { id: `${key}-auto`, title: T("overleaf.auto"), description: T("overleaf.auto.about") },
                ui.switch({
                    key: `${key}-auto-switch`,
                    label: T("overleaf.auto"),
                    checked: paper.auto,
                    disabled: working,
                    onChange: (event) => change(where, paper.id, "update", { id: paper.id, auto: event.checked === true }),
                })
            ),
            problem === undefined && paper.conflicts.length === 0 && paper.skippedTotal === 0 && paper.kept === undefined ? null
                : ui.col({ key: `${key}-details`, w: "full", py: 16, gap: 12 }, [
                    problem === undefined ? null : kit.notice({
                        key: `${key}-problem`,
                        text: PROBLEMS.includes(problem.kind) ? T(`overleaf.problem.${problem.kind}`) : problem.message,
                        actions: problem.kind === "token"
                            ? [kit.button(`${key}-token`, T("overleaf.token.add"), () => show("token", where))]
                            : [],
                    }),
                    conflictList(paper, where, working),
                    skippedList(paper, where),
                    paper.kept === undefined ? null : ui.row({ key: `${key}-kept`, w: "full", gap: 8, align: "center" }, [
                        kit.text(T("overleaf.kept", { path: paper.kept }), kit.NOTE, { shrink: true, minW: 0 }),
                        parts.reveal(`${key}-kept-reveal`, paper.kept),
                    ].filter((node) => node != null)),
                ].filter((node) => node != null)),
        ].filter((node) => node != null));
    }

    function papersSection(value, where) {
        if (!value.available) {
            return ui.settingsList({ key: "workbench-overleaf-elsewhere" }, [kit.quiet("workbench-overleaf-link", T("overleaf.elsewhere"))]);
        }
        return kit.group("workbench-overleaf-papers-section", [
            ui.settingsList({ key: "workbench-overleaf-link-list" }, [
                ui.settingsRow(
                    {
                        id: "workbench-overleaf-link",
                        title: T("overleaf.papers"),
                        description: T(value.token ? "overleaf.papers.about" : "overleaf.papers.needsToken"),
                    },
                    kit.button("workbench-overleaf-link-button", T("overleaf.link"), () => show("link", where), {
                        icon: "plus-small",
                        disabled: !value.token,
                    })
                ),
                value.papers.length === 0 ? kit.quiet("workbench-overleaf-papers", T("overleaf.papers.empty")) : null,
            ].filter((node) => node != null)),
            ...value.papers.map((paper, index) => paperCard(paper, index, where)),
        ]);
    }

    function field(name, editor, label, extra) {
        return ui.field({
            key: `workbench-overleaf-${name}`,
            editor,
            label,
            dir: "ltr",
            w: "full",
            readOnly: form.op.tag === "saving",
            onSubmit: save,
            ...extra,
        });
    }

    function tokenFields() {
        return [
            kit.text(T("overleaf.token.how"), kit.MUTED),
            kit.button("workbench-overleaf-token-help", T("overleaf.token.help"), () => System.OpenExternal(TOKEN_HELP), {
                icon: "square-arrow-top-right",
                variant: "ghost-muted",
            }),
            parts.field(T("overleaf.token"), field("token-field", overleafToken, T("overleaf.token"), { secure: true, mono: true }), T("overleaf.token.kept")),
        ];
    }

    function linkFields(where) {
        return [
            parts.field(
                T("overleaf.folder"),
                ui.row({ w: "full", gap: 8, align: "center" }, [
                    field("folder-field", overleafFolder, T("overleaf.folder"), { placeholder: "paper", grow: 1, shrink: true, minW: 0 }),
                    parts.reachable() ? kit.button("workbench-overleaf-folder-pick", T("overleaf.folder.choose"), () => pick(where)) : null,
                ].filter((node) => node != null)),
                T("overleaf.folder.about")
            ),
            parts.field(
                T("overleaf.url"),
                field("url-field", overleafUrl, T("overleaf.url"), { placeholder: "https://www.overleaf.com/project/..." }),
                T("overleaf.url.about")
            ),
            kit.text(T("overleaf.link.first"), kit.NOTE),
        ];
    }

    return {
        dismissed,
        render() {
            const now = projects.current();
            const missing = parts.needsProject("workbench-overleaf", T("overleaf.needsProject"));
            if (now.tag === "loading") {
                return kit.page("workbench-overleaf-page", [missing]);
            }
            const where = projects.where();
            const state = papers.read(where);
            const value = state.value;
            if (value !== undefined) {
                follow(where, value);
            }
            return kit.page("workbench-overleaf-page", [
                kit.text(T("overleaf.plan"), kit.MUTED),
                parts.waiting("workbench-overleaf", state, () => papers.reload(where)),
                value === undefined ? null : tokenSection(value, where),
                value === undefined ? null : missing || kit.group("workbench-overleaf-project", [
                    ui.row({ key: "setting-workbench-overleaf-project", w: "full", gap: 8, align: "center" }, [parts.projectName("workbench-overleaf")]),
                    papersSection(value, where),
                ]),
            ]);
        },
        renderDialog() {
            if (form.tag === "closed") {
                return null;
            }
            const saving = form.op.tag === "saving";
            const title = T(form.mode === "token" ? "overleaf.token.title" : "overleaf.link.title");
            return ui.col({ key: "workbench-overleaf-form", w: "full" }, [
                ui.dialogHeader({ key: "workbench-overleaf-header", title, closeLabel: T("common.close") }),
                ui.col({ w: "full", px: 16, pb: 8, gap: 16 }, [
                    ...(form.mode === "token" ? tokenFields() : linkFields(form.where)),
                    form.op.tag === "refused" ? kit.notice({
                        key: "workbench-overleaf-refused",
                        tone: "danger",
                        text: parts.refusal(form.op.failure),
                    }) : null,
                ].filter((node) => node != null)),
                parts.footer("workbench-overleaf-footer", [], [
                    ui.button({ key: "workbench-overleaf-cancel", text: T("common.cancel"), variant: "neutral", onPress: close }),
                    ui.button({
                        key: "workbench-overleaf-save",
                        text: T(form.mode === "token" ? "common.save" : "overleaf.link.confirm"),
                        variant: "contrast",
                        loading: saving,
                        disabled: saving || ready() === null,
                        onPress: save,
                    }),
                ]),
            ]);
        },
        refresh() {
            papers.refresh(projects.where());
        },
        clear() {
            papers.clear();
        },
    };
}

module.exports = { create };
