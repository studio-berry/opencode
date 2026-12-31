// The Skills page: every skill agents can use here, grouped by where it comes from. Personal ones
// can be added, changed, removed and put back.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const kit = require("./parts.js");

const DAY = 86_400_000;
const SOURCES = Object.freeze(["personal", "project", "builtin", "shared"]);

function create(env) {
    const { I18n, Toast, calls, projects, parts, rev, System } = env;
    const T = (key, args) => I18n.T(key, args);
    const skills = rpc.resource((where) => calls.read("skills", {}, where), () => rev.Fire());
    // Removals and restores under way, by the skill's id or the removal's key.
    const busy = new Set();
    let dialog = null;

    async function during(key, work) {
        if (busy.has(key)) {
            return;
        }
        busy.add(key);
        rev.Fire();
        try {
            await work();
        } finally {
            busy.delete(key);
            rev.Fire();
        }
    }

    /** Skills are the person's, so with their project removed another folder does as well. */
    function open(where) {
        return calls.isClosed(where) ? projects.where() : where;
    }

    function restore(key, from) {
        const where = open(from);
        return during(key, async () => {
            const answer = await calls.write("restoreSkill", { key }, where);
            if (!answer.ok) {
                parts.complain(answer.failure);
            }
            await skills.reload(where);
        });
    }

    function remove(skill, where) {
        return during(skill.id, async () => {
            const answer = await calls.write("removeSkill", { id: skill.id }, where);
            if (answer.ok) {
                Toast.Show({
                    title: T("skills.removed", { name: skill.name }),
                    duration: 10,
                    actions: [{ label: T("session.queue.undo"), run: () => { restore(answer.value.key, where); } }],
                });
            } else {
                parts.complain(answer.failure);
            }
            await skills.reload(where);
        });
    }

    function skillRow(skill, first, where) {
        const key = `workbench-skill-${skill.source}-${skill.id}`;
        const personal = skill.source === "personal";
        return kit.row({
            id: first,
            key,
            title: skill.name,
            lines: skill.description ? [kit.text(skill.description, kit.MUTED, { maxLines: 2, dir: "auto" })] : [],
            controls: [
                parts.reveal(`${key}-reveal`, skill.path),
                personal ? kit.button(`${key}-edit`, T("common.edit"), () => dialog.edit(skill, where)) : null,
                personal ? ui.iconButton({
                    key: `${key}-remove`,
                    icon: "outline-trash",
                    variant: "ghost-muted",
                    size: "small",
                    label: T("skills.remove", { name: skill.name }),
                    help: T("skills.remove", { name: skill.name }),
                    disabled: busy.has(skill.id),
                    onPress: () => remove(skill, where),
                }) : null,
            ].filter((node) => node != null),
        });
    }

    function removedAgo(at) {
        const days = Math.max(0, Math.floor((System.Now() - at) / DAY));
        return T("skills.removedWhen", { when: I18n.RelativeDay(-days) || I18n.RelativeTime(-days, "day") });
    }

    function sections(value, where) {
        const listed = SOURCES.map((source) => {
            const own = value.skills.filter((skill) => skill.source === source).sort((a, b) => a.name.localeCompare(b.name));
            const id = `workbench-skills-${source}`;
            if (own.length === 0 && source !== "personal") {
                return null;
            }
            return ui.settingsList({ key: `${id}-list`, title: T(`skills.source.${source}`) }, own.length === 0
                ? [kit.quiet(id, T("skills.empty"))]
                : own.map((skill, index) => skillRow(skill, index === 0 ? id : undefined, where)));
        });
        const removed = value.removed.length === 0 ? null : ui.settingsList({
            key: "workbench-skills-removed-list",
            title: T("skills.recent"),
        }, value.removed.map((item, index) => kit.row({
            id: index === 0 ? "workbench-skills-removed" : undefined,
            key: `workbench-removed-${item.key}`,
            title: item.id,
            mono: true,
            lines: [kit.text(removedAgo(item.removed), kit.MUTED)],
            controls: [kit.button(`workbench-restore-${item.key}`, T("navigation.rowAction.undo.archive"), () => restore(item.key, where), {
                disabled: busy.has(item.key),
                label: T("skills.restore", { name: item.id }),
            })],
        })));
        const [personal, ...others] = listed;
        return [personal, removed, ...others];
    }

    const page = {
        dismissed: () => dialog.dismissed(),
        renderDialog: () => dialog.render(),
        render() {
            const now = projects.current();
            if (now.tag === "loading") {
                return kit.page("workbench-skills-page", [parts.waiting("workbench-skills", now, () => projects.reload())]);
            }
            const where = projects.where();
            const state = skills.read(where);
            const value = state.value;
            const reload = () => skills.reload(where);
            return kit.page("workbench-skills-page", [
                kit.group("workbench-skills-top", [
                    ui.row({ key: "setting-workbench-skills-actions", w: "full", gap: 8, align: "center", wrap: true }, [
                        ui.button({
                            key: "workbench-skill-add",
                            text: T("skills.add"),
                            icon: "plus-small",
                            variant: "contrast",
                            disabled: value === undefined,
                            onPress: () => dialog.add(value.skills, where),
                        }),
                        ui.button({
                            key: "workbench-skills-refresh",
                            text: T("refresh"),
                            variant: "neutral",
                            loading: value !== undefined && state.tag === "loading",
                            onPress: reload,
                        }),
                        value !== undefined && parts.reachable() ? ui.button({
                            key: "workbench-skills-folder",
                            text: T("skills.openFolder"),
                            variant: "neutral",
                            onPress: () => System.Reveal(value.directory),
                        }) : null,
                        ui.spacer(),
                        now.all.length > 1 ? parts.projectName("workbench-skills") : null,
                    ].filter((node) => node != null)),
                    parts.waiting("workbench-skills", state, reload),
                ]),
                ...(value === undefined ? [] : sections(value, where)),
            ]);
        },
        reload(where) {
            return skills.reload(where);
        },
        refresh() {
            skills.refresh(projects.where());
        },
        clear() {
            skills.clear();
        },
    };
    dialog = require("./skill_dialog.js").create({ ...env, skills: page });
    return page;
}

module.exports = { create };
