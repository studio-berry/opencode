// The dialog that writes a personal skill. One explicit form state:
//   closed -> loading (a skill's text) -> unread | editing
//   editing.op: idle -> saving -> closed, or refused; a newer file shows as a conflict
// What is typed is a draft, kept when the dialog closes before it is saved.

const ui = require("@opencode/ui");
const kit = require("./parts.js");

const DIALOG = "skill";

/** A skill's folder name from its name: lowercase letters, digits and hyphens. */
function folderOf(name) {
    return name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64)
        .replace(/-+$/, "");
}

function create(env) {
    const { I18n, Dialog, Toast, calls, parts, drafts, rev, editors } = env;
    const T = (key, args) => I18n.T(key, args);
    const { skillName, skillDescription, skillBody } = editors;

    /** @type {any} */
    let form = { tag: "closed" };

    function fields() {
        return { name: skillName.Text(), description: skillDescription.Text(), body: skillBody.Text() };
    }

    function fill(text) {
        skillName.SetText(text.name);
        skillDescription.SetText(text.description);
        skillBody.SetText(text.body);
    }

    function same(a, b) {
        return a.name === b.name && a.description === b.description && a.body === b.body;
    }

    function plain(skill) {
        return { ...skill, body: skill.body.replace(/\r\n?/g, "\n") };
    }

    /** The folder a new skill gets: from its name, never empty. */
    function folder() {
        if (form.base) {
            return form.base.id;
        }
        const wanted = folderOf(skillName.Text());
        if (wanted !== "") {
            return wanted;
        }
        let number = 1;
        while (form.taken.has(`skill-${number}`)) {
            number++;
        }
        return `skill-${number}`;
    }

    /** Starts the form over `base`, a saved skill, or null for a new one, with its draft if it has one. */
    function start(base) {
        const blank = { name: "", description: "", body: "" };
        const saved = base || blank;
        const draft = drafts.get(form.draft);
        const kept = draft !== undefined && !same(draft, saved) ? draft : null;
        form = {
            tag: "editing",
            draft: form.draft,
            where: form.where,
            taken: form.taken,
            base,
            saved,
            // The version the draft was written over: another one in the file is a conflict.
            version: kept !== null ? kept.version : base ? base.version : undefined,
            restored: kept !== null,
            op: { tag: "idle" },
        };
        fill(kept !== null ? kept : saved);
        rev.Fire();
    }

    function edited() {
        if (form.tag !== "editing") {
            return;
        }
        const now = fields();
        if (same(now, form.saved)) {
            drafts.drop(form.draft);
        } else {
            drafts.set(form.draft, { ...now, version: form.version });
        }
        if (form.op.tag === "refused") {
            form = { ...form, op: { tag: "idle" } };
        }
        rev.Fire();
    }
    skillName.Changed.Connect(edited);
    skillDescription.Changed.Connect(edited);
    skillBody.Changed.Connect(edited);

    async function load(id) {
        const opened = form;
        const answer = await calls.read("skill", { id }, opened.where);
        if (form !== opened) {
            return;
        }
        if (answer.ok) {
            start(plain(answer.value));
        } else {
            form = { ...opened, tag: "unread", failure: answer.failure, id };
            rev.Fire();
        }
    }

    function close() {
        form = { tag: "closed" };
        Dialog.Close();
    }

    function discard() {
        const key = form.draft;
        form = { tag: "closed" };
        drafts.drop(key);
        Dialog.Close();
    }

    /** Closed with something typed: it is kept, and says so. */
    function dismissed() {
        const kept = form.tag === "editing" && form.op.tag !== "saving" && !same(fields(), form.saved);
        form = { tag: "closed" };
        if (kept) {
            Toast.Info(T("skills.kept"), T("skills.keptWhere"));
        }
    }

    async function save(version) {
        const current = form;
        const now = fields();
        const id = folder();
        form = { ...current, op: { tag: "saving" } };
        const saving = form;
        rev.Fire();
        const answer = await calls.write("saveSkill", {
            id,
            name: now.name.trim(),
            description: now.description.trim(),
            body: now.body,
            ...(version === undefined ? {} : { version }),
        }, current.where);
        if (answer.ok) {
            drafts.drop(current.draft);
            env.skills.reload(current.where);
            if (form === saving) {
                close();
            }
            return;
        }
        if (form !== saving) {
            // The dialog was closed meanwhile; the draft is still there.
            parts.complain(answer.failure);
            return;
        }
        if (answer.failure.kind === "conflict" && current.base) {
            const newer = await calls.read("skill", { id }, current.where);
            if (form !== saving) {
                return;
            }
            if (newer.ok) {
                form = { ...current, base: plain(newer.value), saved: plain(newer.value), op: { tag: "idle" } };
                rev.Fire();
                return;
            }
        }
        form = { ...current, op: { tag: "refused", failure: answer.failure } };
        rev.Fire();
    }

    function takeTheirs() {
        drafts.drop(form.draft);
        start(form.base);
    }

    /** Saves over the file as it is now, read again first. */
    async function keepMine() {
        const current = form;
        const newer = await calls.read("skill", { id: current.base.id }, current.where);
        if (form !== current) {
            return;
        }
        if (!newer.ok) {
            form = { ...current, op: { tag: "refused", failure: newer.failure } };
            rev.Fire();
            return;
        }
        form = { ...current, base: plain(newer.value), saved: plain(newer.value), version: newer.value.version };
        await save(newer.value.version);
    }

    function open(next) {
        form = next;
        Dialog.Open(DIALOG);
        rev.Fire();
    }

    function header(isNew) {
        return ui.dialogHeader({ key: "workbench-skill-header", title: T(isNew ? "skills.new" : "skills.editTitle"), closeLabel: T("common.close") });
    }

    return {
        add(skills, where) {
            open({
                tag: "loading",
                draft: `skill|${where.server}|`,
                where,
                taken: new Set(skills.map((skill) => skill.id)),
            });
            start(null);
        },
        edit(skill, where) {
            open({ tag: "loading", draft: `skill|${where.server}|${skill.id}`, where, taken: new Set() });
            load(skill.id);
        },
        dismissed,
        render() {
            if (form.tag === "closed") {
                return null;
            }
            if (form.tag !== "editing") {
                const state = form.tag === "loading" ? { tag: "loading" } : { tag: "failed", failure: form.failure };
                return ui.col({ key: "workbench-skill-form", w: "full" }, [
                    header(false),
                    ui.col({ w: "full", px: 16, pb: 16 }, [parts.waiting("workbench-skill", state, () => {
                        const id = form.id;
                        form = { tag: "loading", draft: form.draft, where: form.where, taken: form.taken };
                        rev.Fire();
                        load(id);
                    })]),
                ]);
            }
            const now = fields();
            const id = folder();
            const isNew = !form.base;
            const saving = form.op.tag === "saving";
            const taken = isNew && form.taken.has(id);
            const conflict = !isNew && form.version !== form.base.version;
            const dirty = !same(now, form.saved);
            const ready = now.name.trim() !== "" && now.description.trim() !== "" && now.body.trim() !== "";
            const field = (key, editor, label, extra) => ui.field({ key, editor, label, w: "full", readOnly: saving, ...extra });
            return ui.col({ key: "workbench-skill-form", w: "full", h: "full" }, [
                header(isNew),
                ui.col({ key: "workbench-skill-body", w: "full", px: 16, pb: 8, gap: 16, grow: 1, shrink: true, minH: 0, scrollY: true }, [
                    conflict ? kit.notice({
                        key: "workbench-skill-conflict",
                        text: T("skills.conflict"),
                        actions: [
                            kit.button("workbench-skill-reload", T("conflict.reload"), takeTheirs, { disabled: saving }),
                            kit.button("workbench-skill-keep", T("conflict.keep"), keepMine, { disabled: saving || !ready }),
                        ],
                    }) : form.restored && dirty ? kit.notice({ key: "workbench-skill-restored", tone: "info", text: T("skills.restored") }) : null,
                    parts.field(
                        T("skills.name"),
                        field("workbench-skill-name", skillName, T("skills.name"), { invalid: taken, dir: "auto" }),
                        kit.text(T(taken ? "skills.folderTaken" : "skills.folder", { folder: id }), kit.NOTE, taken ? { color: "status-danger" } : {})
                    ),
                    parts.field(
                        T("skills.description"),
                        field("workbench-skill-description", skillDescription, T("skills.description"), { dir: "auto" }),
                        T("skills.descriptionNote")
                    ),
                    parts.field(
                        T("skills.body"),
                        field("workbench-skill-text", skillBody, T("skills.body"), { multiline: true, dir: "auto" }),
                        T("skills.bodyNote")
                    ),
                    form.op.tag === "refused" ? kit.notice({
                        key: "workbench-skill-refused",
                        tone: "danger",
                        text: isNew && form.op.failure.kind === "conflict"
                            ? T("skills.folderTaken", { folder: id })
                            : parts.refusal(form.op.failure),
                    }) : null,
                ].filter((node) => node != null)),
                parts.footer("workbench-skill-footer", dirty ? [
                    ui.button({ key: "workbench-skill-discard", text: T("skills.discard"), variant: "ghost-muted", disabled: saving, onPress: discard }),
                ] : [], [
                    ui.button({ key: "workbench-skill-cancel", text: T("common.cancel"), variant: "neutral", onPress: () => {
                        dismissed();
                        Dialog.Close();
                    } }),
                    ui.button({
                        key: "workbench-skill-save",
                        text: T("common.save"),
                        variant: "contrast",
                        loading: saving,
                        disabled: saving || !dirty || !ready || taken || conflict,
                        onPress: () => save(form.version),
                    }),
                ]),
            ]);
        },
    };
}

module.exports = { create, folderOf };
