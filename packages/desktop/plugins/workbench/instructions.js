// The Instructions page: the text agents read in every chat, for every project or for one, and how
// deep agents may start other agents.
//
// What the editor holds is a draft until it is saved. A draft remembers the version it was written
// over, so a file changed elsewhere shows as a conflict instead of being overwritten.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const format = require("./format.js");
const kit = require("./parts.js");

/** The editor writes line feeds alone, so a file with other line ends is compared and shown the same way. */
function plain(value) {
    return { ...value, text: value.text.replace(/\r\n?/g, "\n") };
}

function create(env) {
    const { I18n, calls, projects, parts, drafts, rev } = env;
    const editor = env.editors.instructions;
    const T = (key, args) => I18n.T(key, args);

    /** @type {"global" | "project"} */
    let scope = "global";
    // The text the editor holds: `{ id, scope, where }`, or null before the first one is read.
    let bound = null;
    // Each text's save: absent, `{ tag: "saving" }` or `{ tag: "refused", failure }`.
    const saves = new Map();

    async function readText(which, where) {
        const answer = await calls.read("instructions", { scope: which }, where);
        return answer.ok ? { ok: true, value: plain(answer.value) } : answer;
    }

    const texts = {
        global: rpc.resource((where) => readText("global", where), () => rev.Fire(), sync),
        project: rpc.resource((where) => readText("project", where), () => rev.Fire(), sync),
    };
    const nesting = rpc.resource((where) => calls.read("nesting", {}, where), () => rev.Fire());
    let nestingSaving = false;

    /** The text the page shows now. */
    function subject() {
        const where = scope === "global" ? projects.everywhere() : projects.where();
        return { id: `instructions|${scope}|${rpc.keyOf(where)}`, scope, where };
    }

    function loaded(item) {
        const state = texts[item.scope].peek(rpc.keyOf(item.where));
        return state ? state.value : undefined;
    }

    /** Puts `item`'s draft, or its saved text, in the editor. */
    function bind(item) {
        const value = loaded(item);
        if (value === undefined) {
            return;
        }
        bound = item;
        const draft = drafts.get(item.id);
        const words = draft ? draft.text : value.text;
        if (editor.Text() !== words) {
            editor.SetText(words);
        }
        rev.Fire();
    }

    /** A read or a save landed: text without a draft follows the file. */
    function sync() {
        if (bound === null) {
            return;
        }
        const value = loaded(bound);
        const draft = drafts.get(bound.id);
        if (value === undefined) {
            return;
        }
        if (draft && draft.text === value.text) {
            drafts.drop(bound.id);
        } else if (!draft && editor.Text() !== value.text) {
            editor.SetText(value.text);
        }
    }

    editor.Changed.Connect(() => {
        const value = bound === null ? undefined : loaded(bound);
        if (value === undefined) {
            return;
        }
        const words = editor.Text();
        const draft = drafts.get(bound.id);
        if (words === value.text) {
            drafts.drop(bound.id);
        } else {
            drafts.set(bound.id, { text: words, version: draft ? draft.version : value.version });
        }
        const save = saves.get(bound.id);
        if (save && save.tag === "refused") {
            saves.delete(bound.id);
        }
        rev.Fire();
    });

    async function save(item) {
        const value = loaded(item);
        const draft = drafts.get(item.id);
        if (value === undefined || !draft || saves.get(item.id)?.tag === "saving") {
            return;
        }
        saves.set(item.id, { tag: "saving" });
        rev.Fire();
        const sent = draft.text;
        const answer = await calls.write("saveInstructions", { scope: item.scope, text: sent, version: draft.version }, item.where);
        if (answer.ok) {
            saves.delete(item.id);
            const now = drafts.get(item.id);
            if (now && now.text !== sent) {
                // Typing went on while it was saved: the rest is a draft over the new version.
                drafts.set(item.id, { text: now.text, version: answer.value.version });
            } else {
                drafts.drop(item.id);
            }
            texts[item.scope].put(item.where, plain(answer.value));
            return;
        }
        if (answer.failure.kind === "conflict") {
            // The newer version makes the draft's a conflict, which the page then shows.
            await texts[item.scope].reload(item.where);
            const newer = loaded(item);
            if (newer !== undefined && newer.version !== draft.version) {
                saves.delete(item.id);
                rev.Fire();
                return;
            }
        }
        saves.set(item.id, { tag: "refused", failure: answer.failure });
        rev.Fire();
    }

    async function takeTheirs(item) {
        drafts.drop(item.id);
        saves.delete(item.id);
        const value = loaded(item);
        if (bound !== null && bound.id === item.id && value !== undefined) {
            editor.SetText(value.text);
        }
        await texts[item.scope].reload(item.where);
    }

    async function keepMine(item) {
        const state = await texts[item.scope].reload(item.where);
        if (state === null || state.tag !== "ready") {
            saves.set(item.id, { tag: "refused", failure: state && state.failure ? state.failure : { kind: "failed" } });
            rev.Fire();
            return;
        }
        const draft = drafts.get(item.id);
        if (draft) {
            drafts.set(item.id, { text: draft.text, version: state.value.version });
            await save(item);
        }
    }

    function editorSection(item) {
        const state = texts[item.scope].read(item.where);
        const retry = () => {
            nesting.refresh(projects.where());
            return texts[item.scope].reload(item.where);
        };
        const waiting = parts.waiting("workbench-instructions", state, retry);
        if (state.value === undefined) {
            return [waiting];
        }
        if (bound === null || bound.id !== item.id) {
            task.delay(0, () => bind(item));
            return [parts.waiting("workbench-instructions", { tag: "loading" }, retry)];
        }
        const value = state.value;
        const words = editor.Text();
        const draft = drafts.get(item.id);
        const saveState = saves.get(item.id);
        const saving = saveState !== undefined && saveState.tag === "saving";
        const conflict = !saving && draft !== undefined && draft.version !== value.version;
        const size = format.utf8(words);
        const over = size > value.limit;
        const dirty = words !== value.text;

        return [
            waiting,
            conflict ? kit.notice({
                key: "workbench-instructions-conflict",
                text: T("instructions.conflict"),
                actions: [
                    kit.button("workbench-instructions-reload", T("conflict.reload"), () => takeTheirs(item)),
                    kit.button("workbench-instructions-keep", T("conflict.keep"), () => keepMine(item), { disabled: over }),
                ],
            }) : null,
            ui.field({
                key: "workbench-instructions-field",
                editor,
                label: T(item.scope === "global" ? "instructions.field.global" : "instructions.field.project"),
                placeholder: T("instructions.placeholder"),
                multiline: true,
                dir: "auto",
                w: "full",
                invalid: over,
                readOnly: saving,
                onSubmit: () => {
                    if (dirty && !over && !conflict) {
                        save(item);
                    }
                },
            }),
            ui.row({ key: "workbench-instructions-foot", w: "full", gap: 12, align: "center" }, [
                kit.text(
                    [
                        format.bytes(I18n, size),
                        T("instructions.tokens", { count: format.tokens(words), number: I18n.Number(format.tokens(words)) }),
                    ].join(" · "),
                    kit.NOTE,
                    { grow: 1, shrink: true, minW: 0, tabular: true }
                ),
                ui.button({
                    key: "workbench-instructions-save",
                    text: T("common.save"),
                    variant: "contrast",
                    loading: saving,
                    disabled: !dirty || over || conflict || saving,
                    onPress: () => save(item),
                }),
            ]),
            over ? kit.notice({
                key: "workbench-instructions-over",
                text: T("instructions.over", { size: format.bytes(I18n, size - value.limit), limit: format.bytes(I18n, value.limit) }),
            }) : null,
            value.replaces && words.trim() !== "" ? kit.notice({
                key: "workbench-instructions-replaces",
                tone: "info",
                text: T("instructions.replaces", { path: value.replaces }),
            }) : null,
            saveState !== undefined && saveState.tag === "refused" ? kit.notice({
                key: "workbench-instructions-refused",
                tone: "danger",
                text: parts.refusal(saveState.failure),
            }) : null,
            ui.row({ key: "workbench-instructions-path", w: "full", gap: 4, align: "center" }, [
                kit.text(value.path, kit.PATH),
                parts.reveal("workbench-instructions-reveal", value.path),
            ].filter((node) => node != null)),
        ];
    }

    async function setNesting(depth) {
        const where = projects.where();
        nestingSaving = true;
        rev.Fire();
        const answer = await calls.write("saveNesting", { depth }, where);
        nestingSaving = false;
        if (answer.ok) {
            // The choice holds for every project, so what others showed is out of date.
            nesting.clear();
            nesting.put(where, answer.value);
        } else {
            parts.complain(answer.failure);
            rev.Fire();
        }
    }

    /** @param {any} text The state of the text above, whose failure can speak for this part. */
    function nestingSection(text) {
        const where = projects.where();
        const state = nesting.read(where);
        if (state.value === undefined && text !== null && kit.same(text, state)) {
            return null;
        }
        const waiting = parts.waiting("workbench-nesting", state, () => nesting.reload(where));
        const value = state.value;
        const name = (depth) => (depth === 0 ? T("project.settings.autoAccept.off") : I18n.Number(depth));
        return kit.group("workbench-nesting-section", [
            waiting,
            value === undefined ? null : ui.settingsList({ key: "workbench-nesting-list", title: T("nesting.section") }, [
                ui.settingsRow(
                    { id: "workbench-nesting", title: T("nesting.title"), description: T("nesting.description") },
                    ui.select({
                        key: "workbench-nesting-select",
                        label: T("nesting.title"),
                        value: String(value.depth),
                        // A config file may go deeper than the choices here.
                        placeholder: name(value.depth),
                        disabled: nestingSaving || value.overriddenBy !== undefined,
                        options: [0, 1, 2, 3].map((depth) => ({
                            value: String(depth),
                            label: depth === value.default ? T("choice.default", { name: name(depth) }) : name(depth),
                        })),
                        onChange: (event) => {
                            const depth = Number(event.value);
                            if (depth !== value.depth) {
                                setNesting(depth);
                            }
                        },
                    })
                ),
            ]),
            value === undefined ? null : kit.text(T("nesting.cost"), kit.NOTE),
            value !== undefined && value.overriddenBy !== undefined ? kit.notice({
                key: "workbench-nesting-overridden",
                tone: "info",
                text: T("nesting.overridden", { path: value.overriddenBy }),
                actions: [parts.reveal("workbench-nesting-reveal", value.overriddenBy)].filter((node) => node != null),
            }) : null,
        ]);
    }

    return {
        render() {
            const missing = scope === "project" ? parts.needsProject("workbench-instructions", T("instructions.needsProject")) : null;
            const item = missing === null ? subject() : null;
            return kit.page("workbench-instructions-page", [
                kit.group("workbench-instructions-section", [
                    parts.scope("workbench-instructions-text", scope, (next) => {
                        scope = next;
                        rev.Fire();
                    }),
                    kit.text(T(scope === "global" ? "instructions.about.global" : "instructions.about.project"), kit.MUTED),
                    ...(item === null ? [missing] : editorSection(item)),
                ]),
                nestingSection(item === null ? null : texts[item.scope].read(item.where)),
            ]);
        },
        refresh() {
            const item = subject();
            texts[item.scope].refresh(item.where);
            nesting.refresh(projects.where());
        },
        clear() {
            texts.global.clear();
            texts.project.clear();
            nesting.clear();
            bound = null;
        },
        /** Drops what was being written for a project that was removed. */
        forget(where) {
            drafts.drop(`instructions|project|${rpc.keyOf(where)}`);
        },
    };
}

module.exports = { create };
