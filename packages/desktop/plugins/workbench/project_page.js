// The Project page: the model, effort and agent new chats in one project start with, and removing
// the project from OpenCode.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const kit = require("./parts.js");

const DIALOG = "remove-project";
// Stands for "what the project inherits" in a select, where no agent or effort can have this id.
const INHERIT = "";

function create(env) {
    const { I18n, Dialog, Toast, calls, projects, parts, rev } = env;
    const T = (key, args) => I18n.T(key, args);
    const fire = () => rev.Fire();
    const defaults = rpc.resource((where) => calls.read("defaults", {}, where), fire);
    const removal = rpc.resource((where) => calls.read("removal", {}, where), fire);
    const models = rpc.resource((where) => calls.list("/api/model", where), fire);
    const agents = rpc.resource((where) => calls.list("/api/agent", where), fire);

    let saving = false;
    /**
     * The removal dialog: closed, reading, unread, asking, removing, or refused.
     * @type {any}
     */
    let asking = { tag: "closed" };

    const refOf = (model) => `${model.providerID}/${model.id}`;

    function modelOf(ref, list) {
        return ref === undefined ? undefined : list.find((model) => refOf(model) === ref);
    }

    function modelName(ref, list) {
        const model = modelOf(ref, list);
        return model ? model.name : ref === undefined ? T("defaults.unset") : ref.slice(ref.indexOf("/") + 1);
    }

    function agentName(id, list) {
        const agent = list.find((item) => item.id === id);
        return id === undefined ? T("defaults.unset") : agent ? agent.name : id;
    }

    /** Sends the whole choice, as a field left out goes back to what is inherited. */
    async function save(own, where) {
        if (saving) {
            return;
        }
        saving = true;
        fire();
        const answer = await calls.write("saveDefaults", own, where);
        saving = false;
        if (answer.ok) {
            defaults.put(where, answer.value);
            return;
        }
        parts.complain(answer.failure);
        await defaults.reload(where);
    }

    function without(own, ...fields) {
        return Object.fromEntries(Object.entries(own).filter(([key, value]) => value !== undefined && !fields.includes(key)));
    }

    async function pickModel(value, list, where) {
        const options = list
            // Another speed of a model is part of that model, not a model to choose.
            .filter((model) => model.enabled !== false && !(model.experimental && model.experimental.speed))
            .sort((a, b) => a.providerID.localeCompare(b.providerID) || a.name.localeCompare(b.name))
            .map((model) => ({ value: refOf(model), label: model.name, group: model.providerID }));
        const picked = await Dialog.SelectAsync({
            title: T("dialog.model.select.title"),
            placeholder: T("dialog.model.search.placeholder"),
            options,
            value: value.own.model || value.inherited.model,
        });
        if (typeof picked !== "string" || picked === value.own.model) {
            return;
        }
        const model = modelOf(picked, list);
        const keeps = model !== undefined && (model.variants || []).some((variant) => variant.id === value.own.effort);
        await save({ ...without(value.own, "effort"), model: picked, ...(keeps ? { effort: value.own.effort } : {}) }, where);
    }

    function defaultRow(spec) {
        return ui.settingsRow(
            {
                id: spec.id,
                title: spec.title,
                description: spec.note || T(spec.own ? "defaults.instead" : "defaults.inherited", { name: spec.inherited }),
            },
            ui.row({ gap: 8, align: "center" }, [
                spec.own ? ui.button({
                    key: `${spec.id}-reset`,
                    text: T("common.reset"),
                    size: "small",
                    variant: "ghost-muted",
                    label: T("defaults.reset", { name: spec.title }),
                    disabled: saving,
                    onPress: spec.onReset,
                }) : null,
                spec.control,
            ].filter((node) => node != null))
        );
    }

    function defaultsSection(where) {
        const state = defaults.read(where);
        const modelState = models.read(where);
        const agentState = agents.read(where);
        const value = state.value;
        const waiting = parts.waiting("workbench-defaults", state, () => {
            removal.refresh(where);
            return defaults.reload(where);
        });
        if (value === undefined) {
            return [waiting];
        }
        const modelList = modelState.value || [];
        const agentList = (agentState.value || []).filter((agent) => agent.mode !== "subagent" && agent.hidden !== true);
        const { own, inherited } = value;
        const chosen = modelOf(own.model, modelList);
        const efforts = chosen ? (chosen.variants || []).map((variant) => variant.id) : [];
        if (own.effort !== undefined && !efforts.includes(own.effort)) {
            efforts.push(own.effort);
        }
        const inheritedAs = (name) => ({ value: INHERIT, label: T("defaults.useInherited", { name }) });
        // With its own model, a project's effort falls back to that model's, not to another model's effort.
        const effortBelow = own.model === undefined && inherited.effort !== undefined ? inherited.effort : T("common.default");
        const effortNote = own.model === undefined
            ? T("defaults.effortNeedsModel")
            : chosen && efforts.length === 0 ? T("defaults.effortNone") : undefined;
        const unread = modelState.tag === "failed" ? modelState : agentState.tag === "failed" ? agentState : null;

        return [
            waiting,
            value.unavailable ? kit.notice({
                key: "workbench-defaults-unavailable",
                text: T("defaults.unavailable", { model: modelName(own.model, modelList), inherited: modelName(inherited.model, modelList) }),
            }) : null,
            unread === null ? null : parts.waiting("workbench-choices", unread, () => {
                models.reload(where);
                agents.reload(where);
            }),
            ui.settingsList({ key: "workbench-defaults-list" }, [
                defaultRow({
                    id: "workbench-default-model",
                    title: T("model.tooltip.model"),
                    own: own.model !== undefined,
                    inherited: modelName(inherited.model, modelList),
                    onReset: () => save(without(own, "model", "effort"), where),
                    control: ui.button({
                        key: "workbench-default-model-pick",
                        text: own.model || inherited.model ? modelName(own.model || inherited.model, modelList) : T("dialog.model.select.title"),
                        size: "small",
                        variant: "neutral",
                        label: T("dialog.model.select.title"),
                        loading: modelState.tag === "loading" && modelState.value === undefined,
                        disabled: saving || modelList.length === 0,
                        onPress: () => pickModel(value, modelList, where),
                    }),
                }),
                defaultRow({
                    id: "workbench-default-effort",
                    title: T("model.presets.effort"),
                    own: own.effort !== undefined,
                    inherited: effortBelow,
                    note: effortNote,
                    onReset: () => save(without(own, "effort"), where),
                    control: ui.select({
                        key: "workbench-default-effort-select",
                        label: T("model.presets.effort"),
                        value: own.effort || INHERIT,
                        options: [inheritedAs(effortBelow), ...efforts.map((id) => ({ value: id, label: id }))],
                        disabled: saving || own.model === undefined || efforts.length === 0,
                        onChange: (event) => save(
                            event.value === INHERIT ? without(own, "effort") : { ...without(own), effort: event.value },
                            where
                        ),
                    }),
                }),
                defaultRow({
                    id: "workbench-default-agent",
                    title: T("defaults.agent"),
                    own: own.agent !== undefined,
                    inherited: agentName(inherited.agent, agentList),
                    onReset: () => save(without(own, "agent"), where),
                    control: ui.select({
                        key: "workbench-default-agent-select",
                        label: T("defaults.agent"),
                        value: own.agent || INHERIT,
                        placeholder: agentName(own.agent, agentList),
                        options: [inheritedAs(agentName(inherited.agent, agentList)), ...agentList.map((agent) => ({ value: agent.id, label: agent.name }))],
                        disabled: saving || agentList.length === 0,
                        onChange: (event) => save(
                            event.value === INHERIT ? without(own, "agent") : { ...without(own), agent: event.value },
                            where
                        ),
                    }),
                }),
            ]),
            kit.text(T("defaults.note"), kit.NOTE),
        ];
    }

    async function ask(project, where) {
        const opened = { tag: "reading", project, where };
        asking = opened;
        Dialog.Open(DIALOG);
        fire();
        const state = await removal.reload(where);
        if (asking !== opened) {
            return;
        }
        asking = state !== null && state.tag === "ready"
            ? { tag: "asking", project, where, plan: state.value }
            : { tag: "unread", project, where, failure: (state && state.failure) || { kind: "failed" } };
        fire();
    }

    async function removeNow() {
        const { project, where, plan } = asking;
        const current = { tag: "removing", project, where, plan };
        asking = current;
        fire();
        const sent = calls.write("removeProject", { projectID: plan.projectID }, where);
        // From here on a call for this folder would bring the project back.
        projects.leave(where);
        const answer = await sent;
        if (!answer.ok) {
            projects.rejoin(where);
            if (asking === current) {
                asking = { tag: "refused", project, where, plan, failure: answer.failure };
                fire();
            } else {
                parts.complain(answer.failure);
            }
            return;
        }
        if (asking === current) {
            asking = { tag: "closed" };
            Dialog.Close();
        }
        env.forget(where);
        await projects.reload();
        Toast.Success(T("removal.done", { name: project.name }), answer.value.chats > 0 ? T("removal.doneChats", { count: answer.value.chats }) : undefined);
    }

    function removalSection(project, where) {
        const state = removal.read(where);
        const plan = state.value;
        if (plan === undefined && kit.same(defaults.read(where), state)) {
            return null;
        }
        const blocked = plan !== undefined && !plan.removable;
        return kit.group("workbench-removal-section", [
            parts.waiting("workbench-removal", state, () => removal.reload(where)),
            ui.settingsList({ key: "workbench-removal-list", title: T("removal.section") }, [
                ui.settingsRow(
                    {
                        id: "workbench-remove-project",
                        title: T("removal.title"),
                        description: T(blocked ? "removal.blocked" : "removal.about"),
                    },
                    ui.button({
                        key: "workbench-remove-project-button",
                        text: T("removal.open"),
                        size: "small",
                        variant: "danger",
                        disabled: plan === undefined || blocked,
                        onPress: () => ask(project, where),
                    })
                ),
            ]),
        ]);
    }

    return {
        dismissed() {
            asking = { tag: "closed" };
        },
        render() {
            const missing = parts.needsProject("workbench-project", T("defaults.needsProject"));
            if (missing !== null) {
                return kit.page("workbench-project-page", [missing]);
            }
            const project = projects.current().project;
            const where = projects.where();
            return kit.page("workbench-project-page", [
                kit.group("workbench-defaults-section", [
                    ui.row({ key: "setting-workbench-project", w: "full", gap: 8, align: "center" }, [
                        parts.projectName("workbench-project"),
                        kit.text(project.directory, kit.PATH),
                        parts.reveal("workbench-project-reveal", project.directory),
                    ].filter((node) => node != null)),
                    ...defaultsSection(where),
                ]),
                removalSection(project, where),
            ]);
        },
        renderDialog() {
            if (asking.tag === "closed") {
                return null;
            }
            const { plan, project } = asking;
            const removing = asking.tag === "removing";
            const point = (key, words) => ui.row({ key, w: "full", gap: 8 }, [
                kit.text("•", kit.MUTED, { shrink: false }),
                kit.text(words, kit.MUTED, { color: "text-base", grow: 1, shrink: true, minW: 0 }),
            ]);
            const body = plan === undefined
                ? [parts.waiting("workbench-remove", asking.tag === "reading" ? { tag: "loading" } : { tag: "failed", failure: asking.failure }, () => ask(asking.project, asking.where))]
                : [
                    plan.chats > 0 ? point("workbench-remove-chats", T("removal.chats", { count: plan.chats })) : null,
                    point("workbench-remove-settings", T("removal.settings")),
                    plan.running > 0 ? point("workbench-remove-running", T("removal.running", { count: plan.running })) : null,
                    point("workbench-remove-keeps", T("removal.keeps")),
                    kit.text(plan.directory, kit.PATH, { truncate: false, wrap: true, pl: 16 }),
                    plan.removable ? null : kit.notice({ key: "workbench-remove-blocked", text: T("removal.blocked") }),
                    asking.tag === "refused" ? kit.notice({
                        key: "workbench-remove-refused",
                        tone: "danger",
                        text: parts.refusal(asking.failure),
                    }) : null,
                ];
            return ui.col({ key: "workbench-remove-form", w: "full" }, [
                ui.dialogHeader({ key: "workbench-remove-header", title: T("removal.ask", { name: project.name }), closeLabel: T("common.close") }),
                ui.col({ w: "full", px: 16, pb: 8, gap: 8 }, body.filter((node) => node != null)),
                parts.footer("workbench-remove-footer", [], [
                    ui.button({ key: "workbench-remove-cancel", text: T("common.cancel"), variant: "neutral", autofocus: true, onPress: () => {
                        asking = { tag: "closed" };
                        Dialog.Close();
                    } }),
                    ui.button({
                        key: "workbench-remove-confirm",
                        text: T("removal.confirm"),
                        variant: "danger",
                        loading: removing,
                        disabled: plan === undefined || !plan.removable || removing,
                        onPress: removeNow,
                    }),
                ]),
            ]);
        },
        refresh() {
            const where = projects.where();
            for (const read of [defaults, removal, models, agents]) {
                read.refresh(where);
            }
        },
        clear() {
            for (const read of [defaults, removal, models, agents]) {
                read.clear();
            }
        },
    };
}

module.exports = { create };
